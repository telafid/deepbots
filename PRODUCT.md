# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users

Operadores de um time. Eles acompanham bots que trabalham sozinhos, aprovam ou recusam ações que pedem aprovação, revisam skills que os bots propõem e conversam com o arquiteto para criar ou mudar bots. Eles não escrevem código no dia a dia.

## Product Purpose

deepbots é uma POC de plataforma de bots com zero trust. Um arquiteto cria bots (agentes LangChain JS). Cada bot roda num sandbox Docker sem rede, e todo acesso é um grant explícito. O console mostra o que cada bot faz, pede a decisão humana onde a política exige e deixa o operador conversar com o arquiteto e com cada bot.

## Positioning

Todo acesso é um grant explícito, toda ação fica numa auditoria append-only gravada antes da ação, e nenhuma mudança de capacidade acontece sem aprovação humana. O console torna isso visível: o operador vê por que uma ação foi permitida ou negada.

## Operating Context

- O console é servido pela API em `/` (build de `web/`) e usa o token do operador.
- Eventos chegam ao vivo por SSE (`/api/events`), a partir da tabela de auditoria.
- Features que o console precisa mostrar: chat com o arquiteto e com cada bot, aprovações, memória do bot, skills propostas e ativas, simulador de política, automações (horário e evento por webhook assinado), NO_REPLY e o navegador do host (`browser:`).

## Capabilities and Constraints

- A UI usa a API existente (`/api/*`). Ela não aprova nada em nome do operador.
- Todo texto que vem da API já chega mascarado. A UI não guarda segredos.
- Textos para o operador em português do Brasil. Código em inglês.

## Brand Commitments

- Referência visual fixada pelo usuário (2026-12-17): um app de chat com agentes, escuro, com trilho de ícones à esquerda, lista de agentes com avatar, papel, hora, prévia e grupos, conversa com balão do usuário colorido e resposta em cartão escuro, e caixa de texto em pílula embaixo. Usar o layout e o tom. Não usar o nome, o logo ou a marca de outro produto.

## Evidence on Hand

Nenhum depoimento, cliente ou métrica real. Dados de demonstração precisam de rótulo.

## Product Principles

1. A decisão humana fica visível e a um clique: aprovações e skills pendentes nunca ficam escondidas.
2. Mostrar o motivo: cada negação mostra a regra que negou.
3. Menos ruído no chat: passos de ferramenta ficam recolhidos até o operador pedir.
