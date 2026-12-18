# Backends de armazenamento, fase 1: plano de implementação

> **Para agentes:** SUB-SKILL OBRIGATÓRIA: use superpowers:subagent-driven-development (recomendado) ou superpowers:executing-plans para executar este plano tarefa por tarefa. Os passos usam checkbox (`- [ ]`).

**Objetivo:** trocar o store síncrono do SQLite por uma porta assíncrona `Store`, com adaptadores SQLite e Postgres, uma fábrica `Backend`, um feed de auditoria sem perda e uma máscara em cache. O deepbots continua um processo só.

**Arquitetura:** branch by abstraction. Primeiro a porta embrulha o `repos.ts` de hoje. Depois os chamadores passam para a porta arquivo por arquivo, e no mesmo commit as transações deles viram operações atômicas da porta. Por último entra o Postgres, e o `repos.ts` sai.

**Stack:** TypeScript (ESM, `tsx`), `better-sqlite3`, `pg`, `@langchain/langgraph-checkpoint-postgres`, Hono, vitest, ESLint com `typescript-eslint`.

**Spec:** `docs/superpowers/specs/2026-12-17-storage-backends-design.md` (aprovado em 2026-12-17). Leia o spec inteiro antes da tarefa 1. As tarefas citam as seções dele.

## Restrições globais

- Só `src/config/env.ts` lê `process.env`.
- Código, nomes e comentários em inglês. Textos para o operador em português do Brasil.
- `pnpm typecheck`, `pnpm lint` (a partir da tarefa 1) e `env -u OPENAI_API_KEY pnpm test` passam antes de cada commit.
- A suíte Postgres roda quando o Docker responde. Sem Docker, ela é pulada com o motivo, como `dockerSkipReason()` em `tests/helpers/e2e.ts`.
- Nenhuma transação síncrona do SQLite tem `await` dentro.
- A porta não expõe `Database`, `PoolClient`, SQL em texto nem `transaction(fn)`.
- A linha de auditoria e a ação entram no mesmo commit, em toda operação atômica.
- Versões fixas (sem `^`) para `pg`, `@types/pg` e `@langchain/langgraph-checkpoint-postgres`.
- Imagem de teste do Postgres: `postgres:17`.
- Mensagem da trava de um processo só, exata: "Outra réplica do deepbots já usa este banco. Até a separação entre API e worker, rode uma réplica só."
- Commits sem linhas de atribuição. Não faça push.

## Foco da revisão

Cinco entradas que o spec implica e que os testes comuns não pegam. Cada uma tem um teste na tarefa dona do código.

1. **Uma auditoria que falha durante uma tool.** O operador espera que a tool não rode. Teste na tarefa 6 (`middleware: audit failure blocks the tool`).
2. **Uma UI aberta antes da mudança, com um cursor numérico antigo, contra o Postgres.** O operador espera que o feed recomece do `head`, sem tela vazia. Testes nas tarefas 9 e 12.
3. **Um resultado de tool com o caractere NUL.** O operador espera a linha de auditoria gravada, com `�` no lugar do NUL. Teste na tarefa 11.
4. **Um erro do driver que contém a senha do banco ou um token.** O operador espera a senha mascarada e nenhum `DETAIL`. Testes nas tarefas 10 e 11.
5. **Um segundo processo `all` no mesmo Postgres.** O operador espera a recusa com a mensagem exata, sem tocar nas runs do primeiro. Teste na tarefa 12.

---

## Mapa de arquivos

| Arquivo | Responsabilidade |
|---|---|
| `src/store/types.ts` | Tipos de domínio e valores puros que hoje estão em `repos.ts` |
| `src/store/errors.ts` | `StoreConflictError`, `NotPendingError`, `SkillConflictError`, `StoreError` |
| `src/store/port.ts` | `Store`, `AtomicOps`, `FeedCursor`, `FeedPage` |
| `src/store/sqlite/store.ts` | `createSqliteStore(db)`: o adaptador SQLite |
| `src/store/sqlite/atomic.ts` | As operações atômicas no SQLite |
| `src/store/sqlite/migrations/001_init.sql` | O `schema.sql` de hoje |
| `src/store/postgres/store.ts` | `createPostgresStore(pool)`: o adaptador Postgres |
| `src/store/postgres/atomic.ts` | As operações atômicas no Postgres |
| `src/store/postgres/migrations/*.sql` | Schema, triggers, grants e índices |
| `src/store/postgres/migrate.ts` | `migratePostgres(url)` com advisory lock |
| `src/store/postgres/errors.ts` | `wrapPgError(err)` |
| `src/store/postgres/types.ts` | parser de `int8`, `scrubNul` |
| `src/backend/backend.ts` | `Backend`, `Role`, `openBackend(cfg)` |
| `src/backend/sqlite.ts`, `src/backend/postgres.ts` | `SqliteBackend`, `PostgresBackend` |
| `src/coordination/port.ts` | `Coordination`, `Fence` |
| `src/coordination/memory.ts` | `MemoryCoordination` |
| `src/policy/secret-cache.ts` | `SecretCache` |
| `tests/store/contract.ts` | `defineStoreContract(name, makeHarness)` |
| `tests/store/sqlite.contract.test.ts`, `tests/store/postgres.contract.test.ts` | O contrato em cada banco |
| `tests/helpers/store.ts` | `memStore()` para os testes |
| `tests/helpers/postgres.ts` | `startPostgres()` e `postgresSkipReason()` |
| `eslint.config.js` | As regras de promise |

