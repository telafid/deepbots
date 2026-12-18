---
type: spec
created: 2026-12-16
status: spike
---

# Navegador no host (spike do item 6)

## Diagnóstico

O bot não tem rede (`NetworkMode: none`) e isso não muda. Hoje ele só alcança a web por `host.git` ou por tools MCP hospedadas, e nenhuma das duas lê uma página que exige JavaScript. O que falta não é um navegador: é um navegador cujo tráfego passe pelo mesmo crivo de política que o resto do host.

## Intenção

Provar, com o menor código possível, que um Chromium rodando no host pode ser dirigido pelo bot sem abrir uma rota para a rede interna nem para hosts fora do grant. Não é a feature completa.

## Decisões

1. **Capacidade `browser:<padrão de host>`.** O padrão é `*` (qualquer host público), `*.exemplo.com` (qualquer subdomínio, em qualquer profundidade, mas não `exemplo.com`) ou um host exato (`www.exemplo.com`). Só `[a-z0-9.*-]`, com pelo menos um ponto, e o `*` só aparece sozinho ou como primeiro rótulo. O padrão casa só com o hostname, nunca com caminho, porta ou usuário. Hosts IDN casam na forma punycode, que é a que a URL WHATWG produz.
2. **Tools no host.** `browser_open({ url })`, `browser_snapshot()`, `browser_click({ ref })`, `browser_type({ ref, text })`. A fábrica registra as quatro com uma função de `src/browser/`. Os nomes entram no mapa `BUILTIN` de `capabilities.ts`, então a política os mostra e `approval:browser_*` casa as tools. Cuidado: o runner fecha o agente quando a execução pausa numa aprovação e reconstrói tudo no resume, então o navegador some. O gate só serve bem para `browser_open`; em `browser_click` e `browser_type` a ref aprovada não existe mais depois do resume. Página e refs também não passam de uma execução para outra no mesmo thread.
3. **Toda requisição passa pelo host.** O contexto do navegador intercepta todas as requisições (`context.route("**/*")`) e o host faz cada busca com `route.fetch({ maxRedirects: 0 })`. Para cada URL, inclusive cada salto de redirect:
   - https só, sem usuário ou senha, sem porta explícita, sem IP literal (inclui `https://2130706433/` e `[::ffff:…]`), sem `localhost` nem `*.localhost`;
   - a negação global vem antes: um padrão `browser:` da lista `deny` que casa o host bloqueia;
   - depois o host precisa casar um padrão concedido;
   - por fim, todo endereço para o qual o host resolve precisa ser público (`isBlockedAddress` de `src/scheduler/webhook.ts`: privado, loopback, link-local, CGNAT, multicast).
4. **Redirects.** Medido no Chromium 1243 com Playwright 1.66: o handler de rota não é chamado nos saltos de redirect, nem com `route.continue()` nem quando o handler devolve um 3xx com `route.fulfill()`. Um site permitido que redireciona para `169.254.169.254` passaria. Por isso o host segue a cadeia sozinho (até 5 saltos, cada um checado). Para uma navegação, ele devolve ao Chromium uma página com `<meta http-equiv="refresh">` para o destino final, que vira uma navegação nova e passa de novo pelo crivo. Para um recurso (imagem, script), ele devolve o corpo final.
5. **O Chromium não tem rede própria.** Ele sobe com `--proxy-server` apontando para uma porta morta e sem exceção para loopback. O que escapar da interceptação (WebSocket, WebRTC, prefetch) não sai. WebSockets são fechados por `routeWebSocket`, service workers bloqueados (`serviceWorkers: "block"`), WebRTC limitado a rotas com proxy.
6. **Download e upload bloqueados.** `acceptDownloads: false`, e a resposta com `Content-Disposition: attachment` é abortada. Campos `input[type=file]` não ganham ref, e `browser_type` recusa campo de arquivo e de senha.
7. **Sem persistência.** Um contexto efêmero por bot e por execução, criado no primeiro `browser_open` e fechado no `close()` da execução. Nada vai para o disco. É o mais simples e não deixa cookie de sessão sobrando entre execuções. O custo é que login não sobrevive à execução; isso só importa quando houver handoff humano (abaixo).
8. **Conteúdo da página é dado.** `browser_snapshot` devolve o texto visível e a lista de links e campos com refs (`e1`, `e2`, …), dentro de um bloco delimitado por um marcador com nonce aleatório por chamada, para que a página não forje o fecho. O texto passa por `maskSecrets` com a lista global e é cortado em 32 KiB.
9. **Sem segredos no navegador.** As tools recusam qualquer `secret:NOME` em `url` e em `text`. Credencial no navegador fica para o handoff humano.
10. **Dependência opcional.** `playwright-core` entra em `optionalDependencies` e só é carregado por `import()` dinâmico no primeiro uso. Sem o pacote ou sem o binário, a tool devolve um erro em português e o resto da plataforma segue. Configuração só por `src/config/env.ts`: `DEEPBOTS_BROWSER_PATH` (binário; vazio usa o cache do Playwright) e `DEEPBOTS_BROWSER_HEADLESS` (padrão `true`).

Tamanho medido: `playwright-core` 1.66 ocupa 14 MB em `node_modules`. O Chromium do cache do Playwright ocupa 359 MB (`chromium-1243`) e o headless shell, 195 MB (`chromium_headless_shell-1243`). O operador instala o binário; o repo não roda `playwright install`.

## Negação global

O `effectiveCapabilities` nega capacidades que não são `host.git` só por string exata. O contrato desta rodada não deixa mexer nele. Então a negação de `browser:` mora em `src/browser/`:

