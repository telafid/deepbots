# Backends de armazenamento e várias réplicas

## Intenção

Hoje o deepbots roda num processo só, com o SQLite síncrono (`better-sqlite3`) e o disco local. Queremos três coisas juntas:

1. Rodar mais de uma réplica.
2. Usar um banco gerenciado (Postgres, por exemplo RDS).
3. Poder trocar o banco por outra implementação, como hoje se troca o sandbox pelo `SandboxProvider`.

O banco é só uma parte do estado que prende o deepbots a um processo. As partes são estas:

- as linhas SQL (`src/store/repos.ts`);
- os checkpoints do LangGraph (`<dataDir>/checkpoints.sqlite`, `bots/factory.ts:66`);
- a coordenação em memória: travas por thread (`runner.ts:88`), o conjunto `busy` e o limite `maxConcurrent` do scheduler (`scheduler.ts:62-66`), o limite de taxa e o replay dos hooks (`inbound.ts:79-81`);
- os arquivos locais: workspaces e `memory.md`, mais o Docker de cada host.

Há um quinto ponto, que não aparece numa lista de estado. Muitas sequências de "ler, checar, escrever" são atômicas hoje só porque o `better-sqlite3` é síncrono. Nenhum outro código roda entre a leitura e a escrita. Uma porta assíncrona remove essa proteção já na fase 1, mesmo com o SQLite e um processo só. O passo 0 da fase 1 trata isso.

Nada está em produção. Por isso este spec não tem migração de dados.

## Termos

- **Réplica:** um processo deepbots. Cada réplica tem um papel (`all`, `api` ou `worker`) e um id (`replicaId`).
- **Worker:** uma réplica com o papel `worker`. Ela roda os bots.
- **Claim:** a escrita atômica que dá a uma réplica o direito exclusivo de fazer um trabalho: um horário de automação, um job da fila, ou um bot.
- **Lease:** um claim com prazo. A réplica renova o prazo com um heartbeat. Se o prazo vence, outra réplica pode pegar o trabalho.
- **Dono do bot:** o worker que tem o lease do bot em `bot_assignments`.
- **Settle:** o fechamento de uma execução de automação: a linha de `automation_runs`, o contador de falhas e o webhook de saída (`scheduler.ts:274`).
- **Replay:** a mesma requisição assinada de hook que chega de novo. O hook recusa a segunda.
- **Operação atômica:** um método da porta `Store` que faz várias escritas num commit só, com a linha de auditoria nesse mesmo commit.

## Objetivos

- Uma porta assíncrona `Store`, com um adaptador SQLite e um adaptador Postgres escritos à mão.
- Uma fábrica de backend que entrega peças do mesmo banco: store, checkpointer e coordenação.
- Várias réplicas da API, sem estado local.
- Workers que rodam os bots a partir de uma fila no banco, com afinidade por bot.
- As regras de segurança do `AGENTS.md` continuam iguais nos dois bancos. A tabela "Regras de segurança por banco" diz qual teste prova cada uma.

## Não objetivos

- Migrar dados do SQLite para o Postgres.
- Um adaptador para banco que não é SQL. A porta permite isso, mas esta rodada não escreve um.
- Redis. A coordenação fica no próprio banco.
- `LISTEN/NOTIFY`. O SSE e a espera de runs continuam com polling.
- O `SandboxProvider` de Kubernetes ou Fargate.
- Volume compartilhado (EFS). Com a afinidade por bot, cada workspace fica no disco do dono.

## Antiobjetivos (falha mesmo que funcione)

- Uma regra de segurança fica mais fraca em algum banco. Exemplos:
  - uma ação roda sem a linha de auditoria antes dela;
  - o `audit` aceita `UPDATE`, `DELETE` ou `TRUNCATE`;
  - um replay de hook passa em outra réplica, ou no mesmo processo depois de um `await`;
  - um texto sai do processo sem a máscara.
- A porta expõe tipos do driver (`Database`, `PoolClient`, SQL em texto) para fora de `src/store/`.
- A porta expõe uma transação genérica (`transaction(async fn)`). O `better-sqlite3` não segura uma transação através de um `await`, e a transação genérica prende a porta ao SQL.
- Uma promise fica sem `await`. Um `try { audit.append(...) } catch` sem `await` não pega o erro, e a tool roda sem auditoria.
- O modo de um processo só (`all` com SQLite) fica mais difícil de rodar do que hoje.

## Restrições

- Só `src/config/env.ts` lê `process.env`.
- O código, os nomes e os comentários ficam em inglês. Os textos para o operador ficam em português.
- `pnpm test` roda sem o `.env`. A suíte Postgres roda quando o Docker está disponível, como `tests/e2e/`. Um job de CI com Docker deve rodar a suíte Postgres, porque ela prova metade das regras de segurança.
- Cada passo é um commit com `pnpm typecheck` e `pnpm test` verdes.

## Abordagens consideradas

O mapa de refatoração teve seis itens. A escolha do usuário está em cada um.