---

### Task 0: spike (descartável)

O spike prova duas premissas do spec antes de qualquer mudança. O código do spike não entra no repositório. Só a nota do resultado entra.

**Arquivos:**
- Crie no scratchpad (fora do repositório): `spike/feed.ts` e `spike/saver.ts`.
- Modifique: `docs/superpowers/specs/2026-12-17-storage-backends-design.md` (seção nova "Resultado do spike", no fim).

- [ ] **Passo 1: Suba um Postgres local**

Run: `docker run -d --rm --name deepbots-spike -e POSTGRES_PASSWORD=spike -p 55432:5432 postgres:17`
Esperado: o container responde a `docker exec deepbots-spike pg_isready`.

- [ ] **Passo 2: Spike do feed**

`spike/feed.ts` cria uma tabela `audit(seq bigint generated always as identity, tx_id xid8 default pg_current_xact_id(), body text)`. Ele abre a transação A, insere uma linha e não faz commit. Depois abre a transação B, insere, faz commit, e lê o feed com o limite `tx_id < pg_snapshot_xmin(pg_current_snapshot())`. Em seguida faz commit de A e lê de novo do mesmo cursor.

Esperado:
- a primeira leitura não mostra a linha de B (A segura o limite);
- a segunda leitura mostra A e B, nessa ordem de `tx_id`;
- nenhuma linha some com 50 transações concorrentes em ordem aleatória de commit.

Também meça se uma transação aberta em **outro banco do mesmo cluster** segura o limite. Crie um segundo banco, abra uma transação de escrita nele e leia o feed no primeiro.

- [ ] **Passo 3: Spike do checkpointer**

`spike/saver.ts` monta um grafo do LangGraph com um `interrupt()` e um `PostgresSaver`. O processo 1 roda até o interrupt e sai. O processo 2, com o mesmo `thread_id`, retoma com `Command({ resume })` e termina.

Esperado: o processo 2 termina o grafo com o valor da retomada.

- [ ] **Passo 4: Registre o resultado**

Escreva a seção "Resultado do spike" no spec, com:
- as duas respostas (sim ou não);
- se o limite do snapshot é global do cluster;
- as versões testadas.

Se uma premissa falhar, pare e leve o resultado ao usuário antes da tarefa 1.

- [ ] **Passo 5: Commit**

```bash
docker stop deepbots-spike
git add docs/superpowers/specs/2026-12-17-storage-backends-design.md
git commit -m "docs(spec): record the storage backends spike result"
```

---

### Task 1: gate de promises sem `await`

**Arquivos:**
- Crie: `eslint.config.js`
- Modifique: `package.json` (script `lint`, dependências de dev), `AGENTS.md` (seção Testes), os arquivos de `src/` que a regra apontar.

**Interfaces:**
- Produz: `pnpm lint`, que falha numa promise sem `await` em `src/`.

- [ ] **Passo 1: Instale e configure**

Instale `eslint`, `typescript-eslint` como dependências de dev. `eslint.config.js` aplica a `src/**/*.ts` só estas regras, com type information (`parserOptions.projectService: true`):
- `@typescript-eslint/no-floating-promises`: `error`
- `@typescript-eslint/no-misused-promises`: `error`

Script: `"lint": "eslint src"`.

- [ ] **Passo 2: Rode e corrija**

Run: `pnpm lint`
Esperado: lista as violações de hoje. Corrija cada uma com `await`, `void` explícito (só onde o código já descarta de propósito, com um comentário do motivo) ou `.catch`. Não mude comportamento.

- [ ] **Passo 3: Verifique**

Run: `pnpm lint && pnpm typecheck && env -u OPENAI_API_KEY pnpm test`
Esperado: tudo verde.

- [ ] **Passo 4: Documente**

Em `AGENTS.md`, seção Testes, troque "`pnpm typecheck` e `pnpm test` antes de cada commit" por "`pnpm typecheck`, `pnpm lint` e `pnpm test` antes de cada commit".

- [ ] **Passo 5: Commit**

```bash
git add eslint.config.js package.json pnpm-lock.yaml AGENTS.md src
git commit -m "build: fail on floating promises in src"
```

---

### Task 2: tipos, erros e a porta

**Arquivos:**
- Crie: `src/store/types.ts`, `src/store/errors.ts`, `src/store/port.ts`
- Modifique: `src/store/repos.ts` (importa e reexporta de `types.ts` e `errors.ts`, sem mudar comportamento)
- Teste: `tests/store/port.test.ts`

**Interfaces:**
- Produz:
  - `types.ts`: todos os `export type` de `repos.ts`, mais `BOT_ID`, `MCP_SERVER_ID`, `claimKey`, `eventClaimKey`.
  - `errors.ts`:
    - `class StoreError extends Error` (base, sem `detail` do driver);
    - `class StoreConflictError extends StoreError` (chave duplicada);
    - `class NotPendingError extends StoreError` (corrida perdida numa decisão);
    - `class SkillConflictError extends StoreError` (movida de `repos.ts`, mesma mensagem).
  - `port.ts`:
    - `type Async<R> = { [K in keyof R]: R[K] extends (db: any, ...a: infer A) => infer T ? (...a: A) => Promise<Awaited<T>> : never }`. É temporário, e a tarefa 13 troca por interfaces escritas.
    - `type Store = { bots: Async<typeof bots>; grants: …; globalPolicy; secretScopes; audit; runs; approvals; automations; automationRuns; eventRuns; mcpServers; mcpTools; mcpTokens; skills } & { atomic: AtomicOps; close(): Promise<void> }`.
    - `interface AtomicOps` com as assinaturas da tarefa 4. Nesta tarefa ela é declarada, ainda sem implementação.
    - `type FeedCursor = string`, `type FeedPage = { entries: { cursor: FeedCursor; entry: AuditEntry }[]; head: FeedCursor }`.

