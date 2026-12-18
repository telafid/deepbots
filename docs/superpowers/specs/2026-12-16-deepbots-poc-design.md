---
created: 2026-12-16
status: draft
---

# deepbots: POC de bots zero trust sobre deepagents (TypeScript)

## Intenção

Uma plataforma enxuta onde um agente arquiteto cria e equipa bots. Cada bot é um agente LangChain (deepagents JS) com sandbox próprio. O bot começa sem nenhuma capacidade. O arquiteto concede tools padrão e servidores MCP, para um bot ou para todos. Bots podem ter automações. Cada ação de cada bot fica registrada para auditoria e sai como telemetria OpenTelemetry.

Referências estudadas (relatórios no scratchpad da sessão de 2026-12-16): OpenHands (sandbox e executor), deepagentsjs (middleware e backends), OpenClaw, CopilotKit/OpenBot e stablyai/orca (automações e política de tools).

A POC é feita com cuidado, mas é uma POC. Ela deve provar a tese e deixar costuras para evoluir, não ser produção.

## Objetivos

1. Um bot criado pelo arquiteto não consegue chamar nenhuma tool que não recebeu. A checagem acontece em duas camadas.
2. Cada bot tem um container próprio e uma pasta própria no host. Um bot não lê a pasta de outro.
3. Nenhum segredo entra num container.
4. O arquiteto cria bots, concede e revoga tools, registra servidores MCP (globais ou por bot) e cria automações, tudo por tools dele.
5. Servidores MCP genéricos: a plataforma hospeda servidores MCP que nascem vazios e recebem tools em tempo de execução.
6. Automações `at`, `every` e `cron` rodam sem duplicar disparo depois de um restart.
7. Toda chamada de tool, inclusive as recusadas, gera uma linha de auditoria antes da execução e um span OpenTelemetry com `bot.id`.
8. A telemetria vai para um collector local (Docker Compose) ou para um collector externo, trocando só `OTEL_EXPORTER_OTLP_ENDPOINT`.

## Não objetivos

- Interface web. A POC tem API HTTP e CLI.
- Canais de mensagem (Slack, Teams, WhatsApp). A entrega das automações é por webhook ou fica gravada no histórico do bot.
- Rede dentro do sandbox. Todo acesso externo passa pelo host.
- Gatilhos por evento (webhook de entrada, GitHub). O tipo `event` existe no modelo de dados, mas não é implementado. Atualização: o webhook de entrada assinado foi implementado depois; veja `2026-12-16-event-triggers-design.md`.
- Multiusuário e autenticação de pessoas. Existe um único operador, identificado por um token de API.
- Vários nós, gVisor, microVM, cofre de segredos. As costuras ficam prontas, as implementações não.
- Os defaults do `createDeepAgent`, as harness profiles, `skills`, `memory` e subagentes assíncronos do deepagents. A memória e as skills próprias da plataforma estão em `2026-12-16-bot-memory-design.md` e `2026-12-16-bot-skills-design.md`.

## Antiobjetivos (falha mesmo que funcione)

- Um bot recebe uma capacidade por padrão, por esquecimento ou por um default do deepagents.
- Uma chave de API, token do GitHub ou credencial de MCP aparece dentro de um container, numa pasta de bot, em `.git/config`, num log ou num span.
- A auditoria perde uma chamada de tool porque o exportador OpenTelemetry falhou.
- O arquiteto concede capacidade sem deixar rastro de quem pediu e quando.

## Restrições

- TypeScript, Node 24, pnpm. Node roda `.ts` direto, mas o projeto usa `tsx` e `tsc --noEmit` para checar tipos.
- Modelo pela interface OpenAI: `ChatOpenAI` com `configuration.baseURL = https://ollama.com/v1`. A chave fica em `OPENAI_API_KEY` no `.env`. O nome do modelo vem de `MODEL_NAME`. O repositório leva só `.env.example`.
- Engine local: OrbStack. O dockerode precisa de `DOCKER_HOST` ou de um resolvedor de socket. Sem gVisor no Mac.
- `deepagents` 1.17.3, `langchain` ^1.6, `@langchain/langgraph` ^1.6, `@langchain/mcp-adapters` 2.0.3, MCP SDK v2 (`@modelcontextprotocol/server` e `/client` 2.5, `/node` 2.1), `dockerode` 5, `better-sqlite3` ^12, `croner` 11, `@opentelemetry/sdk-node` 0.302, collector `otel/opentelemetry-collector-contrib:0.167.0`, Jaeger `jaegertracing/jaeger:2.23.0`.
- Testes não chamam o gateway. Eles usam modelo falso com chamadas de tool roteirizadas. Um teste ponta a ponta com o gateway é opcional e só roda com `OPENAI_API_KEY` presente.