| Item | Opções | Escolha | Por quê |
|---|---|---|---|
| 1. Porta do store | A: porta com repositórios por agregado e um adaptador escrito à mão por banco. B: porta com uma implementação sobre o Kysely. C: deixar síncrono. | **A** | Cada banco usa o que tem de melhor. O custo é ter duas cópias do SQL, e a suíte de contrato mantém as duas iguais. |
| 2. Transações fora do store | A: Unit of Work (`store.transaction`). B: operações atômicas com nome na porta. | **B** | A regra "auditoria antes da ação" vira um contrato da porta. Um chamador novo não pode esquecer a transação. |
| 3. Peças do mesmo banco | A: Abstract Factory `Backend`. B: uma função `openBackend`. | **A** | Uma classe por banco deixa explícito o que um banco novo precisa entregar. |
| 4. Coordenação | A: porta `Coordination` com adaptadores. B: tabelas no store. | **A** | A coordenação pode trocar de tecnologia sem tocar no store. O replay fica no store (ver "Decidido pelo autor"). |
| 5. Ordem do feed de auditoria | A: feed sem perda, com a posição dada depois do commit. B: advisory lock em série. | **A, variante pelo `xmin`** | O feed não perde eventos e as escritas de auditoria não ficam em série. O usuário aceitou a variante pelo limite do `xmin` em 2026-12-17. |
| 6. Arquivos e sandboxes | A: separar API e worker, com fila. B: volume compartilhado. | **A, com afinidade por bot** | A API escala sem disco. O workspace fica no disco do worker dono do bot. |

## Regras de segurança por banco

| Regra do `AGENTS.md` | SQLite | Postgres | Teste que prova |
|---|---|---|---|
| Linha de auditoria antes da ação, no mesmo commit | `db.transaction` dentro da operação atômica | `BEGIN … COMMIT` num `PoolClient` dentro da operação atômica | Contrato: se o insert de auditoria falha, a escrita não acontece e a tool não roda. |
| `audit` append-only | Triggers `BEFORE UPDATE` e `BEFORE DELETE` | Trigger de linha para `UPDATE` e `DELETE`, trigger de statement para `TRUNCATE`, `REVOKE` no papel da aplicação, checagem de privilégios na partida | Contrato: `UPDATE`, `DELETE` e `TRUNCATE` falham com o papel da aplicação. |
| Nenhum evento some do feed | O `seq` segue a ordem de commit | Feed com limite pelo `xmin` do snapshot (ver fase 1) | Contrato: commits concorrentes fora de ordem, e o feed entrega todas as linhas. |
| Replay de hook recusado | Chave única de replay no claim do evento | A mesma chave, no mesmo commit que `event_received` | Contrato: duas requisições iguais em paralelo, e só uma roda. |
| Máscara de segredos | Lista em cache, nunca vazia por erro | A mesma lista, mais a senha da URL do banco | Contrato: um erro do driver com a senha sai mascarado. |
| Grant vazio não concede nada e a negação global vence | Sem mudança de lógica | Sem mudança de lógica | Testes de política existentes, rodados nos dois bancos. |

## Desenho

### A regra de atomicidade (vale para as três fases)

Tudo que precisa entrar no mesmo commit que uma linha de auditoria fica no **store**, como uma operação atômica com nome. Isso inclui:

- o claim do scheduler e o claim de evento, com a chave de replay;
- o início e o fim de cada run;
- o dono e o heartbeat da run, e a varredura de runs interrompidas;
- o claim da fila e a decisão de aprovação com o job de retomada;
- a escrita na memória do bot.

A **coordenação** guarda só o que não precisa de linha de auditoria no mesmo commit: as travas por thread e o limite de taxa.

Cada operação atômica declara a regra de trava dela:

- **UPDATE condicional:** `UPDATE … WHERE status = 'pending' … RETURNING *`. A operação audita só as linhas que o `RETURNING` devolveu.
- **Trava de linha:** `SELECT … FOR UPDATE` antes de checar e escrever.
- **Advisory lock da transação:** `pg_advisory_xact_lock(chave)` quando não há uma linha para travar (por exemplo, `skills.propose`, que conta as propostas do bot antes de inserir).

No SQLite, as três regras viram o `db.transaction` síncrono de hoje.

A linha de auditoria e a ação entram **no mesmo commit**. A ordem dentro da transação pode ser qualquer uma, desde que nenhuma das duas fique sem a outra.

### Fase 1: porta do store, adaptador Postgres e fábrica de backend

#### Passo 0: o inventário das sequências que dependem de não haver `await`

Antes de mudar qualquer chamada, o construtor lista cada sequência de "ler, checar, escrever" que hoje é atômica só porque é síncrona. Para cada uma, ele nomeia a operação atômica ou a restrição do banco que a substitui. A lista mínima conhecida:

| Lugar de hoje | O que depende de não haver `await` | Substituição |
|---|---|---|
| `runner.ts:146` | decisão da aprovação e retomada | `runs.decideAndResume` (fases 1 e 2) e `runs.decideAndEnqueueResume` (fase 3), com UPDATE condicional |
| `runner.ts:192` | expiração de aprovações | `approvals.expireAndFinishRuns(cutoff, auditFor)`, com `UPDATE … WHERE status = 'pending' AND created_at < $1 RETURNING *` |
| `runner.ts:268` | pausa para aprovação | `runs.pauseForApproval` |
| `runner.ts:108` e `:114` | `runs.start` antes do `run_start` | `runs.startAudited` |
| `runner.ts:117`, `:155`, `:280` e `:289` | `runs.finish` e depois `run_end` | `runs.finishAudited`, condicional ao status atual e ao dono |
| `recovery.ts:22` | varredura de partida | `runs.sweepInterrupted` |
| `scheduler.ts:127-173`, `:199` e `:223-227` | `busy`, `prepare`, `execute` e os caminhos de skip | `automationRuns.claimSlot`, com compare-and-set em `next_run_at` e auditoria do skip |
| `scheduler.ts:250-292` | `settle`, `settleRun`, `setEnabled` e `automation_disabled` | `automationRuns.settleAudited` e `automations.disableAudited`, condicionais ao status |
| `scheduler.ts:349-359` | `event_received` e o claim do evento | `eventRuns.receive`, com a chave de replay |
| `inbound.ts:146-162` | checa `seen`, dispara, marca `seen` | a chave de replay de `eventRuns.receive` |
| `memory.ts:78-118` | checa o limite e escreve | `memory.appendAudited`, com trava da linha do bot |
| `architect/tools.ts:226` e `:247` | auditoria e grant | `grants.addAudited` e `grants.removeAudited` |
| `api/server.ts:252` e `:267` (`audited`) | auditoria e escrita do operador | `globalPolicy.addDenyAudited` e `secretScopes.addAudited` |
| `api/server.ts:115-124` (`recordAsyncFailure`) | fim da run que falhou antes do runner | `runs.finishAudited` |
| `policy/middleware.ts:91-97` | auditoria antes da tool, num `try/catch` | `await` obrigatório, mais o teste de contrato "auditoria falha, tool não roda" |
| `architect/tools.ts:223-224` | `caps.forEach(c => checkMcpGrant(...))` | um laço `for … of` com `await`, porque `forEach` descarta as promises |

