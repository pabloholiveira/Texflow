import { Router } from 'express'
import { pool } from '../db/pool.js'
import { withTransaction } from '../db/withTransaction.js'
import { asyncHandler } from '../utils/asyncHandler.js'
import { requireServiceToken } from '../middleware/requireServiceToken.js'
import {
  insertOrder,
  saveProductSizes,
  recalculateProductQuantity,
  recalculateOrderTotal,
  getAutoAddOperationNames,
} from '../db/ordersQueries.js'
import { logEvent } from '../db/eventsQueries.js'
import { normalizeSizes } from '../data/sizes.js'

// Integração com o Elite Vendas (sistema de vendas de uniformes do Colégio
// Elite, repositório separado — Fase 6 de lá). Quando uma venda tem peças a
// encomendar, o Elite manda o pedido para cá sem ninguém digitar de novo.
//
// Montado em app.js ANTES do requireAuth: quem chama é outro servidor, não
// uma pessoa logada. A proteção é o token de serviço (ELITE_SERVICE_TOKEN).
//
// Decisões do Pablo (06/10/2026):
// - cada responsável vira cliente aqui, achado ou criado pelo CPF;
// - o pedido nasce FINALIZADO e direto em Produção (uniforme é peça
//   conhecida: sem Venda e sem Design);
// - um pedido por venda do Elite; as etapas de cada peça vêm de lá
//   (configuradas no catálogo do Elite) + as automáticas daqui.
const router = Router()
router.use(requireServiceToken('ELITE_SERVICE_TOKEN'))

// Quem aparece como autor nos eventos (a linha do tempo do pedido mostra a
// origem).
const INTEGRATION_USER = 'Elite Vendas'

const onlyDigits = (value) => String(value ?? '').replace(/\D/g, '')

// "12345678900" -> "123.456.789-00": o TexFlow guarda o documento como é
// digitado na tela (com máscara), então o cliente criado por aqui fica igual
// aos outros.
function formatCpf(digits) {
  return digits.length === 11
    ? `${digits.slice(0, 3)}.${digits.slice(3, 6)}.${digits.slice(6, 9)}-${digits.slice(9)}`
    : digits
}

class BadRequest extends Error {}

// Valida o corpo inteiro ANTES de abrir a transação: erro de formato não
// precisa chegar no banco.
function validate(body, catalog) {
  const externalRef = String(body.externalRef || '').trim()
  if (!externalRef || externalRef.length > 80) throw new BadRequest('externalRef é obrigatório')

  const client = body.client || {}
  const document = onlyDigits(client.document)
  if (document.length !== 11 && document.length !== 14) throw new BadRequest('client.document deve ser um CPF ou CNPJ')
  if (!String(client.personName || '').trim()) throw new BadRequest('client.personName é obrigatório')
  if (!String(client.phone || '').trim()) throw new BadRequest('client.phone é obrigatório')

  const deadline = body.deadline || null
  if (deadline && !/^\d{4}-\d{2}-\d{2}$/.test(deadline)) throw new BadRequest('deadline deve ser AAAA-MM-DD')

  if (!Array.isArray(body.products) || body.products.length === 0) throw new BadRequest('products não pode ser vazio')
  const products = body.products.map((product, index) => {
    const type = String(product.type || '').trim()
    if (!type) throw new BadRequest(`products[${index}].type é obrigatório`)
    let sizes
    try {
      sizes = normalizeSizes(product.sizes)
    } catch (err) {
      throw new BadRequest(`products[${index}]: ${err.message}`)
    }
    if (sizes.length === 0) throw new BadRequest(`products[${index}] sem peças na grade`)
    const operations = Array.isArray(product.operations) ? product.operations.map(String) : []
    // Etapa só do catálogo: com texto livre, um "silk" minúsculo do outro
    // lado viraria uma etapa nova que ninguém opera.
    const unknown = operations.filter((op) => !catalog.includes(op))
    if (unknown.length) throw new BadRequest(`Etapa(s) que não existem no TexFlow: ${unknown.join(', ')}`)
    return {
      type,
      model: String(product.model || '').trim() || null,
      observations: String(product.observations || '').trim() || null,
      sizes,
      operations,
    }
  })

  return {
    externalRef,
    deadline,
    products,
    client: {
      personName: String(client.personName).trim(),
      document,
      phone: String(client.phone).trim(),
      email: String(client.email || '').trim() || null,
    },
  }
}

// Resposta: só o que o Elite precisa guardar (número do pedido e o id de
// cada produto, na mesma ordem em que vieram).
async function describeOrder(db, orderId) {
  const { rows } = await db.query('SELECT id, order_number FROM orders WHERE id = $1', [orderId])
  const { rows: products } = await db.query('SELECT id, type FROM products WHERE order_id = $1 ORDER BY id', [orderId])
  return {
    orderId: String(rows[0].id),
    orderNumber: rows[0].order_number,
    products: products.map((p) => ({ id: String(p.id), type: p.type })),
  }
}

