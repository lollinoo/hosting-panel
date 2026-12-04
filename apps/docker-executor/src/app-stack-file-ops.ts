/**
 * How many file operations of an application are in progress (ADR-0045). Every operation holds one for as long as it
 * runs; start, restart, create, remove and the backup runner refuse while the count is above 0, and first remove the
 * application's idle helpers. The count lives in the one executor process, like the stack lock and the backup lane.
 */
export class AppStackFileOps {
  private readonly counts = new Map<string, number>();

  /** Holds one operation of the stack. The returned release is idempotent. */
  public begin(stackId: string): () => void {
    this.counts.set(stackId, (this.counts.get(stackId) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const left = (this.counts.get(stackId) ?? 1) - 1;
      if (left <= 0) this.counts.delete(stackId);
      else this.counts.set(stackId, left);
    };
  }

  public active(stackId: string): number {
    return this.counts.get(stackId) ?? 0;
  }
}
