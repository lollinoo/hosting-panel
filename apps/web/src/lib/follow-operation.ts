import { isTerminalOperationStatus, type OperationDto } from "@hosting-panel/contracts";

/** How long the host page's operation panel follows one operation before it says to reload later. */
export const OPERATION_FOLLOW_LIMIT_MS = 10 * 60_000;

/**
 * Follows one operation by reading its URL until it ends. The next read starts only once the previous one has answered
 * and `intervalMs` has passed, so slow answers never pile up. A 401, 403 or 404 ends the follow at once: a read that is
 * refused for who is asking or for what is asked is refused the next time too. Any other answer that is not an
 * operation, or no answer at all, is told and tried again. Returns the function that stops it.
 */
export function followOperation(opts: {
  url: string;
  intervalMs: number;
  /** Read at once and then after each interval; false waits one interval before the first read. */
  immediate: boolean;
  /** Stop and call `onGiveUp` after this long; omitted, the follow lasts until the operation ends. */
  limitMs?: number;
  fetchImpl?: typeof fetch;
  now?: () => number;
  /** Every operation read, the last one (a terminal status) included. */
  onOperation: (operation: OperationDto) => void;
  /** A read that could not be used: an answer that is not an operation, or none. The follow goes on. */
  onTrouble: (kind: "failed" | "offline") => void;
  /** A 401, 403 or 404: the follow has ended. */
  onRefused: (status: number) => void;
  onGiveUp?: () => void;
}): () => void {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const now = opts.now ?? Date.now;
  const startedAt = now();
  let cancelled = false;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const overLimit = () => opts.limitMs !== undefined && now() - startedAt >= opts.limitMs;

  const scheduleNext = () => {
    if (cancelled) return;
    timer = setTimeout(() => void tick(), opts.intervalMs);
  };

  const tick = async () => {
    if (cancelled) return;
    if (overLimit()) {
      opts.onGiveUp?.();
      return;
    }
    try {
      const res = await fetchImpl(opts.url, { method: "GET", headers: { Accept: "application/json" }, cache: "no-store" });
      if (cancelled) return;
      if (res.status === 401 || res.status === 403 || res.status === 404) {
        opts.onRefused(res.status);
        return;
      }
      const body = res.ok ? ((await res.json().catch(() => null)) as { data?: OperationDto } | null) : null;
      if (cancelled) return;
      if (body?.data) {
        opts.onOperation(body.data);
        if (isTerminalOperationStatus(body.data.status)) return;
      } else {
        opts.onTrouble("failed");
      }
    } catch {
      if (cancelled) return;
      opts.onTrouble("offline");
    }
    scheduleNext();
  };

  if (opts.immediate) void tick();
  else scheduleNext();
  return () => {
    cancelled = true;
    if (timer !== null) clearTimeout(timer);
    timer = null;
  };
}
