-- Only pending orders. A reused, valid ACME authorization needs no TXT record.
CREATE TABLE IF NOT EXISTS manual_dns_orders (
  domain_id text PRIMARY KEY REFERENCES domains(id) ON DELETE CASCADE,
  order_id text NOT NULL,
  organization_id text NOT NULL,
  site_id text NOT NULL,
  hostname text NOT NULL,
  directory_url text NOT NULL,
  order_url text NOT NULL,
  challenge_url text,
  txt_value text,
  expires_at timestamptz NOT NULL,
  CHECK ((challenge_url IS NULL) = (txt_value IS NULL))
);
