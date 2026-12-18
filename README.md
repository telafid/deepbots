# deepbots

Plano de controle para bots de IA com confiança zero. Cada bot nasce sem nenhuma ferramenta e só ganha o que um grant concede. O código roda num container sem rede, os segredos ficam no host e toda chamada de ferramenta vai para a auditoria.

A POC roda em macOS com OrbStack. Outros ambientes estão em "Limites conhecidos".

## Instalação

```sh
cp .env.example .env        # preencha OPENAI_API_KEY, MODEL_NAME e DEEPBOTS_API_TOKEN
make install                # dependências da API e da UI
make sandbox                # imagem deepbots-sandbox:dev
make start                  # Postgres, collector, migrações, UI e servidor
make ui                     # opcional: Jaeger em http://127.0.0.1:16686
```

O `make start` faz estes passos:

1. Gera no `.env` as senhas do Postgres e as duas URLs do banco, se faltarem (`make env`).
2. Sobe o Postgres em 127.0.0.1:5432 e o collector OpenTelemetry em 127.0.0.1:4317/4318 (`make up`).
3. Aplica as migrações (`make migrate`) e gera a UI (`make build`).
4. Roda a API em 127.0.0.1:8787 e o MCP em 127.0.0.1:8788.

`make` lista os outros comandos. `make stop` para os containers e mantém os dados. `make db-reset CONFIRM=yes` apaga o banco. Para usar o SQLite, deixe `DEEPBOTS_DATABASE_URL` vazia e rode `docker compose up -d otel-collector` e `pnpm dev`.

Sem `DEEPBOTS_API_TOKEN` o processo não sobe. Todas as variáveis estão comentadas em `.env.example`.

Ao subir, o processo marca como `error` ("interrupted by restart") as execuções que ficaram em `running`. As que esperam aprovação continuam e podem ser retomadas. A cada 5 minutos ele expira aprovações com mais de 24 h e para containers parados há mais de 30 min.

## Banco de dados

Sem configuração, o deepbots usa SQLite em `data/deepbots.db`. As migrações rodam na partida, e não há passo à parte.

Estas variáveis escolhem e configuram o banco:

- `DEEPBOTS_DATABASE_URL`: a conexão do processo. Vazia, ela escolhe o SQLite padrão. `sqlite:<caminho>` escolhe outro arquivo SQLite. `postgres://<usuário>:<senha>@<host>:5432/<banco>` escolhe o Postgres, e o usuário dela é o papel da aplicação.
- `DEEPBOTS_DATABASE_MIGRATE_URL`: a conexão do papel dono do schema, no mesmo formato. Só o comando de migração a usa.
- `DEEPBOTS_ROLE`: o que o processo faz. O padrão é `all`, que serve a API e roda os bots. A fase 1 só aceita `all`.
- `DEEPBOTS_REPLICA_ID`: o nome do processo. O padrão é `<hostname>:<pid>`.
- `DEEPBOTS_OAUTH_KEY`: 64 caracteres hexadecimais que selam os tokens OAuth dos servidores MCP no banco (`make env` gera uma). Com a chave perdida, cada servidor pede um novo login. `DEEPBOTS_PUBLIC_URL` é o endereço da API visto pelo navegador do operador; o padrão é `http://localhost:<DEEPBOTS_API_PORT>`.

Com o Postgres, rode o `deepbots db migrate` antes da primeira partida e depois de cada atualização:

```sh
set -a && . ./.env && set +a
pnpm cli db migrate
```

O comando aplica as migrações com o papel dono e dá ao papel da aplicação os direitos de que ela precisa. Ele não roda junto com outro `db migrate`. O processo confere as migrações na partida e recusa subir se faltar alguma.

O Postgres do `docker-compose.yml` já cria estes papéis no primeiro `make up`, com `docker/postgres/init.sh`. Num Postgres seu, prepare os papéis assim, com os nomes que você usar:

```sql
CREATE ROLE deepbots_owner LOGIN CREATEROLE PASSWORD '<senha do dono>';
CREATE ROLE deepbots_app LOGIN PASSWORD '<senha da aplicação>';
GRANT deepbots_app TO deepbots_owner WITH ADMIN OPTION, INHERIT FALSE, SET FALSE;
GRANT pg_read_all_stats TO deepbots_app;
```