- [ ] **Passo 1: Teste**

`tests/store/port.test.ts`:
- `"SkillConflictError is a StoreError"`: `expect(new SkillConflictError("x")).toBeInstanceOf(StoreError)`.
- `"repos re-exports the moved types and values"`: `expect(repos.claimKey("a", 120_000)).toBe("a:2")` e `expect(repos.BOT_ID.test("bot-1")).toBe(true)`.

- [ ] **Passo 2: Implemente e rode**

Run: `pnpm typecheck && env -u OPENAI_API_KEY pnpm test`
Esperado: verde. Nenhum chamador muda nesta tarefa.

- [ ] **Passo 3: Commit**

```bash
git add src/store tests/store/port.test.ts
git commit -m "refactor(store): move store types and errors behind a port module"
```

---

### Task 3: adaptador SQLite inicial e a suíte de contrato

**Arquivos:**
- Crie: `src/store/sqlite/store.ts`, `tests/store/contract.ts`, `tests/store/sqlite.contract.test.ts`, `tests/helpers/store.ts`

**Interfaces:**
- Consome: `Store` (tarefa 2), o `repos.ts` de hoje.
- Produz:
  - `createSqliteStore(db: Db): Store`. Cada repositório é `wrap(repos.x, db)`, que chama a função síncrona e devolve `Promise.resolve`. `atomic` aponta para a implementação da tarefa 4. Nesta tarefa, cada método de `atomic` lança `new Error("not implemented")`.
  - `type StoreHarness = { store: Store; failAuditInserts(on: boolean): Promise<void>; close(): Promise<void> }`.
  - `defineStoreContract(name: string, make: () => Promise<StoreHarness>): void`.
  - `memStore(): { store: Store; db: Db }` em `tests/helpers/store.ts`, sobre `openDb(":memory:")`.
  - No SQLite, `failAuditInserts(true)` cria um trigger `TEMP` `BEFORE INSERT ON audit` com `RAISE(ABORT, 'audit insert failed')`. `failAuditInserts(false)` remove o trigger.

- [ ] **Passo 1: Testes do contrato (repositórios)**

Em `defineStoreContract`, um `describe(name)` com:
- `"audit is append-only"`: depois de um `append`, `audit.list` devolve a linha com `args` iguais. O harness ganha também `tryMutateAudit(): Promise<string[]>`, que tenta `UPDATE`, `DELETE` e `TRUNCATE` (no SQLite, `DELETE` sem `WHERE` faz o papel do `TRUNCATE`) e devolve as mensagens de erro. Todas precisam conter `append-only`.
- `"claims one slot per automation per minute"`: o mesmo caso de `tests/store.test.ts:36`, pela porta.
- `"grants add and remove are idempotent"` e `"global deny is listed"`: os casos de `tests/store.test.ts`, pela porta.
- `"runs list newest first"`: três runs começadas no mesmo milissegundo saem na ordem inversa de inserção.

- [ ] **Passo 2: Rode**

Run: `env -u OPENAI_API_KEY pnpm vitest run tests/store`
Esperado: PASS.

- [ ] **Passo 3: Commit**

```bash
git add src/store/sqlite tests/store tests/helpers/store.ts
git commit -m "test(store): add the store contract suite over an async SQLite adapter"
```

---

### Task 4: operações atômicas no SQLite

**Arquivos:**
- Crie: `src/store/sqlite/atomic.ts`
- Modifique: `src/store/sqlite/store.ts`, `tests/store/contract.ts`

**Interfaces:**
- Produz `AtomicOps`. Todos os métodos retornam `Promise`. `AuditDraft` é `Omit<AuditEntry, "seq" | "ts">`, e a operação preenche `ts`.

