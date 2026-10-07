-- Integração com o Elite Vendas (sistema de vendas de uniformes do Colégio
-- Elite, repositório separado). Um pedido criado por lá chega com uma
-- referência própria do envio ("elite-envio-12"). UNIQUE é o que impede
-- pedido em dobro: se o Elite reenviar o mesmo envio (porque a resposta se
-- perdeu na rede, por exemplo), a rota devolve o pedido que já existe em vez
-- de criar outro. NULL nos pedidos feitos pela tela (UNIQUE aceita vários
-- NULL no Postgres).
ALTER TABLE orders ADD COLUMN IF NOT EXISTS external_ref TEXT UNIQUE;