- O papel dono precisa de `CREATEROLE` e de ADMIN sobre o papel da aplicação. A migração define os timeouts do papel da aplicação.
- O papel da aplicação não pode ser dono da tabela `audit`. Ele também não pode ter `UPDATE`, `DELETE` nem `TRUNCATE` nela. Se tiver, o processo recusa subir.
- Conceda `pg_read_all_stats` ao papel da aplicação. Com ele, `/api/events/lag` mede o atraso do feed de eventos. Sem ele, o console mostra o atraso como desconhecido.
- Use um cluster do Postgres só para o deepbots. Uma transação de escrita aberta em qualquer banco do cluster segura o feed de eventos ao vivo.
- A fase 1 roda uma réplica só. Um segundo processo no mesmo banco recusa subir. Um processo que perde a trava sai com código 1.

## CLI

```sh
pnpm cli architect "crie um bot que roda os testes do repo X"
pnpm cli bots
pnpm cli bot <id>
pnpm cli run <id> "rode os testes" [--isolated]
pnpm cli approvals
pnpm cli approve <id>       # ou: reject <id>
pnpm cli audit [--bot <id>] [--limit <n>]
pnpm cli automations
pnpm cli deny <capacidade>
pnpm cli secret-scope GITHUB_TOKEN "host.git:github.com/acme/*"
```

A CLI lê `DEEPBOTS_URL` (padrão `http://localhost:<DEEPBOTS_API_PORT>`) e `DEEPBOTS_API_TOKEN`. Listas saem em JSON. Um erro HTTP imprime a mensagem e sai com código 1. A CLI espera a resposta sem limite de tempo, porque uma execução pode levar vários minutos.

`DEEPBOTS_MAX_STEPS` (padrão 50) é o limite de passos de uma execução. Se a execução para com "Recursion limit reached", aumente o valor no `.env` e reinicie o servidor.

## API

Toda rota `/api/*` exige `Authorization: Bearer <DEEPBOTS_API_TOKEN>`. Erros voltam como `{ "error": "..." }`, com segredos mascarados.

| Rota | O que faz |
|---|---|
| `POST /api/architect/chat { message, threadId? }` | conversa com o arquiteto |
| `GET /api/bots` | lista os bots |
| `GET /api/bots/:id` | bot e grants |
| `POST /api/bots/:id/run { message, session? }` | executa o bot (`session`: `main` ou `isolated`) |
| `GET /api/approvals` | aprovações pendentes |
| `POST /api/approvals/:id { decision }` | `approve` ou `reject`. 404 se não existe, 409 se já foi decidida ou expirou |
| `GET /api/audit?botId=&limit=` | `{ entries, head }`: a auditoria, mais recente primeiro, e o cursor para seguir o SSE a partir dela. `limit` vai de 1 a 500 (padrão 100) |
| `GET /api/automations` | automações |
| `POST /api/policy/deny { capability }` | nega a capacidade para todos os bots |
| `POST /api/secrets/:name/scopes { scope }` | libera o segredo para `host.git:<padrão>` ou `mcp:<serverId>` |
| `POST /api/policy/simulate { botId, tool?, capability?, add?, remove?, toolsAllow? }` | simula a política do bot sem gravar nada |
| `GET /api/bots/:id/memory` | memória de longo prazo do bot, com segredos mascarados |
| `GET /api/skills?status=&botId=` | skills propostas pelos bots (`status`: `pending`, `active` ou `rejected`) |
| `POST /api/skills/:id { decision }` | `approve` ativa a skill, `reject` recusa. 404 se não existe, 409 se já foi decidida |
| `POST /hooks/:automationId` | gatilho de evento assinado (fora de `/api`, sem token do operador). Responde `202 { runId }` |

Os servidores MCP hospedados ficam em `http://127.0.0.1:<DEEPBOTS_MCP_PORT>/mcp/<serverId>`, num servidor separado que só escuta em 127.0.0.1. Cada bot entra com o próprio token MCP.

## Console web

