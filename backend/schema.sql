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