| Método | Comportamento |
|---|---|
| `startRun(r: { id: string; botId: string; threadId: string; initiator: string }, audit: AuditDraft): Promise<Run>` | grava a run `running` e o `run_start` |
| `finishRun(runId: string, status: RunStatus, error: string \| null, audit: AuditDraft): Promise<boolean>` | só se o status atual é `running` ou `waiting_approval`. `false` e nada gravado se não é |
| `pauseForApproval(runId: string, a: { botId; tool; args }, audit: { requested: AuditDraft; runEnd: AuditDraft }): Promise<Approval>` | aprovação `pending`, as duas linhas, run `waiting_approval` |
| `decideAndResume(approvalId: string, decision: "approved" \| "rejected", by: string, audit: { decision: AuditDraft; runStart: AuditDraft }): Promise<void>` | UPDATE condicional em `status = 'pending'`. Se nada muda, lança `NotPendingError` e não grava nada |
| `expireAndFinishRuns(cutoffIso: string, auditFor: (a: Approval, run: Run \| undefined) => AuditDraft[]): Promise<Approval[]>` | só as aprovações que o UPDATE condicional mudou. `auditFor` é puro |
| `sweepInterrupted(reason: string): Promise<Run[]>` | regra de `recovery.ts:17-31`, uma run por transação |
| `claimSlot(automationId: string, scheduledFor: number, expectedNextRunAt: number \| null, nextRunAt: number \| null): Promise<string \| null>` | compare-and-set em `next_run_at` e claim do minuto. Devolve a chave ou `null` |
| `skipSlots(automationId: string, audit: AuditDraft): Promise<void>` | auditoria do skip, condicional como em `scheduler.ts:223-227` |
| `settleAutomationRun(key: string, status: string, runId: string \| null, result: { automationId: string; ok: boolean; at: number; maxFailures: number \| null }, audit: AuditDraft[]): Promise<{ disabled: boolean }>` | fecha `automation_runs` só se está `claimed` ou `waiting_approval`, atualiza o contador e desliga a automação no limite, com `automation_disabled` |
| `receiveEvent(automationId: string, runId: string, at: number, replay: { key: string; expiresAt: number }, audit: AuditDraft): Promise<{ key: string } \| { busy: true } \| { replayed: true }>` | `replayed` se a chave existe e não venceu. `busy` se a automação já tem um claim de evento `claimed`, e então não grava a chave. Senão grava a chave, a auditoria e o claim |
| `addGrantsAudited(botId: string, caps: string[], by: string, audit: AuditDraft)` / `removeGrantsAudited(botId: string, caps: string[], audit: AuditDraft)` | grants e auditoria juntos |
| `addDenyAudited(capability: string, audit: AuditDraft)` / `addSecretScopeAudited(name: string, scope: string, audit: AuditDraft)` | as duas escritas de `audited` (`server.ts:252` e `:267`) |

Notas:
- `receiveEvent` precisa da tabela `hook_replay(key text primary key, expires_at integer not null)` e de `automation_runs.kind text not null default 'slot'`. Elas entram na migração `002` do SQLite, num `src/store/sqlite/migrations/002_events.sql`. Nesta tarefa o `openDb` ainda aplica o schema por `db.exec`. Aplique `002` logo depois do `schema.sql`, de forma idempotente.
- "Ocupada" para `busy` é: existe `automation_runs` com `kind = 'event'`, a mesma automação e `status = 'claimed'`. Isto substitui o `busy` de `scheduler.ts:349` para eventos. Para horários, o `busy` em memória continua até a fase 2.

- [ ] **Passo 1: Testes do contrato**

Para cada método, um caso que prova o efeito e a auditoria juntos. Mais estes casos, que valem para todo banco:
- `"audit failure leaves no write"`: com `failAuditInserts(true)`, `startRun`, `addGrantsAudited` e `receiveEvent` rejeitam, e `runs.get`, `grants.list` e `automationRuns.list` não mostram nada.
- `"two decisions on one approval: one wins"`: `Promise.allSettled([decideAndResume(id,"approved"), decideAndResume(id,"rejected")])`. Um fica `fulfilled`, o outro `rejected` com `NotPendingError`, e há uma linha de decisão no `audit`.
- `"expire races expire"`: duas `expireAndFinishRuns` em paralelo. A soma dos retornos é 1, e há uma linha `run_end` `expired`.
- `"expire races decide"`: `expireAndFinishRuns` e `decideAndResume` em paralelo. Exatamente um muda a aprovação.
- `"replay in parallel runs once"`: duas `receiveEvent` com a mesma chave em paralelo. Um `{ key }` e um `{ replayed: true }`.
- `"busy does not burn the replay key"`: com um claim de evento `claimed`, `receiveEvent` devolve `busy`. Depois do `settleAutomationRun` desse claim, a mesma chave devolve `{ key }`.
- `"late finish does not revive a swept run"`: `sweepInterrupted` e depois `finishRun(id,"ok")` devolve `false`, e o status continua `error`.

- [ ] **Passo 2: Rode para ver falhar**

Run: `env -u OPENAI_API_KEY pnpm vitest run tests/store`
Esperado: FAIL com "not implemented".

- [ ] **Passo 3: Implemente em `src/store/sqlite/atomic.ts`**

Cada método é um `db.transaction(() => { … })()` síncrono, sem `await`, que usa as funções de `repos.ts`. A auditoria e a escrita entram na mesma transação.

- [ ] **Passo 4: Rode**

Esperado: PASS.

- [ ] **Passo 5: Commit**

```bash
git add src/store tests/store
git commit -m "feat(store): add atomic store operations for the SQLite adapter"
```

---

## Regras das tarefas 5 a 8 (conversão dos chamadores)

Regras para as quatro tarefas:
- O `compose` (`main.ts:69`) cria `const store = createSqliteStore(db)` e passa `store` aos módulos convertidos, junto com o `db`, até a tarefa 9.
- Cada arquivo troca `repo.x(db, …)` por `await store.repo.x(…)`. Cada `db.transaction` do arquivo vira a operação atômica da tabela da tarefa 4, **no mesmo commit**.
- Os testes do arquivo passam a montar o módulo com `memStore()`. Eles podem continuar a preparar dados com o `repos.ts` sobre o `db` do `memStore()` até a tarefa 13.
- Um commit por grupo abaixo. Cada commit passa em `pnpm lint`, `pnpm typecheck` e nos testes.

### Task 5: API e hooks

**Arquivos:** `src/api/server.ts`, `src/scheduler/inbound.ts`, `src/cli/main.ts` (só se o formato de resposta mudar, o que não acontece nesta tarefa), `tests/api.test.ts`, `tests/inbound.test.ts`.