O construtor completa a lista a partir do código.

**Correção da classe de bug:** a regra `@typescript-eslint/no-floating-promises` entra em `src/` antes do passo 2, como gate do `pnpm typecheck` ou de um `pnpm lint` novo.

#### A porta

- `src/store/types.ts` guarda os tipos de domínio que hoje estão em `repos.ts` (`Bot`, `Run`, `Approval`, `AuditEntry` e os outros). Também guarda os valores exportados por `repos.ts` que não dependem do banco: `BOT_ID`, `MCP_SERVER_ID`, `claimKey` e `eventClaimKey`.
- `src/store/errors.ts` guarda os erros neutros: `StoreConflictError` (chave duplicada), `NotPendingError` (corrida perdida numa decisão) e `SkillConflictError`. Os adaptadores traduzem os códigos do driver (`SQLITE_CONSTRAINT_UNIQUE`, `23505`) para esses erros. A API usa a classe do erro, e não uma regex na mensagem (hoje `server.ts:227` usa `/not pending/`).
- `src/store/port.ts` declara `Store` como um objeto de repositórios por agregado, todos assíncronos:
  `bots`, `grants`, `globalPolicy`, `secretScopes`, `audit`, `runs`, `approvals`, `automations`, `automationRuns`, `eventRuns`, `mcpServers`, `mcpTools`, `mcpTokens`, `skills` e `memory`.
  Cada método de hoje mantém o nome e os parâmetros, sem o `db`, e retorna `Promise`. Exemplo: `runs.get(db, id)` passa a ser `await store.runs.get(id)`. As operações atômicas do passo 0 entram na porta.
- O SQL direto de `runner.ts:247` (`MAX(seq)`) e de `runner.ts:320` (contagem de `tool_call`) vira `audit.runMark()` e `audit.toolCallsSince(runId, mark)`. A marca é opaca. A contagem já filtra por `run_id`, então a ordem do `seq` no Postgres não muda o resultado.
- `close()` fecha o pool ou o arquivo.

#### Os adaptadores

- `src/store/sqlite/`: usa o `better-sqlite3`. Os métodos assíncronos embrulham as chamadas síncronas. Cada operação atômica é um `db.transaction` síncrono por dentro, sem `await` no meio.
- `src/store/postgres/`: usa o driver `pg` com um `Pool`. O SQL é escrito à mão.
- As versões de `pg` e de `@langchain/langgraph-checkpoint-postgres` ficam fixas no `package.json`, como as outras dependências do LangGraph.
- Cada adaptador tem as suas migrações em arquivos SQL numerados e uma tabela `schema_migrations`. O `schema.sql` de hoje vira a migração 001 do SQLite.

Diferenças que o adaptador Postgres trata:

- `INSERT OR IGNORE` vira `ON CONFLICT DO NOTHING`.
- A ordem por `rowid` vira uma coluna explícita (`created_seq bigint generated always as identity`).
- `seq INTEGER PRIMARY KEY AUTOINCREMENT` vira `bigint generated always as identity`.
- `enabled INTEGER` vira `boolean`.
- As colunas de época em milissegundos (`next_run_at`, `last_run_at`, `scheduled_for`) viram `bigint`.
- **Decisão do autor:** as colunas `*_at` continuam `text` em ISO 8601, e as colunas `*_json` continuam `text`. Assim a ordem e o conteúdo ficam iguais nos dois bancos. O `jsonb` reordenaria as chaves.
- O driver devolve `bigint` e `COUNT(*)` como string. O adaptador registra um parser de tipo para `int8` que devolve `number`, e recusa valores acima de `Number.MAX_SAFE_INTEGER`. Isso protege `seq: number`, a aritmética de `nextRunAt` e `pending >= maxPending` (`repos.ts:535`).
- O Postgres recusa o caractere NUL em `text`. O adaptador troca `\u0000` por `�` em todo texto antes de gravar. Sem isso, um resultado de tool com NUL faz o insert de `tool_result` falhar.
- O índice parcial `skills_active_name` (`schema.sql:137`) e os índices das consultas quentes entram na migração: `audit (tx_id, seq)`, `audit (run_id)`, `audit (bot_id, seq)`, `runs (status)`, `runs (thread_id)`, `approvals (status, created_at)`, `automation_runs (status)` e `run_jobs (status, bot_id)`.
- As transações que já estão dentro de `repos.ts` continuam dentro dos adaptadores: `grants.add`, `grants.remove`, `mcpServers.delete`, `skills.propose` e `skills.decide`.

