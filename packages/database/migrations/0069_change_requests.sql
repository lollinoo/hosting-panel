-- Old customer links would complete a change without review. Administrator links keep their original flow.
DELETE FROM email_changes WHERE user_id IN (
  SELECT u.id FROM users u WHERE u.platform_role IS NULL AND (
    NOT EXISTS (SELECT 1 FROM hosting_admin_scopes h WHERE h.user_id = u.id)
    OR EXISTS (SELECT 1 FROM memberships m WHERE m.user_id = u.id AND m.organization_id <> 'org_platform_ops')
  )
);

CREATE TABLE change_requests (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  organization_id TEXT REFERENCES organizations(id),
  field TEXT NOT NULL CHECK (field IN ('name','email','organization')),
  status TEXT NOT NULL CHECK (status IN ('verifying','pending','approved','rejected','cancelled','expired','superseded','direct')),
  previous_value TEXT,
  value TEXT,
  reason TEXT,
  rejection_reason TEXT,
  reviewer_id TEXT REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  verified_at TIMESTAMPTZ,
  expires_at TIMESTAMPTZ,
  closed_at TIMESTAMPTZ,
  detached BOOLEAN NOT NULL DEFAULT false,
  CHECK ((field = 'organization') = (organization_id IS NOT NULL)),
  CHECK ((status IN ('verifying','pending')) = (closed_at IS NULL)),
  CHECK (closed_at IS NOT NULL OR (expires_at IS NOT NULL AND value IS NOT NULL AND previous_value IS NOT NULL AND reason IS NOT NULL)),
  CHECK (status <> 'verifying' OR field = 'email'),
  CHECK (status <> 'approved' OR field <> 'email' OR verified_at IS NOT NULL)
);
CREATE UNIQUE INDEX uq_change_person_open ON change_requests (user_id, field) WHERE organization_id IS NULL AND closed_at IS NULL;
CREATE UNIQUE INDEX uq_change_org_open ON change_requests (organization_id) WHERE organization_id IS NOT NULL AND closed_at IS NULL;
CREATE INDEX idx_change_expiry ON change_requests (expires_at) WHERE closed_at IS NULL;
CREATE INDEX idx_change_person ON change_requests (user_id, created_at);
CREATE INDEX idx_change_retention ON change_requests (closed_at) WHERE value IS NOT NULL;
ALTER TABLE email_changes ADD COLUMN request_id TEXT REFERENCES change_requests(id);

-- Offline credential resets and administrator corrections invalidate outstanding proof too.
CREATE FUNCTION invalidate_identity_request() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  UPDATE change_requests SET status = 'superseded', closed_at = now()
    WHERE user_id = NEW.id AND closed_at IS NULL AND (
      NEW.user_status <> 'active' OR OLD.platform_role IS DISTINCT FROM NEW.platform_role
      OR (field = 'name' AND OLD.name IS DISTINCT FROM NEW.name)
      OR (field = 'email' AND (OLD.email IS DISTINCT FROM NEW.email
        OR OLD.password_hash IS DISTINCT FROM NEW.password_hash
        OR OLD.totp_ciphertext_base64 IS DISTINCT FROM NEW.totp_ciphertext_base64
        OR OLD.totp_enabled_at IS DISTINCT FROM NEW.totp_enabled_at)));
  RETURN NEW;
END;
$$;
CREATE TRIGGER invalidate_identity_request_on_update
AFTER UPDATE OF name, email, password_hash, totp_ciphertext_base64, totp_enabled_at, user_status, platform_role ON users
FOR EACH ROW EXECUTE FUNCTION invalidate_identity_request();

CREATE FUNCTION invalidate_organization_request() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  UPDATE change_requests SET status = 'superseded', closed_at = now()
    WHERE organization_id = NEW.id AND closed_at IS NULL;
  RETURN NEW;
END;
$$;
CREATE TRIGGER invalidate_organization_request_on_update
AFTER UPDATE OF name, status, deleted_at ON organizations
FOR EACH ROW WHEN (OLD.name IS DISTINCT FROM NEW.name OR OLD.status IS DISTINCT FROM NEW.status
  OR OLD.deleted_at IS DISTINCT FROM NEW.deleted_at)
EXECUTE FUNCTION invalidate_organization_request();

-- Dropping an owner must invalidate their proposal even if they are invited back later.
CREATE FUNCTION invalidate_owner_request() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  IF TG_TABLE_NAME = 'memberships' THEN
    UPDATE change_requests SET status = 'superseded', closed_at = now()
      WHERE user_id = OLD.user_id AND organization_id = OLD.organization_id AND closed_at IS NULL;
  ELSE
    UPDATE change_requests r SET status = 'superseded', closed_at = now()
      FROM memberships m WHERE m.id = OLD.membership_id AND m.user_id = r.user_id
      AND m.organization_id = r.organization_id AND r.closed_at IS NULL;
  END IF;
  RETURN NULL;
END;
$$;
CREATE TRIGGER invalidate_owner_membership AFTER DELETE OR UPDATE OF status ON memberships
FOR EACH ROW WHEN (OLD.status = 'active') EXECUTE FUNCTION invalidate_owner_request();
CREATE TRIGGER invalidate_owner_role AFTER DELETE OR UPDATE OF role_id, scope_type ON membership_roles
FOR EACH ROW WHEN (OLD.role_id = 'role_customer_owner' AND OLD.scope_type = 'organization')
EXECUTE FUNCTION invalidate_owner_request();

-- Include invalidations caused outside the API without retaining account values in the immutable log.
CREATE FUNCTION audit_superseded_request() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO audit_events (id, actor_type, action, target_type, target_id)
    VALUES ('aud_' || gen_random_uuid(), 'system', 'account.change.superseded', 'change_request', NEW.id);
  RETURN NULL;
END;
$$;
CREATE TRIGGER audit_superseded_request AFTER UPDATE OF status ON change_requests
FOR EACH ROW WHEN (OLD.status <> 'superseded' AND NEW.status = 'superseded')
EXECUTE FUNCTION audit_superseded_request();
