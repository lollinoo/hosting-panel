-- The primary address of an application (ADR-0037 R14): the address a template reads as HP_APP_HOST and HP_APP_URL
-- (ADR-0036 section 8.13). One flag per address and one flagged address per application, as the sites have
-- (uq_domains_one_primary_per_site). Additive: one column and one index, so the previous release keeps running after an
-- automatic rollback: it never names the column, its new addresses are not flagged, and nothing here refuses a write of
-- it. That is why no CHECK says that a primary neither redirects nor is being removed (the previous release writes both
-- without knowing the flag): the repository keeps the rule and settles the flag at the next change of the addresses.
-- The downgrade is gated, but not by this column: the previous release refuses the template variables HP_APP_HOST and
-- HP_APP_URL at compile, so hp-update names the feature app-address-values (infra/linux/lib/common.sh, keyed on this
-- migration) and refuses to go back while a template version reads them. Safe to run again.
ALTER TABLE app_stack_domains ADD COLUMN IF NOT EXISTS is_primary BOOLEAN NOT NULL DEFAULT FALSE;

-- The oldest address of every application that does not redirect and is not being removed becomes its primary (the host
-- name decides between two created at the same instant). An application that already has a flagged address is left
-- alone, so running this again never undoes the choice of a customer.
UPDATE app_stack_domains
   SET is_primary = TRUE
 WHERE id IN (
   SELECT DISTINCT ON (stack_id) id
     FROM app_stack_domains
    WHERE redirect_to_domain_id IS NULL
      AND removal_requested_at IS NULL
      AND stack_id NOT IN (SELECT stack_id FROM app_stack_domains WHERE is_primary)
    ORDER BY stack_id, created_at, hostname
 );

CREATE UNIQUE INDEX IF NOT EXISTS uq_app_stack_domains_one_primary ON app_stack_domains (stack_id) WHERE is_primary;