#### Papéis do banco e migração

- O processo da aplicação conecta com `DEEPBOTS_DATABASE_URL`, que usa o **papel da aplicação**.
- As migrações rodam pelo comando `deepbots db migrate`, com `DEEPBOTS_DATABASE_MIGRATE_URL`, que usa o **papel dono** do schema. O comando também chama `PostgresSaver.setup()`, porque ele cria tabelas.
- O comando de migração pega um advisory lock antes de ler `schema_migrations`. Duas migrações ao mesmo tempo não rodam juntas.
- Na partida, a réplica checa:
  - que as migrações estão em dia, e recusa iniciar se não estão;
  - que o papel da aplicação não é dono do `audit` e não tem `UPDATE`, `DELETE` nem `TRUNCATE` nele.
- O papel da aplicação recebe `INSERT` no `audit` só nas colunas de dados. As colunas `seq` e `tx_id` ficam de fora, e um trigger `BEFORE INSERT` também força os valores delas. Assim a aplicação não pode gravar uma linha que o feed esconde.
- Com SQLite, o `migrate` roda na partida, como o `openDb` de hoje. O modo de um processo só fica igual.

#### O feed de auditoria (item 5)

O SSE (`api/server.ts:190`) lê `audit WHERE seq > cursor`. No Postgres, duas transações podem fazer commit fora da ordem do `seq`. O cursor então pula a linha que fica visível depois.

A porta ganha:

- `audit.feed(after: FeedCursor, limit)`: retorna `{ entries: { cursor, entry }[], head: FeedCursor }`.
- `audit.feedHead()`: retorna o cursor a partir do qual um leitor novo começa.
- `audit.recent(filter)`: a lista de `/api/audit`. Ela retorna também o `head` lido no mesmo statement que as linhas.

O cursor é uma string opaca.

**SQLite:** o cursor é o `seq`. `feedHead()` é o maior `seq`. As escritas são em série, então o `seq` segue a ordem de commit.

**Postgres:**

- Cada linha do `audit` grava `tx_id xid8`, com o valor de `pg_current_xact_id()` forçado pelo trigger `BEFORE INSERT`.
- O feed retorna só linhas com `tx_id < pg_snapshot_xmin(pg_current_snapshot())`. Todas as transações com id menor que esse limite já terminaram. Por isso nenhuma linha nova pode aparecer abaixo do limite.
- A página usa comparação de linha: `WHERE (tx_id, seq) > ($1, $2) AND tx_id < xmin ORDER BY tx_id, seq LIMIT $3`, com o índice `(tx_id, seq)`.
- `feedHead()` retorna o **limite**, isto é `(xmin, 0)`, e não a maior linha visível. A maior linha visível pularia linhas de transações mais antigas ainda abertas.
- A ordem do feed é a ordem do `tx_id`, não a ordem de commit. A garantia do item 5 é "nenhum evento some", e essa garantia vale.

**Atraso do feed:** uma transação que escreveu e ficou aberta segura o limite, e o feed ao vivo para. Para limitar isso:

- o papel da aplicação tem `idle_in_transaction_session_timeout` e `statement_timeout`;
- nenhuma operação atômica faz I/O fora do banco com a transação aberta;
- a API expõe o atraso do limite, e a UI mostra "Os eventos ao vivo estão atrasados." quando ele passa de 30 s;
- o feed lê do primário, nunca de uma réplica de leitura.

Se o limite do snapshot for global do cluster (a confirmar no spike), uma transação de outro banco no mesmo cluster também segura o feed. Nesse caso, o deploy usa um cluster só para o deepbots.

**Mudanças na API e na UI:**

- O SSE manda o cursor opaco como `id` do evento e aceita `?after=<cursor>` ou `Last-Event-ID`. A rota não usa mais `parseInt` (`server.ts:191`).
- Um cursor malformado recebe 400. No Postgres, um cursor numérico antigo também recebe 400, e a UI recomeça do `head`.
- `/api/audit` retorna `{ entries, head }`.
- A UI (`web/src/store/store.ts:245-247`) inicia o SSE com o `head` de `/api/audit`, e não com o maior `e.seq`.
- `web/src/api/sse.ts` guarda o último `id` como string (hoje `lastId` é número, ids não numéricos são descartados, e `entry.seq = lastId` em `sse.ts:51` e `:55`).
- `audit.since` e `audit.maxSeq` saem da porta.

#### A máscara de segredos

Hoje `knownSecrets` (`factory.ts:127-137`) lê o store de forma síncrona por getters `() => string[]`. Esses getters são usados em `main.ts:75`, `server.ts:98-101`, `inbound.ts:100` e `:151`, `runner.ts:109` e `:244`, `policy/middleware.ts:60`, `telemetry/genai.ts:58` e `architect/agent.ts:82`. `secretsForCaps` (`factory.ts:104-121`) e `mcpToolsOfStore` (`factory.ts:71`) também são síncronos.

Decisão: a máscara usa uma lista em cache, com estas regras.

