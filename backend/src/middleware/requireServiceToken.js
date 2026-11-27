import { timingSafeEqual } from 'crypto'

// Portão das rotas de integração entre sistemas (Elite Vendas e Kavi Vendas,
// cada um com o seu token — routes/integrations.js). Não é login de pessoa: o outro servidor manda
// `Authorization: Bearer <token>` com um segredo combinado, guardado na
// variável de ambiente indicada (nunca no código).
//
// timingSafeEqual em vez de `===`: a comparação comum para no primeiro
// caractere diferente, e medindo o tempo de resposta daria para descobrir o
// token aos poucos. Esta leva sempre o mesmo tempo.
export function requireServiceToken(envName) {
  return function (req, res, next) {
    const expected = process.env[envName]
    // Sem token configurado a integração fica DESLIGADA (503), em vez de
    // aberta: esquecer a variável não pode virar porta escancarada.
    if (!expected) {
      return res.status(503).json({ error: 'Integração não configurada neste servidor' })
    }

    const header = req.headers.authorization || ''
    const received = header.startsWith('Bearer ') ? header.slice('Bearer '.length) : ''
    const a = Buffer.from(received)
    const b = Buffer.from(expected)
    if (a.length !== b.length || !timingSafeEqual(a, b)) {
      return res.status(401).json({ error: 'Token de serviço inválido' })
    }
    next()
  }
}