## Abordagens consideradas

**Onde roda o loop do agente.**
- A. Loop no host, sandbox só executa (escolhida). As chaves e as credenciais de MCP ficam no host, e o host confere cada chamada. Custo: uma ida e volta por comando de shell ou arquivo.
- B. Loop dentro do sandbox, como o OpenHands atual. Isola o processo do agente, mas põe as chaves dentro do container.
- C. Sandbox gerenciado (E2B, Daytona, Modal). Menos operação, mas os dados saem da infra e a pasta montada pelo host deixa de existir.

**Como montar um bot zero trust.**
- A. `createAgent` do `langchain` mais o middleware do deepagents que cada permissão pede (escolhida). Nada existe sem permissão.
- B. `createDeepAgent` com stubs pelo nome do middleware para desligar defaults. Depende de nomes internos, um deles com caixa inconsistente (`subAgentMiddleware`).

**Costuras do host (mapa de padrões aprovado em 2026-12-16).**

| # | Costura | Escolha |
|---|---|---|
| 1 | Provedor de sandbox | B: interface `SandboxProvider` (`create`, `get`, `destroy`) com só a implementação Docker |
| 2 | Política nas chamadas de tool | B: middleware do `createAgent` (`wrapModelCall` filtra a lista, `wrapToolCall` recusa) |
| 3 | Ações do host | A: Command em forma de dados, união `HostAction` mais mapa de handlers num `HostExecutor` |
| 4 | Segredos | B: configuração guarda só referências `secret:<nome>`, `resolveSecret(ref)` lê do `.env` |
| 5 | Saída de rede | C: `network: "none"` fixo, campo reservado na especificação |
| 6 | Plano de controle e executores | B: fachada `BotRunner.run(botId, input)`, cada execução vira linha em `runs` |
| 7 | Auditoria e telemetria | B: o middleware grava auditoria síncrona e abre o span direto |

## Arquitetura

Um processo Node (o plano de controle) e containers de sandbox, um por bot.

```
operador ── CLI / HTTP ──► API (Hono)
                              │
              ┌───────────────┼────────────────┐
              ▼               ▼                ▼
         Arquiteto       Scheduler         /mcp/<id>  (servidores MCP genéricos)
              │               │
              └──────► BotRunner.run(botId, input)
                              │
                     BotFactory (grant → createAgent + middleware)
                              │
           ┌──────────────────┼─────────────────────┐
           ▼                  ▼                     ▼
   PolicyMiddleware     DockerSandbox         MCPAdapter (por bot)
   (allowlist, HITL,    (BaseSandbox,          tools filtradas
    auditoria, span)     container do bot)     pelo grant
           │                  │
      SQLite (audit,     data/bots/<id>/workspace  ◄── HostExecutor (git_clone, git_pull)
      runs, grants...)        montado em /workspace
```

### Módulos

- `config/`: leitura do `.env`, `resolveSecret(ref)`. Nenhum outro módulo lê `process.env` para segredos.
- `store/`: SQLite com `better-sqlite3`. Tabelas: `bots`, `grants`, `mcp_servers`, `mcp_tools`, `automations`, `automation_runs`, `runs`, `audit`, `approvals`. A tabela `audit` é append-only: triggers bloqueiam `UPDATE` e `DELETE`. O checkpointer do LangGraph usa o mesmo arquivo ou um irmão.
- `sandbox/`: `SandboxProvider` e `DockerSandboxProvider`. `DockerSandbox extends BaseSandbox` implementa `execute`, `uploadFiles` e `downloadFiles`.
- `workspace/`: cria `data/bots/<botId>/workspace` com modo 700. `resolveInBotRoot(botId, path)` usa `realpath` e recusa caminho fora da raiz.
- `host/`: `HostAction` (`git_clone`, `git_pull`), `HostExecutor` com mapa de handlers. Cada ação recebe `botId` e só toca a raiz daquele bot.
- `policy/`: tipo `Grant`, cálculo da política efetiva, middleware de allowlist, auditoria e span.
- `bots/`: `BotFactory` (grant para agente) e `BotRunner` (fachada).
- `mcp/`: servidores MCP genéricos hospedados e conexão com servidores MCP externos.
- `architect/`: o agente arquiteto e as tools de controle dele.
- `scheduler/`: automações.
- `telemetry/`: setup do SDK OpenTelemetry e o processador que carimba `bot.id`.
- `api/` e `cli/`: pontos de entrada.

### Sandbox

