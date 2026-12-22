-- Only the current request survives. Approval never grants access to a mailbox token.
CREATE TABLE IF NOT EXISTS email_changes (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  id TEXT NOT NULL UNIQUE,
  email TEXT NOT NULL,
  needs_approval BOOLEAN NOT NULL,
  current_hash TEXT UNIQUE,
  new_hash TEXT UNIQUE,
  expires_at TIMESTAMPTZ NOT NULL,
  CHECK (CASE WHEN needs_approval THEN current_hash IS NULL AND new_hash IS NULL
              ELSE current_hash IS NOT NULL OR new_hash IS NOT NULL END)
);

-- A credential reset (including the offline CLI) or account reuse invalidates prior proof.
CREATE OR REPLACE FUNCTION cancel_email_change() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM email_changes WHERE user_id = NEW.id;
  RETURN NEW;
END;
$$;

CREATE TRIGGER cancel_email_change_on_account_update
AFTER UPDATE OF email, password_hash, totp_ciphertext_base64, totp_enabled_at, user_status ON users
FOR EACH ROW WHEN (OLD.email IS DISTINCT FROM NEW.email
  OR OLD.password_hash IS DISTINCT FROM NEW.password_hash
  OR OLD.totp_ciphertext_base64 IS DISTINCT FROM NEW.totp_ciphertext_base64
  OR OLD.totp_enabled_at IS DISTINCT FROM NEW.totp_enabled_at
  OR OLD.user_status IS DISTINCT FROM NEW.user_status)
EXECUTE FUNCTION cancel_email_change();
