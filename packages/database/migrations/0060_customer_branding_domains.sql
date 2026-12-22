CREATE TABLE customer_branding_domains (
  organization_id TEXT PRIMARY KEY REFERENCES organizations(id) ON DELETE CASCADE,
  hostname TEXT NOT NULL UNIQUE CHECK (hostname = lower(hostname) AND length(hostname) BETWEEN 3 AND 242),
  txt_value TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'active', 'suspended')),
  problem TEXT CHECK (problem IN ('ownership', 'destination', 'certificate', 'unavailable')),
  checked_at TIMESTAMPTZ,
  expires_at TIMESTAMPTZ,
  CHECK (status <> 'active' OR (checked_at IS NOT NULL AND expires_at IS NOT NULL AND problem IS NULL))
);

-- Retain only the name until the executor acknowledges the full replacement route set.
CREATE TABLE retiring_branding_domains (hostname TEXT PRIMARY KEY);

CREATE FUNCTION retire_branding_domain() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' OR OLD.hostname IS DISTINCT FROM NEW.hostname THEN
    PERFORM pg_advisory_xact_lock(hashtext('hp.branding_domains'));
    PERFORM pg_advisory_xact_lock(hashtext('hp.hostname'), hashtext(OLD.hostname));
    INSERT INTO retiring_branding_domains (hostname) VALUES (OLD.hostname);
  END IF;
  RETURN NULL;
END;
$$;

CREATE TRIGGER trg_retire_branding_domain AFTER DELETE OR UPDATE OF hostname ON customer_branding_domains
  FOR EACH ROW EXECUTE FUNCTION retire_branding_domain();

-- A forced downgrade can still tombstone customers without knowing about their branding.
CREATE FUNCTION remove_deleted_customer_branding() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM customer_branding WHERE organization_id = NEW.id;
  DELETE FROM customer_branding_domains WHERE organization_id = NEW.id;
  RETURN NULL;
END;
$$;

CREATE TRIGGER trg_remove_deleted_customer_branding AFTER UPDATE OF deleted_at ON organizations
  FOR EACH ROW WHEN (OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL)
  EXECUTE FUNCTION remove_deleted_customer_branding();

-- Serialize both directions of the claim under the hostname lock from 0025.
CREATE FUNCTION check_branding_hostname_claim() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('hp.hostname'), hashtext(lower(NEW.hostname)));
  IF EXISTS (SELECT 1 FROM retiring_branding_domains WHERE hostname = lower(NEW.hostname)) THEN
    RAISE EXCEPTION 'hostname withdrawal pending' USING ERRCODE = 'unique_violation', CONSTRAINT = 'uq_panel_hostname_claim';
  ELSIF TG_TABLE_NAME = 'customer_branding_domains' THEN
    IF NOT EXISTS (SELECT 1 FROM domains WHERE lower(hostname) = NEW.hostname)
       AND NOT EXISTS (SELECT 1 FROM app_stack_domains WHERE hostname = NEW.hostname)
       AND NOT EXISTS (SELECT 1 FROM hosts WHERE lower(hostname) = NEW.hostname)
    THEN RETURN NEW; END IF;
  ELSIF NOT EXISTS (SELECT 1 FROM customer_branding_domains WHERE hostname = lower(NEW.hostname)) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'hostname already in use' USING ERRCODE = 'unique_violation', CONSTRAINT = 'uq_panel_hostname_claim';
END;
$$;

CREATE TRIGGER trg_branding_hostname_claim BEFORE INSERT OR UPDATE OF hostname ON customer_branding_domains
  FOR EACH ROW EXECUTE FUNCTION check_branding_hostname_claim();
CREATE TRIGGER trg_domains_branding_hostname_claim BEFORE INSERT OR UPDATE OF hostname ON domains
  FOR EACH ROW EXECUTE FUNCTION check_branding_hostname_claim();
CREATE TRIGGER trg_app_stack_domains_branding_hostname_claim BEFORE INSERT OR UPDATE OF hostname ON app_stack_domains
  FOR EACH ROW EXECUTE FUNCTION check_branding_hostname_claim();
CREATE TRIGGER trg_hosts_branding_hostname_claim BEFORE INSERT OR UPDATE OF hostname ON hosts
  FOR EACH ROW EXECUTE FUNCTION check_branding_hostname_claim();
