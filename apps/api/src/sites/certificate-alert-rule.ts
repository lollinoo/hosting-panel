import type { CertProblem, CertStatus } from "@hosting-panel/contracts";

/** The last days before a certificate ends in which an unrenewed one is told (the sites' banner, and the applications'). */
export const CERTIFICATE_ALERT_WINDOW_MS = 14 * 24 * 3600_000;
/** Problems that mean the certificate cannot be issued as things stand, so one attempt is enough to say so. */
const NOT_ISSUED_PROBLEMS: ReadonlySet<CertProblem | null> = new Set(["port_80_blocked", "caa_blocked", "dns_provider", "other"]);

export interface CertificateAlertSubject {
  readonly certStatus: CertStatus;
  readonly certProblem: CertProblem | null;
  readonly certAttempts: number;
  readonly certExpiresAt: Date | null;
}

/**
 * The one rule for the address of a site and of an application: `expiring` for an active certificate that ends inside
 * the window or whose renewal is failing (a problem on an active certificate), `not_issued` for one that failed twice or
 * whose problem says it cannot be issued, nothing otherwise.
 */
export function certificateAlertKind(d: CertificateAlertSubject, now: number): "expiring" | "not_issued" | null {
  if (d.certStatus === "active") {
    const soon = d.certExpiresAt !== null && d.certExpiresAt.getTime() < now + CERTIFICATE_ALERT_WINDOW_MS;
    return soon || d.certProblem !== null ? "expiring" : null;
  }
  return (d.certStatus === "failed" && d.certAttempts >= 2) || NOT_ISSUED_PROBLEMS.has(d.certProblem) ? "not_issued" : null;
}
