-- Existing broker certificates were issued exclusively over HTTP-01.
ALTER TABLE tls_certificates ADD COLUMN acme_challenge text NOT NULL DEFAULT 'http-01'
  CHECK (acme_challenge IN ('http-01', 'dns-01'));
