# Login OAuth para servidores MCP externos e a tela de conexões

## Intenção

Muitos servidores MCP remotos pedem um login OAuth no navegador, e não um token fixo. Hoje o deepbots só aceita um Bearer fixo lido do `.env` (`authSecretRef`), e esse token expira sem refresh. O objetivo é este fluxo: o arquiteto registra o servidor, a conversa mostra um card "Conectar", o operador faz o login no navegador, volta, e a conversa segue. Uma tela nova lista todos os servidores MCP com o estado da conexão.

## Objetivos

- O operador conecta um servidor MCP com OAuth (Authorization Code com PKCE) sem copiar token nenhum.
- O host renova o token sozinho. O bot nunca vê o token.
- Uma tela "Conexões" lista os servidores MCP, o estado de cada um e os bots que os usam.
- O operador refaz o login de um servidor expirado com um clique, no card da conversa ou na tela.

## Fora do escopo

- Criar, editar ou apagar um servidor pela tela. Isso continua com o arquiteto.
- Um login por bot ou por usuário final. Um servidor tem um login só, o do operador.
- O fluxo device code, o login pela CLI e o botão "Desconectar".
- Várias réplicas ao mesmo tempo. A fase 1 do storage roda um processo só (trava de processo). O desenho guarda todo o estado no banco para não bloquear a fase 2.

## Anti-objetivos (o que é falha mesmo com tudo funcionando)

- O token aparece num log, numa resposta da API, no SSE, num span ou no sandbox.
- O arquiteto, ou um bot, consegue iniciar o login ou completar o consentimento.
- O callback aceita um `state` de outro servidor, um `state` velho ou um `state` já usado.
- A página do callback mostra um parâmetro da URL sem escapar.

## Abordagens consideradas

1. **Login pela UI, token cifrado no banco (escolhida).** O host faz o fluxo com o `OAuthClientProvider` do SDK oficial e guarda os tokens. Custa uma tabela, duas rotas e um card. É o único caminho com refresh automático.
2. **Token de outro cliente num segredo do `.env`.** Funciona hoje, sem código. O token expira em minutos ou horas, e o operador repete a cópia à mão. Serve só como teste.
3. **Login pela CLI com redirect em loopback.** Menos UI, mas o operador sai da conversa para o terminal, e o pedido é o card na conversa.

## Desenho

### Biblioteca

`@langchain/mcp-adapters` 2.0.3 aceita `authProvider: OAuthClientProvider` em cada servidor. O provider vem de `@modelcontextprotocol/client` 2.5.0, que já está no lockfile como dependência transitiva. Ele entra no `package.json` como dependência direta, na mesma versão. A função `auth()` do SDK faz a descoberta (RFC 9728 e RFC 8414), o registro dinâmico de cliente (DCR), o PKCE, a troca do `code` e o refresh. O deepbots implementa só o provider: onde guardar e de onde ler.

### Dados

`mcp_servers` ganha a coluna `auth`: `none`, `secret` ou `oauth`. A migração preenche `secret` onde `auth_secret_ref` existe e `none` no resto.

Tabela nova `mcp_oauth`, uma linha por servidor com `auth = oauth`:

| coluna | conteúdo |
|---|---|
| `server_id` | chave, referência a `mcp_servers` |
| `status` | `login_required`, `connected`, `expired` ou `error` |
| `scopes` | os escopos pedidos no `connect_mcp_server`, ou nulo |
| `client_info` | o `client_id` (e o `client_secret`, se o DCR devolver um), cifrado |
| `redirect_uri` | o redirect usado no registro, para registrar de novo quando ele mudar |
| `discovery` | o estado da descoberta do SDK (URL do servidor de autorização), em claro |
| `tokens` | access token, refresh token e expiração, cifrados |
| `version` | inteiro, sobe a cada gravação de `tokens` |
| `expires_at`, `connected_at`, `updated_at` | datas |
| `last_error` | texto curto e mascarado |

