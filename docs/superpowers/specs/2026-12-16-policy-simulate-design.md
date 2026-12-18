---
type: spec
created: 2026-12-16
status: approved-by-goal
---

# Simulador de política e motivo da recusa

## Por quê

O operador concede capacidades sem ver o efeito. A política efetiva sai de quatro fontes (grant, negação global, `toolsAllow` da automação e o catálogo de tools MCP), e a regra `fs.write` sem `fs.read` é implícita. Quando uma tool é recusada, a auditoria diz só `not granted`, mesmo quando o motivo é a negação global ou o `toolsAllow`.

## Decisões

1. **Função pura em `src/policy/simulate.ts`.** Recebe o grant, a lista de negação global, o `toolsAllow` opcional, o catálogo MCP (`mcpToolsOf`) e um "e se" (`add`, `remove`). Devolve o grant simulado, as capacidades efetivas, os nomes de tools visíveis, as tools com aprovação e, para uma tool ou capacidade, `allowed | denied` com a regra que decidiu.
2. **Uma fonte de verdade.** A regra sai de chamadas a `effectiveCapabilities` com entradas ligadas e desligadas, uma de cada vez. O simulador não reimplementa a interseção nem a negação. A ordem é `not_granted` → `global_deny:<capacidade>` → `fs.write_requires_fs.read` → `narrowed_by_toolsAllow`. Uma tool permitida com `approval:<tool>` no grant volta `allowed` com regra `approval_required`.
3. **Tool para capacidade.** O nome de uma tool interna sai de `toolNamesFor([cap])`. O nome MCP (`<serverId>_<tool>`) é casado contra as capacidades MCP do grant expandido, nunca por divisão no `_` (ids podem ter `_`). Uma tool que nenhuma capacidade do grant desbloqueia é `not_granted`.
4. **"E se" sem gravar.** `add` e `remove` mudam uma cópia do grant, com o mesmo casamento exato de `grants.add/remove`. Nada é gravado: nem grant, nem auditoria.
5. **Rota** `POST /api/policy/simulate { botId, tool?, capability?, add?, remove?, toolsAllow? }`. Só leitura. Toda capacidade passa por `parseCapability` (400 se inválida). A resposta passa por `maskSecrets`. Erros em português.
6. **Motivo na auditoria.** `PolicyOptions` ganha `denialRule?: (tool) => string`. O middleware não importa o simulador. A fábrica passa um callback que chama o simulador com o grant, a negação global e as capacidades da execução como `toolsAllow` (a fábrica não conhece o `toolsAllow` original; as capacidades da execução já são `grant ∩ toolsAllow − negação`). A recusa continua igual: `opts.allowed` é a única autoridade. Se o callback falhar ou responder "permitido" para uma tool recusada (por exemplo `task` sem subagentes, ou uma tool com aprovação tirada de um subagente), o motivo cai para `not_granted`. O arquiteto não passa callback e grava `not_granted`.
7. **CLI** `simulate <botId> <tool|capacidade> [--add cap] [--remove cap]`. Se o alvo é uma capacidade válida, vai como `capability`; senão, como `tool`. `--add` e `--remove` aceitam repetição e listas com vírgula.

## Fora do escopo

- Simular o arquiteto (as tools dele vêm do código, não de grant).
- Simular subagentes. Numa recusa dentro de um subagente, o motivo usa as capacidades do subagente como `toolsAllow`.
- Tools dos itens 2, 3 e 6: o simulador tira nomes de tools só de `toolNamesFor` sobre o grant, sem lista fixa. Depois do merge, elas funcionam assim que esses itens as registrarem em `capabilities.ts`.
- UI no console.

## Riscos

- Divergência entre simulador e execução. Mitigação: o simulador usa `effectiveCapabilities` e `toolNamesFor`, as mesmas funções da fábrica. A remapeação de aprovação por nome MCP curto é injetada (`resolveGates` da fábrica) na rota.
- Um servidor MCP externo com grant `mcp:<s>/*` e sem catálogo expande para nada, também na execução. O simulador responde `not_granted`, o que bate com a execução.
- O texto da regra pode citar uma capacidade da negação global. Capacidades não guardam segredos, mas a resposta e a auditoria são mascaradas mesmo assim.

## Revisão de 2026-12-17

Regras novas: `no_subagents_declared` (o bot não declara subagentes, então `task` não existe) e `subagents_not_covered` (a mudança simulada deixa um subagente declarado fora do grant e o bot não roda). A resposta da rota traz `runnable` e `problems`. O resolvedor padrão de gates segue o `resolveGates` do factory. Num subagente, `not_granted_to_subagent` vale só quando o pai tem a tool. Se o `toolsAllow` da automação tirou a tool, o rótulo continua `narrowed_by_toolsAllow`.