- `audited(...)` sai. As duas rotas usam `atomic.addDenyAudited` e `atomic.addSecretScopeAudited`.
- `recordAsyncFailure` (`server.ts:115-124`) usa `atomic.finishRun`.
- `POST /api/approvals/:id` troca a regex `/not pending/` (`server.ts:227`) por `err instanceof NotPendingError`.
- `POST /api/skills/:id` mantém `SkillConflictError` (agora de `errors.ts`).
- Em `inbound.ts`, só as leituras do store mudam nesta tarefa. O replay e o limite de taxa continuam em memória até as tarefas 7 e 9.

Commit: `refactor(api): use the async store port in the API and inbound hooks`

### Task 6: runner, varredura, política e fábrica

**Arquivos:** `src/bots/runner.ts`, `src/bots/recovery.ts`, `src/bots/factory.ts`, `src/policy/middleware.ts`, `src/policy/simulate.ts`, `src/telemetry/genai.ts` (só o getter), testes correspondentes.

- `runner.ts:108` e `:114` usam `atomic.startRun`. Os fins de run (`:117`, `:155`, `:280`, `:289`) usam `atomic.finishRun`. `:146` usa `decideAndResume`, `:192` usa `expireAndFinishRuns`, `:268` usa `pauseForApproval`.
- `runner.ts:247` e `:320` passam a usar `store.audit.runMark()` e `store.audit.toolCallsSince(runId, mark)`. Acrescente os dois métodos ao adaptador SQLite: a marca é `String(MAX(seq))`. Adicione os dois ao contrato.
- `recovery.ts` vira `sweepInterruptedRuns(store): Promise<number>` sobre `atomic.sweepInterrupted(INTERRUPTED)`.
- `middleware.ts:91-97`: `await store.audit.append(...)` dentro do `try`. A tool só roda depois do `await`.
- `factory.ts`: `secretsForCaps` e `mcpToolsOfStore` ficam `async`. `denialRule`, `resolveGates` e `simulatePolicy` recebem os dados já lidos e continuam síncronos. `knownSecrets` continua síncrono **só até a tarefa 10**, lendo do `db` direto.
- As travas por thread continuam no `WeakMap` até a tarefa 9.

Testes novos:
- `tests/policy.test.ts`: `"middleware: audit failure blocks the tool"`. Com `failAuditInserts(true)` no harness, uma tool com grant devolve erro, e o espião da tool tem zero chamadas.
- `tests/runner.test.ts`: `"two parallel decisions on one approval"`. Duas chamadas de `resume` em paralelo. Uma resolve, a outra rejeita com "not pending" (a API traduz para 409).

Commit: `refactor(bots): use atomic store operations in the runner and policy`

### Task 7: scheduler

**Arquivos:** `src/scheduler/scheduler.ts`, `src/scheduler/inbound.ts`, `src/scheduler/webhook.ts` (se ler o store), `tests/scheduler.test.ts`, `tests/inbound.test.ts`.

- `prepare` e `execute` (`scheduler.ts:127-173`, `:199`) usam `atomic.claimSlot`. Os caminhos de skip (`:223-227`) usam `atomic.skipSlots`.
- `settle` e `settleRun` (`:250-292`) usam `atomic.settleAutomationRun`. `setEnabled` mais `automation_disabled` (`:286-287`) entram nessa operação.
- `triggerEvent` (`:349-359`) recebe `replay: { key, expiresAt }` do inbound e usa `atomic.receiveEvent`. O `busy` em memória deixa de valer para eventos.
- `settleOrphans` continua igual, pela porta.
- Em `inbound.ts`, o `Map` `seen` sai. O `trigger` de `InboundDeps` passa a devolver `{ runId: string } | { busy: true } | { replayed: true }`, com o resultado de `receiveEvent`. `replayed` responde 401 com `event_rejected`, e `busy` responde 429, como hoje.

Testes novos:
- `"claimSlot: a stale next_run_at does not claim"`. Duas chamadas com o mesmo `expectedNextRunAt`, e só uma devolve a chave.
- `tests/inbound.test.ts`: `"same signed request twice in parallel runs once"`. Duas requisições iguais com `Promise.all`. Uma recebe 202, a outra 401, e há uma linha `event_rejected`.
- `tests/inbound.test.ts`: `"busy 429 keeps the signature usable"`. O primeiro envio recebe 429. Depois que a run anterior termina, o mesmo envio recebe 202.

Commit: `refactor(scheduler): use atomic store operations in the scheduler and hook replay`

### Task 8: arquiteto, host, MCP, memória e skills

**Arquivos:** `src/architect/tools.ts`, `src/architect/agent.ts`, `src/host/actions.ts`, `src/mcp/client.ts`, `src/mcp/hosted.ts`, `src/memory/memory.ts`, `src/memory/tools.ts`, `src/skills/tools.ts`, testes correspondentes.

- `architect/tools.ts:226` e `:247` usam `addGrantsAudited` e `removeGrantsAudited`.
- `architect/tools.ts:223-224`: os `caps.forEach(c => check…(…))` viram `for (const c of caps) await check…(…)`.
- **Memória na fase 1:** o arquivo continua. O spec move a memória para o store só na fase 3 (seção "A memória sai do disco"). `appendMemory` fica `async` e roda dentro de uma trava em memória por bot (`Map<botId, Promise>`), porque agora há um `await` entre a checagem do limite e a escrita. A trava vale porque a fase 1 é um processo só. A fase 3 troca isto por `memory.appendAudited`. A ordem de auditoria de `memory.ts` não muda.

