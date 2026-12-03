import {
  and,
  auditEvents,
  eq,
  operations,
  settleOperation,
  sql,
  type HostingPanelDatabase,
  type OperationOutcome,
} from "@hosting-panel/database";

/**
 * Settles an operation together with the end its applier writes (issue #201). The operation row is locked first and
 * nothing is written once it has ended, so a break-glass unlock that closed the operation while a pass was waiting on a
 * call keeps its own end: one lastImport or lastUpdate, one end audit row. An operation that ended before its end was
 * written (the copy step fails it first) still gets the end, once: the end audit row marks that it was written.
 */
export async function settleWithEnd(
  db: HostingPanelDatabase,
  op: { readonly id: string; readonly resourceId: string },
  endAuditAction: string,
  outcome: OperationOutcome,
  writeEnd: (tx: HostingPanelDatabase) => Promise<void>,
): Promise<void> {
  if (await settleOperation(db, op.id, outcome, writeEnd)) return;
  await db.transaction(async (tx) => {
    // Two passes that both find it ended write the end one after the other, and the second finds the mark.
    await tx.select({ id: operations.id }).from(operations).where(eq(operations.id, op.id)).for("update");
    const [written] = await tx
      .select({ id: auditEvents.id })
      .from(auditEvents)
      .where(
        and(
          eq(auditEvents.action, endAuditAction),
          eq(auditEvents.targetId, op.resourceId),
          sql`${auditEvents.details}->>'operationId' = ${op.id}`,
        ),
      )
      .limit(1);
    if (!written) await writeEnd(tx as unknown as HostingPanelDatabase);
  });
}
