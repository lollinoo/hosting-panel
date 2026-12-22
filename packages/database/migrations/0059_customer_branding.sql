-- Sparse field maps. Keep image bytes out of routine metadata reads.
CREATE TABLE IF NOT EXISTS customer_branding (
  organization_id TEXT PRIMARY KEY REFERENCES organizations(id) ON DELETE CASCADE,
  revision INTEGER NOT NULL CHECK (revision > 0),
  identity_delegated BOOLEAN NOT NULL DEFAULT FALSE,
  access_delegated BOOLEAN NOT NULL DEFAULT FALSE,
  published JSONB NOT NULL DEFAULT '{}'::jsonb,
  approved JSONB NOT NULL DEFAULT '{}'::jsonb,
  owner_fields JSONB NOT NULL DEFAULT '[]'::jsonb,
  images JSONB NOT NULL DEFAULT '{}'::jsonb
);