- um padrão negado que cobre um padrão concedido (por exemplo `browser:*` cobre `browser:*.exemplo.com`) remove esse padrão antes de registrar as tools; se nenhum sobra, as tools não aparecem;
- um padrão negado mais estreito (`browser:mau.exemplo.com` contra o grant `browser:*.exemplo.com`) bloqueia a navegação na hora, URL a URL.

Consequência: o simulador de política (item 4) ainda pode mostrar como efetivo um `browser:` que o navegador recusa. O passo seguinte é tratar `browser:` como `host.git` no `effectiveCapabilities`.

## Handoff humano (não construído)

Como funcionaria, para login, 2FA e CAPTCHA:

1. O bot chama uma tool `browser_handoff({ reason })`. Ela grava uma linha de auditoria e abre um item de aprovação, como o `approval:` atual, que pausa a execução (interrupt do LangGraph).
2. O host troca o contexto efêmero por um contexto com estado em `data/bots/<botId>/browser/` (fora do workspace, fora do bind do contêiner) e o abre com janela (`headless: false`) na máquina do operador, ou por um stream de tela no console.
3. O operador faz o login. O crivo de URL continua ativo durante o handoff.
4. O operador aprova o item. A execução retoma com o mesmo contexto. O texto digitado pelo operador nunca passa pelo modelo.

Precisa de: contexto persistente por bot com permissão `0700`; um modo com janela ou streaming; um navegador que sobrevive à pausa da execução (hoje o runner fecha o agente na aprovação e o reconstrói no resume), guardado por bot e por thread no host; uma regra para expirar cookies guardados.

## Fora do spike

- Handoff humano (acima).
- `secret:` em `browser_type`.
- Iframes de outra origem no snapshot (só o frame principal).
- Captura de tela, rolagem, seleção em `<select>`, teclas especiais.
- `effectiveCapabilities` com o tipo novo (negação por cobertura e interseção com `toolsAllow` por padrão; hoje a interseção é por string exata, o que só estreita).
- Refs sobrevivem só enquanto a página não recarrega; depois de um clique bloqueado o host volta à página anterior e o bot precisa de um snapshot novo.
- Limite de tempo total e de requisições por execução.

## Riscos abertos

- **DNS rebinding.** O host resolve o nome e checa os endereços; depois o `route.fetch` do Playwright resolve de novo. Um DNS com TTL zero pode trocar a resposta entre as duas consultas e apontar para a rede interna. Correção: fazer a busca com `undici` e um `lookup` fixado no endereço checado, em vez do `route.fetch`.
- **Injeção de prompt pela página.** O bloco delimitado ajuda, mas não impede o modelo de obedecer ao texto da página. O limite real é o grant: a página só leva o bot a hosts que o grant já permite. Um grant largo (`browser:*`) mais `browser_type` é um canal de exfiltração do que estiver no contexto do modelo. Recomendado: grants estreitos. Um gate útil em `browser_click`/`browser_type` depende de o navegador sobreviver à pausa (ver handoff).
- **Spoofing de ref.** O script da página pode ler e mover o atributo que marca as refs. O clique continua confinado à página e cada navegação resultante passa pelo crivo.
- **Superfície do Chromium.** Um exploit do renderer roda no host, não no contêiner. O sandbox do próprio Chromium é a única barreira. Para produção, o navegador deveria rodar num contêiner próprio cuja única saída é o host.
- **Custo da dependência.** 14 MB de pacote mais 200 a 360 MB de binário, que o operador baixa e atualiza. Cada execução que usa o navegador abre um processo Chromium (centenas de MB de RAM).
- **Fidelidade.** Seguir redirect por `meta refresh` e devolver o corpo final de um recurso redirecionado muda a origem que a página enxerga. Alguns sites quebram (CORS, cookies `SameSite`).

## Revisão de 2026-12-17

O risco de DNS rebinding está fechado. O host não usa mais o `route.fetch` do Playwright. Ele busca cada requisição com `pinnedFetch` (`src/host/pinned-fetch.ts`), conectado ao endereço que o guard acabou de checar. O TLS continua conferindo o certificado contra o nome do host. A entrega de webhook das automações usa o mesmo `pinnedFetch`, então a mesma janela também fechou ali. O corpo de uma resposta tem teto de 10 MiB.

Uma revisão do navegador depois do merge achou e corrigiu estes pontos:

- Um `Location` malformado num redirect virava uma rejeição não tratada e derrubava o processo. Agora qualquer erro no handler de rota aborta só aquela requisição.
- Com o roteamento ligado, o Playwright responde sozinho aos preflights CORS. Então o servidor nunca pode recusar um preflight. O host agora recusa toda requisição cross-origin que exige preflight (método diferente de GET, HEAD ou POST, cabeçalho fora da lista segura ou `content-type` não simples).
- O `pinnedFetch` decodifica gzip, deflate e br quando o servidor comprime mesmo com `identity`, e tem um prazo total para a requisição inteira.
- Os saltos de redirect mandam os cabeçalhos do pedido, e um 307 ou 308 mantém o método e o corpo. Um cookie de um salto na mesma origem vai para o salto seguinte e volta ao navegador. O cookie de outra origem é descartado. Numa navegação, o host segue só os saltos na origem inicial. Um salto para outra origem vira um meta refresh, e o navegador faz esse pedido com os próprios cookies. A resposta final na mesma origem fica guardada para o meta refresh, então o servidor recebe um GET, não dois.
- A máscara roda antes do corte em cada campo do snapshot e em cada linha do resultado. Uma ref que a página reescreveu é descartada.
- `isBlockedAddress` também bloqueia NAT64, 6to4, Teredo, as redes de documentação, 192.0.0.0/24 e 198.18.0.0/15. A resolução de DNS do guard tem prazo de 10 s.