Imagem própria `deepbots-sandbox` (Debian slim ou Alpine, com `bash`, `coreutils`, `grep`, `findutils`, `gawk`, `git`, `python3`, `nodejs`), com usuário sem privilégio e `/workspace` criado para esse usuário. O deepagents precisa de awk, grep, find e stat POSIX.

Flags do container: `--network none`, `--read-only`, tmpfs em `/tmp`, `--cap-drop ALL`, `--security-opt no-new-privileges`, `--pids-limit 256`, limite de memória e CPU configurável por bot, usuário sem privilégio, label `deepbots.bot=<id>`. Só a pasta do bot é montada, em `/workspace`, com leitura e escrita. Nenhum socket, nenhuma outra pasta.

`execute` envolve o comando com `timeout` dentro do container, usa `Tty: false` e faz demux de stdout e stderr. O container é criado na primeira execução do bot e fica parado depois de 30 minutos sem uso. Ele é destruído quando o bot é apagado.

Achado da pesquisa: com raiz read-only, a API de cópia do Docker só funciona em volume. Como a pasta é um bind mount do host, `uploadFiles` e `downloadFiles` escrevem direto na pasta do host, sempre por `resolveInBotRoot`.

### Ações do host

`git_clone { url, dir? }` e `git_pull { dir }`. O host roda o `git` com a credencial passada só durante o comando (`-c credential.helper=` com helper que lê `resolveSecret`), então o token não fica no `.git/config`. A URL passa por uma lista de hosts permitidos por grant (por exemplo `github.com/acme/*`). Depois do clone, o host remove links simbólicos que apontam para fora da raiz.

### Permissões (grants)

Um grant é uma lista de capacidades. Uma política vazia não concede nada.

| Capacidade | O que liga |
|---|---|
| `fs.read` | `ls`, `read_file`, `glob`, `grep` |
| `fs.write` | `write_file`, `edit_file` (exige `fs.read`) |
| `shell` | `execute` no sandbox |
| `todo` | `write_todos` |
| `subagents` | tool `task`, só com subagentes declarados e com grants próprios que são subconjunto do pai. Sem subagente de propósito geral |
| `host.git` | `git_clone`, `git_pull`, com lista de URLs permitidas |
| `mcp:<serverId>/<tool>` | uma tool de um servidor MCP. Aceita `mcp:<serverId>/*` |
| `approval:<tool>` | a tool exige aprovação humana antes de rodar |

A política efetiva é a interseção de: política global, grant do bot e, numa automação, o `toolsAllow` da automação. Deny vence. A automação só estreita, nunca amplia.

A checagem tem duas camadas. O `BotFactory` só registra as tools e o middleware que o grant concede. O `PolicyMiddleware`, último da pilha, filtra `request.tools` em `wrapModelCall` e recusa em `wrapToolCall` qualquer nome fora da política efetiva. A recusa volta para o modelo como erro de tool, e a execução continua.

`createAgent` não define `recursionLimit` como o deepagents. Cada bot recebe um limite de passos (padrão 50).

### Agente arquiteto

O arquiteto também é um agente `createAgent`, mas com tools de controle:

- `list_capabilities`: catálogo de capacidades e servidores MCP.
- `create_bot { name, purpose, systemPrompt, model? }`: cria o bot sem nenhum grant.
- `grant { botId, capabilities[] }` e `revoke { botId, capabilities[] }`.
- `create_mcp_server { name, scope: "global" | botId }` e `add_mcp_tool { serverId, tool }` (servidor genérico).
- `connect_mcp_server { name, url, authSecretRef?, scope }` (servidor MCP externo).
- `create_automation { botId, schedule, message, toolsAllow? }`, `pause_automation`, `delete_automation`.
- `run_bot { botId, message }`: teste rápido.

O arquiteto não tem shell, filesystem nem rede. As tools que concedem capacidade (`grant`, `connect_mcp_server`, `create_automation`) passam por aprovação humana por padrão (`ARCHITECT_REQUIRE_APPROVAL=true`). O operador aprova ou recusa pela CLI ou pela API. Toda ação do arquiteto vai para a auditoria com `actor = architect` e o id da conversa.

### Servidores MCP genéricos

A plataforma hospeda servidores MCP (MCP SDK v2, Streamable HTTP) em `/mcp/<serverId>`. Um servidor nasce sem tools. O SDK v2 monta uma instância por requisição, então tools novas aparecem na conexão seguinte sem restart.

Tipos de tool na POC:

- `http`: requisição HTTP declarativa. Campos: método, template de URL, headers com referências `secret:`, schema de entrada em JSON Schema, lista de hosts permitidos. Roda no host.
- `script`: código JavaScript curto que roda num container efêmero sem rede, com a entrada em stdin e a saída em stdout. Roda isolado do host.

