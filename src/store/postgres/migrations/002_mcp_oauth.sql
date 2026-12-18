-- How an external MCP server authenticates: 'none', a static bearer secret, or an OAuth login.
ALTER TABLE mcp_servers ADD COLUMN auth text NOT NULL DEFAULT 'none' CHECK (auth IN ('none', 'secret', 'oauth'));
UPDATE mcp_servers SET auth = 'secret' WHERE auth_secret_ref IS NOT NULL;

-- One row per server with auth = 'oauth'. client_info and tokens are sealed by the host: opaque here.
CREATE TABLE mcp_oauth (
  server_id text COLLATE "C" PRIMARY KEY REFERENCES mcp_servers (id) ON DELETE CASCADE,
  status text NOT NULL CHECK (status IN ('login_required', 'connected', 'expired', 'error')),
  scopes text,
  client_info text,
  redirect_uri text,
  discovery text,
  tokens text,
  version integer NOT NULL DEFAULT 0,
  expires_at bigint,
  connected_at text,
  updated_at text NOT NULL,
  last_error text
);

-- A login in flight: single use, ten minutes. code_verifier is sealed by the host.
CREATE TABLE mcp_oauth_pending (
  state text COLLATE "C" PRIMARY KEY,
  server_id text COLLATE "C" NOT NULL REFERENCES mcp_servers (id) ON DELETE CASCADE,
  code_verifier text NOT NULL,
  created_at bigint NOT NULL
);

GRANT SELECT, INSERT, UPDATE, DELETE ON mcp_oauth, mcp_oauth_pending TO {{app_role}};
