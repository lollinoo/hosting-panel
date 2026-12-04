import { describe, expect, it } from "vitest";
import {
  APP_BUILT_IN_TEMPLATES,
  APP_STACK_BACKUP_KINDS,
  APP_STACK_BACKUP_STATUSES,
  APP_STACK_BACKUP_STEP_KEYS,
  APP_STACK_BACKUP_UNAVAILABLE_REASONS,
  APP_STACK_COMPONENT_HEALTH,
  APP_STACK_REASONS,
  APP_STACK_RESTORE_STATUSES,
  APP_STACK_STATUSES,
  APP_STACK_STEP_KEYS,
  BACKUP_PROBLEMS,
} from "@hosting-panel/contracts";
import { errorMessage } from "@/i18n";
import { en } from "@/i18n/en";
import { it as itMsgs } from "@/i18n/it";
import { appTemplateRefusalText } from "@/components/admin/app-template-text";
import {
  APP_STACK_BACKUP_SHARED_PROBLEMS,
  APP_STACK_STATUS_TONE,
  COMPONENT_HEALTH_TONE,
  appStackBackupProblemText,
  appStackChangeRefusalText,
  appStackProblemText,
  appStackRefusalText,
  appStackRestoreRefusalText,
  formatCpu,
  formatMemory,
} from "@/components/app-stacks/app-stack-view";

const locales = [
  ["en", en],
  ["it", itMsgs],
] as const;
const CODES = [
  "RESOURCE_LOCKED",
  "OPERATION_AMBIGUOUS",
  "DOMAIN_CONFLICT",
  "CERTIFICATE_IN_USE",
  "IDEMPOTENCY_CONFLICT",
  "NOT_FOUND",
  "NOT_SUPPORTED",
  "QUOTA_EXCEEDED",
  "RATE_LIMITED",
  "DOCKER_ENGINE_UNAVAILABLE",
];
const TONES = ["success", "warning", "destructive", "secondary", "outline"];
const MIB = 2 ** 20;

function leaves(o: object, prefix = ""): [string, string][] {
  return Object.entries(o).flatMap(([k, v]) => (typeof v === "string" ? [[`${prefix}${k}`, v] as [string, string]] : leaves(v as object, `${prefix}${k}.`)));
}
const placeholders = (s: string) => [...s.matchAll(/\{(\w+)\}/g)].map((x) => x[1]!).sort();