Tabela nova `mcp_oauth_pending`: `state` (chave, 32 bytes aleatórios em base64url), `server_id`, `code_verifier` cifrado, `created_at`. Um `state` vale 10 minutos e serve uma vez só.

As operações novas do store entram na suíte de contrato (`tests/store/contract.ts`), nos dois adaptadores:

- `mcpOAuth.get(serverId)` e `mcpOAuth.list()`.
- `atomic.markOAuth(serverId, status, lastError, audit, onlyFrom?)`: muda o `status` para `error` ou `expired` com a linha de auditoria.
- `mcpOAuth.saveTokens(serverId, tokens, expectedVersion)`: grava só se `version` ainda é `expectedVersion`. Senão devolve `LostRace`.
- `mcpOAuth.saveClient(serverId, clientInfo, redirectUri)`, `mcpOAuth.saveDiscovery(serverId, discovery)`.
- `mcpOAuth.putPending(pending)`: guarda o `state` como o único login pendente do servidor. Os `state` mais antigos do mesmo servidor saem junto, então a aba que sobrou de um início anterior cai na página genérica e não muda nada.
- `atomic.consumeOAuthState(state, now)`: apaga e devolve a linha numa transação só se ela existe e tem menos de 10 minutos. Duas chamadas com o mesmo `state` dão uma linha e um `undefined`.

### Cifra

AES-256-GCM com a chave `DEEPBOTS_OAUTH_KEY` (32 bytes em hex) do `.env`, lida em `src/config/env.ts`. O `make env` gera a chave como gera as senhas do Postgres. Sem chave, `connect_mcp_server` com `auth: "oauth"` falha com uma mensagem clara, e um servidor OAuth já registrado fica de fora do run, com aviso.

### Fluxo

1. **Registro.** `connect_mcp_server` ganha o campo `auth: "none" | "secret" | "oauth"` (padrão: `secret` com `authSecretRef`, senão `none`). `oauth` com `authSecretRef` é erro. A tool continua sujeita à aprovação humana, como hoje. Com `oauth`, ela cria o servidor e a linha `mcp_oauth` em `login_required`, e devolve `{ serverId, auth: "oauth", status: "login_required" }`. O prompt do arquiteto diz: peça ao operador para clicar em "Conectar" no card, e pare.
2. **Card na conversa.** `TurnView` mostra um `McpConnectCard` quando um `tool_result` de `connect_mcp_server` traz `auth: "oauth"`. O card lê o estado ao vivo da lista de servidores do store da UI, e não do resultado da tool. Assim ele vira "Conectado" sozinho e mostra "Reconectar" quando expira.
3. **Início.** O botão chama `POST /api/mcp-servers/:id/oauth/start` (rota do operador, com o token da API). O host grava a linha de auditoria `mcp_oauth` com `decision: "started"` antes da ação. Depois roda `auth()` do SDK. O provider guarda o `code_verifier` e o `state` em `mcp_oauth_pending` e captura a URL de autorização em vez de redirecionar. A rota devolve `{ authorizationUrl, authorizationHost }`.
4. **Consentimento.** Depois do `start`, o card mostra "Você vai entrar em `<authorizationHost>`" e um botão "Abrir login", que abre a URL numa aba nova. O segundo clique é um gesto direto do operador, e o navegador não bloqueia a aba. O host aparece porque o servidor de autorização vem dos metadados do servidor MCP, que é externo: um servidor hostil pode apontar para uma página de phishing.
5. **Callback.** `GET /oauth/callback`, fora de `/api/*`, sem o token do operador, como `/hooks/:id`. A ordem da checagem:
   1. `state` presente e com o formato certo.
   2. `consumeOAuthState` devolve a linha. Senão, página genérica de erro.
   3. Se a URL traz `error`, o servidor vai para `error`, a auditoria grava o código mascarado e cortado, e a página mostra o erro genérico.
   4. `auth()` troca o `code` pelos tokens. O provider grava os tokens, o servidor vai para `connected`, e a auditoria grava `decision: "connected"`.
   5. A página diz "Conectado. Pode fechar esta aba e voltar para a conversa." e tenta `window.close()`.

   A página nunca mostra um parâmetro da URL. O `redirect_uri` é `${DEEPBOTS_PUBLIC_URL}/oauth/callback`. `DEEPBOTS_PUBLIC_URL` tem o padrão `http://localhost:<apiPort>`, e a RFC 8252 aceita `http` em loopback.