**Escopo global quer dizer catálogo, não concessão** (decisão do operador em 2026-12-16). Um servidor com `scope: "global"` fica visível no catálogo para todos os bots, mas cada bot ainda precisa de um grant `mcp:<serverId>/...` para ver as tools. Um servidor com escopo de bot só pode ser concedido àquele bot.

Servidores MCP externos (por URL) também podem ser conectados, com credencial por referência. Todas as conexões MCP saem do host. Nenhum servidor MCP stdio roda na POC.

Cada bot tem o próprio `MCPAdapter`, montado só com os servidores que o grant cita. A lista de tools é filtrada pelo grant. Os nomes chegam como `<server>_<tool>`, e a política usa a forma canônica `mcp:<serverId>/<tool>`.

### Automações

Modelo de dados copiado do OpenClaw e do OpenBot, sem o que a POC não usa:

```ts
type Automation = {
  id: string; botId: string; enabled: boolean; owner: string;
  schedule:
    | { kind: "at"; at: string }
    | { kind: "every"; everyMs: number }
    | { kind: "cron"; expr: string; tz: string }
    | { kind: "event"; source: string };           // ver 2026-12-16-event-triggers-design.md
  message: string;
  toolsAllow?: string[];                           // só estreita o grant
  session: "isolated" | "main";
  delivery: { mode: "none" | "webhook"; url?: string };
  limits: { maxSteps: number; timeoutSeconds: number };
  state: { nextRunAt: number; lastRunAt?: number; consecutiveFailures: number; lastStatus?: "ok" | "error" | "skipped" };
};
```

Regras do scheduler:

1. `croner` só calcula a próxima execução. Um `setTimeout` de até 60 segundos relê o SQLite, que é a fonte da verdade.
2. Cada disparo é reivindicado pela chave única `automationId:minutoAgendado`. Um slot dispara no máximo uma vez.
3. Depois de um restart, só o último slot perdido roda, e só se estiver dentro de uma janela de tolerância (padrão 10 minutos).
4. No máximo 4 execuções simultâneas e uma por automação.
5. Intervalo mínimo de 1 minuto na POC (o OpenBot usa 15 minutos em produção).
6. Depois de 5 falhas seguidas, a automação desliga sozinha.
7. A execução roda com a identidade do dono e marca `initiator = scheduled` na auditoria.

### Auditoria e telemetria

Auditoria: uma linha por evento em `audit`, gravada de forma síncrona antes de executar a tool. Campos: `ts`, `botId`, `runId`, `actor` (`bot`, `architect`, `operator`, `scheduler`), `initiator`, `kind` (`tool_call`, `tool_denied`, `tool_result`, `grant`, `revoke`, `approval`, `host_action`, `run_start`, `run_end`), `tool`, `args` (com segredos mascarados), `decision`, `reason`. Se a gravação falhar, a tool não roda.

Telemetria: `@opentelemetry/sdk-node` com exportador OTLP/HTTP. Um único `service.name = deepbots` e o atributo `bot.id` em todo span, por um `SpanProcessor` que lê o contexto. Spans seguem as convenções GenAI: `invoke_agent` por execução, `chat` por chamada de modelo (com uso de tokens), `execute_tool` por tool. Os spans saem de um callback handler próprio e do middleware de política. As integrações prontas (OpenLLMetry, OpenInference) puxam versões antigas do OpenTelemetry e ficam de fora.

`docker-compose.yml` sobe o collector (OTLP em 4317/4318, exporta para arquivo e debug) e, no profile `ui`, o Jaeger. Para usar um collector externo, defina `OTEL_EXPORTER_OTLP_ENDPOINT` e não suba o compose.

### API e CLI

API HTTP (Hono) com token de operador no header. Rotas principais:

- `POST /architect/chat`: conversa com o arquiteto.
- `GET /bots`, `GET /bots/:id`, `POST /bots/:id/run`.
- `GET /approvals`, `POST /approvals/:id` (aprovar ou recusar).
- `GET /audit?botId=`.
- `GET /automations`.
- `/mcp/:serverId`: servidores MCP genéricos.

CLI (`deepbots`) chama a API: `architect`, `bots`, `run`, `approvals`, `audit`, `automations`.

## Critérios de aceite

