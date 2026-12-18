-- How an external MCP server authenticates: 'none', a static bearer secret, or an OAuth login.
ALTER TABLE mcp_servers ADD COLUMN auth TEXT NOT NULL DEFAULT 'none' CHECK (auth IN ('none', 'secret', 'oauth'));
UPDATE mcp_servers SET auth = 'secret' WHERE auth_secret_ref IS NOT NULL;

-- One row per server with auth = 'oauth'. client_info and tokens are sealed by the host: opaque here.
CREATE TABLE IF NOT EXISTS mcp_oauth (
  server_id TEXT PRIMARY KEY REFERENCES mcp_servers (id) ON DELETE CASCADE,
  status TEXT NOT NULL CHECK (status IN ('login_required', 'connected', 'expired', 'error')),
  scopes TEXT,
  client_info TEXT,
  redirect_uri TEXT,
  discovery TEXT,
  tokens TEXT,
  version INTEGER NOT NULL DEFAULT 0,
  expires_at INTEGER,
  connected_at TEXT,
  updated_at TEXT NOT NULL,
  last_error TEXT
);

-- A login in flight: single use, ten minutes. code_verifier is sealed by the host.
CREATE TABLE IF NOT EXISTS mcp_oauth_pending (
  state TEXT PRIMARY KEY,
  server_id TEXT NOT NULL REFERENCES mcp_servers (id) ON DELETE CASCADE,
  code_verifier TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