describe("application refusal texts", () => {
  it.each(locales)("%s: appStackRefusalText has its own sentence for every APP_STACK_REASONS value", (_n, m) => {
    const generic = errorMessage(m, "VALIDATION_ERROR");
    for (const r of APP_STACK_REASONS) {
      const text = appStackRefusalText(m, "VALIDATION_ERROR", r);
      expect(text, r).toBe((m.apps.reasons as Record<string, string>)[r]);
      expect(text, r).not.toBe(generic);
      expect(text, r).not.toBe(m.errors.generic);
    }
    expect(appStackRefusalText(m, "ALREADY_EXISTS", "name_taken")).toBe(m.apps.reasons.name_taken);
  });

  it.each(locales)("%s: the refusals of the first address of an application that is set up in the browser each have their own sentence, in customer words (#51)", (name, m) => {
    const generic = errorMessage(m, "VALIDATION_ERROR");
    const reasons = m.apps.reasons as Record<string, string>;
    const texts = new Set<string>();
    for (const reason of ["protection_required", "address_after_install"]) {
      const text = appStackRefusalText(m, "VALIDATION_ERROR", reason);
      expect(text, reason).toBe(reasons[reason]);
      expect(text, reason).not.toBe(generic);
      expect(text, reason).not.toMatch(/apr1|htpasswd|basic ?auth|docker|traefik|hash/i);
      texts.add(text);
    }
    expect(texts.size).toBe(2);
    // The first says it is asked again when every address is removed, so the next refusal is not a surprise.
    expect(reasons.protection_required).toMatch(name === "en" ? /remove every address/i : /rimuovi tutti gli indirizzi/i);
    expect(reasons.address_after_install).toMatch(name === "en" ? /after the install/i : /dopo l'installazione/i);
  });

  it.each(locales)("%s: the executor's refusals that only the administrator can look into say so, and none says the software is not approved (#325)", (name, m) => {
    const reasons = m.apps.reasons as Record<string, string>;
    const contact = name === "en" ? /contact the server administrator/i : /contatta l'amministratore del server/i;
    const approved = name === "en" ? /not approved|not allowed/i : /non è approvato|non consentit/i;
    const texts = new Set<string>();
    for (const reason of ["STACK_NAMESPACE_CONFLICT", "STACK_IMAGE_DIGEST_MISMATCH", "STACK_PLAN_HASH_MISMATCH"] as const) {
      const text = appStackProblemText(m, reason) ?? "";
      expect(text, reason).toBe(reasons[reason]);
      expect(text, reason).toMatch(contact);
      expect(text, reason).not.toMatch(approved);
      expect(text, reason).not.toBe(reasons.STACK_IMAGE_NOT_ALLOWED);
      expect(text, reason).not.toMatch(/docker|container|contenitor|image|immagin|digest|hash/i);
      texts.add(text);
    }
    expect(texts.size).toBe(3);
    // A busy application is for later, not for the administrator (#324).
    expect(appStackProblemText(m, "STACK_BUSY")).toBe(reasons.STACK_BUSY);
    expect(reasons.STACK_BUSY).not.toMatch(contact);
  });

  it.each(locales)("%s: a delete that was refused as busy may have stopped the application, and the sentence says asking again finishes it (#324)", (name, m) => {
    const text = (m.apps.reasons as Record<string, string>).STACK_BUSY!;
    expect(text).toMatch(name === "en" ? /already be stopped or unreachable/i : /già ferma o irraggiungibile/i);
    expect(text).toMatch(name === "en" ? /asking for the delete again finishes it/i : /chiedere di nuovo l'eliminazione la completa/i);
    // The wait-and-retry advice of every other refused action stays.
    expect(text).toMatch(name === "en" ? /wait for it to finish, then try again/i : /attendi che finisca, poi riprova/i);
  });

  it.each(locales)("%s: a delete refused by the server tells the cause of the refusal, then that the delete did not finish and asking again finishes it (#325)", (name, m) => {
    const reasons = m.apps.reasons as Record<string, string>;
    const causes = m.apps.history.deleteUnfinishedCause as Record<string, string>;
    const unfinished = [...Object.keys(causes)];
    expect(unfinished.sort()).toEqual(["STACK_IMAGE_DIGEST_MISMATCH", "STACK_NAMESPACE_CONFLICT", "STACK_PLAN_HASH_MISMATCH", "STACK_SAFETY_REFUSED"]);
    const texts = new Set<string>();
    for (const problem of unfinished) {
      const text = appStackProblemText(m, problem, "stack.delete") ?? "";
      // The cause is the one of the refusal's own sentence, whose ending ("this action was not done") is the part that does not hold.
      expect(reasons[problem]!.startsWith(`${causes[problem]},`), problem).toBe(true);
      expect(text.startsWith(`${causes[problem]},`), problem).toBe(true);
      expect(text, problem).not.toMatch(name === "en" ? /not done/i : /non è stata eseguita/i);
      expect(text, problem).toMatch(name === "en" ? /the delete did not finish/i : /l'eliminazione non è stata completata/i);
      expect(text, problem).toMatch(name === "en" ? /already be stopped or unreachable/i : /già ferma o irraggiungibile/i);
      expect(text, problem).toMatch(name === "en" ? /contact the server administrator/i : /contatta l'amministratore del server/i);
      expect(text, problem).toMatch(name === "en" ? /asking for the delete again finishes it/i : /chiedere di nuovo l'eliminazione la completa/i);
      expect(text, problem).not.toMatch(/\{|\}/);
      // Any other kind of operation keeps the refusal's own sentence.
      for (const kind of ["stack.deploy", "stack.upgrade", "stack.rollback", "stack.start", "stack.stop", "stack.restart", undefined]) expect(appStackProblemText(m, problem, kind), problem).toBe(reasons[problem]);
      texts.add(text);
    }
    expect(texts.size).toBe(4);
    // Busy has its own delete line and every other problem of a delete reads as before.
    expect(appStackProblemText(m, "STACK_BUSY", "stack.delete")).toBe(reasons.STACK_BUSY);
    expect(appStackProblemText(m, "STACK_HEALTH_TIMEOUT", "stack.delete")).toBe(reasons.STACK_HEALTH_TIMEOUT);
    expect(appStackProblemText(m, null, "stack.delete")).toBeNull();
    expect(appStackProblemText(m, "constructor", "stack.delete")).toBe(m.apps.history.problemGeneric);
  });

  const WORDS = {
    it: {
      cpu_limit_reached:
        "Le tue applicazioni userebbero più processore di quello che hai a disposizione su questo server. Elimina un'applicazione che non ti serve o chiedi all'amministratore.",
      memory_limit_reached:
        "Le tue applicazioni userebbero più memoria di quella che hai a disposizione su questo server. Elimina un'applicazione che non ti serve o chiedi all'amministratore.",
    },
    en: {
      cpu_limit_reached:
        "Your applications would use more processor than you have on this server. Delete an application you no longer need, or ask your administrator.",
      memory_limit_reached:
        "Your applications would use more memory than you have on this server. Delete an application you no longer need, or ask your administrator.",
    },
  } as const;

  it.each(locales)("%s: a refusal for processor or memory says which one, not the generic limit (issue #151)", (name, m) => {
    const reasons: Record<string, string> = m.apps.reasons;
    for (const reason of ["cpu_limit_reached", "memory_limit_reached"] as const) {
      const text = appStackRefusalText(m, "QUOTA_EXCEEDED", reason);
      expect(text, reason).toBe(WORDS[name][reason]);
      expect(reasons[reason], reason).toBe(WORDS[name][reason]);
      expect(text, reason).not.toBe(m.apps.reasons.STACK_QUOTA_EXCEEDED);
      expect(text, reason).not.toBe(m.apps.codes.QUOTA_EXCEEDED);
      expect(text, reason).not.toMatch(/proxy|docker|container|contenitor|limite|limit\b/i);
      // An install, an upgrade and a rollback read the same sentence as any other action.
      expect(appStackChangeRefusalText(m, "QUOTA_EXCEEDED", reason, "running"), reason).toBe(text);
    }
    expect(reasons.cpu_limit_reached).not.toBe(reasons.memory_limit_reached);
    // The application limit keeps its sentence, and so does the problem of a deployment (where no bound is known).
    expect(appStackRefusalText(m, "QUOTA_EXCEEDED", "STACK_QUOTA_EXCEEDED")).toBe(m.apps.reasons.STACK_QUOTA_EXCEEDED);
    expect(appStackProblemText(m, "STACK_QUOTA_EXCEEDED")).toBe(m.apps.reasons.STACK_QUOTA_EXCEEDED);
  });

  it.each(locales)("%s: a refusal of the server's own safety checks says the server refused, nothing was done, and who to contact (#335)", (name, m) => {
    const reasons = m.apps.reasons as Record<string, string>;
    const text = appStackProblemText(m, "STACK_SAFETY_REFUSED") ?? "";
    expect(text).toBe(reasons.STACK_SAFETY_REFUSED);
    expect(text).toMatch(name === "en" ? /this server refused/i : /questo server ha rifiutato/i);
    expect(text).toMatch(name === "en" ? /this action was not done/i : /l'azione non è stata eseguita/i);
    expect(text).toMatch(name === "en" ? /contact the server administrator/i : /contatta l'amministratore del server/i);
    // Never the sentence of the software's list, never "not allowed", never "try again" (nothing the customer does fixes it).
    expect(text).not.toBe(reasons.STACK_IMAGE_NOT_ALLOWED);
    expect(text).not.toMatch(name === "en" ? /not approved|not allowed|try again/i : /non è approvato|non consentit|riprova/i);
    expect(text).not.toMatch(/docker|container|contenitor|image|immagin|digest|hash/i);
    for (const other of ["STACK_NAMESPACE_CONFLICT", "STACK_IMAGE_DIGEST_MISMATCH", "STACK_PLAN_HASH_MISMATCH"] as const) expect(text).not.toBe(reasons[other]);
    // The administrator's own list of reasons names it too, in words of its own.
    const admin = m.admin.appTemplates.reasons as Record<string, string>;
    expect(admin.STACK_SAFETY_REFUSED).toBeTruthy();
    expect(admin.STACK_SAFETY_REFUSED).not.toBe(admin.STACK_IMAGE_NOT_ALLOWED);
  });

  it.each(locales)("%s: a refusal because the server has no room left for another network says so, nothing was done, and who to contact (#99)", (name, m) => {
    const reasons = m.apps.reasons as Record<string, string>;
    const text = appStackProblemText(m, "STACK_NETWORK_RANGE_FULL") ?? "";
    expect(text).toBe(reasons.STACK_NETWORK_RANGE_FULL);
    expect(text).toMatch(name === "en" ? /no room left/i : /non ha più spazio/i);
    expect(text).toMatch(name === "en" ? /this action was not done/i : /l'azione non è stata eseguita/i);
    expect(text).toMatch(name === "en" ? /contact the server administrator/i : /contatta l'amministratore del server/i);
    // Nothing the customer does makes room, and the sentence names no network, address or Docker term.
    expect(text).not.toMatch(name === "en" ? /try again|not allowed|not approved/i : /riprova|non consentit|non è approvato/i);
    expect(text).not.toMatch(/docker|subnet|network|address|ipam|rete|indirizz/i);
    for (const other of ["STACK_NAMESPACE_CONFLICT", "STACK_IMAGE_DIGEST_MISMATCH", "STACK_PLAN_HASH_MISMATCH", "STACK_SAFETY_REFUSED"] as const) {
      expect(text).not.toBe(reasons[other]);
    }
    // A delete never creates a network: it has no unfinished-delete sentence for this reason.
    expect(appStackProblemText(m, "STACK_NETWORK_RANGE_FULL", "stack.delete")).toBe(text);
    const admin = m.admin.appTemplates.reasons as Record<string, string>;
    expect(admin.STACK_NETWORK_RANGE_FULL).toBeTruthy();
    expect(admin.STACK_NETWORK_RANGE_FULL).not.toBe(admin.STACK_SAFETY_REFUSED);
  });

  it.each(locales)("%s: a recreation that finds the software gone says so, nothing was done, and who to contact (#352)", (name, m) => {
    const reasons = m.apps.reasons as Record<string, string>;
    const text = appStackProblemText(m, "STACK_IMAGE_MISSING", "stack.recreate_component") ?? "";
    expect(text).toBe(reasons.STACK_IMAGE_MISSING);
    expect(text).toMatch(name === "en" ? /is not on this server/i : /non è presente sul server/i);
    expect(text).toMatch(name === "en" ? /this action was not done/i : /l'azione non è stata eseguita/i);
    expect(text).toMatch(name === "en" ? /contact the server administrator/i : /contatta l'amministratore del server/i);
    // Nothing the customer does puts the software back, and the sentence names no Docker term.
    expect(text).not.toMatch(name === "en" ? /try again|not allowed|not approved/i : /riprova|non consentit|non è approvato/i);
    expect(text).not.toMatch(/docker|container|contenitor|image|immagin|digest|pull/i);
    for (const other of ["STACK_NAMESPACE_CONFLICT", "STACK_IMAGE_DIGEST_MISMATCH", "STACK_SAFETY_REFUSED", "STACK_NETWORK_RANGE_FULL"] as const) {
      expect(text).not.toBe(reasons[other]);
    }
    const admin = m.admin.appTemplates.reasons as Record<string, string>;
    expect(admin.STACK_IMAGE_MISSING).toBeTruthy();
    expect(admin.STACK_IMAGE_MISSING).not.toBe(admin.STACK_IMAGE_NOT_ALLOWED);
  });

  it.each(locales)("%s: appTemplateRefusalText has its own sentence for every APP_STACK_REASONS value and the admin reasons", (_n, m) => {
    const generic = errorMessage(m, "VALIDATION_ERROR");
    const reasons = m.admin.appTemplates.reasons as Record<string, string>;
    for (const r of [...APP_STACK_REASONS, "slug_taken", "template_archived", "built_in", "unknown_version"]) {
      const text = appTemplateRefusalText(m, "VALIDATION_ERROR", r);
      expect(text, r).toBe(reasons[r]);
      expect(text, r).not.toBe(generic);
      expect(text, r).not.toBe(m.errors.generic);
    }
    expect(appTemplateRefusalText(m, "NOT_SUPPORTED")).toBe(m.admin.appTemplates.notAvailable);
    expect(appTemplateRefusalText(m, "PERMISSION_DENIED", "nope")).toBe(m.errors.PERMISSION_DENIED);
  });

  it.each(locales)("%s: a status refusal names the status in words; codes map before the generic errors", (_n, m) => {
    expect(appStackRefusalText(m, "RESOURCE_LOCKED", "stopped")).toBe(m.apps.reasons.status.replace("{status}", m.apps.status.stopped));
    expect(Object.keys(m.apps.codes).sort()).toEqual([...CODES].sort());
    for (const c of CODES) expect(appStackRefusalText(m, c), c).toBe((m.apps.codes as Record<string, string>)[c]);
    expect(appStackRefusalText(m, "RESOURCE_LOCKED", "nope")).toBe(m.apps.codes.RESOURCE_LOCKED);
    expect(appStackRefusalText(m, "VALIDATION_ERROR")).toBe(m.errors.VALIDATION_ERROR);
    expect(appStackRefusalText(m, "NOPE")).toBe(m.errors.generic);
  });

  it.each(locales)("%s: a stop that did not finish says what to do, not only the status", (_n, m) => {
    const text = appStackRefusalText(m, "RESOURCE_LOCKED", "stop_unfinished");
    expect(text).toBe((m.apps.reasons as Record<string, string>).stop_unfinished);
    expect(text).toContain(m.apps.actions.stop);
    expect(text).toContain(m.apps.actions.restart);
    expect(text).not.toBe(m.apps.codes.RESOURCE_LOCKED);
  });

  it.each(locales)("%s: a run of a task that holds the application says to try again in a few minutes", (_n, m) => {
    const text = appStackRefusalText(m, "RESOURCE_LOCKED", "task_running");
    expect(text).toBe((m.apps.reasons as Record<string, string>).task_running);
    expect(text).not.toBe(m.apps.codes.RESOURCE_LOCKED);
  });

  it("the Italian status refusal reads as the detail page expects", () => {
    expect(appStackRefusalText(itMsgs, "RESOURCE_LOCKED", "stopped")).toBe("Non è possibile ora: l'applicazione è nello stato «Ferma».");
  });

  it.each(locales)("%s: issue #106, a status refusal names a status only when it is the one the page shows", (_n, m) => {
    expect(appStackRefusalText(m, "RESOURCE_LOCKED", "running", "running")).toBe(m.apps.reasons.status.replace("{status}", m.apps.status.running));
    // A crashed component: the page shows failed, the API refused from its stored running.
    expect(appStackRefusalText(m, "RESOURCE_LOCKED", "running", "failed")).toBe(m.apps.reasons.notNow);
    expect(appStackRefusalText(m, "RESOURCE_LOCKED", "degraded", "unknown")).toBe(m.apps.reasons.notNow);
    for (const status of APP_STACK_STATUSES) expect(m.apps.reasons.notNow, status).not.toContain(m.apps.status[status]);
    // The lock answers without a status: its own sentence.
    expect(appStackRefusalText(m, "RESOURCE_LOCKED", undefined, "failed")).toBe(m.apps.codes.RESOURCE_LOCKED);
  });

  it.each(locales)("%s: appStackProblemText says why for a STACK_* reason or a code with its own sentence, a generic line otherwise", (_n, m) => {
    expect(appStackProblemText(m, null)).toBeNull();
    for (const r of APP_STACK_REASONS) expect(appStackProblemText(m, r), r).toBe((m.apps.reasons as Record<string, string>)[r]);
    for (const c of CODES) expect(appStackProblemText(m, c), c).toBe((m.apps.codes as Record<string, string>)[c]);
    expect(appStackProblemText(m, "OPERATION_AMBIGUOUS")).not.toBe(m.apps.history.problemGeneric);
    for (const p of ["OPERATION_INTERRUPTED", "name_taken", "constructor"]) expect(appStackProblemText(m, p), p).toBe(m.apps.history.problemGeneric);
  });

  it.each(locales)("%s: an image folder no volume covers is the server administrator's to fix, with no retry and no folder name (#98)", (_n, m) => {
    const text = appStackProblemText(m, "STACK_IMAGE_VOLUME_UNCOVERED")!;
    expect(text).toMatch(/administrator|amministratore/i);
    expect(text).not.toMatch(/try again|riprova|riprov/i);
    expect(text).not.toContain("/");
    expect(appStackRefusalText(m, "HOST_POLICY_DENIED", "STACK_IMAGE_VOLUME_UNCOVERED")).toBe(text);
    expect(text).not.toBe((m.apps.reasons as Record<string, string>).STACK_IMAGE_NOT_ALLOWED);
  });

  it.each(locales)("%s: a version that no longer passes the checks is the server administrator's to fix, with no retry (#205)", (_n, m) => {
    const text = (m.apps.reasons as Record<string, string>).STACK_TEMPLATE_INVALID!;
    expect(text).toMatch(/administrator|amministratore/i);
    expect(text).not.toMatch(/try again|later|riprova|riprov|più tardi/i);
    expect(appStackProblemText(m, "STACK_TEMPLATE_INVALID")).toBe(text);
  });

  it.each(locales)("%s: a way back to a release that holds a setting that is no longer allowed says why, and what to do instead (#135)", (_n, m) => {
    const text = appStackRefusalText(m, "VALIDATION_ERROR", "revision_unusable");
    expect(text).toBe(m.apps.reasons.revision_unusable);
    expect(appStackChangeRefusalText(m, "VALIDATION_ERROR", "revision_unusable")).toBe(text);
    expect(text).not.toBe(errorMessage(m, "VALIDATION_ERROR"));
    expect(text).not.toBe(m.apps.reasons.unknown_revision);
    expect(text).not.toBe(m.apps.reasons.STACK_PARAMETER_INVALID);
    // The customer is told to change the setting, and no internal name reaches them.
    expect(text).not.toMatch(/HP_|STACK_|revision_unusable/);
  });

  it.each(locales)("%s: a setting only the application decides has its own sentence", (_n, m) => {
    const text = appStackRefusalText(m, "VALIDATION_ERROR", "PARAM_VALUE_NOT_CUSTOMER");
    expect(text).toBe(m.apps.reasons.PARAM_VALUE_NOT_CUSTOMER);
    expect(text).not.toBe(errorMessage(m, "VALIDATION_ERROR"));
    expect(text).not.toBe(m.apps.reasons.STACK_PARAMETER_INVALID);
  });

  it.each(locales)("%s: a draft whose version is no longer offered says to remove it and install again; any other status keeps the general text", (_n, m) => {
    expect(appStackRefusalText(m, "VALIDATION_ERROR", "STACK_TEMPLATE_UNPUBLISHED", "draft")).toBe(m.apps.reasons.draftUnpublished);
    expect(m.apps.reasons.draftUnpublished).not.toBe(m.apps.reasons.STACK_TEMPLATE_UNPUBLISHED);
    for (const status of ["running", "stopped", "failed"] as const)
      expect(appStackRefusalText(m, "VALIDATION_ERROR", "STACK_TEMPLATE_UNPUBLISHED", status), status).toBe(m.apps.reasons.STACK_TEMPLATE_UNPUBLISHED);
    expect(appStackRefusalText(m, "VALIDATION_ERROR", "STACK_SECRET_MISSING", "draft")).toBe(m.apps.reasons.STACK_SECRET_MISSING);
  });
});

describe("application backup texts", () => {
  it.each(locales)("%s: status, kind, restore and reason words follow the contract lists", (_n, m) => {
    const t = m.apps.backups;
    expect(Object.keys(t.status)).toEqual([...APP_STACK_BACKUP_STATUSES]);
    expect(Object.keys(t.kind)).toEqual([...APP_STACK_BACKUP_KINDS]);
    expect(Object.keys(t.lastRestore)).toEqual([...APP_STACK_RESTORE_STATUSES]);
    expect(Object.keys(t.unavailable)).toEqual([...APP_STACK_BACKUP_UNAVAILABLE_REASONS]);
  });

  it.each(locales)("%s: every step of a backup, a restore and a clean-up has a label beside the ones every operation has", (_n, m) => {
    const steps: Record<string, string> = { ...m.apps.steps, ...m.apps.backups.steps };
    for (const k of APP_STACK_BACKUP_STEP_KEYS) expect(Object.hasOwn(steps, k), k).toBe(true);
    for (const k of Object.keys(m.apps.backups.steps)) {
      expect(APP_STACK_BACKUP_STEP_KEYS as readonly string[], k).toContain(k);
      expect(Object.hasOwn(m.apps.steps, k), k).toBe(false);
    }
  });

  it.each(locales)("%s: a problem reads in the application's words, a storage one in the shared words, anything else generically", (_n, m) => {
    const own: Record<string, string> = m.apps.backups.problem;
    const shared: Record<string, string> = m.site.backups.problem;
    for (const p of Object.keys(own)) {
      expect(BACKUP_PROBLEMS as readonly string[], p).toContain(p);
      expect(appStackBackupProblemText(m, p), p).toBe(own[p]);
    }
    for (const p of APP_STACK_BACKUP_SHARED_PROBLEMS) {
      expect(BACKUP_PROBLEMS as readonly string[], p).toContain(p);
      expect(Object.hasOwn(own, p), p).toBe(false);
      expect(shared[p], p).toBeTruthy();
      expect(appStackBackupProblemText(m, p), p).toBe(shared[p]);
    }
    const known = new Set<string>([...Object.keys(own), ...APP_STACK_BACKUP_SHARED_PROBLEMS]);
    const rest = BACKUP_PROBLEMS.filter((p) => !known.has(p));
    expect(rest).toContain("database_dump_failed");
    expect(rest).toContain("site_not_started");
    for (const p of [...rest, "nope", "constructor", "__proto__", "toString", ""]) expect(appStackBackupProblemText(m, p), p).toBe(own.other);
    expect(appStackBackupProblemText(m, null)).toBe(own.other);
  });

  it.each(locales)("%s: no sentence a backup problem can read names a site", (_n, m) => {
    for (const p of [...BACKUP_PROBLEMS, "nope"]) expect(appStackBackupProblemText(m, p), p).not.toMatch(/\b(sito|siti|site|sites)\b/i);
  });

  it.each(locales)("%s: an address being removed has its own state and refusal, in no proxy word (issue #112)", (_n, m) => {
    const text = appStackRefusalText(m, "RESOURCE_LOCKED", "address_removing");
    expect(text).toBe(m.apps.reasons.address_removing);
    expect(text).not.toBe(m.apps.codes.RESOURCE_LOCKED);
    for (const t of [text, m.apps.domains.removing, m.apps.domains.removingHint]) expect(t).not.toMatch(/proxy|caddy|traefik|docker|route/i);
  });

  it.each(locales)("%s: a restore refused for the password of an address says to put one on every address first; other refusals read as usual (issue #374)", (_n, m) => {
    const text = appStackRestoreRefusalText(m, "RESOURCE_LOCKED", "protection_required");
    expect(text).toBe(m.apps.backups.restoreNeedsPassword);
    // Not the sentence of an address that is added without one, nor the one of the code.
    expect(text).not.toBe(m.apps.reasons.protection_required);
    expect(text).not.toBe(m.apps.codes.RESOURCE_LOCKED);
    expect(text).not.toMatch(/proxy|caddy|traefik|docker|route|apr1|\{|\}/i);
    expect(text).toMatch(/password/i);
    // The restored site is before its setup again: the password comes off only after it (ADR-0036 §8.11).
    expect(text).toMatch(_n === "en" ? /setup again before you remove the password/ : /rifai la configurazione prima di togliere la password/);
    expect(appStackRestoreRefusalText(m, "VALIDATION_ERROR", "not_restorable")).toBe(m.apps.reasons.not_restorable);
    expect(appStackRestoreRefusalText(m, "RESOURCE_LOCKED", "updating", "running")).toBe(appStackRefusalText(m, "RESOURCE_LOCKED", "updating", "running"));
    expect(appStackRestoreRefusalText(m, "NOT_FOUND")).toBe(m.apps.codes.NOT_FOUND);
    // The address form keeps its own sentence for the same reason.
    expect(appStackRefusalText(m, "VALIDATION_ERROR", "protection_required")).toBe(m.apps.reasons.protection_required);
  });

  it.each(locales)("%s: a name a site is still withdrawing has its own refusal, which names no site (issue #293)", (_n, m) => {
    const text = appStackRefusalText(m, "DOMAIN_CONFLICT", "domain_held");
    expect(text).toBe(m.apps.reasons.domain_held);
    expect(text).not.toBe(m.apps.codes.DOMAIN_CONFLICT);
    expect(text).not.toMatch(/proxy|caddy|traefik|docker|route/i);
  });

  it.each(locales)("%s: a change of version held by an address being removed says to try again in a few minutes, then to restart; other refusals read as usual", (_n, m) => {
    const text = appStackChangeRefusalText(m, "RESOURCE_LOCKED", "address_removing", "running");
    expect(text).toBe(m.apps.reasons.versionAddressRemoving);
    // A failed application, or one whose stop failed, never frees the address by itself: a restart does, and a
    // stop does when the application cannot start (a restart that fails at the health wait leaves the routes).
    expect(text).toContain(m.apps.actions.restart);
    expect(text).toContain(m.apps.actions.stop);
    expect(text).not.toBe(m.apps.reasons.address_removing);
    expect(text).not.toMatch(/proxy|caddy|traefik|docker|route/i);
    expect(appStackChangeRefusalText(m, "VALIDATION_ERROR", "domain_target_removed")).toBe(m.apps.reasons.domain_target_removed);
    expect(appStackChangeRefusalText(m, "VALIDATION_ERROR", "STACK_TEMPLATE_UNPUBLISHED", "draft")).toBe(m.apps.reasons.draftUnpublished);
    expect(appStackChangeRefusalText(m, "RESOURCE_LOCKED", "stopped")).toBe(appStackRefusalText(m, "RESOURCE_LOCKED", "stopped"));
  });

  it.each(locales)("%s: the refusals of a backup or a restore have their own sentences", (_n, m) => {
    const reasons: Record<string, string> = m.apps.reasons;
    for (const [code, reason] of [
      ["VALIDATION_ERROR", "no_data"],
      ["VALIDATION_ERROR", "no_destination"],
      ["VALIDATION_ERROR", "not_restorable"],
      ["QUOTA_EXCEEDED", "too_many_requests"],
      ["VALIDATION_ERROR", "confirmation_mismatch"],
    ] as const) {
      const text = appStackRefusalText(m, code, reason);
      expect(text, reason).toBe(reasons[reason]);
      expect(text, reason).not.toBe(errorMessage(m, code));
      expect(text, reason).not.toBe(m.apps.codes.QUOTA_EXCEEDED);
    }
  });
});

describe("application formats and tones", () => {
  it("formatCpu writes vCPU with at most two decimals and the console's decimal separator", () => {
    for (const [milli, text, textIt] of [
      [0, "0 vCPU", "0 vCPU"],
      [500, "0.5 vCPU", "0,5 vCPU"],
      [1000, "1 vCPU", "1 vCPU"],
      [1250, "1.25 vCPU", "1,25 vCPU"],
      [2000, "2 vCPU", "2 vCPU"],
      [12_500, "12.5 vCPU", "12,5 vCPU"],
    ] as const) {
      expect(formatCpu(milli, "en")).toBe(text);
      expect(formatCpu(milli, "it")).toBe(textIt);
    }
  });

  it("formatMemory writes MiB below 1 GiB and GiB from there, one decimal at most, with the console's separator", () => {
    for (const [bytes, text, textIt] of [
      ["0", "0 MiB", "0 MiB"],
      [String(256 * MIB), "256 MiB", "256 MiB"],
      [String(1536 * MIB), "1.5 GiB", "1,5 GiB"],
      [String(16 * 1024 * MIB), "16 GiB", "16 GiB"],
      [String(1024 * 1024 * MIB), "1024 GiB", "1024 GiB"],
      [String(2560 * MIB), "2.5 GiB", "2,5 GiB"],
    ] as const) {
      expect(formatMemory(bytes, "en")).toBe(text);
      expect(formatMemory(bytes, "it")).toBe(textIt);
    }
  });

  it("the tone tables cover every status and every component health with a Badge variant", () => {
    expect(Object.keys(APP_STACK_STATUS_TONE).sort()).toEqual([...APP_STACK_STATUSES].sort());
    expect(Object.keys(COMPONENT_HEALTH_TONE).sort()).toEqual([...APP_STACK_COMPONENT_HEALTH].sort());
    for (const t of [...Object.values(APP_STACK_STATUS_TONE), ...Object.values(COMPONENT_HEALTH_TONE)]) expect(TONES).toContain(t);
  });
});

describe("application catalogs", () => {
  it("apps and admin.appTemplates have the same keys and the same placeholders in Italian and English", () => {
    for (const [e, i] of [
      [en.apps, itMsgs.apps],
      [en.admin.appTemplates, itMsgs.admin.appTemplates],
    ] as const) {
      const ie = new Map(leaves(i));
      expect(leaves(e).map(([k]) => k)).toEqual([...ie.keys()]);
      for (const [k, v] of leaves(e)) expect(placeholders(v), k).toEqual(placeholders(ie.get(k)!));
    }
  });

  it.each(locales)("%s: statuses, health and step words follow the contract lists", (_n, m) => {
    expect(Object.keys(m.apps.status)).toEqual([...APP_STACK_STATUSES]);
    expect(Object.keys(m.apps.health).sort()).toEqual([...APP_STACK_COMPONENT_HEALTH].sort());
    expect(Object.keys(m.apps.steps)).toEqual([...APP_STACK_STEP_KEYS]);
  });

  it.each(locales)("%s: the WordPress note says the application sends no mail and what it needs, in customer words (#176)", (n, m) => {
    const note = m.apps.detail.wordpressMail;
    expect(note.trim()).not.toBe("");
    expect(placeholders(note)).toEqual([]);
    expect(note).toMatch(n === "it" ? /non invia email da sola/ : /sends no mail by itself/);
    for (const what of n === "it" ? ["password dimenticata", "nuovi utenti", "avvisi dei moduli"] : ["lost-password mail", "new-user mail", "form notices"]) {
      expect(note, what).toContain(what);
    }
    expect(note).toMatch(n === "it" ? /plugin di posta collegato al tuo account email/ : /mail plugin connected to your own mail account/);
    expect(note).not.toMatch(/\b(container|docker|image|volume|network|service|template|relay|smtp|postfix|spf|dkim|contenitore|immagine|servizio|rete)\b/i);
  });

  it.each(locales)("%s: every built-in application category has a label in apps and admin.appTemplates", (_n, m) => {
    for (const { category } of APP_BUILT_IN_TEMPLATES) {
      expect(Object.hasOwn(m.apps.category, category), category).toBe(true);
      expect(Object.hasOwn(m.admin.appTemplates.category, category), category).toBe(true);
    }
  });
});
