#!/usr/bin/env bash
# Points .env at the Postgres of docker-compose.yml.
# Generates the three passwords and the two URLs when they are missing or empty.
# Keeps every value that is already set, and prints no value.
set -euo pipefail

file="${1:-.env}"
[ -f "$file" ] || { echo "Arquivo $file não existe. Copie o .env.example primeiro." >&2; exit 1; }

get() { grep -E "^$1=" "$file" | tail -n1 | cut -d= -f2- || true; }
set_if_empty() {
  local key="$1" value="$2"
  if [ -n "$(get "$key")" ]; then echo "$key: mantido"; return; fi
  local tmp; tmp="$(mktemp)"
  grep -vE "^$key=" "$file" > "$tmp" || true
  printf '%s=%s\n' "$key" "$value" >> "$tmp"
  cat "$tmp" > "$file" && rm -f "$tmp"
  echo "$key: definido"
}
pw() { openssl rand -hex 24; }

set_if_empty DEEPBOTS_PG_SUPERUSER_PASSWORD "$(pw)"
set_if_empty DEEPBOTS_PG_OWNER_PASSWORD "$(pw)"
set_if_empty DEEPBOTS_PG_APP_PASSWORD "$(pw)"
port="$(get DEEPBOTS_PG_PORT)"; port="${port:-5432}"
set_if_empty DEEPBOTS_DATABASE_URL "postgres://deepbots_app:$(get DEEPBOTS_PG_APP_PASSWORD)@127.0.0.1:$port/deepbots"
set_if_empty DEEPBOTS_DATABASE_MIGRATE_URL "postgres://deepbots_owner:$(get DEEPBOTS_PG_OWNER_PASSWORD)@127.0.0.1:$port/deepbots"
set_if_empty DEEPBOTS_OAUTH_KEY "$(openssl rand -hex 32)"
