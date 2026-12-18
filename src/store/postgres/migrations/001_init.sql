-- deepbots schema for Postgres. Applied by `migratePostgres` as the owner role, in one transaction.
-- `{{app_role}}` is replaced by the quoted name of the application role.
--
-- Same columns as the SQLite schema, with these differences: `*_at` and `*_json` stay text
-- (ISO 8601 and JSON as written), epochs in ms are bigint, `enabled` is boolean, the rowid order
-- of runs is `created_seq`, and text columns that are sorted or compared use COLLATE "C" so the
-- order matches SQLite byte for byte.

CREATE TABLE bots (
  id text COLLATE "C" PRIMARY KEY,
  name text NOT NULL,
  purpose text NOT NULL,
  system_prompt text NOT NULL,
  model text NOT NULL,
  subagents_json text NOT NULL DEFAULT '[]',
  created_at text COLLATE "C" NOT NULL
);

CREATE TABLE grants (
  bot_id text COLLATE "C" NOT NULL,
  capability text COLLATE "C" NOT NULL,
  granted_at text NOT NULL,
  granted_by text NOT NULL,
  PRIMARY KEY (bot_id, capability)
);

CREATE TABLE global_policy (
  capability text COLLATE "C" PRIMARY KEY,
  kind text NOT NULL CHECK (kind = 'deny')
);

CREATE TABLE secret_scopes (
  secret_name text COLLATE "C" NOT NULL,
  scope text COLLATE "C" NOT NULL,
  PRIMARY KEY (secret_name, scope)
);

CREATE TABLE mcp_servers (
  id text COLLATE "C" PRIMARY KEY,
  name text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('hosted', 'external')),
  scope text COLLATE "C" NOT NULL,
  url text,
  auth_secret_ref text,
  created_at text COLLATE "C" NOT NULL
);

CREATE TABLE mcp_tools (
  server_id text COLLATE "C" NOT NULL,
  name text COLLATE "C" NOT NULL,
  kind text NOT NULL CHECK (kind IN ('http', 'script')),
  spec_json text NOT NULL,
  PRIMARY KEY (server_id, name)
);

CREATE TABLE mcp_tokens (
  token text COLLATE "C" PRIMARY KEY,
  bot_id text NOT NULL
);

CREATE TABLE automations (
  id text COLLATE "C" PRIMARY KEY,
  bot_id text COLLATE "C" NOT NULL,
  enabled boolean NOT NULL DEFAULT true,
  owner text NOT NULL,
  schedule_json text NOT NULL,
  message text NOT NULL,
  tools_allow_json text NOT NULL DEFAULT '[]',
  session text NOT NULL,
  delivery_json text NOT NULL DEFAULT '{}',
  limits_json text NOT NULL DEFAULT '{}',
  next_run_at bigint,
  last_run_at bigint,
  consecutive_failures integer NOT NULL DEFAULT 0,
  last_status text
);

CREATE TABLE automation_runs (
  id text COLLATE "C" PRIMARY KEY,
  automation_id text COLLATE "C" NOT NULL,
  claim_key text COLLATE "C" NOT NULL UNIQUE,
  scheduled_for bigint NOT NULL,
  status text NOT NULL,
  started_at text,
  finished_at text,
  run_id text COLLATE "C",
  -- 'slot' for a scheduled minute, 'event' for an inbound event run.
  kind text NOT NULL DEFAULT 'slot'
);