- O cache contém os valores dos segredos citados no store, mais os segredos estáticos do `Config`.
- A senha da URL do banco entra no `Config` na partida, como texto puro, codificada em URL e decodificada. Ela não depende de uma leitura do banco.
- A réplica atualiza o cache pelo feed de auditoria (linhas de `secret_scope` e de servidores MCP) e a cada 30 s.
- **Antes de resolver um segredo**, `resolveSecret` adiciona o valor ao cache local. Uma réplica então nunca usa um segredo que a máscara dela não conhece. Outra réplica pode conhecer o segredo novo até 30 s depois, mas ela também não o usa antes de adicioná-lo.
- Um erro na atualização mantém o cache anterior. O cache nunca vira uma lista vazia por erro. Isto substitui o `return []` de `globalSecrets` (`factory.ts:140-142`).
- `secretsForCaps` e `mcpToolsOfStore` ficam assíncronos e são lidos antes de montar o agente. `denialRule`, `resolveGates` e `simulatePolicy` recebem os dados já lidos e continuam síncronos.

Erros do driver:

- O adaptador embrulha os erros do `pg` num erro do store e descarta `detail`, `where` e os parâmetros. O `DETAIL` de uma violação de unicidade mostra os valores da chave, e em `mcp_tokens` a chave é o token.
- `main.ts:128` e `:160` passam a mascarar o texto antes de escrever no console.

#### A fábrica de backend (item 3)

```ts
interface Backend {
  readonly kind: "sqlite" | "postgres";
  readonly roles: ReadonlySet<Role>;
  store(): Store;
  checkpointer(): BaseCheckpointSaver;
  coordination(): Coordination;
  assertReady(): Promise<void>; // migrations current, audit privileges
  close(): Promise<void>;
}
```

- `SqliteBackend`: o store SQLite, o `SqliteSaver` de hoje e a `MemoryCoordination`.
- `PostgresBackend`: o store Postgres, o `PostgresSaver` no mesmo banco e a `PostgresCoordination`.
- `openBackend(cfg)` escolhe a classe por `DEEPBOTS_DATABASE_URL`:
  - vazio ou `sqlite:<caminho>`: `SqliteBackend`, com `<dataDir>/deepbots.db` como padrão;
  - `postgres://…`: `PostgresBackend`.
- O `Config` ganha `databaseUrl` e `databaseMigrateUrl`. Hoje `dbPath` é fixo (`env.ts:85`).
- O `compose` (`main.ts:69`) fica assíncrono, recebe o `Backend` e passa o `store` para todos os módulos no lugar do `db`. `architect/agent.ts` também recebe o `store`.

A interface `Coordination` entra já na fase 1, com a `MemoryCoordination`:

```ts
interface Coordination {
  withThreadLock<T>(threadId: string, fn: (fence: Fence) => Promise<T>): Promise<T>;
  takeRate(key: string, windowMs: number): Promise<{ count: number }>; // database clock in Postgres
  close(): Promise<void>;
}
```

O `Fence` carrega o id da réplica e o número da trava. A fase 2 explica o uso dele.

**Papéis aceitos por backend:**

| Backend | `all` | `api` | `worker` |
|---|---|---|---|
| SQLite | sim, um processo só | não | não |
| Postgres | sim, um processo só | sim, várias réplicas (fase 3) | sim, vários workers (fase 3) |

O papel `all` nunca usa a fila. Ele roda os bots no mesmo processo, como hoje.

**Trava de um processo só (fases 1 e 2):** na partida com Postgres, o papel `all` pega um advisory lock de sessão com `pg_try_advisory_lock`. Se outra réplica já tem a trava, a réplica recusa iniciar com a mensagem: "Outra réplica do deepbots já usa este banco. Até a separação entre API e worker, rode uma réplica só." Um advisory lock de sessão não usa um id de transação, então ele não segura o feed.

**Contrato de um backend novo:** um banco novo precisa entregar as operações atômicas da porta, o feed sem perda de eventos, um checkpointer do LangGraph e uma `Coordination`. A suíte de contrato roda contra ele.

#### Ordem dos passos da fase 1

1. **Spike (descartável):** num Postgres local, provar duas coisas.
   - O `PostgresSaver` retoma, num processo, uma aprovação que outro processo pausou.
   - O feed entrega todas as linhas com commits concorrentes fora de ordem, e o limite do snapshot se comporta como este spec diz. O spike também confirma se o limite é global do cluster.

   Se uma das duas falhar, o spec volta para revisão antes do passo 2.
2. **Passo 0:** o inventário das sequências sensíveis a `await` e a regra `no-floating-promises`.
3. Os tipos, os erros neutros e a porta `Store`. O adaptador SQLite inicial embrulha as funções de `repos.ts`. A suíte de contrato (`tests/store/contract.ts`) roda contra ele. Ela inclui os casos concorrentes que hoje não existem: duas decisões em paralelo, expirar contra expirar, expirar contra decidir, dois replays em paralelo e "auditoria falha, ação não acontece".
4. A conversão dos chamadores, **arquivo por arquivo**. Cada arquivo troca as chamadas por `await store…` e, no mesmo commit, troca as transações dele pelas operações atômicas do passo 0. Uma transação síncrona não pode ter `await` dentro, então os dois passos andam juntos.
5. `Backend`, `openBackend` e a `MemoryCoordination`, ainda só com o SQLite. O `compose` fica assíncrono.
6. Os testes que usam SQL direto passam a usar a porta ou um helper do adaptador: `tests/store.test.ts:31-32`, `policy.test.ts:152-225`, `simulate.test.ts:110-164` e `architect.test.ts:126` e `:363`. A guarda de `tests/skills.test.ts:236-239` passa a exigir o `UPDATE skills` só dentro de `src/store/sqlite/` e `src/store/postgres/`.
7. O adaptador Postgres, o `PostgresSaver`, o feed, os papéis do banco, o comando `deepbots db migrate` e a trava de um processo só. A suíte de contrato roda também contra um Postgres num container.
8. A máscara em cache e o embrulho dos erros do driver.
9. Apagar `repos.ts` e o tipo `Db` fora de `src/store/sqlite/`.