6. **Execução.** Em `src/mcp/client.ts`, um servidor com `auth = oauth` e `status = connected` entra no `MCPAdapter` com um `authProvider` sobre o store, e sem header `Authorization`. Um servidor em outro estado fica de fora, com o aviso `mcp server <id> skipped: login required`, igual ao caso do segredo sem escopo.
7. **Refresh.** O SDK renova o token quando ele expira ou quando o servidor devolve 401. `saveTokens` grava com a `version` lida. Se perde a corrida, relê e usa o token gravado pela outra chamada. Se o refresh falha com `invalid_grant`, o servidor vai para `expired`, a auditoria grava `decision: "expired"`, e o card e a tela mostram "Reconectar". O mesmo vale para qualquer outro código OAuth definitivo (`invalid_client`, `invalid_scope`, `unsupported_grant_type` e os demais). Um código transitório (`temporarily_unavailable`, `server_error`, `too_many_requests`) ou uma falha de rede deixa o servidor em `connected`, e a chamada falha com "falha temporária ao renovar o login em `<serverId>`; tente de novo". Todas as chamadas de um servidor que recebem 401 ao mesmo tempo, num run ou em vários, esperam o mesmo refresh.

### Cliente, escopos e emissor

- **Só DCR na v1.** Se o servidor de autorização não oferece registro dinâmico, o `start` falha, o servidor vai para `error` com a mensagem "o servidor de autorização não aceita registro dinâmico de cliente". Um `client_id` fixo por servidor fica para depois.
- **Escopos.** O padrão é o escopo do `WWW-Authenticate` do servidor MCP, senão o `scopes_supported` dos metadados, como o SDK já faz. `connect_mcp_server` aceita um campo opcional `scopes` (lista) que substitui o padrão. Se a resposta não traz refresh token, o servidor vai para `expired` em `expires_at`, e o card mostra "Reconectar".
- **Emissor fixo.** O primeiro login grava o `issuer` do servidor de autorização em `discovery`. Se uma descoberta depois devolve outro `issuer`, o host não manda token nem `client_info` para ele. O servidor vai para `error`, e só um login novo do operador aceita o emissor novo.
- **Rede da descoberta.** As buscas do SDK passam por um `fetch` próprio que recusa URL fora de `https` (menos o loopback dos testes) e recusa redirect. A `authorizationUrl` que volta para a UI também precisa ser `https`. O bloqueio de IP privado fica fora desta versão.

### Execução e falha no meio de um run

Se o refresh falha durante um run, a chamada da tool falha com a mensagem mascarada "login expirado em `<serverId>`: peça ao operador para reconectar". O run continua, e as próximas chamadas a esse servidor falham do mesmo jeito. O run não pausa.

### O que o arquiteto vê

- `list_capabilities` mostra o `auth` de cada servidor externo. Num servidor OAuth também mostra o `status` de `mcp_oauth`, e `hasAuth` é verdadeiro só com `connected`. Antes desta regra, `hasAuth` olhava só `authSecretRef`, e um servidor OAuth conectado aparecia como não autenticado. Num servidor com `authSecretRef`, `hasAuth` é verdadeiro só quando `secret_scopes` libera o segredo para `mcp:<serverId>`. Sem essa liberação, o run de um bot pula o servidor, e `list_capabilities` mostra `secretAllowed: false` e o comando `deepbots secret-scope <NOME> mcp:<serverId>` para o operador. O arquiteto não libera segredos.
- `list_mcp_server_tools(serverId)` conecta no servidor pelo mesmo caminho do run de um bot (`buildBotMcpTools` com `mcp:<serverId>/*`): o segredo depois da checagem de `secret_scopes`, ou os tokens OAuth. Ela devolve nome, descrição (até 300 caracteres) e capacidade de cada tool. Com mais de 40 tools e sem `query`, ela devolve só os nomes, para não encher o contexto do modelo. Com `query`, ela filtra as tools cujo nome ou descrição contém alguma das palavras. Ela só lê e não concede nada. Não pede aprovação, porque o operador já aprovou o servidor no `connect_mcp_server`. A resposta passa pela máscara do policy middleware como toda tool do arquiteto. Se o servidor não pode ser usado, a tool falha com o motivo do skip.