A API serve o console em `/` (arquivos de `web/dist`, sem token; as rotas `/api/*` seguem com token). Na primeira vez, rode `pnpm --dir web install` e depois `pnpm web:build`. Abra http://127.0.0.1:8787 e entre com o `DEEPBOTS_API_TOKEN`. Para desenvolver, use `pnpm web:dev` (Vite com proxy para a API) durante o desenvolvimento. O console lista o arquiteto e os bots com status ao vivo, mostra "Pensando…" durante a execução, a resposta com o resumo (duração, ferramentas, tokens, custo) e o link para o trace no Jaeger, e um painel com a atividade de todos os agentes e as aprovações pendentes.

Rotas novas: `GET /api/events` (SSE da auditoria, `?after=<cursor>` ou `Last-Event-ID`; o cursor é o `id` do evento, e um cursor inválido recebe 400), `GET /api/events/lag` (`{ lagMs }`, há quanto tempo uma transação aberta segura o feed; 0 com SQLite), `GET /api/runs`, `GET /api/agents` (arquiteto + bots), `GET /api/config/ui` (`DEEPBOTS_JAEGER_URL`, padrão `http://localhost:16686`) e `"async": true` nos POSTs de run e de chat do arquiteto (responde `202 { runId, status }`).

## Capacidades

Um grant vazio não concede nada. A política efetiva é o grant do bot, menos a negação global, estreitado pelo `toolsAllow` da automação. A negação vence.

| Capacidade | O que liga |
|---|---|
| `fs.read` | `ls`, `read_file`, `glob`, `grep` |
| `fs.write` | `write_file`, `edit_file` (só vale junto com `fs.read`) |
| `shell` | `execute` no sandbox |
| `todo` | `write_todos` |
| `subagents` | `task`, só com subagentes declarados, cujos grants cabem no grant do pai |
| `host.git:<padrão>` | `git_clone` e `git_pull` para URLs que casam com o padrão (`*` casa qualquer trecho, por exemplo `github.com/acme/*`) |
| `mcp:<serverId>/<tool>` | uma tool de um servidor MCP. `mcp:<serverId>/*` libera todas as tools que o servidor tem |
| `approval:<tool>` | a tool espera aprovação humana antes de rodar |
| `memory` | `memory_read` e `memory_append`: notas que o bot guarda entre execuções e threads |
| `skills` | `list_skills`, `load_skill`, `propose_skill`. Só texto: uma skill não concede nada |
| `browser:<padrão de host>` | `browser_open`, `browser_snapshot`, `browser_click`, `browser_type` num Chromium do host (spike). Padrão `*`, `*.exemplo.com` ou `www.exemplo.com` |

## Memória

Um bot com `memory` guarda notas em `data/bots/<id>/memory.md`, fora da pasta de trabalho que o sandbox monta. Só as tools `memory_read` e `memory_append` tocam esse arquivo, e as duas passam pela política e pela auditoria (`kind: memory_append`). Cada nota vira uma linha datada, com no máximo 2 KiB, e a memória toda tem no máximo 32 KiB. Cheia, a tool recusa a nota e não corta nada. Segredos são mascarados antes de gravar. No início de cada execução, a memória entra no fim do prompt de sistema, num bloco `<bot_memory>` marcado como dado, não como instrução. Para controlar cada escrita, conceda também `approval:memory_append`. Para limpar a memória, apague o arquivo.

**NO_REPLY.** Quando a resposta final de uma automação, sem espaços nas pontas, é exatamente `NO_REPLY`, o scheduler não chama o webhook, registra a execução como `ok` e grava na auditoria `automation_delivery` com `decision: "suppressed"`.

## Simulador de política

`pnpm cli simulate <id> <tool|capacidade> [--add <cap>] [--remove <cap>]` mostra o que o grant do bot libera e, para a tool ou capacidade pedida, `allowed` ou `denied` com a regra que decidiu: `not_granted`, `global_deny:<capacidade>`, `fs.write_requires_fs.read`, `narrowed_by_toolsAllow` ou `approval_required` (liberada, mas espera aprovação). Dentro de um subagente, a auditoria usa `not_granted_to_subagent` quando o pai tem a tool, mas não a passou ao subagente. A resposta da rota traz `runnable` e `problems`: se a mudança simulada deixa um subagente declarado fora do grant, o bot não roda e a decisão vira `subagents_not_covered`. `task` só aparece quando o bot declara subagentes (senão, `no_subagents_declared`). `--add` e `--remove` simulam uma mudança no grant sem gravá-la. A linha `tool_denied` da auditoria traz a mesma regra no `reason`.