**Critério de aceite da fase 1:** todos os testes de hoje passam com o SQLite. A suíte de contrato passa nos dois bancos. O deepbots roda com `DEEPBOTS_DATABASE_URL=postgres://…`, cria um bot, roda uma run com aprovação, retoma a run depois de reiniciar o processo e mostra o feed ao vivo na UI. Uma segunda réplica no mesmo banco recusa iniciar.

### Fase 2: coordenação (base para várias réplicas)

A fase 2 não permite, sozinha, rodar mais de uma réplica `all`. Ela prepara as peças que a fase 3 usa. A trava de um processo só continua ligada até o fim da fase 3.

#### `PostgresCoordination`

- **Trava por thread:** uma tabela `locks(name, owner, token, expires_at)`, com lease e heartbeat. Ela não depende de uma conexão aberta durante a run inteira. O `token` cresce a cada aquisição e vai no `Fence`.
- **Limite de taxa:** a tabela `rate_windows(key, window_start, count)` com upsert. A janela usa o relógio do banco (`now()`), não o relógio da réplica. O retorno é o `count`. O hook usa `count === 1` para auditar a primeira recusa de um id desconhecido, como hoje (`inbound.ts:118`).
- **Pré-filtro em memória:** cada réplica mantém o balde `*unknown*` em memória antes do banco. Sem isso, toda requisição sem autenticação vira um upsert na mesma linha.
- **Limpeza:** um job periódico apaga janelas e travas vencidas.

#### Mudanças no store

- `runs` ganha `owner` (o `replicaId`), `lock_token` e `heartbeat_at`. A operação `runs.heartbeat(replicaId, runIds)` renova o heartbeat das runs da réplica.
- **Cerca (fencing):** a trava por thread pode vencer no meio de uma run (pausa de GC, pool travado). Para que uma run velha não escreva depois disso:
  - um índice único parcial aceita só uma run `running` ou `waiting_approval` por `thread_id`;
  - `runs.finishAudited` e `runs.setStatus` são condicionais ao dono, ao `lock_token` e ao status atual. Hoje `repos.ts:255-261` não tem essa condição, e um fim tardio pode reviver uma run varrida;
  - o insert de auditoria de `tool_call` é condicional à run ainda ser da réplica com o mesmo `lock_token`. Assim a regra "auditoria antes da ação" também é a checagem da cerca. Se o insert não acontece, a tool não roda;
  - se a renovação do lease falha, a réplica aborta a run.
- `runs.sweepInterrupted` vira periódica, e não só na partida (`main.ts:116`). Ela pega:
  - runs `running` cujo heartbeat venceu;
  - runs `waiting_approval` sem aprovação pendente (`recovery.ts:20`), quando não há um job de retomada na fila para elas.
- O claim de horário (`automationRuns.claimSlot`) faz compare-and-set em `next_run_at`. Assim só uma réplica pega cada horário.
- `automation_runs` ganha `kind` (`slot` ou `event`). Um índice único parcial aceita uma linha `claimed` por automação. Isto substitui o conjunto `busy` (`scheduler.ts:66`) para eventos e para horários.
- Um claim `claimed` com o lease vencido é fechado como `failed` pela varredura, com auditoria. Hoje `settleOrphans` lê só `waiting_approval` (`scheduler.ts:264`), e um claim órfão bloquearia a automação para sempre.
- **Replay no store:** `eventRuns.receive` grava a chave de replay (`<automationId>:<assinatura>`) numa tabela `hook_replay(key primary key, expires_at)`, no mesmo commit que `event_received` e o claim. A expiração é absoluta: `timestamp * 1000 + 2 * HOOK_MAX_SKEW_MS`. O inbound checa o timestamp com o relógio dele, e o store checa a chave depois, com o relógio do scheduler. A janela extra cobre essa diferença e não recusa nenhuma requisição válida. Se o claim falha porque a automação está ocupada (429), a operação não grava a chave. O remetente então pode repetir a requisição, como hoje (`inbound.ts:157`).
- `DEEPBOTS_REPLICA_ID` identifica a réplica. Num worker, o id fica num arquivo no disco de dados (`<dataDir>/replica-id`), porque `bot_assignments` e os workspaces continuam depois de um reinício. Numa réplica `api`, o padrão é `hostname:pid`.

**Critério de aceite da fase 2:** a suíte de contrato da coordenação passa nos dois bancos. Os testes de cerca passam: uma run com lease vencido não grava `run_end` nem roda tool. Duas instâncias do scheduler no mesmo banco, num teste, nunca pegam o mesmo horário.

### Fase 3: API e worker (item 6, afinidade por bot)

#### Papéis

`DEEPBOTS_ROLE` aceita `all` (o padrão, um processo faz tudo), `api` ou `worker`.

- **api:** serve a UI, `/api/*`, `/hooks/*` e o SSE. Roda o tick do scheduler, que só põe jobs na fila. Não tem Docker nem disco de bots. Pode ter várias réplicas.
- **worker:** pega jobs da fila e roda os bots. Tem o Docker, o disco dos workspaces, o navegador e o MCP hospedado em `127.0.0.1`. Faz o settle das automações e o `stopIdle` dos sandboxes dele. Pode ter vários workers.