Teste novo: `tests/memory.test.ts`: `"parallel appends never pass MEMORY_MAX_BYTES"`. Vinte `appendMemory` em paralelo com notas de 2 KiB sobre uma memória de 30 KiB. A soma final fica em no máximo `MEMORY_MAX_BYTES`, e as recusas têm linha de auditoria.

Commit: `refactor: use the async store port in architect, host, MCP, memory and skills`

---

### Task 9: `Backend`, `openBackend` e `MemoryCoordination`

**Arquivos:**
- Crie: `src/backend/backend.ts`, `src/backend/sqlite.ts`, `src/coordination/port.ts`, `src/coordination/memory.ts`
- Modifique: `src/config/env.ts`, `src/main.ts`, `src/bots/runner.ts`, `tests/helpers/e2e.ts`, `tests/config.test.ts`

**Interfaces:**
- `type Role = "all" | "api" | "worker"`.
- `interface Backend` como no spec (seção "A fábrica de backend"), com `roles` e `assertReady()`.
- `interface Fence { replicaId: string; token: number }`.
- `interface Coordination { withThreadLock<T>(threadId: string, fn: (fence: Fence) => Promise<T>): Promise<T>; takeRate(key: string, windowMs: number): Promise<{ count: number }>; close(): Promise<void> }`.
- `class MemoryCoordination implements Coordination`: a fila por thread de `runner.ts:88` e o balde de `inbound.ts:79`.
- `openBackend(cfg: Config): Promise<Backend>`. Nesta tarefa ela só aceita SQLite. Uma URL `postgres://` lança "Postgres ainda não suportado" até a tarefa 12.
- `Config` ganha `databaseUrl: string` (`DEEPBOTS_DATABASE_URL`, padrão `""`), `databaseMigrateUrl: string` (`DEEPBOTS_DATABASE_MIGRATE_URL`, padrão `""`), `role: Role` (`DEEPBOTS_ROLE`, padrão `"all"`) e `replicaId: string` (`DEEPBOTS_REPLICA_ID`, padrão `${hostname()}:${process.pid}`). Um `DEEPBOTS_ROLE` inválido lança erro na leitura do config.
- `compose(cfg, env, overrides)` passa a ser `async` e recebe o `Backend` (de `overrides.backend` ou de `openBackend`). O checkpointer vem de `backend.checkpointer()`. O `db` sai das dependências dos módulos. A partir daqui, só `src/store/sqlite/` e `src/backend/sqlite.ts` veem o `Db`.
- `main` recusa um papel que o backend não aceita, com a mensagem "O papel <role> não é aceito com o banco <kind>.".
- `inbound.ts` usa `coordination.takeRate` no lugar do `Map` `buckets`. O retorno `count` substitui `b.count`.

Testes:
- `tests/config.test.ts`: `"DEEPBOTS_ROLE defaults to all and rejects other values"`.
- `tests/backend.test.ts`: `"sqlite backend accepts only the all role"`: `[...backend.roles]` é `["all"]`.
- `tests/backend.test.ts`: `"thread lock runs one function at a time per thread"`: duas chamadas de `withThreadLock("t", …)`, e a segunda começa depois do fim da primeira. Um thread diferente não espera.

Commit: `feat(backend): add the Backend factory and in-memory coordination`

---

### Task 10: máscara em cache

**Arquivos:**
- Crie: `src/policy/secret-cache.ts`, `tests/secret-cache.test.ts`
- Modifique: `src/bots/factory.ts`, `src/main.ts`, `src/api/server.ts`, `src/bots/model.ts`, `src/host/actions.ts`, `src/scheduler/inbound.ts`, `src/mcp/client.ts`, `src/mcp/hosted.ts`, `src/config/env.ts`

**Interfaces:**
- `class SecretCache`:
  - `constructor(load: () => Promise<string[]>, statics: string[])`
  - `list(): string[]`: síncrono, devolve os estáticos mais o último carregamento.
  - `refresh(): Promise<void>`: se `load` falha, mantém a lista anterior.
  - `remember(value: string): void`
  - `start(intervalMs: number): void` e `stop(): void`.
- `resolveKnownSecret(ref: string, env: NodeJS.ProcessEnv, cache: SecretCache): string`: chama `resolveSecret`, faz `cache.remember(value)` e devolve o valor. Todos os pontos de `resolveSecret` fora de `config/` (a lista está em `factory.ts:107`, `:132`, `model.ts:13`, `host/actions.ts:129`, `inbound.ts:132`, `mcp/client.ts:94`, `mcp/hosted.ts:101`) passam a usar esta função, exceto os dois de `factory.ts`, que alimentam o próprio `load`.
- `databaseSecrets(url: string): string[]` em `env.ts`: devolve a senha da URL como texto puro, codificada e decodificada, sem repetidos e sem valores com menos de 4 caracteres. Os estáticos do cache incluem esses valores.
- O intervalo de atualização é 30 s. O cache também atualiza quando o feed de auditoria traz uma linha `secret_scope` ou de servidor MCP, pelo mesmo leitor do SSE. Na fase 1, com um processo só, a atualização depois da escrita local basta: as rotas que escrevem chamam `refresh()` depois do commit.
- `globalSecrets` deixa de devolver `[]` em erro (`factory.ts:140-142`). Ele devolve `cache.list()`.
- `main.ts:128` e `:160` mascaram o texto com `cache.list()` antes do `console.error`.

