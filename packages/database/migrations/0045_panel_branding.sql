-- The panel's name and accent colour (ADR-0047, issue #500): one row at most, the choice of the server administrator. A
-- panel with no row has the defaults (name "Hosting Panel", accent blue), so no row is seeded and a save is an upsert on
-- id = 1. The name's rules (1 to 40 characters after trimming, no control, direction-override or isolate character) are
-- held by the API; the table holds only the four accent keys. Additive: a new table that no earlier release names, so an
-- automatic rollback leaves it alone and shows the default name and accent, as before. No downgrade gate. Safe to run again.
CREATE TABLE IF NOT EXISTS panel_branding (
  id SMALLINT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  name TEXT NOT NULL DEFAULT 'Hosting Panel',
  accent TEXT NOT NULL DEFAULT 'blue' CHECK (accent IN ('blue', 'teal', 'violet', 'rose')),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL
);