CREATE TABLE runs (
  id text COLLATE "C" PRIMARY KEY,
  bot_id text COLLATE "C" NOT NULL,
  thread_id text COLLATE "C" NOT NULL,
  initiator text NOT NULL,
  status text NOT NULL CHECK (status IN ('running', 'waiting_approval', 'ok', 'error', 'expired', 'denied')),
  started_at text COLLATE "C" NOT NULL,
  finished_at text,
  error text,
  -- Insertion order: the tiebreaker for runs started in the same millisecond (SQLite's rowid).
  created_seq bigint GENERATED ALWAYS AS IDENTITY
);

CREATE TABLE approvals (
  id text COLLATE "C" PRIMARY KEY,
  run_id text COLLATE "C" NOT NULL,
  bot_id text COLLATE "C" NOT NULL,
  tool text NOT NULL,
  args_json text NOT NULL,
  status text NOT NULL CHECK (status IN ('pending', 'approved', 'rejected', 'expired')),
  created_at text COLLATE "C" NOT NULL,
  decided_at text,
  decided_by text
);

CREATE TABLE audit (
  seq bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  -- The writing transaction, stamped by the trigger below; the feed reads by (tx_id, seq).
  tx_id xid8 NOT NULL,
  ts text NOT NULL,
  bot_id text COLLATE "C",
  run_id text COLLATE "C",
  actor text NOT NULL,
  initiator text NOT NULL,
  kind text NOT NULL,
  tool text,
  args_json text,
  decision text,
  reason text
);

-- seq and tx_id are never the writer's choice. tx_id is the current transaction. seq is the
-- value the identity default just drew in this session: an INSERT that supplied its own value
-- (OVERRIDING SYSTEM VALUE) drew none, so currval fails or hands back a used value.
CREATE FUNCTION audit_stamp() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.tx_id := pg_current_xact_id();
  NEW.seq := currval('audit_seq_seq'::regclass);
  RETURN NEW;
END
$$;
CREATE TRIGGER audit_stamp BEFORE INSERT ON audit FOR EACH ROW EXECUTE FUNCTION audit_stamp();

CREATE FUNCTION audit_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'audit is append-only';
END
$$;
CREATE TRIGGER audit_no_update_delete BEFORE UPDATE OR DELETE ON audit
  FOR EACH ROW EXECUTE FUNCTION audit_append_only();
CREATE TRIGGER audit_no_truncate BEFORE TRUNCATE ON audit
  FOR EACH STATEMENT EXECUTE FUNCTION audit_append_only();

CREATE TABLE skills (
  id text COLLATE "C" PRIMARY KEY,
  bot_id text COLLATE "C" NOT NULL,
  name text COLLATE "C" NOT NULL,
  description text NOT NULL,
  body text NOT NULL,
  status text NOT NULL CHECK (status IN ('pending', 'active', 'rejected')),
  proposed_run_id text,
  created_at text COLLATE "C" NOT NULL,
  decided_at text,
  decided_by text
);

-- Hook replay keys, committed with event_received and the event claim.
CREATE TABLE hook_replay (
  key text COLLATE "C" PRIMARY KEY,
  expires_at bigint NOT NULL
);

CREATE UNIQUE INDEX skills_active_name ON skills (bot_id, name) WHERE status = 'active';
CREATE INDEX audit_tx_seq ON audit (tx_id, seq);
CREATE INDEX audit_run ON audit (run_id);
CREATE INDEX audit_bot_seq ON audit (bot_id, seq);
CREATE INDEX runs_status ON runs (status);
CREATE INDEX runs_thread ON runs (thread_id);
CREATE INDEX approvals_status_created ON approvals (status, created_at);
CREATE INDEX automation_runs_status ON automation_runs (status);

-- The application role: data rights on every table, and on audit only INSERT of the data columns
-- plus SELECT. No UPDATE, DELETE or TRUNCATE on audit, and no right to name seq or tx_id.
GRANT SELECT, INSERT, UPDATE, DELETE ON
  bots, grants, global_policy, secret_scopes, mcp_servers, mcp_tools, mcp_tokens,
  automations, automation_runs, runs, approvals, skills, hook_replay
  TO {{app_role}};
GRANT INSERT (ts, bot_id, run_id, actor, initiator, kind, tool, args_json, decision, reason), SELECT ON audit TO {{app_role}};
-- currval in audit_stamp runs as the inserting role. SELECT allows currval, not nextval or setval.
GRANT SELECT ON SEQUENCE audit_seq_seq TO {{app_role}};
GRANT SELECT ON schema_migrations TO {{app_role}};

-- A stuck transaction holds back the audit feed for the whole cluster: cap it.
ALTER ROLE {{app_role}} SET idle_in_transaction_session_timeout = '15s';
ALTER ROLE {{app_role}} SET statement_timeout = '30s';