Testes:
- `"refresh failure keeps the previous list"`.
- `"remember makes a value maskable before any refresh"`.
- `"database password is masked raw, encoded and decoded"`: com a URL `postgres://u:p%40ss%2Fw0rd@h/db`, `maskSecrets` troca `p@ss/w0rd` e `p%40ss%2Fw0rd`.

Commit: `feat(policy): mask with a cached secret list that never empties on error`

---

### Task 11: adaptador Postgres

**Arquivos:**
- Crie: `src/store/postgres/*` (mapa de arquivos), `tests/helpers/postgres.ts`, `tests/store/postgres.contract.test.ts`
- Modifique: `package.json`

**Interfaces:**
- `createPostgresStore(pool: Pool): Store`, com as mesmas assinaturas do SQLite.
- `migratePostgres(migrateUrl: string, appRole: string): Promise<void>`: pega `pg_advisory_lock` numa chave fixa, aplica as migrações que faltam em `schema_migrations`, chama `PostgresSaver.setup()` e solta a trava.
- `checkPostgresReady(pool: Pool): Promise<void>`: lança erro com texto em português se faltam migrações, se o papel atual é dono do `audit`, ou se ele tem `UPDATE`, `DELETE` ou `TRUNCATE` no `audit`.
- `wrapPgError(err: unknown): StoreError`: `23505` vira `StoreConflictError`. Os outros viram `StoreError` com `message` sem `detail`, `where`, `hint` e parâmetros.
- `scrubNul(s: string): string`: troca `\u0000` por `�`. Todo texto gravado passa por ele.
- O parser de `int8` (OID 20) devolve `number` e lança se o valor passa de `Number.MAX_SAFE_INTEGER`. `COUNT(*)` usa `::int`.
- `startPostgres(): Promise<{ url: string; migrateUrl: string; stop(): Promise<void> }>` sobe `postgres:17` com dois papéis: `deepbots_owner` (dono) e `deepbots_app` (aplicação). `postgresSkipReason()` reusa `dockerSkipReason()`.

Migrações do Postgres (`001_init.sql` em diante), conforme o spec ("Os adaptadores" e "Papéis do banco e migração"):
- as tabelas de hoje, `hook_replay` e `automation_runs.kind`, com os tipos do spec (`*_at` e `*_json` em `text`, épocas em `bigint`, `enabled boolean`, `created_seq` identity);
- `audit.tx_id xid8 not null`, e o trigger `BEFORE INSERT` que força `tx_id = pg_current_xact_id()` e `seq` pela identity;
- trigger de linha que recusa `UPDATE` e `DELETE`, e trigger de statement que recusa `TRUNCATE`, todos com a mensagem `audit is append-only`;
- `GRANT INSERT (ts, bot_id, run_id, actor, initiator, kind, tool, args_json, decision, reason), SELECT ON audit TO <appRole>` e nenhum `UPDATE`, `DELETE` ou `TRUNCATE`;
- o índice parcial `skills_active_name` e os índices da seção "Os adaptadores" do spec;
- `ALTER ROLE <appRole> SET idle_in_transaction_session_timeout = '15s'` e `statement_timeout = '30s'`.

Operações atômicas do Postgres: cada uma é `BEGIN … COMMIT` num `PoolClient`, com a regra de trava da tabela do spec. `skills.propose` usa `pg_advisory_xact_lock(hashtext('skills:' || bot_id))`. `expireAndFinishRuns` usa `UPDATE … RETURNING`.

O feed ainda usa o `seq` nesta tarefa. A tarefa 12 troca.

Testes:
- `tests/store/postgres.contract.test.ts`: `defineStoreContract("postgres", …)` com `describe.skipIf(skip)`. O harness usa o papel `deepbots_app`. `failAuditInserts` cria e remove um trigger como `deepbots_owner`.
- Casos só do Postgres:
  - `"NUL in a tool result is stored as U+FFFD"`.
  - `"unique violation error has no detail"`: dois `mcpTokens` com o mesmo token. O erro é `StoreConflictError`, e `String(err)` não contém o token.
  - `"app role cannot write tx_id or seq"`: um `INSERT` com `tx_id` ou com `OVERRIDING SYSTEM VALUE` falha.
  - `"ready check refuses an owner role"`: `checkPostgresReady` com o papel dono lança.

Run: `env -u OPENAI_API_KEY pnpm vitest run tests/store`
Esperado: SQLite e Postgres passam (ou o Postgres é pulado com motivo, sem Docker).

Commit: `feat(store): add the Postgres store adapter with audit guards and role checks`

---

### Task 12: feed sem perda, `PostgresBackend` e trava de um processo

**Arquivos:**
- Crie: `src/backend/postgres.ts`
- Modifique: `src/store/port.ts`, `src/store/sqlite/store.ts`, `src/store/postgres/store.ts`, `src/backend/backend.ts`, `src/api/server.ts`, `src/cli/main.ts`, `web/src/api/sse.ts`, `web/src/api/client.ts`, `web/src/store/store.ts`, testes.

