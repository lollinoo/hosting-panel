ALTER TABLE backup_targets
  ADD COLUMN IF NOT EXISTS organization_id TEXT REFERENCES organizations(id),
  ADD COLUMN IF NOT EXISTS mandatory BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS cloud_credentials JSONB,
  DROP CONSTRAINT IF EXISTS backup_targets_kind_check,
  DROP CONSTRAINT IF EXISTS ck_backup_targets_cloud,
  DROP CONSTRAINT IF EXISTS ck_backup_targets_secret,
  DROP CONSTRAINT IF EXISTS ck_backup_targets_config,
  DROP CONSTRAINT IF EXISTS ck_backup_targets_s3_key;

ALTER TABLE backup_targets
  ADD CONSTRAINT backup_targets_kind_check CHECK (kind IN ('s3','local','cloud')),
  ADD CONSTRAINT ck_backup_targets_cloud CHECK (
    (kind = 'cloud') = (cloud_credentials IS NOT NULL)
    AND (organization_id IS NULL OR (kind = 'cloud' AND NOT mandatory AND NOT customer_selectable))
    AND (cloud_credentials IS NULL OR (jsonb_typeof(cloud_credentials) = 'object'
      AND cloud_credentials ?& ARRAY['ciphertextBase64','ivBase64','authTagBase64','keyVersion']
      AND cloud_credentials - ARRAY['ciphertextBase64','ivBase64','authTagBase64','keyVersion'] = '{}'::jsonb))),
  ADD CONSTRAINT ck_backup_targets_secret CHECK (
    (kind = 's3' AND NOT legacy_settings
      AND s3_secret_ciphertext_base64 IS NOT NULL AND s3_secret_iv_base64 IS NOT NULL
      AND s3_secret_auth_tag_base64 IS NOT NULL AND s3_secret_key_version IS NOT NULL)
    OR ((kind IN ('local','cloud') OR legacy_settings)
      AND s3_secret_ciphertext_base64 IS NULL AND s3_secret_iv_base64 IS NULL
      AND s3_secret_auth_tag_base64 IS NULL AND s3_secret_key_version IS NULL)),
  ADD CONSTRAINT ck_backup_targets_config CHECK (
    (kind = 'cloud' AND config_json ? 'provider' AND config_json - 'provider' = '{}'::jsonb
      AND COALESCE(config_json->>'provider','') IN ('drive','onedrive','dropbox','webdav','sftp'))
    OR
    (config_json = '{}'::jsonb AND (kind = 'local' OR legacy_settings))
    OR (kind = 's3' AND NOT legacy_settings
      AND config_json ?& ARRAY['endpoint','region','bucket','prefix','accessKeyId']
      AND config_json - ARRAY['endpoint','region','bucket','prefix','accessKeyId'] = '{}'::jsonb
      AND jsonb_typeof(config_json->'endpoint') = 'string' AND jsonb_typeof(config_json->'region') = 'string'
      AND jsonb_typeof(config_json->'bucket') = 'string' AND jsonb_typeof(config_json->'prefix') = 'string'
      AND jsonb_typeof(config_json->'accessKeyId') = 'string')),
  ADD CONSTRAINT ck_backup_targets_s3_key CHECK (
    (kind IN ('local','cloud') AND s3_location_key IS NULL)
    OR (kind = 's3' AND (archived_at IS NOT NULL OR s3_location_key IS NOT NULL)
      AND (legacy_settings OR s3_location_key IS NOT DISTINCT FROM
        hp_s3_location_key(config_json->>'endpoint', config_json->>'bucket', config_json->>'prefix'))));

CREATE TABLE IF NOT EXISTS backup_cloud_apps (
  provider TEXT PRIMARY KEY CHECK (provider IN ('drive','onedrive','dropbox')),
  credentials JSONB NOT NULL
);
CREATE TABLE IF NOT EXISTS backup_cloud_authorizations (
  state_hash TEXT PRIMARY KEY,
  actor_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  session_hash TEXT NOT NULL,
  payload JSONB NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL
);
CREATE TABLE IF NOT EXISTS backup_cloud_approvals (
  provider TEXT NOT NULL CHECK (provider IN ('webdav','sftp')),
  host TEXT NOT NULL,
  port INTEGER NOT NULL CHECK (port BETWEEN 1 AND 65535),
  PRIMARY KEY (provider, host, port)
);
