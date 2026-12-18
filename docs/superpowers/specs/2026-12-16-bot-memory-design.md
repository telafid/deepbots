# Memória de longo prazo por bot

## Intenção

Um bot com a capacidade `memory` guarda notas entre execuções e threads: fatos, preferências do operador e o que aprendeu. Sem a capacidade, nada muda: nenhuma tool nova, nenhum texto novo no prompt.

## Decisão

- **Onde fica.** `<dataDir>/bots/<botId>/memory.md`, ao lado de `workspace/` e fora dele. O contêiner só monta `workspace/`, então as tools de arquivo do sandbox não alcançam a memória. Só as duas tools do host leem e escrevem o arquivo (modo 0600, aberto com `O_NOFOLLOW`).
- **Tools.** `memory_read()` devolve o conteúdo. `memory_append({ note })` anexa uma linha `- <ISO8601> <nota>`. A nota vira uma linha só (quebras viram espaço). Limites: 2 KiB por nota e 32 KiB no total. Acima do limite, a tool recusa com uma mensagem clara e não grava nada (sem corte silencioso).
- **Segredos.** A nota passa por `maskSecrets` com a lista global (`knownSecrets`) mais os segredos do bot antes de ir para o disco. A leitura (tool, prompt e API) mascara de novo, para cobrir um segredo que passou a existir depois da escrita.
- **Prompt.** No início da execução, se o bot tem `memory` nas capacidades efetivas, o conteúdo entra no fim do system prompt dentro de `<bot_memory>...</bot_memory>`, com um aviso de que é dado escrito pelo próprio bot antes e não instrução. Ocorrências do delimitador dentro das notas são neutralizadas na escrita e na injeção.
- **Política.** As duas tools passam pelo `PolicyMiddleware` como qualquer tool: allowlist, linha `tool_call` antes, span `execute_tool`. `memory` entra em `SIMPLE` e no mapa `BUILTIN` de `capabilities.ts`, então `toolNamesFor`, `resolveGates` e a checagem do arquiteto reconhecem `memory_read` e `memory_append`, e `approval:memory_append` funciona como para qualquer tool.
- **Auditoria.** Além da linha `tool_call` da política, `memory_append` grava uma linha `kind: "memory_append"` com a nota mascarada antes de escrever no arquivo (`decision: "ok"`), ou com `decision: "refused"` quando o limite recusa. Se a linha não grava, a nota não grava.
- **Concorrência.** Checagem de tamanho, auditoria e escrita são síncronas, então duas chamadas no mesmo processo não intercalam.
- **Capacidades efetivas.** Tools e bloco de prompt dependem das capacidades efetivas da execução, não do grant: a negação global e o `toolsAllow` tiram os dois juntos.
- **Subagentes.** Um subagente declarado com `memory` (dentro do grant do pai) recebe as duas tools sobre a mesma memória do bot. O prompt do subagente não recebe o bloco.
- **API.** `GET /api/bots/:id/memory` devolve `{ botId, content, bytes, maxBytes }`, mascarado. 404 se o bot não existe.

## Fora do escopo

- Tool do arquiteto para limpar ou editar a memória. Hoje o operador apaga o arquivo à mão.
- Página no console web.
- Compactação ou resumo automático quando a memória enche. O bot recebe a recusa e o operador decide.
- Busca semântica ou memória estruturada.

## Riscos

- **Segredo partido.** Um segredo dividido em duas notas escapa da máscara, que só casa o valor inteiro.
- **Injeção persistente.** Um texto hostil que o bot leu pode virar nota e voltar em toda execução. O bloco delimitado e o aviso reduzem o risco, mas não o eliminam. `approval:memory_append` dá ao operador o controle de cada escrita.
- **Um processo só.** A exclusão mútua vale dentro do processo, como a fila por thread.

## Atualização planejada (storage backends)

O spec `2026-12-17-storage-backends-design.md` move a memória do arquivo `memory.md` para a tabela `bot_memory` do store, em todos os modos. O limite, a ordem da auditoria e o caminho de leitura (máscara, `neutralize`, máscara) continuam. As regras de arquivo (modo 0600, `O_NOFOLLOW`, arquivo regular) deixam de valer quando a mudança entrar.

## Revisão de 2026-12-17

O bloco do prompt não usa mais uma regex sobre a tag. A nota passa por NFKC, perde os caracteres de formato (`\p{Cf}`), e todo `<`, `>` e as entidades HTML deles viram `‹` e `›`. A máscara de segredos roda antes e depois dessa normalização, porque a normalização pode remontar um segredo. A quebra NEL (U+0085) também vira espaço. A linha `ok` da auditoria só é gravada depois de abrir e checar o arquivo. Um arquivo que não é regular é recusado, sem caminho do host na mensagem.
