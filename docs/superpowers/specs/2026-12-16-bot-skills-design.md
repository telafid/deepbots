---
type: spec
created: 2026-12-16
status: approved-by-goal
---

# Skills propostas pelo bot, ativadas só por aprovação humana

## Por quê

Um bot que resolve uma tarefa difícil esquece como fez. Na próxima vez, ele refaz o caminho. Uma skill guarda esse caminho como texto: nome, descrição e um corpo em markdown. O bot propõe a skill, e ela só vale depois que o operador aprova. A ideia é a mesma do OpenBot da CopilotKit, em que o bot rascunha uma skill e ela só é salva depois que a pessoa aprova um card.

Diagnóstico: o bot não tem memória de procedimento entre execuções. Também não pode ganhar uma, porque um texto que o bot escreve para si mesmo é um vetor de injeção de prompt persistente.

## Regra central

**Uma skill é só texto.** Ela nunca concede, amplia ou referencia uma capacidade de um jeito que a plataforma respeite. Carregar uma skill não muda a política efetiva: os grants, a negação global, os `approval:` e as tools que o modelo vê continuam iguais. Se o corpo diz "use `execute`" e o bot não tem `shell`, a chamada é negada e auditada como `tool_denied`, como qualquer outra. Um teste prova isso.

## Decisões

1. **Capacidade `skills`.** Entra no `SIMPLE` do parser e no mapa `BUILTIN`, para que `approval:propose_skill` (e as outras duas) seja um gate válido. Sem ela, nenhuma das três tools existe. A negação global `skills` e o `toolsAllow` de uma automação removem a capacidade como removem qualquer outra.
2. **Três tools próprias, não o middleware `skills` do deepagents.** O `createSkillsMiddleware` lê arquivos `SKILL.md` de um backend (o sandbox ou o disco) e aceita `tools` por skill. Com o sandbox como backend, um bot com `fs.write` escreveria uma skill "ativa" sem aprovação. Um resolver de `tools` por skill faria da skill uma forma de conceder tool. O spec da POC já exclui os defaults de `skills` do deepagents. Três tools pequenas sobre uma tabela são mais simples e mantêm a aprovação no banco:
   - `list_skills()`: nome e descrição das skills **ativas** deste bot.
   - `load_skill({ name })`: corpo de uma skill ativa deste bot, dentro de um bloco `<skill-reference>` marcado como dado de referência. A sequência de fechamento é neutralizada dentro do corpo, para que ele não saia do bloco.
   - `propose_skill({ name, description, body })`: grava a skill como `pending`.
3. **Limites da proposta.** O nome segue `[a-z0-9-]{1,48}`, a descrição tem até 300 caracteres e o corpo até 16 KiB (bytes UTF-8). Cada bot tem no máximo 20 skills pendentes. Os segredos conhecidos (`knownSecrets` mais os do bot) são mascarados na descrição e no corpo antes de gravar. A saída de `list_skills`, `load_skill` e `GET /api/skills` é mascarada de novo, porque um segredo pode ser registrado depois.
4. **Conflito de nome.** A proposta é recusada se já existe uma skill pendente ou ativa com o mesmo nome no mesmo bot. Um índice único parcial em `(bot_id, name) WHERE status = 'active'` é a última barreira: se a aprovação bater nele, a rota responde 409.
5. **Aprovação só humana.** `POST /api/skills/:id { decision: "approve" | "reject" }` com o token de operador. Uma skill recusada libera o nome para uma nova proposta. Responde 404 para id desconhecido, 409 para skill já decidida e 400 para `decision` inválida, como `/api/approvals/:id`. Nenhuma tool do bot e nenhuma tool do arquiteto aprova. Um teste varre `src/` e confirma que `skills.decide(` só aparece na rota.
6. **Auditoria.** A proposta e a linha `skill_proposed` ficam numa transação, com a auditoria primeiro. A decisão e a linha `skill_decided` também. A linha guarda id, nome, descrição e tamanho do corpo, nunca o corpo. A tool `propose_skill` também passa pelo middleware de política, que grava `tool_call` antes de rodar. Essa linha guarda os argumentos mascarados, com o corpo, antes da checagem de tamanho. É o comportamento de toda tool e não muda aqui.
7. **Prompt.** Os corpos nunca entram no prompt de sistema, e o prompt de sistema não muda. A descrição da tool `list_skills` traz uma linha curta com os nomes das skills ativas (até 20), para o bot saber que pode chamar `load_skill`.
8. **Só o bot principal.** Subagentes não recebem as tools de skill, mesmo que a lista deles traga `skills`. É a escolha conservadora; se fizer falta, entra depois.

## Tabela

`skills`: `id`, `bot_id`, `name`, `description`, `body`, `status` (`pending`, `active`, `rejected`), `proposed_run_id`, `created_at`, `decided_at`, `decided_by`.

## Rotas e CLI

- `GET /api/skills?status=pending&botId=<id>` (os dois filtros são opcionais).
- `POST /api/skills/:id { decision }`.
- `pnpm cli skills [--pending] [--bot <id>]`, `pnpm cli skill-approve <id>`, `pnpm cli skill-reject <id>`.

## Fora do escopo

- Editar ou substituir uma skill ativa. Para trocar, o bot propõe um nome novo. Desativar uma skill aprovada também fica de fora.
- Tela no console web. O operador usa a CLI ou a API.
- Skills compartilhadas entre bots.
- Expiração de propostas pendentes.

## Riscos

- **Injeção persistente.** Uma skill aprovada volta ao contexto em toda execução que a carrega. Mitigações: aprovação humana, bloco marcado como dado, corpo limitado e a regra de que nada na skill muda a política. O operador ainda precisa ler o corpo antes de aprovar.
- **Conflito no merge.** A união de `AuditEntry["kind"]` e o `SIMPLE` do parser são editados também pelos itens 2 e 5. O conflito é trivial: some as linhas.

## Revisão de 2026-12-17

`load_skill` usa um bloco com id aleatório (`<skill-reference id="...">` e o fechamento com o mesmo id). Qualquer grafia da tag no corpo (sublinhado, espaço, traços Unicode, NFKC, caracteres de formato) é neutralizada, e a saída é mascarada de novo depois da normalização. Os nomes ativos na descrição de `list_skills` também são mascarados. Subagentes não recebem os nomes das tools de skill no conjunto permitido: uma chamada vira `tool_denied`.