// Acha o cliente pelo CPF/CNPJ comparando SÓ OS DÍGITOS (aqui o documento é
// guardado com máscara; lá, sem), ou cria um novo.
async function findOrCreateClient(db, client) {
  const { rows } = await db.query(
    "SELECT id FROM clients WHERE regexp_replace(document, '\\D', '', 'g') = $1 LIMIT 1",
    [client.document]
  )
  if (rows[0]) return rows[0].id
  const created = await db.query(
    `INSERT INTO clients (person_name, document, phone, email) VALUES ($1, $2, $3, $4) RETURNING id`,
    [client.personName, formatCpf(client.document), client.phone, client.email]
  )
  return created.rows[0].id
}

router.get(
  '/elite/operations',
  asyncHandler(async (req, res) => {
    const { rows } = await pool.query(
      'SELECT name, phase, auto_add FROM operations ORDER BY sequence_position NULLS LAST, name'
    )
    res.json(rows.map((row) => ({ name: row.name, phase: row.phase, autoAdd: row.auto_add })))
  })
)

router.post(
  '/elite/orders',
  asyncHandler(async (req, res) => {
    const { rows: catalogRows } = await pool.query('SELECT name FROM operations')
    let input
    try {
      input = validate(req.body, catalogRows.map((row) => row.name))
    } catch (err) {
      if (err instanceof BadRequest) return res.status(400).json({ error: err.message })
      throw err
    }

    // Já recebido? Devolve o mesmo pedido (200) — reenvio seguro.
    const existing = await pool.query('SELECT id FROM orders WHERE external_ref = $1', [input.externalRef])
    if (existing.rows[0]) return res.json(await describeOrder(pool, existing.rows[0].id))

    let orderId
    try {
      orderId = await withTransaction(async (client) => {
        const clientId = await findOrCreateClient(client, input.client)
        const order = await insertOrder(client, {
          clientId,
          deadline: input.deadline,
          externalRef: input.externalRef,
          user: INTEGRATION_USER,
        })

        // Mesmo caminho da tela (finalizar + avançar), só que de uma vez: os
        // eventos ficam iguais aos de um pedido comum, e os relatórios
        // (tempo por etapa, prazo real) tratam este pedido como qualquer
        // outro.
        await client.query(
          "UPDATE orders SET is_draft = false, stage = 'producao', updated_at = now() WHERE id = $1",
          [order.id]
        )
        await logEvent(client, { orderId: order.id, type: 'order_finalized', user: INTEGRATION_USER })
        await logEvent(client, {
          orderId: order.id,
          type: 'order_stage_changed',
          payload: { from: 'venda', to: 'producao', direction: 'forward', trigger: 'elite' },
          user: INTEGRATION_USER,
        })

        const autoAdd = await getAutoAddOperationNames(client)
        for (const product of input.products) {
          const quantity = product.sizes.reduce((sum, entry) => sum + entry.quantity, 0)
          // design_status NULL: uniforme do Elite não passa pelo Design.
          const { rows } = await client.query(
            `INSERT INTO products (order_id, type, model, quantity, observations, design_status)
             VALUES ($1, $2, $3, $4, $5, NULL) RETURNING id`,
            [order.id, product.type, product.model, quantity, product.observations]
          )
          const productId = rows[0].id
          await logEvent(client, {
            orderId: order.id,
            productId,
            type: 'product_created',
            payload: { type: product.type, model: product.model, quantity, sizes: product.sizes, operations: product.operations },
            user: INTEGRATION_USER,
          })
          // Etapas pedidas + as automáticas (Revisão/Finalização, Embalagem),
          // igual a POST /orders/:id/products.
          for (const step of [...new Set([...product.operations, ...autoAdd])]) {
            await client.query(
              'INSERT INTO product_workflow_steps (product_id, step_name, status) VALUES ($1, $2, $3)',
              [productId, step, 'pending']
            )
          }
          await saveProductSizes(client, productId, product.sizes)
          await recalculateProductQuantity(client, productId)
        }
        await recalculateOrderTotal(client, order.id)
        return order.id
      })
    } catch (err) {
      // Dois envios iguais ao mesmo tempo: o segundo bate no UNIQUE do
      // external_ref. Devolve o pedido que o primeiro criou.
      if (err.code === '23505') {
        const again = await pool.query('SELECT id FROM orders WHERE external_ref = $1', [input.externalRef])
        if (again.rows[0]) return res.json(await describeOrder(pool, again.rows[0].id))
      }
      throw err
    }

    res.status(201).json(await describeOrder(pool, orderId))
  })
)

export default router