Com a fase 3 pronta, a trava de um processo só vale só para o papel `all`.

#### A fila (padrão Command)

Uma tabela `run_jobs`:
`id, kind ('run' | 'resume'), bot_id, run_id, payload_json, status ('queued' | 'claimed' | 'done' | 'failed'), worker_id, enqueued_at, claimed_at, finished_at, outcome_json`.

- `jobs.enqueue(job, auditRow)` grava a auditoria, a run com status `queued` e o job no mesmo commit. O status de run `queued` é novo.
- O worker pega um job com `FOR UPDATE SKIP LOCKED`, só de bots dos quais ele é dono, até a capacidade dele.
- **Entrega no máximo uma vez:** se o worker morre com um job `claimed`, a varredura marca o job como `failed` e a run como `error`, com auditoria. O job não volta para a fila, porque repetir uma tool pode repetir um efeito externo.
- **O worker não confia no `payload_json`.** Antes de rodar, ele relê do store: a automação (`enabled`, `toolsAllow`, `session`), a aprovação (decisão e `decided_by`) e o initiator. Os grants já são relidos na montagem do agente (`runner.ts:332-335`).
- **Retomada:** `runs.decideAndEnqueueResume` grava a decisão, a auditoria e o job de retomada num commit só. Não há uma janela em que a run fica decidida sem job.
- **Retomada atrasada:** um job de retomada expira com a mesma regra das aprovações (24 h). Depois disso, a varredura fecha a run como `expired`.
- **Eventos:** `Scheduler.triggerEvent` (`scheduler.ts:373`) também só põe um job na fila. Ele não chama o runner.
- **Settle:** hoje o settle depende de um listener em processo (`scheduler.ts:400-402`, `runner.ts:180-186`). No papel `worker`, o settle roda no próprio worker, depois do job, pela operação `automationRuns.settleAudited`.
- **Capacidade:** `workers.capacity` limita os jobs `claimed` por worker. Ela substitui o `maxConcurrent` do scheduler (`scheduler.ts:62`) no papel `worker`.

#### Afinidade por bot

- A tabela `workers(id, heartbeat_at, capacity)` guarda os workers vivos.
- A tabela `bot_assignments(bot_id primary key, worker_id, lease_expires_at)` guarda o dono de cada bot.
- No primeiro job de um bot sem dono, o enqueue escolhe o worker vivo com mais capacidade livre. A escrita usa `INSERT … ON CONFLICT DO NOTHING` e grava uma linha de auditoria.
- O worker renova o lease dos bots dele junto com o heartbeat.
- **Worker morto:** se o lease vence, o bot fica sem worker. Os jobs dele esperam na fila, e a UI mostra: "O processo que executa este bot não responde. As execuções ficam na fila até ele voltar."
- **Troca manual de dono:** o operador pode passar o bot para outro worker pela API (`POST /api/bots/:id/assignment`), com auditoria. O novo worker começa com o workspace vazio, e a UI avisa isso antes da troca.
- O arquiteto não tem workspace. Os jobs dele vão para qualquer worker.
- `architect/tools.ts:205` cria o workspace no disco de quem roda o arquiteto. Essa chamada sai de lá. O worker dono cria o workspace na primeira run (o sandbox já faz isso, em `sandbox/provider.ts:122`).
- **`run_bot` do arquiteto:** hoje `run_bot` (`architect/tools.ts:397-402`) roda o bot no mesmo processo. No papel `worker`, ele põe um job do bot na fila e espera o resultado. Para não travar quando todos os slots estão com jobs do arquiteto, cada worker reserva pelo menos um slot para jobs que não são do arquiteto.
- Com a afinidade, cada thread de bot (`bot:<id>:…`) roda sempre no mesmo worker. A trava por thread no banco só é necessária para as threads do arquiteto.

#### Chamadas que esperam a run

`POST /api/architect/chat`, `POST /api/bots/:id/run` sem `async` e `POST /api/approvals/:id` hoje esperam o runner. No papel `api`, elas põem o job na fila e leem `run_jobs` a cada 250 ms até o fim. Se o tempo limite passa, a resposta é `202` com o `runId`, como o modo `async` de hoje. No papel `all`, o comportamento fica igual ao de hoje.

#### A memória sai do disco

A rota `GET /api/bots/:id/memory` (`api/server.ts:317`) lê o `memory.md` do disco local, e a réplica da API não tem esse disco. A memória vai para o store em todos os modos, inclusive `all`. Isto atualiza o spec `2026-12-16-bot-memory-design.md`.

- Tabela `bot_memory(bot_id primary key, content, updated_at)`.
- `memory.appendAudited` trava a linha do bot, checa `MEMORY_MAX_BYTES` e `MEMORY_NOTE_MAX_BYTES` (`memory.ts:9`), grava a nota e a linha `memory_append` no mesmo commit.
- Os três leitores usam o mesmo caminho de leitura de hoje: máscara, `neutralize` e máscara de novo (`memory.ts:38-40` e `:72`). Os leitores são a rota da API, as tools de memória e `memoryPromptBlock` (`factory.ts:327`).
- Os workspaces continuam no disco do worker.

**Critério de aceite da fase 3:** duas réplicas `api` e dois workers rodam juntos num Postgres. Um bot roda sempre no mesmo worker. Uma aprovação decidida numa réplica `api` retoma a run no worker dono. Se um worker para, os jobs dos bots dele esperam, e a UI mostra o aviso. A troca manual de dono funciona e grava auditoria.

## Decidido pelo autor do design (pode ser corrigido)