**Interfaces:**
- Porta: `audit.feed(after: FeedCursor, limit: number): Promise<FeedPage>`, `audit.feedHead(): Promise<FeedCursor>`, `audit.recent(filter: { botId?: string; limit?: number }): Promise<{ entries: AuditEntry[]; head: FeedCursor }>`. `audit.since` e `audit.maxSeq` saem.
- `parseFeedCursor(kind: "sqlite" | "postgres", raw: string): FeedCursor | null`. SQLite aceita `^\d+$`. Postgres aceita `^\d+\.\d+$` (`<tx_id>.<seq>`). Qualquer outro valor devolve `null`.
- Postgres: a consulta do feed e do `head` segue a seção "O feed de auditoria" do spec, com a comparação de linha e o limite `(xmin, 0)`. O `head` de `recent` sai do mesmo statement que as linhas.
- `GET /api/events`: `?after` ou `Last-Event-ID`. Cursor que não passa em `parseFeedCursor` recebe 400 com `{ error: "cursor inválido" }`. O `id` de cada evento é o cursor.
- `GET /api/audit`: devolve `{ entries, head }`. O `web/src/api/client.ts` e o CLI (`src/cli/main.ts:76`) passam a ler `entries`.
- UI: `sse.ts` guarda o último `id` como string. Num 400, a UI chama `/api/audit`, pega o `head` e reconecta. `store.ts:245-247` inicia o SSE com o `head`.
- `PostgresBackend`: `roles` é `{"all"}` nesta fase. A coordenação é a `MemoryCoordination`, porque a trava de um processo só garante uma réplica. A `PostgresCoordination` entra na fase 2. Na partida, `assertReady()` chama `checkPostgresReady` e pega `pg_try_advisory_lock` numa conexão dedicada que fica aberta. Sem a trava, lança a mensagem exata das restrições globais.
- `openBackend` aceita `postgres://`.
- CLI: `deepbots db migrate` chama `migratePostgres(cfg.databaseMigrateUrl, <papel da URL da aplicação>)`. Com SQLite, o comando informa que a migração roda na partida.
- A UI mostra "Os eventos ao vivo estão atrasados." quando o feed não avança e `GET /api/events/lag` devolve mais de 30 s. A rota devolve `{ lagMs }`, que é a idade da transação mais antiga que segura o limite (`now() - xact_start` em `pg_stat_activity`). No SQLite, `lagMs` é sempre 0.

Testes:
- Contrato: `"feed never skips a row committed out of order"`. No Postgres, o harness abre a transação A, insere e não faz commit. B insere e faz commit. O feed não mostra B. Depois do commit de A, o feed mostra A e B. No SQLite o caso roda em série e passa.
- Contrato: `"feedHead does not skip open transactions"`.
- `tests/api.test.ts`: `"events reject a malformed cursor with 400"` e `"audit returns entries and head"`.
- `web`: `"sse restarts from head after a 400"` (vitest do `web/`).
- `tests/backend.test.ts`: `"a second all process on the same Postgres refuses to start"`. Dois `openBackend` com a mesma URL. O segundo `assertReady()` rejeita com a mensagem exata.
- e2e de aceite (`tests/e2e/postgres.e2e.test.ts`, com `skipIf`): `compose` sobre o Postgres e o modelo roteirizado. Cria um bot, roda uma run com aprovação, fecha o `compose`, abre outro e retoma a aprovação. O feed mostra o `run_end` `ok`.

Commit: `feat(backend): add the Postgres backend, the gap-free audit feed and the single-process lock`

---

### Task 13: remover o `repos.ts` e fixar a porta

**Arquivos:**
- Modifique: `src/store/port.ts`, `src/store/sqlite/store.ts`, `src/store/sqlite/atomic.ts`, todos os testes que importam `repos.ts` (17 arquivos), `tests/skills.test.ts:236-239`, `README.md`, `AGENTS.md`
- Apague: `src/store/repos.ts`, `src/store/db.ts` (o `openDb` vai para `src/store/sqlite/`), `src/store/schema.sql` (vira `sqlite/migrations/001_init.sql` mais `002_events.sql`)

- `Async<…>` sai. `port.ts` declara uma interface escrita por repositório (`BotsRepo`, `GrantsRepo`, …), com as assinaturas que o tipo derivado produzia. Nenhum tipo do driver aparece.
- O SQL do SQLite passa de `repos.ts` para `src/store/sqlite/store.ts`.
- Os testes usam `memStore()` e a porta. Os que usam SQL direto (`tests/store.test.ts:31-32`, `policy.test.ts:152-225`, `simulate.test.ts:110-164`, `architect.test.ts:126` e `:363`) usam a porta ou o `tryMutateAudit` do harness.
- `tests/skills.test.ts:236-239` passa a exigir `UPDATE skills` só em `src/store/sqlite/` e `src/store/postgres/`.
- `README.md`: as variáveis `DEEPBOTS_DATABASE_URL`, `DEEPBOTS_DATABASE_MIGRATE_URL`, `DEEPBOTS_ROLE` e `DEEPBOTS_REPLICA_ID`, e o comando `deepbots db migrate`.
- `AGENTS.md`: a regra "Uma operação nova do store entra com um caso na suíte de contrato" na seção Testes, e a regra "Nenhuma transação síncrona do SQLite tem `await` dentro" nas convenções.

Run: `rg "store/repos|from \"better-sqlite3\"" src tests`
Esperado: só `src/store/sqlite/` e `src/backend/sqlite.ts` aparecem.

Run: `pnpm lint && pnpm typecheck && env -u OPENAI_API_KEY pnpm test && pnpm --dir web test && pnpm web:build`
Esperado: tudo verde.

Commit: `refactor(store): drop repos.ts and freeze the store port`

---

## Critério de aceite da fase 1

O spec define o critério, na seção "Ordem dos passos da fase 1". A tarefa 12 tem o e2e que prova a retomada com o Postgres. A tarefa 13 prova que todos os testes de hoje passam com o SQLite.
