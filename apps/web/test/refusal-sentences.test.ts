// Issue #307: a refusal the API answers with a code of its own reads as that code's sentence on every page, not as the
// generic "try again". The shared `errors` map holds one sentence per code; each page falls back to it. A suspended customer is
// told why a site, address or notification change was refused. To give another code a sentence, add a row to REFUSALS and the
// sentence to `errors` in en.ts and it.ts: the checks below then run on every page that changes something.
import * as React from "react";
import { isValidElement, type ReactElement, type ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { APP_TEMPLATE_LIMITS, TEMPLATE_SOURCE_MAX_BYTES, type SiteDomainDto, type SiteDomainsDto, type NotificationSettingsDto } from "@hosting-panel/contracts";
import { errorMessage, format, type Messages } from "@/i18n";
import { en } from "@/i18n/en";
import { it as itMsgs } from "@/i18n/it";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
  usePathname: () => "/",
  redirect: vi.fn(),
}));

import { Button } from "@/components/ui/button";
import { RowActionsItem } from "@/components/ui/row-actions";
import { TotpCard } from "@/components/account/totp-card";
import { AppStackLogs } from "@/components/app-stacks/app-stack-logs";
import { AppStackTasks } from "@/components/app-stacks/app-stack-tasks";
import { appStackRefusalText } from "@/components/app-stacks/app-stack-view";
import { AppTemplateEditor } from "@/components/admin/app-template-editor";
import { SiteTemplateEditor } from "@/components/admin/site-template-editor";
import { BackupTargets, targetErrorText } from "@/components/admin/backup-targets";
import { CreateAdministratorDialog } from "@/components/admin/create-administrator-dialog";
import { CreateCustomerDialog } from "@/components/admin/create-customer-dialog";
import { DeleteSiteDialog } from "@/components/customer/delete-site-dialog";
import { DomainsPanel } from "@/components/customer/domains-panel";
import { createErrorView } from "@/components/customer/new-site";
import { sftpErrorText } from "@/components/customer/sftp-access";
import { SiteActions } from "@/components/customer/site-actions";
import { importErrorText, ImportFormStep, ReviewStep, TlsImportDialog } from "@/components/customer/tls-import-dialog";
import { NotificationSettings } from "@/components/shared/notification-settings";

type Refusal = { code: string; status: number; en: string; it: string };
const REFUSALS: Refusal[] = [
  {
    code: "ORGANIZATION_SUSPENDED",
    status: 403,
    en: "Your account is suspended, so nothing can be changed. Contact your hosting provider.",
    it: "Il tuo account è sospeso: non è possibile modificare nulla. Contatta il tuo fornitore di hosting.",
  },
  // #311: an ended session, a limit that is reached and a result that is not known.
  {
    code: "UNAUTHENTICATED",
    status: 401,
    en: "Your session has ended. Sign in again to continue.",
    it: "La sessione è scaduta. Accedi di nuovo per continuare.",
  },
  {
    code: "QUOTA_EXCEEDED",
    status: 409,
    en: "A limit has been reached. Remove something you no longer need, or ask your administrator.",
    it: "È stato raggiunto un limite. Elimina qualcosa che non ti serve più oppure chiedi al tuo amministratore.",
  },
  {
    code: "OPERATION_AMBIGUOUS",
    status: 502,
    en: "We don't know how this ended. Reload the page to see the result before you try again.",
    it: "Non sappiamo come è finita. Ricarica la pagina per vedere il risultato prima di riprovare.",
  },
];
const locales = [
  ["en", en],
  ["it", itMsgs],
] as const;
const sentence = (r: Refusal, m: Messages) => (m === en ? r.en : r.it);
const cases = REFUSALS.flatMap((r) => locales.map(([name, m]) => [r.code, name, r, m] as const));

describe("errorMessage gives the sentence of the code, not the generic one", () => {
  it.each(cases)("%s in %s", (_code, _name, r, m) => {
    expect(errorMessage(m, r.code)).toBe(sentence(r, m));
    expect(errorMessage(m, r.code)).not.toBe(m.errors.generic);
  });

  it("an unknown code and an empty code still read as the generic sentence", () => {
    for (const [, m] of locales) {
      expect(errorMessage(m, "NO_SUCH_CODE")).toBe(m.errors.generic);
      expect(errorMessage(m, "")).toBe(m.errors.generic);
    }
  });
});

// ---------------------------------------------------------------------------------------------
// A client component called once with stand-in hooks, so its handlers can be run without a DOM; `state` sets the first value of a slot.
const internals = (React as unknown as Record<string, { H: unknown }>).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE!;
function callHooks<P>(C: (p: P) => ReactNode, props: P, m: Messages, state: Record<number, unknown> = {}) {
  let s = 0;
  const sets: Array<[number, unknown]> = [];
  const ctx = { locale: m === en ? "en" : "it", messages: m };
  const prev = internals.H;
  internals.H = {
    useState: (v: unknown) => {
      const k = s++;
      return [k in state ? state[k] : typeof v === "function" ? (v as () => unknown)() : v, (x: unknown) => void sets.push([k, x])];
    },
    useRef: (v: unknown) => ({ current: v }),
    useCallback: (f: unknown) => f,
    useMemo: (f: () => unknown) => f(),
    useEffect: () => {},
    useLayoutEffect: () => {},
    useContext: () => ctx,
    use: () => ctx,
    useId: () => "qa-id",
  };
  try {
    return { tree: C(props), sets };
  } finally {
    internals.H = prev;
  }
}
type El = ReactElement<Record<string, unknown>>;
// A part that keeps a slot of its own in a prop (a panel's `actions`) is walked through that prop as well as its children.
const els = (node: unknown): El[] => {
  if (Array.isArray(node)) return node.flatMap(els);
  if (!isValidElement(node)) return [];
  const props = node.props as Record<string, unknown>;
  return [node as El, ...els(props.actions), ...els(props.children)];
};
const textOf = (node: unknown): string =>
  typeof node === "string" || typeof node === "number" ? String(node)
    : Array.isArray(node) ? node.map(textOf).join("")
    : isValidElement(node) ? textOf((node.props as Record<string, unknown>).children) : "";
