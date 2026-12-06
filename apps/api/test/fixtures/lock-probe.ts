import { sql, type HostingPanelDatabase } from "@hosting-panel/database";

/**
 * A probe for the order in which a transaction takes its row locks (#431). The test database is one connection, so two
 * transactions cannot wait on each other there; what a transaction holds at a given moment can still be read, because
 * a row locked FOR UPDATE carries the locking transaction's id in `xmax`.
 *
 * `probeLocks(tx, tag)` records what the calling transaction holds at that point: the site rows, the TLS publish state,
 * the DNS provider row and the domain rows. `installLockProbe` also records it before every domain row update, so the
 * first such row says what the transaction held when it began to write domain rows.
 */
export type LockProbeRow = {
  readonly tag: string;
  readonly sites: number;
  readonly state: boolean;
  readonly provider: boolean;
  readonly domains: number;
};

export async function installLockProbe(db: HostingPanelDatabase): Promise<void> {
  await db.execute(
    sql.raw(`CREATE TABLE hp_lock_probe (
      n serial PRIMARY KEY, tag text NOT NULL, sites int NOT NULL, state boolean NOT NULL, provider boolean NOT NULL, domains int NOT NULL
    )`),
  );
  await db.execute(
    sql.raw(`CREATE FUNCTION hp_probe_locks(probe_tag text) RETURNS void AS $$
      BEGIN
        INSERT INTO hp_lock_probe (tag, sites, state, provider, domains) VALUES (
          probe_tag,
          (SELECT count(*) FROM sites s WHERE s.xmax = pg_current_xact_id()::xid),
          EXISTS (SELECT 1 FROM tls_publish_state p WHERE p.xmax = pg_current_xact_id()::xid),
          EXISTS (SELECT 1 FROM dns_provider_settings d WHERE d.xmax = pg_current_xact_id()::xid),
          (SELECT count(*) FROM domains m WHERE m.xmax = pg_current_xact_id()::xid)
        );
      END $$ LANGUAGE plpgsql`),
  );
  await db.execute(
    sql.raw(`CREATE FUNCTION hp_probe_domain_write() RETURNS trigger AS $$
      BEGIN PERFORM hp_probe_locks('domain write'); RETURN NEW; END $$ LANGUAGE plpgsql`),
  );
  await db.execute(sql.raw("CREATE TRIGGER hp_probe_domain_write BEFORE UPDATE ON domains FOR EACH ROW EXECUTE FUNCTION hp_probe_domain_write()"));
}

/** Records what `tx` holds now, under `tag`. */
export async function probeLocks(tx: HostingPanelDatabase, tag: string): Promise<void> {
  await tx.execute(sql`SELECT hp_probe_locks(${tag})`);
}

export async function lockProbeRows(db: HostingPanelDatabase): Promise<LockProbeRow[]> {
  const result = await db.execute<LockProbeRow>(sql.raw("SELECT tag, sites::int AS sites, state, provider, domains::int AS domains FROM hp_lock_probe ORDER BY n"));
  return result.rows;
}