1. Teste com modelo falso: um bot com grant só de `fs.read` tenta `execute`, `write_file`, `task` e `write_todos`. As quatro chamadas são recusadas, aparecem na auditoria como `tool_denied`, e a execução termina normalmente.
2. Teste de isolamento: o bot A cria um link para `../<botB>/workspace` dentro da pasta dele. Uma leitura pelo host recusa o caminho. Dentro do container de A, a pasta de B não existe.
3. Teste de segredo: depois de um `git_clone` com token, nem `.git/config`, nem `env` dentro do container, nem a auditoria, nem os spans contêm o token.
4. Teste de MCP: uma tool adicionada a um servidor genérico aparece para o bot com grant e não aparece para o bot sem grant.
5. Teste de scheduler: com o processo morto entre dois slots, o último slot perdido roda uma vez e nenhum slot roda duas vezes.
6. Teste de arquiteto: com `ARCHITECT_REQUIRE_APPROVAL=true`, um `grant` fica pendente até a aprovação, e a auditoria registra pedido e aprovação.
7. Com o compose no ar, uma execução de bot aparece no Jaeger com spans `invoke_agent`, `chat` e `execute_tool`, todos com `bot.id`.
8. Demo manual com o gateway: o arquiteto cria um bot que clona um repositório, roda os testes no sandbox e resume o resultado, com uma automação diária.

## Decidido pelo autor do design (pode ser corrigido)

- Nome e local do repositório: `~/Projects/Personal/deepbots`.
- Interface: API HTTP com Hono mais CLI. Sem UI web.
- Aprovação humana ligada por padrão para as tools do arquiteto que concedem capacidade.
- Tipos de tool dos servidores MCP genéricos: `http` e `script`.
- Container parado depois de 30 minutos sem uso.
- Limites padrão: 50 passos por execução, 4 execuções simultâneas, 5 falhas para desligar uma automação.
- **Aprovação suspende a execução.** Toda aprovação (do arquiteto ou `approval:<tool>` de bot) usa o interrupt do LangGraph (`humanInTheLoopMiddleware`) com o checkpointer SQLite. A execução fica `waiting_approval`, a aprovação retoma a execução com `Command({ resume })`. Numa automação, a execução também espera. Sem resposta em 24 horas, a aprovação expira, a execução termina como `expired` e conta como falha.
- **Política global é só de negação.** O operador mantém uma lista `deny` global (tabela `global_policy`, editada pela CLI, nunca pelo arquiteto). A política efetiva é `grant do bot ∩ toolsAllow da automação − deny global`.
- **Segredos têm escopo.** O operador registra cada segredo com a lista de servidores MCP e de padrões `host.git` que podem usá-lo (tabela `secret_scopes`). Uma tool `http` só referencia segredo do escopo do servidor dela. `create_mcp_server`, `add_mcp_tool` e `connect_mcp_server` também exigem aprovação.
- **`host.git` carrega o padrão de URL.** A capacidade é `host.git:<padrão>`, por exemplo `host.git:github.com/acme/*`. O token vem do segredo cujo escopo cobre esse padrão.
- **`/mcp/<serverId>` é só interno.** O servidor escuta em loopback. Cada bot recebe um token próprio para o MCP interno, e o servidor confere de novo o grant pelo token.
- **Sessões.** `main` é a conversa persistente do bot (thread `bot:<id>:main`), a mesma de `POST /bots/:id/run` sem `threadId`. `isolated` cria uma thread nova por execução. Uma thread aceita uma execução por vez; a segunda espera na fila.
- **Subagentes.** O bot guarda uma lista de subagentes (nome, descrição, prompt, capacidades). O arquiteto usa `set_subagents { botId, subagents[] }`, que exige aprovação. As capacidades de cada subagente precisam estar dentro do grant do pai, e a checagem acontece na gravação e na montagem.
- **Demo do critério 8.** O repositório da demo roda os testes sem instalar dependência (por exemplo Python com `unittest` da biblioteca padrão). Instalar dependência pelo host fica fora da POC.

## Fica para quem constrói

- Estrutura exata de pastas e nomes de arquivo dentro dos módulos acima.
- Formato do `systemPrompt` do arquiteto e do catálogo que ele lê.
- Escolha entre Alpine e Debian slim para a imagem do sandbox.
- Detalhes do mascaramento de segredos na auditoria (desde que o critério 3 passe).
- Biblioteca da CLI.

## Evolução prevista (fora da POC)

- EC2 com Docker Compose: funciona quase sem mudança, e Linux libera o gVisor (`runsc`) como runtime.
- ECS Fargate: novo `SandboxProvider` (task por bot com executor HTTP e token por sessão), EFS access point por bot no lugar da pasta, Secrets Manager no `resolveSecret`.
- Saída de rede controlada: proxy com lista de domínios por bot, ativando o campo `network`.
- Fila no lugar da chamada em processo do `BotRunner`, Postgres no lugar do SQLite.