const button = (tree: ReactNode, name: string) => els(tree).find((e) => e.type === Button && (e.props["aria-label"] === name || textOf(e) === name));
/** An item of a row's menu: the choice runs `onSelect`. */
const menuItem = (tree: ReactNode, name: string) => els(tree).find((e) => e.type === RowActionsItem && textOf(e) === name);
const destructive = (tree: ReactNode) => els(tree).find((e) => e.type === Button && e.props.variant === "destructive");
const press = (b: El | undefined) => (b!.props.onClick as () => Promise<void>)();
const ev = { preventDefault() {} };

const fetchMock = vi.fn();
const refuse = (r: Refusal) =>
  fetchMock.mockImplementation(
    async () => new Response(JSON.stringify({ error: { code: r.code, message: "m", requestId: "r", retryable: false, details: [] } }), { status: r.status, headers: { "Content-Type": "application/json" } }),
  );
beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});

describe("the site page says why a change was refused", () => {
  const props = { orgId: "o1", siteId: "s1", siteName: "wp-a.example.test", phpVersion: "8.4", phpVersions: ["8.4", "8.5"], csrfToken: "csrf" };
  const outcome = (r: Refusal, m: Messages) => [1, { tone: "error", text: sentence(r, m) }];

  it.each(cases)("%s in %s: Start, Stop, Restart and Change version", async (_code, _name, r, m) => {
    refuse(r);
    for (const [status, label] of [
      ["stopped", m.site.manage.start],
      ["ready", m.site.manage.stop],
      ["ready", m.site.manage.restart],
    ] as const) {
      const { tree, sets } = callHooks(SiteActions, { ...props, status } as never, m);
      await press(button(tree, label));
      expect(sets, label).toContainEqual(outcome(r, m));
    }
    const { tree, sets } = callHooks(SiteActions, { ...props, status: "ready" } as never, m, { 2: "8.5" });
    await press(button(tree, m.site.manage.phpApply));
    expect(sets, "Change version").toContainEqual(outcome(r, m));
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it.each(cases)("%s in %s: the delete", async (_code, _name, r, m) => {
    refuse(r);
    const { tree } = callHooks(SiteActions, { ...props, status: "ready" } as never, m);
    const dialog = els(tree).find((e) => e.type === DeleteSiteDialog)!;
    expect(await (dialog.props.onConfirm as (name: string) => Promise<string | null>)("wp-a.example.test")).toBe(sentence(r, m));
  });
});

describe("the addresses page says why a change was refused", () => {
  const NOW = Date.now();
  const dom = (over: Partial<SiteDomainDto> = {}): SiteDomainDto => ({
    id: "d1",
    hostname: "example.com",
    isPrimary: true,
    routed: true,
    challenge: "http-01",
    dns: { status: "ok", checkedAt: null, nextCheckAt: new Date(NOW + 86_400_000).toISOString(), observedA: [], observedAaaa: [] },
    certificate: { status: "active", problem: null, expiresAt: new Date(NOW + 60 * 86_400_000).toISOString(), retryAt: null, trusted: true },
    tls: { mode: "acme", certificateId: null, versionId: null, state: null, problem: null },
    ...over,
  });
  const initial: SiteDomainsDto = { domains: [dom()], serverIpv4: "203.0.113.5", routesPending: false, mail: { configured: false, fromAddress: null } };
  const panel = (m: Messages, state: Record<number, unknown> = {}) =>
    callHooks(DomainsPanel, { basePath: "/api/bff/orgs/o1/managed-sites/s1/domains", csrfToken: "csrf", initial }, m, state);
  const ERROR = 2; // the slot of the page's error text

  it.each(cases)("%s in %s: add, check and remove an address", async (_code, _name, r, m) => {
    refuse(r);
    const add = panel(m, { 4: "shop.example.com" });
    await (els(add.tree).find((e) => e.type === "form")!.props.onSubmit as (e: unknown) => Promise<void>)(ev);
    expect(add.sets, "add").toContainEqual([ERROR, sentence(r, m)]);

    const check = panel(m);
    await (menuItem(check.tree, m.site.domains.checkNow)!.props.onSelect as () => Promise<void>)();
    expect(check.sets, "check").toContainEqual([ERROR, sentence(r, m)]);

    const remove = panel(m, { 3: initial.domains[0] });
    await press(destructive(remove.tree));
    expect(remove.sets, "remove").toContainEqual([ERROR, sentence(r, m)]);
  });
});

describe("the new site page says why the site was not created", () => {
  it.each(cases)("%s in %s", (_code, _name, r, m) => {
    expect(createErrorView(m, r.code, [], true, [])).toEqual({ error: sentence(r, m), fieldErrors: {}, refresh: false });
  });
});

describe("the notification settings say why a change was refused", () => {
  const settings: NotificationSettingsDto = {
    audience: "server",
    mailReady: true,
    groups: ["availability", "backups", "certificates", "server"],
    channels: {
      email: { enabled: true, groups: ["availability", "server"], updatedAt: "2026-01-01T00:00:00.000Z", lastTestedAt: null, recipients: ["ops@example.org"] },
      webhook: null,
      telegram: null,
    },
    deliveries: [],
  };
  const ERROR = 9; // the slot of the card's error text
  const card = (m: Messages) => {
    const { tree } = callHooks(NotificationSettings, { csrfToken: "csrf", initial: settings, base: "/api/admin/notifications" }, m);
    const email = els(tree).find((e) => e.props.kind === "email")!;
    return callHooks(email.type as (p: unknown) => ReactNode, email.props, m);
  };

  it.each(cases)("%s in %s: save, test and remove a channel", async (_code, _name, r, m) => {
    refuse(r);
    const save = card(m);
    await (els(save.tree).find((e) => e.type === "form")!.props.onSubmit as (e: unknown) => Promise<void>)(ev);
    expect(save.sets, "save").toContainEqual([ERROR, sentence(r, m)]);

    const test = card(m);
    await press(button(test.tree, m.notifications.test));
    expect(test.sets, "test").toContainEqual([ERROR, sentence(r, m)]);

    const remove = card(m);
    await press(destructive(remove.tree));
    expect(remove.sets, "remove").toContainEqual([ERROR, sentence(r, m)]);
  });
});

// ---------------------------------------------------------------------------------------------
// #311: the other places where the console explained a refusal wrongly.
const has = (sets: Array<[number, unknown]>, value: unknown) => sets.some(([, v]) => JSON.stringify(v) === JSON.stringify(value));

describe("the certificate import dialog (#311)", () => {
  // QUOTA_EXCEEDED and RATE_LIMITED have the dialog's own sentences (below).
  it.each(cases.filter(([code]) => code !== "QUOTA_EXCEEDED"))(
    "%s in %s: a refusal that is not about the certificate reads as the shared sentence",
    (_code, _name, r, m) => {
      expect(importErrorText(m, r.code)).toBe(sentence(r, m));
      expect(importErrorText(m, r.code)).not.toBe(m.errors.generic);
    },
  );

  it.each(locales)("%s: a lack of permission and the certificate's own refusals keep their sentences", (_name, m) => {
    expect(importErrorText(m, "PERMISSION_DENIED")).toBe(m.errors.PERMISSION_DENIED);
    expect(importErrorText(m, "CERTIFICATE_KEY_MISMATCH")).toBe(m.errors.CERTIFICATE_KEY_MISMATCH);
    expect(importErrorText(m, "INTERNAL_ERROR")).toBe(m.errors.INTERNAL_ERROR);
    expect(importErrorText(m, "")).toBe(m.errors.generic);
  });
});

describe("the certificate import dialog names its own limits (#311 review)", () => {
  const wizard = (m: Messages) => m.site.domains.tls.wizard;
  const own = (m: Messages) => ({ RATE_LIMITED: wizard(m).rateLimited });

  it.each(locales)("%s: a new certificate that meets the limit says the account is full and to delete one", (_name, m) => {
    const text = importErrorText(m, "QUOTA_EXCEEDED", undefined, false);
    expect(text).toBe(wizard(m).quotaCertificates);
    expect(text).not.toBe(m.errors.QUOTA_EXCEEDED);
    expect(text).toMatch(/100/);
    expect(text).toMatch(/delete|elimina/i);
    // only the limit this call can meet: nothing about versions
    expect(text).not.toMatch(/20|version/i);
  });

  it.each(locales)("%s: a new version that meets the limit says the certificate is full and to import it as a new one", (_name, m) => {
    const text = importErrorText(m, "QUOTA_EXCEEDED", undefined, true);
    expect(text).toBe(wizard(m).quotaVersions);
    expect(text).not.toBe(m.errors.QUOTA_EXCEEDED);
    expect(text).toMatch(/20/);
    expect(text).toMatch(/new certificate|nuovo certificato/i);
    // only the limit this call can meet: nothing about the 100 certificates, and no advice to delete
    expect(text).not.toMatch(/100|delete|elimina/i);
  });

  // The dialog knows which call it sent: it must hand that to the text, or the sentence names the wrong limit.
  it.each(locales)("%s: the dialog shows the limit of the call it sent, a new certificate or a new version", async (_name, m) => {
    const PEM = {
      leafPem: "-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n",
      chainPem: "",
      privateKeyPem: "-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----\n",
    };
    const DIALOG_ERROR = 4; // the slot of the dialog's error text
    const sent = async (props: Record<string, unknown>) => {
      refuse({ code: "QUOTA_EXCEEDED", status: 409 } as Refusal);
      const { tree, sets } = callHooks(
        TlsImportDialog,
        { basePath: "/api/bff/orgs/o1/managed-sites/s1", csrfToken: "csrf", domains: [], onDone: () => {}, onClose: () => {}, ...props } as never,
        m,
        { 1: "shop", 2: PEM },
      );
      (els(tree).find((e) => e.type === ImportFormStep)!.props.onSubmit as () => void)();
      await vi.waitFor(() => expect(sets.some(([k, v]) => k === DIALOG_ERROR && typeof v === "string")).toBe(true));
      return sets.filter(([k, v]) => k === DIALOG_ERROR && typeof v === "string").map(([, v]) => v);
    };
    expect(await sent({})).toEqual([wizard(m).quotaCertificates]);
    expect(await sent({ certificateId: "ctf_" + "a".repeat(32), certificateName: "shop" })).toEqual([wizard(m).quotaVersions]);
  });

  it.each(locales)("%s: the two sentences differ, and a call that does not say defaults to a new certificate", (_name, m) => {
    expect(wizard(m).quotaCertificates).not.toBe(wizard(m).quotaVersions);
    expect(importErrorText(m, "QUOTA_EXCEEDED")).toBe(wizard(m).quotaCertificates);
  });

  it.each(locales)("%s: the rate limit says the next import can be accepted within the hour", (_name, m) => {
    const text = importErrorText(m, "RATE_LIMITED");
    expect(text).toBe(own(m).RATE_LIMITED);
    expect(text).not.toBe(m.errors.RATE_LIMITED);
    expect(text).toMatch(/hour|ora/i);
    // the same code also means "too many checks right now" and "other changes in progress": it must not say only one
    expect(text).toMatch(/wait|attendi/i);
  });

  it("the sentences, word for word", () => {
    expect(wizard(en).quotaCertificates).toBe(
      "Your account has reached its limit of 100 imported certificates. Delete one you no longer use and try again.",
    );
    expect(wizard(en).quotaVersions).toBe(
      "This certificate has reached its limit of 20 versions. Import this one as a new certificate instead.",
    );
    expect(own(en).RATE_LIMITED).toBe(
      "Too many certificate requests right now. Wait a few minutes and try again. If you imported many certificates in the last hour, the next import can be accepted within the hour.",
    );
  });

  it.each(locales)("%s: the shared sentences stay as they are for every other page", (_name, m) => {
    expect(errorMessage(m, "QUOTA_EXCEEDED")).toBe(m.errors.QUOTA_EXCEEDED);
    expect(errorMessage(m, "RATE_LIMITED")).toBe(m.errors.RATE_LIMITED);
    expect(m.errors.QUOTA_EXCEEDED).not.toMatch(/100|certificat/i);
  });
});

describe("no shared sentence names the wrong place (#311)", () => {
  it.each(locales)("%s: a busy request and a rate limit name no site and no SFTP account", (_name, m) => {
    expect(m.errors.RESOURCE_LOCKED).toBe(m.site.database.errors.RESOURCE_LOCKED);
    expect(m.errors.RESOURCE_LOCKED).not.toMatch(/\bsit[eo]\b/i);
    expect(m.errors.RATE_LIMITED).not.toMatch(/sftp/i);
  });

  it("the English sentences say what they should", () => {
    expect(en.errors.RESOURCE_LOCKED).toBe("Another change is still running. Wait a minute and try again.");
    expect(en.errors.RATE_LIMITED).toBe("Too many requests right now. Wait a minute and try again.");
  });

  it.each(locales)("%s: the SFTP page keeps its wait of up to an hour in a sentence of its own", (_name, m) => {
    const own = (m.site.files.sftp.errors as Record<string, string>).RATE_LIMITED;
    expect(own).toBeDefined();
    expect(own).toMatch(/sftp/i);
    expect(sftpErrorText(m, "RATE_LIMITED")).toBe(own);
    expect(sftpErrorText(m, "RATE_LIMITED")).not.toBe(m.errors.RATE_LIMITED);
    expect(sftpErrorText(m, "RESOURCE_LOCKED")).toBe(m.errors.RESOURCE_LOCKED);
  });
  it("the SFTP sentence is the one the shared sentence had", () => {
    expect(en.site.files.sftp.errors.RATE_LIMITED).toBe(
      "Too many requests right now. Wait a minute and try again; after many changes to SFTP accounts the wait can be up to an hour.",
    );
    expect(itMsgs.site.files.sftp.errors.RATE_LIMITED).toBe(
      "Troppe richieste in questo momento. Attendi un minuto e riprova; dopo molte modifiche agli account SFTP l'attesa può arrivare a un'ora.",
    );
  });
});

describe("create customer says the address may be in use (#311)", () => {
  const create = async (m: Messages, status: number, code: string) => {
    fetchMock.mockImplementation(
      async () => new Response(JSON.stringify({ error: { code, message: "m", requestId: "r", retryable: false, details: [] } }), { status, headers: { "Content-Type": "application/json" } }),
    );
    const { tree, sets } = callHooks(CreateCustomerDialog, { csrfToken: "csrf" }, m);
    await (els(tree).find((e) => e.type === "form")!.props.onSubmit as (e: unknown) => Promise<void>)(ev);
    return sets;
  };

  it.each(locales)("%s: a refusal with no field names the email address", async (_name, m) => {
    const sets = await create(m, 400, "VALIDATION_ERROR");
    expect(has(sets, m.admin.users.administrators.invalid)).toBe(true);
    expect(has(sets, m.errors.VALIDATION_ERROR)).toBe(false);
  });

  it.each(locales)("%s: an existing account and any other refusal keep their sentences", async (_name, m) => {
    expect(has(await create(m, 409, "ALREADY_EXISTS"), m.admin.users.conflict)).toBe(true);
    expect(has(await create(m, 403, "PERMISSION_DENIED"), m.errors.PERMISSION_DENIED)).toBe(true);
  });
});

describe("the backup destinations page (#311)", () => {
  const LOCAL = {
    id: "bkt_cccccccccccccccccccccccccccccccc",
    kind: "local",
    name: "This server",
    enabled: true,
    customerSelectable: false,
    legacy: false,
    archivedAt: null,
    retentionDays: null,
    s3: null,
    local: { root: "/var/lib/hosting-panel/local-repos", initializedAt: null },
    lastTest: null,
    usage: { policies: [], copies: 0, applications: 0 },
    createdAt: "2026-11-21T10:00:00.000Z",
    updatedAt: "2026-11-21T10:00:00.000Z",
  };
  const NOTICE = 2; // the slot of the page's notice
  const refuseWith = (status: number, code: string, reason?: string) =>
    fetchMock.mockImplementation(
      async () =>
        new Response(JSON.stringify({ error: { code, message: "m", requestId: "r", retryable: false, details: reason ? [{ reason, message: "m" }] : [] } }), {
          status,
          headers: { "Content-Type": "application/json" },
        }),
    );
  const page = (m: Messages, targets: unknown[]) =>
    callHooks(BackupTargets, { csrfToken: "csrf", initial: { targets, localRootConfigured: true }, localAvailable: true } as never, m);

  // The Test button is in the header of the local destination's panel.
  const testButton = (tree: unknown, m: Messages) =>
    els(tree).find((e) => e.type === Button && textOf(e) === m.admin.backups.targets.test.button)!;

  it.each(locales)("%s: a local destination that appeared meanwhile says it exists and to reload", async (_name, m) => {
    const own = m.admin.backups.targets.local.alreadyExists;
    expect(targetErrorText(m, "VALIDATION_ERROR", "local_target_exists")).toBe(own);
    expect(own).not.toBe(m.errors.VALIDATION_ERROR);
    expect(own).toMatch(/reload|ricarica/i);
    // another reason, and no reason, keep the shared sentence
    expect(targetErrorText(m, "VALIDATION_ERROR", "other")).toBe(m.errors.VALIDATION_ERROR);
    expect(targetErrorText(m, "VALIDATION_ERROR")).toBe(m.errors.VALIDATION_ERROR);
    // and the page shows it for the answer of the add
    refuseWith(400, "VALIDATION_ERROR", "local_target_exists");
    const { tree, sets } = page(m, []);
    (els(tree).find((e) => e.type === "form")!.props.onSubmit as (e: unknown) => void)(ev);
    await vi.waitFor(() => expect(sets).toContainEqual([NOTICE, { ok: false, text: own }]));
  });

  it.each(locales)("%s: a test whose result is unknown says so, whether the answer was lost or the API could not tell", async (_name, m) => {
    for (const [status, code] of [[502, "OPERATION_AMBIGUOUS"]] as const) {
      refuseWith(status, code);
      const { tree, sets } = page(m, [LOCAL]);
      (testButton(tree, m).props.onClick as () => void)();
      await vi.waitFor(() => expect(sets).toContainEqual([NOTICE, { ok: false, text: m.admin.backups.targets.test.ambiguous }]));
    }
    // a lost answer, as before
    fetchMock.mockRejectedValue(new Error("network"));
    const lost = page(m, [LOCAL]);
    (testButton(lost.tree, m).props.onClick as () => void)();
    await vi.waitFor(() => expect(lost.sets).toContainEqual([NOTICE, { ok: false, text: m.admin.backups.targets.test.ambiguous }]));
  });

  it.each(locales)("%s: another refusal of the test keeps its sentence", async (_name, m) => {
    refuseWith(409, "RESOURCE_LOCKED");
    const { tree, sets } = page(m, [LOCAL]);
    (testButton(tree, m).props.onClick as () => void)();
    await vi.waitFor(() => expect(sets).toContainEqual([NOTICE, { ok: false, text: m.errors.RESOURCE_LOCKED }]));
  });
});

// ---------------------------------------------------------------------------------------------
// #312: the second part of the hunt.
describe("an application's private values: the hourly limit says it (#312)", () => {
  it("the English and the Italian sentence, word for word", () => {
    expect(en.apps.reasons.secret_hourly_limit).toBe(
      "This application's private values were changed 10 times in the last hour. You can change them again within the hour.",
    );
    expect(itMsgs.apps.reasons.secret_hourly_limit).toBe(
      "I valori riservati di questa applicazione sono stati cambiati 10 volte nell'ultima ora. Potrai cambiarli di nuovo entro un'ora.",
    );
  });

  it.each(locales)("%s: the refusal with the reason reads as that sentence, any other RATE_LIMITED keeps its own", (_name, m) => {
    const own = m.apps.reasons.secret_hourly_limit;
    expect(appStackRefusalText(m, "RATE_LIMITED", "secret_hourly_limit")).toBe(own);
    expect(own).not.toBe(m.errors.RATE_LIMITED);
    // the logs' sentence, which shares the code, is not touched, and a refusal with no reason reads as before
    expect(appStackRefusalText(m, "RATE_LIMITED")).toBe(appStackRefusalText(m, "RATE_LIMITED", "other"));
    expect(appStackRefusalText(m, "RATE_LIMITED")).toBe(m.apps.codes.RATE_LIMITED);
    expect(appStackRefusalText(m, "RATE_LIMITED")).not.toBe(own);
  });
});

describe("the two-step card says it is already on (#312)", () => {
  const answer = (code: string, reason?: string) =>
    fetchMock.mockImplementation(
      async () =>
        new Response(JSON.stringify({ error: { code, message: "m", requestId: "r", retryable: false, details: reason ? [{ reason, message: "m" }] : [] } }), {
          status: 400,
          headers: { "Content-Type": "application/json" },
        }),
    );
  const start = async (m: Messages) => {
    const { tree, sets } = callHooks(TotpCard, { csrfToken: "csrf", enabled: false, canDisable: false }, m);
    await press(button(tree, m.account.totpStart));
    return sets;
  };

  it("the English and the Italian sentence, word for word", () => {
    expect(en.account.totpAlreadyOn).toBe("Two-step verification is already on. Reload the page.");
    expect(itMsgs.account.totpAlreadyOn).toBe("La verifica in due passaggi è già attiva. Ricarica la pagina.");
  });

  it.each(locales)("%s: the refusal with the reason says it is already on, and to reload", async (_name, m) => {
    answer("VALIDATION_ERROR", "totp_already_enabled");
    const sets = await start(m);
    expect(has(sets, m.account.totpAlreadyOn)).toBe(true);
    expect(has(sets, m.errors.VALIDATION_ERROR)).toBe(false);
  });

  it.each(locales)("%s: another refusal keeps its sentence", async (_name, m) => {
    answer("VALIDATION_ERROR");
    expect(has(await start(m), m.errors.VALIDATION_ERROR)).toBe(true);
    answer("VALIDATION_ERROR", "other");
    expect(has(await start(m), m.errors.VALIDATION_ERROR)).toBe(true);
    answer("INVALID_CREDENTIALS");
    expect(has(await start(m), m.account.currentPasswordWrong)).toBe(true);
  });
});

describe("the template editors name the size of a source that is too large (#312)", () => {
  const BIG = "a".repeat(65_537); // one byte over
  const SITE = { csrfToken: "csrf", module: "wordpress", target: { kind: "create", name: "", description: "" } } as const;
  const sources = {
    site: (m: Messages, source: string) => callHooks(SiteTemplateEditor, { ...SITE, initialSource: source } as never, m),
    app: (m: Messages, source: string) => callHooks(AppTemplateEditor, { csrfToken: "csrf", initialSource: source, target: { kind: "create" } }, m),
  };
  const status = { site: "template-source-status", app: "app-template-source-status" } as const;
  const labels = (m: Messages) => ({ site: m.admin.templates.editor, app: m.admin.appTemplates.editor });
  // The sentence as the reader sees it: the limit of its own template language, in KiB, filled in from the contracts (#487).
  const limitKiB = { site: TEMPLATE_SOURCE_MAX_BYTES / 1024, app: APP_TEMPLATE_LIMITS.sourceBytes / 1024 } as const;
  const tooLarge = (m: Messages, kind: "site" | "app") => format(labels(m)[kind].tooLarge, { sourceKiB: limitKiB[kind] });

  it("the English and the Italian sentence, word for word", () => {
    expect(en.admin.templates.editor.tooLarge).toBe("The template is larger than {sourceKiB} KiB. Shorten it and try again.");
    expect(itMsgs.admin.templates.editor.tooLarge).toBe("Il modello supera i {sourceKiB} KiB. Accorcialo e riprova.");
    expect(en.admin.appTemplates.editor.tooLarge).toBe(en.admin.templates.editor.tooLarge);
    expect(itMsgs.admin.appTemplates.editor.tooLarge).toBe(itMsgs.admin.templates.editor.tooLarge);
  });

  describe.each(["site", "app"] as const)("the %s template editor", (kind) => {
    const statusLine = (tree: ReactNode) => textOf(els(tree).find((e) => e.props.id === status[kind]));

    it.each(locales)("%s: the status line says it, not a syntax error with a byte count", (_name, m) => {
      const { tree } = sources[kind](m, BIG);
      expect(statusLine(tree)).toBe(tooLarge(m, kind));
    });

    it.each(locales)("%s: Validate and Save send nothing and show the sentence", async (_name, m) => {
      const { tree, sets } = sources[kind](m, BIG);
      await press(button(tree, labels(m)[kind].validate));
      expect(fetchMock).not.toHaveBeenCalled();
      expect(has(sets, tooLarge(m, kind))).toBe(true);
      sets.length = 0;
      await press(button(tree, labels(m)[kind].saveCreate));
      expect(fetchMock).not.toHaveBeenCalled();
      expect(has(sets, tooLarge(m, kind))).toBe(true);
    });

    it.each(locales)("%s: bytes are counted, not characters, and the limit itself is allowed", (_name, m) => {
      const same = (source: string) => statusLine(sources[kind](m, source).tree);
      expect(same("é".repeat(32_769))).toBe(tooLarge(m, kind)); // 65,538 bytes in 32,769 characters
      expect(same("é".repeat(32_768))).not.toBe(tooLarge(m, kind)); // exactly 65,536 bytes
      expect(same("# small\n")).not.toBe(tooLarge(m, kind));
    });
  });
});

describe("the site template editor says a template was archived meanwhile (#312)", () => {
  const SOURCE = "# a new version\n";
  const reply = (status: number, error?: { code: string; reason?: string }) =>
    fetchMock.mockImplementation(async (url: string) =>
      String(url).endsWith("/validate")
        ? new Response(JSON.stringify({ data: { valid: true, errors: [], preview: {} } }), { status: 200, headers: { "Content-Type": "application/json" } })
        : new Response(
            JSON.stringify({ error: { code: error!.code, message: "m", requestId: "r", retryable: false, details: error!.reason ? [{ reason: error!.reason, message: "m" }] : [] } }),
            { status, headers: { "Content-Type": "application/json" } },
          ),
    );
  const save = async (m: Messages) => {
    const { tree, sets } = callHooks(
      SiteTemplateEditor,
      { csrfToken: "csrf", module: "wordpress", initialSource: SOURCE, target: { kind: "version", templateId: "stpl_custom", archived: false } } as never,
      m,
    );
    await press(button(tree, m.admin.templates.editor.save));
    return sets;
  };

  it.each(locales)("%s: a refused save of a version of an archived template says it is archived", async (_name, m) => {
    reply(409, { code: "RESOURCE_LOCKED", reason: "template_archived" });
    const sets = await save(m);
    expect(has(sets, m.admin.templates.detail.archivedNotice)).toBe(true);
    expect(has(sets, m.errors.RESOURCE_LOCKED)).toBe(false);
  });

  it.each(locales)("%s: another refusal keeps its sentence", async (_name, m) => {
    reply(409, { code: "RESOURCE_LOCKED" });
    expect(has(await save(m), m.errors.RESOURCE_LOCKED)).toBe(true);
    reply(403, { code: "PERMISSION_DENIED" });
    expect(has(await save(m), m.errors.PERMISSION_DENIED)).toBe(true);
  });
});

describe("an application read after the session ended says to sign in (#312)", () => {
  const answer = (status: number, code?: string) =>
    fetchMock.mockImplementation(
      async () =>
        new Response(JSON.stringify(code ? { error: { code, message: "m", requestId: "r", retryable: false, details: [] } } : { nothing: true }), {
          status,
          headers: { "Content-Type": "application/json" },
        }),
    );
  const TASK = {
    key: "cache-clear",
    label: "Clear the cache",
    description: "",
    schedule: { frequency: "never" },
    nextRunAt: null,
    skipped: null,
    lastRun: null,
  };
  const logs = async (m: Messages) => {
    const { tree, sets } = callHooks(AppStackLogs, { orgId: "o1", stackId: "s1", componentKeys: ["web"] }, m);
    await press(button(tree, m.apps.logs.load));
    return sets;
  };
  const runs = async (m: Messages) => {
    const { tree, sets } = callHooks(
      AppStackTasks,
      { orgId: "o1", stackId: "s1", csrfToken: "csrf", initial: [TASK], run: { allowed: true, reason: null }, canControl: false } as never,
      m,
    );
    await (menuItem(tree, m.apps.tasks.runs.show)!.props.onSelect as () => Promise<void>)();
    return sets;
  };
  const readers = [
    ["the logs", logs, (m: Messages) => m.apps.logs.error],
    ["the task runs", runs, (m: Messages) => m.apps.tasks.runs.error],
  ] as const;

  describe.each(readers)("%s", (_what, read, own) => {
    it.each(locales)("%s: a 401 says the session ended, and a 403 says what the server said", async (_name, m) => {
      answer(401, "UNAUTHENTICATED");
      let sets = await read(m);
      expect(has(sets, m.errors.UNAUTHENTICATED)).toBe(true);
      expect(has(sets, own(m))).toBe(false);
      answer(403, "ORGANIZATION_SUSPENDED");
      sets = await read(m);
      expect(has(sets, m.errors.ORGANIZATION_SUSPENDED)).toBe(true);
      expect(has(sets, own(m))).toBe(false);
    });

    it.each(locales)("%s: a 401 or a 403 with no readable code still says why", async (_name, m) => {
      answer(401);
      expect(has(await read(m), m.errors.UNAUTHENTICATED)).toBe(true);
      answer(403);
      expect(has(await read(m), m.errors.PERMISSION_DENIED)).toBe(true);
    });

    it.each(locales)("%s: every other answer keeps its own sentence", async (_name, m) => {
      for (const status of [500, 502, 400]) {
        answer(status, "INTERNAL_ERROR");
        const sets = await read(m);
        expect(has(sets, own(m))).toBe(true);
        expect(has(sets, m.errors.UNAUTHENTICATED)).toBe(false);
      }
      fetchMock.mockRejectedValue(new Error("network"));
      expect(has(await read(m), own(m))).toBe(true);
    });
  });

  it.each(locales)("%s: the logs keep the sentences of a 503, a 404 and a 429", async (_name, m) => {
    for (const [status, text] of [
      [503, m.apps.logs.unavailable],
      [404, m.apps.logs.notFound],
      [429, m.apps.logs.busy],
    ] as const) {
      answer(status, "RATE_LIMITED");
      expect(has(await logs(m), text)).toBe(true);
    }
  });
});

describe("create administrator says where a lost password is reset (#339)", () => {
  const create = async (m: Messages, status: number, code: string, details: unknown[] = []) => {
    fetchMock.mockImplementation(
      async () => new Response(JSON.stringify({ error: { code, message: "m", requestId: "r", retryable: false, details } }), { status, headers: { "Content-Type": "application/json" } }),
    );
    const { tree, sets } = callHooks(CreateAdministratorDialog, { csrfToken: "csrf" }, m);
    await (els(tree).find((e) => e.type === "form")!.props.onSubmit as (e: unknown) => Promise<void>)(ev);
    return sets;
  };

  it.each(locales)("%s: the refusal of a used address points at the server command line", async (_name, m) => {
    const sets = await create(m, 400, "VALIDATION_ERROR");
    expect(has(sets, `${m.admin.users.administrators.invalid} ${m.admin.users.administrators.sshRepair}`)).toBe(true);
    expect(m.admin.users.administrators.sshRepair).toContain("hp-accounts reset-password");
    expect(m.admin.users.administrators.sshRepair).toContain("hp-accounts reset-totp");
  });

  it.each(locales)("%s: a refusal of a field, such as a name of only spaces, shows the check sentence without the command line", async (_name, m) => {
    const a = m.admin.users.administrators;
    const sets = await create(m, 400, "VALIDATION_ERROR", [{ field: "name", message: "Too small", reason: "too_small" }]);
    expect(has(sets, a.invalid)).toBe(true);
    expect(has(sets, `${a.invalid} ${a.sshRepair}`)).toBe(false);
    expect(sets.some(([, v]) => typeof v === "string" && v.includes(a.sshRepair))).toBe(false);
  });

  it.each(locales)("%s: another refusal keeps its sentence, and the customer dialog does not name the command line", async (_name, m) => {
    expect(has(await create(m, 403, "PERMISSION_DENIED"), m.errors.PERMISSION_DENIED)).toBe(true);
    // The customer dialog shares the sentence of the address, not the hint: a customer's password is reset in the console.
    fetchMock.mockImplementation(
      async () => new Response(JSON.stringify({ error: { code: "VALIDATION_ERROR", message: "m", requestId: "r", retryable: false, details: [] } }), { status: 400, headers: { "Content-Type": "application/json" } }),
    );
    const { tree, sets } = callHooks(CreateCustomerDialog, { csrfToken: "csrf" }, m);
    await (els(tree).find((e) => e.type === "form")!.props.onSubmit as (e: unknown) => Promise<void>)(ev);
    expect(has(sets, m.admin.users.administrators.invalid)).toBe(true);
  });
});

// Issue #400: Confirm on an address of a site that is not set up yet is refused as VALIDATION_ERROR with the reason
// domain_not_active; the wizard says so, not "check the highlighted fields" (nothing is highlighted on that step).
describe("the certificate wizard, when Confirm is refused because the site is not set up yet (#400)", () => {
  const DIALOG_ERROR = 4; // the slot of the dialog's error text
  const created = {
    certificate: { id: "cti_" + "b".repeat(32) },
    version: {
      id: "ctv_" + "a".repeat(32),
      versionNumber: 1,
      status: "pending",
      subject: "shop.example.com",
      issuer: "Example CA",
      sanDns: ["shop.example.com"],
      notBefore: "2026-05-01T00:00:00.000Z",
      notAfter: "2026-12-01T00:00:00.000Z",
      fingerprintSha256: "ab".repeat(32),
      keyType: "rsa",
      keyBits: 2048,
    },
  };
  const review = { 0: "review", 6: created, 7: [{ id: "d1", hostname: "shop.example.com", checked: true }] };
  const refuseConfirm = (reason: string | undefined) =>
    fetchMock.mockImplementation(
      async () =>
        new Response(
          JSON.stringify({ error: { code: "VALIDATION_ERROR", message: "m", requestId: "r", retryable: false, details: reason ? [{ field: "domainIds", message: "m", reason }] : [] } }),
          { status: 400, headers: { "Content-Type": "application/json" } },
        ),
    );
  const dialogProps = { basePath: "/api/bff/orgs/o1/managed-sites/s1", csrfToken: "csrf", domains: [], onDone: () => {}, onClose: () => {} } as never;
  const confirm = async (m: Messages, reason: string | undefined) => {
    refuseConfirm(reason);
    const { tree, sets } = callHooks(TlsImportDialog, dialogProps, m, review);
    (els(tree).find((e) => e.type === ReviewStep)!.props.onConfirm as () => void)();
    await vi.waitFor(() => expect(sets.some(([k, v]) => k === DIALOG_ERROR && typeof v === "string")).toBe(true));
    const shown = sets.filter(([k, v]) => k === DIALOG_ERROR && typeof v === "string").map(([, v]) => v);
    // The page is drawn again with that text: the review step is given it to show.
    const again = callHooks(TlsImportDialog, dialogProps, m, { ...review, [DIALOG_ERROR]: shown[0] }).tree;
    return { shown, reviewError: els(again).find((e) => e.type === ReviewStep)!.props.error };
  };

  it.each(locales)("%s: the review step says the site is not set up yet and to wait until it is ready", async (_name, m) => {
    const out = await confirm(m, "domain_not_active");
    expect(out.shown).toEqual([m.site.domains.errors.domain_not_active]);
    expect(out.reviewError).toBe(m.site.domains.errors.domain_not_active);
    expect(out.reviewError).not.toBe(m.errors.VALIDATION_ERROR);
    expect(fetchMock.mock.calls[0]![0]).toMatch(/\/activate$/);
  });

  it.each(locales)("%s: another refusal of Confirm reads as it did, the shared sentence", async (_name, m) => {
    for (const reason of [undefined, "not_in_options"]) {
      fetchMock.mockReset();
      const out = await confirm(m, reason);
      expect(out.shown).toEqual([m.errors.VALIDATION_ERROR]);
      expect(out.reviewError).toBe(m.errors.VALIDATION_ERROR);
    }
  });
});
