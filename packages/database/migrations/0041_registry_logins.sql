-- Registry logins (ADR-0036 §8.12, issue #48): the one login the server administrator stores for a registry host, used
-- to pull or look up an image whose name points at that host (`docker.io` for a name with no registry part). The host is
-- the lowercase host of an image name, with its port when it has one, and is unique: a template, a plan, a revision or a
-- customer never names a login. The username is plain, the token is AES-256-GCM encrypted with the secrets key (AAD tied
-- to the row id) and is never read back by any admin view. Additive: a new table that no earlier release names, so an
-- automatic rollback leaves it alone and pulls without a login, as before. No downgrade gate. Safe to run again.
CREATE TABLE IF NOT EXISTS registry_logins (
  id TEXT PRIMARY KEY CHECK (id ~ '^rlg_[a-f0-9]{32}$'),
  registry_host TEXT NOT NULL CHECK (char_length(registry_host) BETWEEN 1 AND 259 AND registry_host = lower(registry_host)),
  username TEXT NOT NULL CHECK (char_length(username) BETWEEN 1 AND 256),
  token_ciphertext_base64 TEXT NOT NULL,
  token_iv_base64 TEXT NOT NULL,
  token_auth_tag_base64 TEXT NOT NULL,
  token_key_version TEXT NOT NULL DEFAULT 'v1',
  created_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  updated_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_registry_logins_host UNIQUE (registry_host)
);
