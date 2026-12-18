# Demo: um bot que roda os testes de um repositório

Neste roteiro, o arquiteto cria um bot que clona um repositório, roda os testes no sandbox e resume o resultado. Depois ele cria uma automação diária para esse bot. O roteiro usa o gateway de verdade, então gasta tokens do modelo.

Use um repositório que não seja importante. O bot recebe só leitura de arquivos, shell no sandbox sem rede e clone do repositório no host.

## 1. Preparar o ambiente

```sh
pnpm i
pnpm sandbox:build
cp .env.example .env
```

No `.env`, preencha `OPENAI_API_KEY`, `MODEL_NAME`, `DEEPBOTS_API_TOKEN` e `GITHUB_TOKEN`. Para `GITHUB_TOKEN`, use um token de granularidade fina com acesso de leitura só ao repositório da demo. Não coloque esses valores em nenhum outro arquivo.

Suba o collector com o Jaeger e depois o deepbots:

```sh
docker compose --profile ui up -d
pnpm dev
```

Rode os comandos dos passos seguintes em outro terminal, na raiz do projeto. A CLI lê `DEEPBOTS_API_TOKEN` do `.env`.

## 2. Publicar o repositório da demo

O pacote está em `scripts/demo-repo`: um módulo Python com cinco testes `unittest`, sem dependências. Publique uma cópia num caminho do GitHub que o bot vai poder clonar:

```sh
gh repo create acme/deepbots-demo --private
cp -R scripts/demo-repo /tmp/deepbots-demo
cd /tmp/deepbots-demo
git init -b main && git add . && git commit -m "demo"
git remote add origin https://github.com/acme/deepbots-demo.git
git push -u origin main
cd -
```

## 3. Liberar o segredo para o caminho do repositório

```sh
pnpm cli secret-scope GITHUB_TOKEN "host.git:github.com/acme/*"
```

O token só chega a um `git_clone` ou `git_pull` cujo grant use esse mesmo padrão. O bot nunca vê o valor: o clone roda no host e o container não tem rede.

## 4. Pedir o bot ao arquiteto

```sh
pnpm cli architect "Crie um bot chamado demo-tests. Ele clona https://github.com/acme/deepbots-demo.git com git_clone, roda python3 -m unittest dentro da pasta do repositório e resume o resultado. Se a pasta já existir, ele usa git_pull em vez de git_clone. Capacidades: fs.read, shell e host.git:github.com/acme/*."
```

O arquiteto pede confirmação antes de conceder `shell` e `host.git`. Confirme na mesma conversa:

```sh
pnpm cli architect "Sim, pode conceder fs.read, shell e host.git:github.com/acme/*."
```

## 5. Aprovar os grants

Com `ARCHITECT_REQUIRE_APPROVAL=true`, cada grant espera a sua aprovação. A resposta do arquiteto vem com `"status": "waiting_approval"`.

```sh
pnpm cli approvals
pnpm cli approve <id-da-aprovação>
```

Repita até `pnpm cli approvals` voltar `[]`. Enquanto houver uma aprovação pendente, o arquiteto recusa mensagens novas na mesma conversa. Por isso, aprove ou recuse antes de escrever de novo.

Confira o bot e os grants dele:

```sh
pnpm cli bots
pnpm cli bot <id-do-bot>
```

## 6. Rodar o bot

```sh
pnpm cli run <id-do-bot> "Clone o repositório, rode os testes e resuma o resultado."
```

O resultado esperado é `"status": "ok"` e um resumo com `Ran 5 tests` e `OK`.

## 7. Criar a automação diária

```sh
pnpm cli architect "Crie uma automação cron para o bot <id-do-bot>: todo dia às 9h, expressão 0 9 * * *, fuso America/Sao_Paulo, mensagem 'Atualize o repositório, rode os testes e resuma o resultado.'"
pnpm cli approvals
pnpm cli approve <id-da-aprovação>
pnpm cli automations
```

A automação aparece com `nextRunAt` (em milissegundos) no próximo horário das 9h.

## 8. Ver a auditoria

```sh
pnpm cli audit --bot <id-do-bot> --limit 50
```

Procure as linhas `run_start`, `tool_call` de `git_clone` e `execute`, `host_action` com `decision: "ok"` e `run_end`. Para ver os pedidos e as aprovações dos grants, rode `pnpm cli audit --limit 100`. O token não aparece em nenhuma linha.

## 9. Ver o trace no Jaeger

Abra http://localhost:16686, escolha o serviço `deepbots` e procure o trace `invoke_agent demo-tests`. Dentro dele estão os spans `chat <modelo>` e `execute_tool <ferramenta>`. Todos têm o atributo `bot.id` com o id do bot.

## Limpar

```sh
docker compose --profile ui down
gh repo delete acme/deepbots-demo
```