- **Feed do item 5 (aceito pelo usuário em 2026-12-17):** o item 5A pedia uma tabela de eventos com a posição dada depois do commit. Este desenho usa o limite do `xmin` do snapshot sobre o próprio `audit`. A garantia "nenhum evento some" é a mesma. A ordem é a do `tx_id`, não a de commit. Não há um processo sequenciador com líder, e a regra append-only do `audit` cobre o feed sem outra tabela.
- **Replay fica no store, não na coordenação:** o replay precisa entrar no mesmo commit que `event_received` e o claim. Senão um 429 queimaria a assinatura ou duas réplicas disparariam o mesmo hook. Isto não muda a escolha 4A: as travas e o limite de taxa continuam na porta `Coordination`.
- **A fase 2 não é um ponto de parada para várias réplicas:** só a fase 3 permite várias réplicas. Assim o volume compartilhado não é necessário em nenhuma fase.
- **Entrega no máximo uma vez** para jobs de um worker morto.
- **Colunas `*_at` e `*_json` como `text`** nos dois bancos.
- **Memória no store em todos os modos.**
- **A máscara usa um cache** que nunca fica vazio, e `resolveSecret` adiciona o valor ao cache antes de usar o segredo.

## Riscos

- **Feed parado:** uma transação aberta segura o feed ao vivo. Os timeouts do papel limitam o tempo, e a UI mostra o atraso. Se o limite for global do cluster, um cluster compartilhado torna isso mais provável.
- **Duas cópias do SQL:** o SQLite e o Postgres podem divergir. Só a suíte de contrato impede isso. Uma operação nova sem teste de contrato é um bug.
- **Texto sem máscara no banco:** os checkpoints e o `payload_json` guardam o texto do operador sem máscara, como o `checkpoints.sqlite` já guarda hoje. Com o RDS, esse texto sai do host. O acesso ao banco precisa do mesmo cuidado que o acesso ao disco de dados.
- **Worker morto para os bots dele:** sem volume compartilhado, os bots de um worker morto ficam parados até ele voltar ou até a troca manual, que começa com o workspace vazio.
- **Promise sem `await`:** um erro de auditoria pode passar sem efeito. A regra `no-floating-promises` e o teste de contrato "auditoria falha, ação não acontece" reduzem o risco.

## O que fica com quem constrói

- O nome final de cada operação atômica, a partir das listas acima, e o resto do inventário do passo 0.
- O tamanho do pool, os tempos de lease e de heartbeat (sugestão: lease de 60 s e heartbeat de 15 s), os timeouts do papel do banco e o tempo limite das chamadas que esperam.
- A forma de subir o Postgres nos testes: um container `postgres:17` iniciado pela suíte, ou o `docker-compose.yml` com um perfil `db`. O `vitest.config.ts` hoje só pega `*.test.ts`. A suíte de contrato precisa caber nesse padrão.
- Os intervalos de limpeza de `rate_windows`, `locks` e `hook_replay`.
- Um spec curto por fase em `docs/superpowers/specs/`, se uma fase mudar uma fronteira que este documento não cobre.

## Resultado do spike

O spike rodou em 2026-12-17 contra um Postgres local em Docker. As duas premissas do spec se confirmaram. O código do spike não entra no repositório.

**Versões testadas:** PostgreSQL 17.12 (imagem `postgres:17`), `pg` 8.23.1, `@langchain/langgraph` 1.8.1, `@langchain/langgraph-checkpoint-postgres` 1.2.0, `@langchain/core` 1.5.6, Node 24.18.0.

**1. O feed pelo limite do `xmin` nunca pula uma linha? Sim.**

- A transação A insere e fica aberta. A transação B insere e faz commit. A primeira leitura não retorna nada, porque A segura o limite.
- Depois do commit de A, a segunda leitura, do mesmo cursor, retorna A e B, nessa ordem de `tx_id`.
- Com 50 transações concorrentes e commits em ordem aleatória, com um leitor fazendo polling o tempo todo, as 100 linhas chegaram uma vez cada. A entrega saiu em ordem `(tx_id, seq)`. Repeti a rodada três vezes com o mesmo resultado.
- Cuidado de implementação: se o `SELECT` der o alias `seq` a `seq::text`, o `ORDER BY seq` passa a ordenar o texto e a ordem quebra (`10` antes de `9`). O adaptador deve devolver as colunas sem esse alias, ou ordenar por `audit.tx_id, audit.seq`.

**2. O limite do snapshot é global do cluster? Sim.**

- Uma transação de escrita aberta em outro banco do mesmo cluster segura o limite. Com ela aberta no banco `spike2`, uma linha já commitada no banco `spike1` não apareceu no feed. O `xmin` era o id da transação do outro banco.
- Depois do commit no outro banco, a linha apareceu.
- Uma transação que só leu, sem escrever, não tem xid e não segura o limite.
- Consequência: o feed ao vivo atrasa por qualquer escrita longa no cluster inteiro. Em produção, o Postgres do deepbots deve ter um cluster só para ele, ou o `idle_in_transaction_session_timeout` e o `statement_timeout` do papel da aplicação devem valer para todos os papéis que escrevem ali.

**3. O `PostgresSaver` retoma em outro processo? Sim.**

- O processo 1 rodou o grafo até o `interrupt()` e saiu. O estado mostrou `next: ["ask"]` com o valor do interrupt.
- O processo 2, com o mesmo `thread_id`, leu o mesmo estado pendente, retomou com `Command({ resume })` e terminou com o valor da retomada.
