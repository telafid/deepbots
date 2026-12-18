---
type: spec
created: 2026-12-16
status: approved-by-goal
---

# Console web e traces GenAI completos

## Por quê

O operador hoje só usa a CLI. Ele não vê o que o arquiteto e os bots fazem enquanto rodam. No Jaeger, os spans não mostram entrada, saída, tokens nem custo. O operador quer:

- Uma interface web parecida com o Grok Bot, o OpenBot (CopilotKit) e o OpenClaw Control UI.
- Mandar uma mensagem, ver um estado "pensando" (sem streaming de tokens) e depois a resposta.
- Acompanhar em tempo real o arquiteto e todos os bots: status, ferramentas, aprovações pendentes.
- Traces completos: entrada, saída, tokens, modelo e custo de cada chamada de LLM. Nome, argumentos e resultado de cada ferramenta.

## Não objetivos

- Streaming de tokens na UI. O detalhe fica nos traces.
- Testes de ponta a ponta. Testes só onde a lógica pode quebrar sem aviso (extração de uso e custo, cursor de eventos, execução assíncrona).
- Login de usuários. A UI usa o mesmo token de operador da API (`DEEPBOTS_API_TOKEN`).
- Nova dependência de instrumentação (OpenInference, Traceloop, bridge do LangSmith). O handler próprio já emite spans GenAI e só precisa de mais atributos.

## Decisões

1. **Traces.** O `GenAiCallbackHandler` (`src/telemetry/genai.ts`) segue a convenção semântica GenAI do OpenTelemetry e ganha atributos. O custo vem do gateway LiteLLM, no cabeçalho `x-litellm-response-cost` (testado: o gateway devolve esse cabeçalho com o custo em USD).
2. **Tempo real.** Um endpoint SSE lê a tabela `audit` (append-only, com `seq`) por cursor. A UI lê o SSE com `fetch` e `ReadableStream`, porque o `EventSource` não manda o cabeçalho `Authorization`.
3. **Execução assíncrona.** A UI dispara a execução e recebe o `runId` na hora. A resposta chega pelo evento `run_end`.
4. **Histórico do chat.** O histórico sai da auditoria: `run_start.args.message` é a mensagem do operador, `run_end.reason` é a resposta. Não há mudança de schema.
5. **Frontend.** Vite, React e TypeScript em `web/`, com `package.json` próprio. O build vai para `web/dist`, e a API serve esse diretório em `/`.

## Contrato A: instrumentação e runner (arquivos `src/telemetry/*`, `src/policy/middleware.ts`, `src/bots/runner.ts`, `src/bots/model.ts`)

Span `chat <model>` (cada chamada de LLM):

| Atributo | Valor |
|---|---|
| `gen_ai.operation.name` | `chat` |
| `gen_ai.provider.name` | `openai` (gateway compatível) |
| `gen_ai.request.model`, `gen_ai.response.model` | modelo pedido e modelo da resposta |
| `gen_ai.system_instructions` | JSON das mensagens `system` |
| `gen_ai.input.messages` | JSON das outras mensagens de entrada, formato `[{role, parts:[{type:"text",content}|{type:"tool_call",id,name,arguments}|{type:"tool_call_response",id,response}]}]` |
| `gen_ai.output.messages` | JSON da saída, mesmo formato, com `finish_reason` |
| `gen_ai.response.finish_reasons` | array de strings |
| `gen_ai.response.id` | id da resposta |
| `gen_ai.usage.input_tokens`, `gen_ai.usage.output_tokens` | tokens |
| `gen_ai.usage.cache_read.input_tokens`, `gen_ai.usage.reasoning.output_tokens` | quando existirem |
| `gen_ai.usage.cost` | custo em USD (número), do cabeçalho do gateway |

- Todo texto passa pela máscara de segredos (`maskSecrets`) antes de virar atributo. Cada atributo de texto tem no máximo 32 KiB. O texto cortado termina com `…[truncated N chars]`.
- Os spans `chat` ficam filhos do span `invoke_agent` do run.
- Custo: `createModel` passa um `fetch` próprio em `configuration.fetch`. Esse `fetch` lê `x-litellm-response-cost` e o `id` do JSON da resposta (sem consumir o corpo original: use `response.clone()`). Ele guarda o par `id → custo` num mapa limitado (no máximo 1000 entradas). O handler procura o custo pelo `id` da mensagem de saída em `handleLLMEnd`. Sem cabeçalho, o atributo de custo não é gravado.

Span `execute_tool <name>` (já existe na middleware): adicionar `gen_ai.operation.name=execute_tool`, `gen_ai.tool.name`, `gen_ai.tool.call.id`, `gen_ai.tool.call.arguments` (JSON mascarado, máx. 32 KiB) e `gen_ai.tool.call.result` (mascarado, máx. 32 KiB).

Span `invoke_agent <name>`: adicionar `gen_ai.input.messages` (mensagem do operador), `gen_ai.output.messages` (resposta), e as somas do run: `gen_ai.usage.input_tokens`, `gen_ai.usage.output_tokens`, `gen_ai.usage.cost`, `deepbots.llm_calls`, `deepbots.tool_calls`.

Runner e auditoria:

- `RunInput` ganha `runId?: string`. Quando vier, o runner usa esse id em vez de gerar um.
- `run_start.args` ganha `message` (mascarada, máx. 8 KiB). Só no run novo. O resume não tem mensagem.
- `run_end` com `decision: "ok"` grava `reason` = resposta mascarada (máx. 32 KiB).
- Todo `run_end` (ok, error, waiting_approval) grava `args` = `{ inputTokens, outputTokens, costUsd, llmCalls, toolCalls, durationMs, model }`. Os valores são as somas desse segmento de execução. `costUsd` é `null` quando o gateway não informou custo.
- A soma por run vem do handler: uma instância por segmento, com método `totals()`.