## Skills

Um bot com a capacidade `skills` pode propor um procedimento reutilizável depois de uma tarefa (`propose_skill`: nome, descrição e corpo em markdown). A skill nasce `pending`. Só o operador ativa: `pnpm cli skills --pending` lista, `pnpm cli skill-approve <id>` ativa e `pnpm cli skill-reject <id>` recusa. Nem o bot nem o arquiteto aprovam. O bot vê as skills ativas com `list_skills` e lê uma com `load_skill`, que devolve o corpo como dado de referência. Uma skill é só texto: carregar uma skill não muda grants, negações nem aprovações. Leia o corpo antes de aprovar, porque ele volta ao contexto do bot. Limites: nome `[a-z0-9-]{1,48}`, corpo de até 16 KiB, 20 pendentes por bot. Segredos conhecidos são mascarados antes de gravar.

## Gatilhos por evento

Uma automação com `schedule: { kind: "event", source: "webhook", secretRef: "secret:NOME" }` não roda por horário. Ela roda quando um sistema externo chama `POST /hooks/<automationId>`, uma rota fora de `/api` que não aceita o token do operador. Ela fica inerte até o operador liberar o segredo com `deepbots secret-scope NOME hook:<automationId>`.

O remetente manda dois cabeçalhos: `X-Deepbots-Timestamp` (segundos unix, até 5 minutos de diferença) e `X-Deepbots-Signature: sha256=<hex>`, o HMAC-SHA256 de `<id da automação>.<timestamp>.<corpo>` com o valor do segredo. Exemplo: `sig=$(printf '%s.%s.%s' "$id" "$ts" "$body" | openssl dgst -sha256 -hmac "$SEGREDO" -r | cut -d' ' -f1)`. O corpo vai até 64 KiB. Qualquer recusa responde `401 requisição recusada` e grava `event_rejected` na auditoria, sem o corpo. Há limite de `DEEPBOTS_HOOK_RATE_PER_MIN` requisições por minuto por automação (padrão 30), e uma assinatura aceita não vale de novo. O corpo chega ao bot depois da mensagem da automação, mascarado, cortado em 32 KiB e marcado como dado não confiável. A automação por evento exige um `toolsAllow` não vazio e roda sempre em sessão isolada, porque parte do prompt vem de fora. Para expor a rota, ponha um proxy reverso que repassa só `/hooks/*`.


## Navegador (spike)

`browser:<padrão de host>` dá ao bot um Chromium que roda no host, sem disco e sem login. Toda requisição da página, inclusive cada salto de redirect, passa pelo host: só https, só hosts do padrão, nada de IP literal, localhost ou endereço privado, e a negação global vence. Download, upload, campo de senha e referências `secret:` são recusados. O `playwright-core` é dependência opcional e o Chromium fica por conta do operador (`pnpm exec playwright-core install chromium-headless-shell`, cerca de 200 MB, ou `DEEPBOTS_BROWSER_PATH`). Sem ele, as tools respondem com erro e o resto funciona. Riscos e o que falta: `docs/superpowers/specs/2026-12-16-browser-spike-design.md`.

## Demo

O roteiro da demo está em [`docs/demo.md`](docs/demo.md).

## Limites conhecidos

- **Alvo da POC.** macOS com OrbStack. No Linux, `data/otel` precisa ser gravável pelo uid 10001 (usuário do collector). A pasta de trabalho do bot é montada para o uid 1000 do container; no Linux o dono dessa pasta é um ajuste de deploy.
- **Corrida no `git_pull`.** O pull roda no host enquanto o container do bot continua de pé e pode mexer na mesma pasta durante o comando.
- **Servidor MCP global é catálogo.** `scope: "global"` só deixa o servidor visível. O bot ainda precisa de um grant `mcp:<serverId>/...`.
- **`mcp:<externo>/*` não concede nada.** O curinga expande só tools de servidores hospedados. Para um servidor externo, conceda cada tool pelo nome.
- **Um processo só.** A fila por thread vale dentro do processo. Com o Postgres, um segundo processo no mesmo banco recusa subir. Com o SQLite, dois processos no mesmo arquivo não se coordenam.
