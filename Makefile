# deepbots: local commands. `make` lists them.
SHELL := /bin/bash
COMPOSE := docker compose
LOAD_ENV := set -a && . ./.env && set +a

.DEFAULT_GOAL := help
.PHONY: help install sandbox env up ui migrate build dev start stop down logs psql db-reset test check

help: ## Lista os comandos
	@grep -hE '^[a-z-]+:.*## ' $(MAKEFILE_LIST) | awk -F ':.*## ' '{printf "  make %-10s %s\n", $$1, $$2}'

install: ## Instala as dependências da API e da UI
	pnpm install
	pnpm --dir web install

sandbox: ## Cria a imagem do sandbox dos bots
	pnpm sandbox:build

env: ## Gera no .env as senhas e as URLs do Postgres que faltam
	./scripts/env-postgres.sh

up: env ## Sobe o Postgres e o coletor OpenTelemetry e espera o Postgres
	$(COMPOSE) up -d --wait postgres otel-collector

ui: ## Sobe o Jaeger em http://127.0.0.1:16686
	$(COMPOSE) --profile ui up -d jaeger

migrate: up ## Aplica as migrações do Postgres
	$(LOAD_ENV) && pnpm cli db migrate

build: ## Gera a UI em web/dist
	pnpm web:build

dev: ## Roda a API, a UI e o MCP, sem subir os containers
	pnpm dev

start: migrate build ## Sobe tudo: containers, migrações, UI e servidor
	pnpm dev

stop: ## Para os containers e mantém os dados
	$(COMPOSE) --profile ui stop

down: ## Remove os containers e mantém o volume do Postgres
	$(COMPOSE) --profile ui down

logs: ## Mostra os logs dos containers
	$(COMPOSE) logs -f --tail=100

psql: ## Abre o psql no banco deepbots como dono
	$(COMPOSE) exec postgres psql -U deepbots_owner -d deepbots

db-reset: ## Apaga os containers e o volume do Postgres (exige CONFIRM=yes)
	@if [ "$(CONFIRM)" != "yes" ]; then echo "Isto apaga todos os dados do Postgres. Rode: make db-reset CONFIRM=yes"; exit 1; fi
	$(COMPOSE) --profile ui down -v

test: ## Roda os testes sem a suíte paga do gateway
	env -u OPENAI_API_KEY pnpm test

check: ## Roda lint, typecheck, testes e os testes da UI
	pnpm lint
	pnpm typecheck
	env -u OPENAI_API_KEY pnpm test
	pnpm --dir web test