## Contrato B: API (arquivos `src/api/server.ts`, `src/store/repos.ts`, `src/main.ts`, `package.json` da raiz)

- `GET /api/events?after=<seq>`: SSE (`text/event-stream`). Cada linha nova da auditoria vira um evento `event: audit`, `id: <seq>`, `data: <AuditEntry com seq>`. Lê a tabela a cada 500 ms. Sem `after`, começa no `seq` máximo atual (só eventos novos). Aceita `Last-Event-ID`. Envia `: ping` a cada 15 s. Fecha quando o cliente desconecta. Precisa do token como as outras rotas.
- `audit.since(db, afterSeq, limit)` em `repos.ts`: devolve entradas com `seq`, em ordem crescente. `AuditEntry` ganha `seq?: number`. `audit.list` também devolve `seq`.
- `POST /api/bots/:id/run` e `POST /api/architect/chat` aceitam `"async": true` no corpo. Com `async`, a API gera o `runId`, inicia `runner.run(..., { runId })` sem esperar, e responde `202 { runId, status: "running" }`. Erros da execução assíncrona já vão para a auditoria. A promessa tem `.catch` para não gerar rejeição não tratada. Sem `async`, o comportamento atual continua.
- `GET /api/runs?botId=&limit=`: lista as execuções da tabela `runs`, mais novas primeiro (padrão 50, máximo 500): `{ id, botId, threadId, initiator, status, startedAt, finishedAt, error }`.
- `GET /api/bots` inclui o arquiteto (`id = ARCHITECT_ID`, nome "Arquiteto") como primeiro item, para a UI tratar todos iguais. Conferir se a CLI e os testes aceitam isso. Se quebrar algo, criar `GET /api/agents` em vez de mudar `/api/bots`.
- `GET /api/config/ui`: `{ jaegerUrl }`, de `DEEPBOTS_JAEGER_URL` (padrão `http://localhost:16686`). Rota com token.
- Arquivos estáticos: a app serve `web/dist` em `/` sem token (só HTML, JS, CSS). Rota desconhecida fora de `/api` devolve `index.html`. Se `web/dist` não existir, `/` responde um texto curto: "Rode pnpm web:build".
- Scripts na raiz: `web:dev` (Vite em `web/`), `web:build`, e `dev` continua igual.

## Contrato C: interface (arquivos só em `web/`)

Vite + React + TypeScript, sem biblioteca de componentes pesada. CSS próprio com variáveis (tema claro e escuro pelo sistema). Textos da UI em português do Brasil. O Vite em dev faz proxy de `/api` para `http://127.0.0.1:8787`.

Primeiro acesso: tela pede o token de operador e guarda em `localStorage`. Erro 401 volta para essa tela.

Layout em três colunas:

1. **Barra lateral esquerda: agentes.** O arquiteto fica fixo no topo, depois os bots. Cada item tem nome, um ponto de status (verde: rodando, âmbar: esperando aprovação, cinza: parado, vermelho: último run com erro) e uma linha de atividade ao vivo ("executando `execute`", "esperando aprovação", "parado há 3 min"). O selo do topo mostra o número de aprovações pendentes.
2. **Centro: chat com o agente selecionado.**
   - Mensagens do operador à direita, respostas à esquerda, com Markdown (use uma lib pequena como `marked` com sanitização via `DOMPurify`).
   - Ao enviar: `POST` com `async: true`. Aparece o indicador "Pensando… 12s" com o cronômetro do run e a última ação ("usando `git_clone`", "3 ferramentas"). Não mostra tokens em streaming.
   - Quando chega `run_end`: a resposta aparece. Acima dela, um resumo recolhido: "Trabalhou 2m 03s · 14 ferramentas · 12,3 mil tokens · US$ 0,0041". Ao expandir, lista as ferramentas do run: nome, prévia dos argumentos, prévia do resultado, estado (ok, negada, erro). Cada linha expande para o conteúdo completo.
   - `waiting_approval` mostra um cartão de aprovação no chat, com a ferramenta, os argumentos e os botões Aprovar e Recusar (`POST /api/approvals/:id`).
   - `error` mostra a mensagem de erro em destaque discreto.
   - Link "Ver trace" abre o Jaeger buscando pela tag `deepbots.run_id=<runId>` (`<jaegerUrl>/search?service=deepbots&tags={"deepbots.run_id":"<id>"}`, com a parte das tags codificada).
   - Composer embaixo: Enter envia, Shift+Enter quebra linha. Desabilitado enquanto o agente roda, com a frase "o agente está trabalhando".
   - O histórico vem de `GET /api/audit?botId=<id>&limit=500`, montado por `runId`.
3. **Painel direito, com abas:**
   - **Atividade:** feed ao vivo de todos os agentes (SSE), uma linha por evento, com hora, agente, tipo e ferramenta. Clicar abre o agente.
   - **Aprovações:** lista das pendentes de todos os agentes, com argumentos e botões.
   - **Detalhes:** propósito do agente, grants, automações dele.

Tempo real: um cliente SSE único (`fetch` com `Authorization`, leitor de `ReadableStream`, reconexão com `Last-Event-ID`). Cada evento atualiza o estado global: status dos agentes, chat aberto, feed, aprovações.

Visual: limpo e denso, de console de operação. Sem gradientes chamativos. Uma cor de destaque, tipografia de sistema, monoespaçada para nomes de ferramentas e argumentos. Use a skill `impeccable` para as decisões de design e para a revisão final.

Testes: só a função pura que monta o histórico de chat a partir das linhas de auditoria (vitest, poucos casos).
