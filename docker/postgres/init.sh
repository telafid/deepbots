#!/usr/bin/env bash
# Runs once, on the first start of an empty data volume (docker-entrypoint-initdb.d).
# Creates the two roles that the README describes and the database owned by the owner role.
# `deepbots db migrate` then creates the schema and grants the tables to the app role.
set -euo pipefail

: "${DEEPBOTS_PG_OWNER_PASSWORD:?set DEEPBOTS_PG_OWNER_PASSWORD in .env}"
: "${DEEPBOTS_PG_APP_PASSWORD:?set DEEPBOTS_PG_APP_PASSWORD in .env}"

psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname postgres \
  -v owner_pw="$DEEPBOTS_PG_OWNER_PASSWORD" -v app_pw="$DEEPBOTS_PG_APP_PASSWORD" <<'SQL'
CREATE ROLE deepbots_owner LOGIN CREATEROLE PASSWORD :'owner_pw';
CREATE ROLE deepbots_app LOGIN PASSWORD :'app_pw';
GRANT deepbots_app TO deepbots_owner WITH ADMIN OPTION, INHERIT FALSE, SET FALSE;
GRANT pg_read_all_stats TO deepbots_app;
CREATE DATABASE deepbots OWNER deepbots_owner;
SQL
