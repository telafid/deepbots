# AGENTS.md

deepbots é uma POC de plataforma de bots com zero trust. Um arquiteto cria bots (agentes LangChain JS com middleware do deepagents). Cada bot roda num sandbox Docker sem rede, e todo acesso é um grant explícito. O README explica o uso. Este arquivo guarda o que o código não conta.

## Regras de segurança

Estas regras são o produto. Uma mudança que enfraquece uma delas é um bug, mesmo com os testes verdes.

- **Segredos.** Um segredo só aparece por referência (`secret:NOME`, ou `Bearer secret:NOME` num header). O valor é resolvido no host, só depois da checagem de escopo (`secret_scopes`). Todo texto que sai do processo passa por `maskSecrets` com a lista global (`knownSecrets`): auditoria, respostas da API, SSE e atributos de span.
- **Grants.** Um grant vazio não concede nada, e a negação global vence. A mudança de capacidade passa pelo arquiteto e pela aprovação humana. Nenhum código aprova em nome do operador.
- **Auditoria.** A tabela `audit` é append-only, e a linha de auditoria é gravada antes da ação (sem linha, sem ação). Escritas que precisam andar juntas ficam numa transação.
- **Sandbox.** O contêiner roda com `NetworkMode: none`, rootfs somente leitura, `CapDrop ALL` e um único bind: o workspace do próprio bot. O acesso à rede passa pelo host (`host.git:*`) ou por tools MCP hospedadas com `allowedHosts`.
- **Configuração.** Só `src/config/env.ts` lê `process.env`. Os outros módulos recebem `env` ou `Config` por parâmetro.

## Traces

Os spans seguem a convenção GenAI do OpenTelemetry (`invoke_agent`, `chat`, `execute_tool`, atributos `gen_ai.*`). O handler é próprio (`src/telemetry/genai.ts`); não troque por OpenInference ou pelo bridge do LangSmith, que usam outros nomes. O custo vem do cabeçalho `x-litellm-response-cost` do gateway, ligado à resposta pelo `id` (`src/telemetry/cost.ts`). Atributos de texto são mascarados e cortados em 32 KiB; a lista de mensagens guarda as mais novas.

## Testes

- `pnpm typecheck`, `pnpm lint` e `pnpm test` antes de cada commit. Escreva poucos testes, só onde a lógica pode quebrar sem aviso.
- `pnpm test` também roda `tests/e2e/` quando o Docker está disponível. Se a imagem `deepbots-sandbox:dev` não existir, `tests/global-setup.ts` a cria; uma imagem que já existe é reusada, então, depois de mudar o Dockerfile, apague-a com `docker rmi -f deepbots-sandbox:dev` e rode `pnpm test`, que a recria com o uid do host (no Linux, `pnpm sandbox:build` sozinho usa o uid 1000, e a suíte do sandbox falha se o seu for maior). A suíte do gateway roda quando `OPENAI_API_KEY` está no ambiente e gasta dinheiro de verdade: rode `pnpm test` num shell sem o `.env` carregado.
- A UI (`web/`) tem `package.json` e lockfile próprios: `pnpm --dir web install`, `pnpm --dir web test`, `pnpm web:build`. A API serve `web/dist` em `/`.
- Uma operação nova do store entra com um caso na suíte de contrato (`tests/store/contract.ts`), que roda contra o SQLite e o Postgres.

## Rodar localmente

- O servidor lê o `.env` só na hora em que inicia. Depois de mudar o `.env` ou o código, reinicie o `pnpm dev`.
- A CLI precisa do ambiente carregado: `set -a && . ./.env && set +a`. No zsh, ponha aspas em todo padrão com `*`.
- Imprima o `.env` só como `<set>` ou `<empty>`. Ele guarda chaves reais.

## Convenções

- Código, nomes e comentários em inglês. Textos para o operador (CLI, UI, README) em português do Brasil.
- Decisões de desenho ficam em `docs/superpowers/specs/`. Leia o spec da área antes de mudar uma fronteira (runner, política, MCP, API).
- Nenhuma transação síncrona do SQLite tem `await` dentro. A operação atômica faz tudo num `db.transaction` síncrono e só depois devolve a `Promise`.