### Segredos e máscara

- Todo access token e refresh token entra no `SecretCache`: `remember()` na hora em que o provider o grava ou o lê, e o `load` do cache inclui os tokens decifrados de `mcp_oauth`. Assim o `maskSecrets` cobre auditoria, API, SSE e spans.
- A escolha do escopo não muda: o login do operador é o consentimento daquele servidor, e nenhum `secret_scopes` extra é necessário. O grant `mcp:<serverId>/<tool>` continua sendo a única porta de um bot.
- Toda URL que a descoberta busca precisa ser `https`, menos o loopback dos testes (`allowLocalHttpMcp`).

### Tela "Conexões"

- Item novo no `NavRail`, ícone de tomada, rótulo "Conexões". O selo conta os servidores em `login_required`, `expired` ou `error`.
- `GET /api/mcp-servers` devolve, por servidor: `id`, `name`, `kind`, `scope`, o host da `url`, `auth`, o nome do segredo (para `secret`, nunca o valor), `status`, `connectedAt`, `expiresAt`, o número de tools (hospedados) e os bots cujo grant cita o servidor. Nunca devolve token, `client_info` ou `code_verifier`.
- Um card por servidor, com o selo de estado. Servidores OAuth fora de `connected` mostram "Conectar" ou "Reconectar", que chama a mesma rota `start`. Nenhuma outra ação.
- A UI atualiza a lista quando o SSE traz uma linha `mcp_oauth`, ou um `tool_result` de `connect_mcp_server`.

### Auditoria

Um tipo novo de linha, `mcp_oauth`, com `tool` igual ao `serverId`, `botId` nulo e `initiator: "manual"`. O tipo entra na união `AuditKind` e na checagem dos dois esquemas. A linha vem antes da ação:

- `started`, `actor: operator`: gravada antes de `auth()` no `start`.
- `exchange`, `actor: operator`: gravada no callback, depois de consumir o `state` e antes da troca do `code`.
- `connected` e `failed`: gravadas na mesma transação que muda o `status` e os tokens (`atomic.finishOAuthLogin`, operação nova da suíte de contrato).
- `expired`, `actor: bot`, com o `botId` do run e `runId` nulo: gravada na mesma transação que muda o `status` (`atomic.expireOAuth`).

O `saveTokens` do provider trata o `LostRace` sozinho: relê a linha e usa o token gravado. O SDK não fica sabendo da corrida.

## Testes

- Suíte de contrato: as operações de `mcpOAuth` e `consumeOAuthState` (uso único, expiração de 10 minutos, `LostRace` em `saveTokens`).
- Rota de callback: `state` desconhecido, expirado, reusado e de formato errado dão a mesma página genérica. Um parâmetro com HTML não aparece na página.
- Um teste de ponta a ponta com um servidor de autorização falso e um servidor MCP falso em `127.0.0.1`: registro, start, callback, chamada de tool, expiração forçada, refresh, e o token nunca aparece no `audit` nem na resposta da API.
- UI: o mapa de estado para rótulo e botão do card.

## Decisões do construtor

- O nome "Conexões" para a tela e o texto exato dos cards.
- O botão "Reconectar" entrou porque reusa a rota `start` e custa só um botão.
- A forma do provider em código (uma classe ou uma função que monta o objeto).
- Decididas na revisão, sem consulta ao operador: só DCR na v1, o emissor fixo no primeiro login, o `fetch` sem redirect, a falha da tool sem pausa do run, e a ordem das linhas de auditoria.
