# Gatilhos por evento (webhook de entrada)

## Intenção

Uma automação pode rodar quando um sistema externo avisa, não só num horário. O sistema externo chama um endpoint HTTP assinado. A rota é pública por natureza, então ela é a fronteira mais exposta da POC: a regra é recusar tudo que não prova a origem, sem dizer por quê.

## Decisão

- Novo formato de agenda: `{ kind: "event", source: "webhook", secretRef: "secret:NOME" }`. `validateSchedule` aceita só essa forma. `nextRunAt` devolve `null`: o relógio nunca dispara a automação.
- Rota `POST /hooks/:automationId`, fora de `/api/*`. O token do operador não vale aqui e não é lido.
- Cabeçalhos obrigatórios:
  - `X-Deepbots-Timestamp`: segundos unix, a no máximo 5 minutos do relógio do host (nos dois sentidos).
  - `X-Deepbots-Signature: sha256=<hex>`, o HMAC-SHA256 de `<id da automação>.<timestamp>.<corpo bruto>` com o valor do segredo. O id entra na assinatura para que uma requisição aceita por uma automação não sirva para outra que usa o mesmo segredo. A comparação é em tempo constante.
- O segredo só é resolvido no host, e só depois da checagem `secret_scopes` com o escopo `hook:<automationId>`. Nada concede esse escopo sozinho: o operador roda `deepbots secret-scope NOME hook:<automationId>` (rota `POST /api/secrets/:name/scopes`, que passou a aceitar `hook:`). Sem o escopo, a automação existe e fica inerte.
- Ordem da checagem: tamanho do corpo (64 KiB, contado em bytes lidos), limite de taxa, automação existe, está ligada e é `event/webhook`, escopo, resolução do segredo, timestamp, assinatura, assinatura já vista.
- Toda recusa responde `401 { error: "requisição recusada" }`, com o mesmo texto para automação inexistente, desligada, de outro tipo, sem escopo, assinatura errada ou timestamp velho. Corpo grande demais responde 413 e excesso de taxa responde 429.
- Toda recusa de uma automação existente grava `event_rejected` na auditoria, com o motivo interno, mascarada e sem o corpo. Recusas de ids desconhecidos gravam no máximo uma linha por minuto (o balde de ids desconhecidos é compartilhado), para que ids aleatórios não encham a tabela append-only. O id do caminho só vai para a auditoria quando tem formato de UUID.
- Limite de taxa em memória, por automação: `DEEPBOTS_HOOK_RATE_PER_MIN` (padrão 30). O balde conta toda requisição, válida ou não. Acima do limite, só a primeira recusa da janela é auditada.
- Replay: o timestamp entra na assinatura, e uma assinatura já aceita é recusada enquanto estiver dentro da janela de 5 minutos (cache em memória).
- Sucesso: `Scheduler.triggerEvent` grava `event_received` e a linha de `automation_runs` (chave `<automationId>:event:<runId>`) na mesma transação, antes de iniciar a run. A run usa o mesmo caminho das agendadas: `toolsAllow` estreita, `settle` conta falhas, desliga no limite e entrega o webhook de saída. Resposta `202 { runId }`.
- Uma run por automação, como no agendador: se a automação já tem run em andamento neste processo, a resposta é 429 e nada roda. Não há fila.
- O payload entra na mensagem depois do `message` da automação, num bloco delimitado por um marcador com nonce aleatório e marcado como dado não confiável. Ele é mascarado com `knownSecrets` e cortado em 32 KiB.

## Fora do escopo

- Fila de eventos, entrega garantida e retry do nosso lado. O remetente refaz a chamada se receber 429 ou 5xx.
- Fontes com formato próprio (GitHub `X-Hub-Signature-256`, Slack). Só `source: "webhook"` com o nosso esquema.
- Cache de replay e limite de taxa entre processos. Os dois são por processo e se perdem num restart.
- Rotação de segredo com dois valores válidos ao mesmo tempo.

## Riscos

- Quem conhece o id da automação pode gastar o balde de taxa dela e atrasar eventos legítimos. Os ids são UUIDs e não aparecem fora da API do operador.
- A rota divide o listener com `/api` e o console. Para expor só os ganchos, ponha um proxy reverso que repassa apenas `/hooks/*`.
- O payload chega ao modelo. O bloco delimitado reduz, mas não elimina, a injeção de prompt; o `toolsAllow` da automação é o limite real do que a run pode fazer.
- Quando o balde compartilhado dos ids desconhecidos se esgota, um id desconhecido responde 429 e um id existente responde 401. Isso revela a existência de um id, mas só para quem já adivinhou um UUID.

## Revisão de 2026-12-17

A assinatura agora cobre `<id da automação>.<timestamp>.<corpo>`. Antes, uma requisição aceita por uma automação valia para outra com o mesmo segredo. Uma automação por evento exige `toolsAllow` não vazio e sessão isolada (`create_automation` recusa o resto). Uma execução por evento que lança erro fora do runner fecha a linha de `automation_runs` como `error`.
