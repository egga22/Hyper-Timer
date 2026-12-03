CREATE TABLE IF NOT EXISTS timer_accounts (
  user_id text PRIMARY KEY REFERENCES "user"(id),
  legacy_id text UNIQUE NOT NULL,
  email_original text NOT NULL,
  role_original jsonb NOT NULL,
  payload jsonb NOT NULL,
  revision bigint NOT NULL DEFAULT 1,
  source_digest text,
  updated_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE "user" ADD COLUMN IF NOT EXISTS "twoFactorEnabled" boolean DEFAULT false;
CREATE TABLE IF NOT EXISTS "twoFactor" (
  id text PRIMARY KEY,
  secret text NOT NULL,
  "backupCodes" text NOT NULL,
  "userId" text NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
  verified boolean DEFAULT true,
  "failedVerificationCount" integer DEFAULT 0,
  "lockedUntil" timestamptz
);
CREATE INDEX IF NOT EXISTS "twoFactor_userId_idx" ON "twoFactor" ("userId");
CREATE TABLE IF NOT EXISTS migration_state (
  id boolean PRIMARY KEY DEFAULT true CHECK (id),
  ready boolean NOT NULL DEFAULT false,
  imported_at timestamptz,
  verified_at timestamptz
);
INSERT INTO migration_state(id) VALUES(true) ON CONFLICT DO NOTHING;

CREATE TABLE IF NOT EXISTS wheel_gmail_oauth (
  state_hash text PRIMARY KEY,
  user_id text NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
  verifier text NOT NULL,
  expires_at timestamptz NOT NULL
);
CREATE TABLE IF NOT EXISTS wheel_gmail_connections (
  user_id text PRIMARY KEY REFERENCES "user"(id) ON DELETE CASCADE,
  refresh_ciphertext text NOT NULL
);

ALTER TABLE wheel_gmail_connections ADD COLUMN IF NOT EXISTS gmail_address text;
ALTER TABLE wheel_gmail_connections ADD COLUMN IF NOT EXISTS watch_expires_at bigint;
ALTER TABLE wheel_gmail_connections ADD COLUMN IF NOT EXISTS history_signal numeric;
CREATE INDEX IF NOT EXISTS wheel_gmail_connections_address ON wheel_gmail_connections (gmail_address);
CREATE TABLE IF NOT EXISTS wheel_gmail_label_cache (
  user_id text NOT NULL REFERENCES wheel_gmail_connections(user_id) ON DELETE CASCADE,
  label_id text NOT NULL,
  refresh_ciphertext text NOT NULL,
  history_signal numeric,
  checked_at bigint NOT NULL,
  dates jsonb NOT NULL,
  PRIMARY KEY (user_id, label_id)
);

ALTER TABLE wheel_gmail_oauth ADD COLUMN IF NOT EXISTS read_messages boolean NOT NULL DEFAULT false;
ALTER TABLE wheel_gmail_connections ADD COLUMN IF NOT EXISTS read_messages boolean NOT NULL DEFAULT false;

CREATE TABLE IF NOT EXISTS wheel_gmail_examples (
  user_id text NOT NULL REFERENCES wheel_gmail_connections(user_id) ON DELETE CASCADE,
  gmail_address text NOT NULL,
  timer_id text NOT NULL,
  label_id text NOT NULL,
  message_id text NOT NULL,
  email jsonb NOT NULL,
  embedding real[] NOT NULL CHECK (cardinality(embedding) = 1536),
  interesting boolean NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  revision uuid NOT NULL,
  PRIMARY KEY (user_id, gmail_address, timer_id, label_id, message_id)
);

CREATE TABLE IF NOT EXISTS wheel_gmail_decision_keys (
  user_id text NOT NULL REFERENCES wheel_gmail_connections(user_id) ON DELETE CASCADE,
  timer_id text NOT NULL,
  ciphertext text NOT NULL,
  scan_after timestamptz NOT NULL DEFAULT now(),
  match_trigger text,
  match_at bigint,
  PRIMARY KEY (user_id, timer_id)
);
CREATE INDEX IF NOT EXISTS wheel_gmail_decision_scan ON wheel_gmail_decision_keys (scan_after);

CREATE TABLE IF NOT EXISTS timer_mcp_keys (
  id text NOT NULL UNIQUE,
  key_hash text PRIMARY KEY,
  user_id text NOT NULL REFERENCES timer_accounts(user_id) ON DELETE CASCADE,
  label text NOT NULL,
  scope text NOT NULL CHECK (scope IN ('timers:read', 'timers:write')),
  expires_at timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS timer_mcp_keys_user_id ON timer_mcp_keys (user_id);

CREATE TABLE IF NOT EXISTS timer_mcp_oauth_grants (
  code_hash text PRIMARY KEY,
  key_hash text NOT NULL REFERENCES timer_mcp_keys(key_hash) ON DELETE CASCADE,
  client_id text NOT NULL,
  redirect_uri text NOT NULL,
  scope text NOT NULL,
  code_challenge text NOT NULL,
  expires_at timestamptz NOT NULL,
  access_hash text UNIQUE,
  access_expires_at timestamptz,
  refresh_hash text UNIQUE,
  refresh_expires_at timestamptz
);
CREATE INDEX IF NOT EXISTS timer_mcp_oauth_grants_key ON timer_mcp_oauth_grants (key_hash);
