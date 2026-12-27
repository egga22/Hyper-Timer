-- Never initialize as ready. Only a verified transfer can activate this database.
CREATE TABLE "user" (
  id TEXT PRIMARY KEY NOT NULL, name TEXT NOT NULL, email TEXT UNIQUE NOT NULL,
  emailVerified INTEGER NOT NULL DEFAULT 0, image TEXT, createdAt TEXT NOT NULL,
  updatedAt TEXT NOT NULL, twoFactorEnabled INTEGER DEFAULT 0
);
CREATE TABLE session (
  id TEXT PRIMARY KEY NOT NULL, expiresAt TEXT NOT NULL, token TEXT UNIQUE NOT NULL,
  createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL, ipAddress TEXT, userAgent TEXT,
  userId TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE
);
CREATE INDEX session_userId ON session(userId);
CREATE TABLE account (
  id TEXT PRIMARY KEY NOT NULL, accountId TEXT NOT NULL, providerId TEXT NOT NULL,
  userId TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
  accessToken TEXT, refreshToken TEXT, idToken TEXT, accessTokenExpiresAt TEXT,
  refreshTokenExpiresAt TEXT, scope TEXT, password TEXT, createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL
);
CREATE INDEX account_userId ON account(userId);
CREATE TABLE verification (
  id TEXT PRIMARY KEY NOT NULL, identifier TEXT NOT NULL, value TEXT NOT NULL,
  expiresAt TEXT NOT NULL, createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL
);
CREATE INDEX verification_identifier ON verification(identifier);
CREATE TABLE rateLimit (
  id TEXT PRIMARY KEY NOT NULL, key TEXT NOT NULL UNIQUE, count INTEGER NOT NULL, lastRequest INTEGER NOT NULL
);
CREATE TABLE timer_accounts (
  user_id TEXT NOT NULL PRIMARY KEY REFERENCES "user"(id),
  legacy_id TEXT UNIQUE NOT NULL,
  email_original TEXT NOT NULL,
  role_original TEXT NOT NULL,
  payload TEXT NOT NULL CHECK(json_valid(payload)),
  revision INTEGER NOT NULL DEFAULT 1,
  source_digest TEXT,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE TABLE "twoFactor" (
  id TEXT NOT NULL PRIMARY KEY,
  secret TEXT NOT NULL,
  "backupCodes" TEXT NOT NULL,
  "userId" TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
  verified INTEGER DEFAULT true,
  "failedVerificationCount" INTEGER DEFAULT 0,
  "lockedUntil" TEXT
);
CREATE INDEX "twoFactor_userId_idx" ON "twoFactor" ("userId");
CREATE TABLE migration_state (
  id INTEGER PRIMARY KEY DEFAULT 1 CHECK (id=1),
  ready INTEGER NOT NULL DEFAULT false,
  imported_at TEXT,
  verified_at TEXT
);
INSERT INTO migration_state(id) VALUES(1);

CREATE TABLE wheel_gmail_oauth (
  state_hash TEXT NOT NULL PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
  verifier TEXT NOT NULL, read_messages INTEGER NOT NULL DEFAULT 0,
  expires_at TEXT NOT NULL
);
CREATE TABLE wheel_gmail_connections (
  user_id TEXT NOT NULL PRIMARY KEY REFERENCES "user"(id) ON DELETE CASCADE,
  refresh_ciphertext TEXT NOT NULL, gmail_address TEXT, watch_expires_at INTEGER, history_signal TEXT, read_messages INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX wheel_gmail_connections_address ON wheel_gmail_connections (gmail_address);
CREATE TABLE wheel_gmail_label_cache (
  user_id TEXT NOT NULL REFERENCES wheel_gmail_connections(user_id) ON DELETE CASCADE,
  label_id TEXT NOT NULL,
  refresh_ciphertext TEXT NOT NULL,
  history_signal TEXT,
  checked_at INTEGER NOT NULL,
  dates TEXT NOT NULL,
  PRIMARY KEY (user_id, label_id)
);


CREATE TABLE wheel_gmail_examples (
  user_id TEXT NOT NULL REFERENCES wheel_gmail_connections(user_id) ON DELETE CASCADE,
  gmail_address TEXT NOT NULL,
  timer_id TEXT NOT NULL,
  label_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  email TEXT NOT NULL,
  embedding TEXT NOT NULL CHECK (json_array_length(embedding) = 1536),
  interesting INTEGER NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  revision TEXT NOT NULL,
  PRIMARY KEY (user_id, gmail_address, timer_id, label_id, message_id)
);

CREATE TABLE wheel_gmail_decision_keys (
  user_id TEXT NOT NULL REFERENCES wheel_gmail_connections(user_id) ON DELETE CASCADE,
  timer_id TEXT NOT NULL,
  ciphertext TEXT NOT NULL,
  scan_after TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  match_trigger TEXT,
  match_at INTEGER,
  PRIMARY KEY (user_id, timer_id)
);
CREATE INDEX wheel_gmail_decision_scan ON wheel_gmail_decision_keys (scan_after);

CREATE TABLE timer_mcp_keys (
  id TEXT NOT NULL UNIQUE,
  key_hash TEXT NOT NULL PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES timer_accounts(user_id) ON DELETE CASCADE,
  label TEXT NOT NULL,
  scope TEXT NOT NULL CHECK (scope IN ('timers:read', 'timers:write')),
  expires_at TEXT NOT NULL
);
CREATE INDEX timer_mcp_keys_user_id ON timer_mcp_keys (user_id);

CREATE TABLE timer_mcp_oauth_grants (
  code_hash TEXT NOT NULL PRIMARY KEY,
  key_hash TEXT NOT NULL REFERENCES timer_mcp_keys(key_hash) ON DELETE CASCADE,
  client_id TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  scope TEXT NOT NULL,
  code_challenge TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  access_hash TEXT UNIQUE,
  access_expires_at TEXT,
  refresh_hash TEXT UNIQUE,
  refresh_expires_at TEXT
);
CREATE INDEX timer_mcp_oauth_grants_key ON timer_mcp_oauth_grants (key_hash);
