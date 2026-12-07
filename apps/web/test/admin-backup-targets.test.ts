import { beforeEach, describe, expect, it, vi } from "vitest";
import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  UpdateDefaultSiteBackupPolicyInputSchema,
  UpdatePanelBackupPolicyInputSchema,
  type AdminBackupTargetDto,
  type BackupPolicyDto,
  type BackupSettingsDto,
} from "@hosting-panel/contracts";
import { errorMessage, format, type Messages } from "@/i18n";
import { en } from "@/i18n/en";
import { it as itMsgs } from "@/i18n/it";
import { I18nProvider } from "@/i18n/provider";

const fetchUpstream = vi.fn();
const getServerSession = vi.fn();
const getRequestLocale = vi.fn();

vi.mock("@/lib/upstream", async () => ({
  ...(await vi.importActual<object>("@/lib/upstream")),
  fetchUpstream: (...args: unknown[]) => fetchUpstream(...args),
}));
vi.mock("@/lib/server-session", () => ({
  getServerSession: (...args: unknown[]) => getServerSession(...args),
}));
vi.mock("@/i18n/server", () => ({ getRequestLocale: (...args: unknown[]) => getRequestLocale(...args) }));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Error(`REDIRECT:${url}`);
  },
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
  usePathname: () => "/admin/backups",
}));

import AdminBackupsPage from "@/app/admin/backups/page";
import { BackupTargets, canDeleteTarget, isLowSpace, targetErrorText, targetStateText, targetTestText } from "@/components/admin/backup-targets";
import { formatDateTime } from "@/components/admin/backup-settings-lib";
import { Button } from "@/components/ui/button";
import { Facts } from "@/components/ui/facts";
import { Panel } from "@/components/ui/panel";
import { targetMenus } from "./backup-menus";
import { callHooks, els, mountWithHooks, textOf } from "./hook-runtime";
import { BackupPolicyForm, policyErrorText, policyPatch, toggleTarget } from "@/components/admin/backup-policy";
import { BackupDisasterRecovery } from "@/components/admin/backup-disaster-recovery";

const SPEC_WARNING_IT =
  "I backup locali sullo stesso server non proteggono dalla perdita del server o del disco. Per disaster recovery conserva una copia fuori dal server e la chiave di recupero.";
const SPEC_WARNING_EN =
  "Local backups on the same server do not protect against losing the server or its disk. For disaster recovery, keep a copy off the server and the recovery key.";

const NOW = "2026-11-21T10:00:00.000Z";
const GIB = 1024 ** 3;

function target(over: Partial<AdminBackupTargetDto> & { id: string; kind: "s3" | "local" }): AdminBackupTargetDto {
  return {
    name: over.kind === "local" ? "This server" : "Offsite",
    enabled: true,
    customerSelectable: false,
    legacy: false,
    archivedAt: null,
    retentionDays: null,
    s3:
      over.kind === "s3"
        ? { endpoint: "https://s3.example.com", region: "eu-west-1", bucket: "panel-bkp", prefix: "hp/main", accessKeyId: "AKIA1234", secretAccessKeySet: true }
        : null,
    local: over.kind === "local" ? { root: "/var/lib/hosting-panel/local-repos", initializedAt: null } : null,
    lastTest: null,
    usage: { policies: [], copies: 0, applications: 0 },
    createdAt: NOW,
    updatedAt: NOW,
    ...over,
  } as AdminBackupTargetDto;
}

const S3 = target({ id: "bkt_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", kind: "s3", legacy: true, usage: { policies: ["default_site", "panel"], copies: 12, applications: 0 } });
const S3_ARCHIVED = target({ id: "bkt_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", kind: "s3", name: "Old bucket", archivedAt: NOW, usage: { policies: [], copies: 0, applications: 0 } });
const LOCAL = target({ id: "bkt_cccccccccccccccccccccccccccccccc", kind: "local" });

const wrap = (m: Messages, node: ReactElement, locale: "en" | "it" = "en") =>
  createElement(I18nProvider, { locale, messages: m, children: node });
const html = (m: Messages, node: ReactElement, locale: "en" | "it" = "en") =>
  renderToStaticMarkup(wrap(m, node, locale)).replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, "&");

function policy(over: Partial<BackupPolicyDto> = {}): BackupPolicyDto {
  return {
    scope: "default_site",
    siteId: null,
    scheduleHourUtc: 2,
    retentionDays: 14,
    targets: [{ targetId: S3.id, kind: "s3", priority: 1, required: true }],
    updatedAt: NOW,
    ...over,
  };
}

function legacySettings(): BackupSettingsDto {
  return {
    available: true,
    configured: true,
    endpoint: "https://s3.example.com",
    region: "eu-west-1",
    bucket: "panel-bkp",
    prefix: "hp/main",
    accessKeyId: "AKIA1234",
    secretAccessKeySet: true,
    scheduleHourUtc: 2,
    retentionDays: 14,
    lastNightlyRunOn: null,
    lastTest: null,
    updatedAt: NOW,
    lastPanelBackup: null,
    newestBackupsTotalBytes: 0,
  };
}

describe("BackupTargets (destinations tab)", () => {
  const props = { csrfToken: "csrf", localAvailable: true } as const;

  it("lists every target with state text and the two switches; the legacy one is marked", () => {
    const out = html(en, createElement(BackupTargets, { ...props, initial: { targets: [S3, S3_ARCHIVED], localRootConfigured: true } }));
    expect(out).toContain(en.admin.backups.targets.title);
    expect(out).toContain("Offsite");
    expect(out).toContain(en.admin.backups.targets.legacy);
    expect(out).toContain(en.admin.backups.targets.state.enabled);
    expect(out).toContain(en.admin.backups.targets.state.archived);
    expect(out).toContain(en.admin.backups.targets.state.neverTested);
    expect(out).toContain(en.admin.backups.targets.switches.customerSelectable);
    expect(out).toContain(format(en.admin.backups.targets.copiesCount, { count: 12 }));
    expect(out.match(/role="switch"/g)).toHaveLength(4);
    // An archived row is read-only: its two switches are disabled.
    const archivedRow = out.split("<tr").find((r) => r.includes("Old bucket")) ?? "";
    expect(archivedRow.match(/role="switch"[^>]*disabled/g)).toHaveLength(2);
  });

  it("shows an empty state when nothing is saved", () => {
    const out = html(en, createElement(BackupTargets, { ...props, localAvailable: false, initial: { targets: [], localRootConfigured: true } }));
    expect(out).toContain(en.admin.backups.targets.empty);
    expect(out).not.toContain("<table");
  });

  it("is two panels, not cards, and the table's dates are marked for hydration", () => {
    const tested = { ...S3, lastTest: { at: NOW, outcome: "ok" as const, problem: null, availableBytes: null, totalBytes: null } };
    const page = mountWithHooks(BackupTargets as (p: object) => never, { ...props, initial: { targets: [tested], localRootConfigured: true } }, en);
    const tree = page.tree;
    page.unmount();
    const caption = els(tree).find((e) => e.type === "p" && textOf(e) === targetTestText(en, tested, "en"));
    expect(caption, "the test line").toBeDefined();
    expect(caption!.props.suppressHydrationWarning).toBe(true);
    expect(textOf(caption)).toContain(formatDateTime(NOW, "en"));
    const out = html(en, createElement(BackupTargets, { ...props, initial: { targets: [S3], localRootConfigured: true } }));
    expect(out.match(/<section/g)).toHaveLength(2);
    expect(out).not.toContain("rounded-xl");
  });

  it("gives each panel a one-sentence description and puts the rest as the first line of its body", () => {
    for (const [m, locale] of [[en, "en"], [itMsgs, "it"]] as const) {
      const t = m.admin.backups.targets;
      const out = html(m, createElement(BackupTargets, { ...props, initial: { targets: [S3], localRootConfigured: true } }), locale);
      const [destinations = "", local = "", ...rest] = out.split("<section").slice(1);
      expect(rest).toHaveLength(0);
      for (const [panel, intro, more] of [
        [destinations, t.intro, t.introMore],
        [local, t.local.intro, t.local.introMore],
      ] as const) {
        const [head, body] = panel.split(/<\/div><div class="\[&_tr/);
        expect(intro.match(/[.!?]/g), intro).toHaveLength(1);
        expect(head, intro).toContain(`<p class="text-caption text-muted">${intro}</p>`);
        expect(head).not.toContain(more);
        expect(body, more).toContain(`pr-5"><p class="px-5 py-4 text-body text-muted">${more}</p>`);
      }
    }
  });

  it("leaves the same 16 px between the body line and the alert under it in both panels", () => {
    const out = html(en, createElement(BackupTargets, { ...props, initial: { targets: [S3], localRootConfigured: true } }));
    const local = out.split("<section")[2] ?? "";
    // The line owns the space above the warning: the warning's block has no top padding of its own.
    expect(local).toContain(`${en.admin.backups.targets.local.introMore}</p><div class="px-5"><div role="note"`);
    const page = mountWithHooks(BackupTargets as (p: object) => never, { ...props, initial: { targets: [S3], localRootConfigured: true } }, en);
    const tree = page.tree;
    page.unmount();
    const line = els(tree).find((e) => e.type === "p" && textOf(e) === en.admin.backups.targets.introMore);
    expect(String(line!.props.className)).toBe("px-5 py-4 text-body text-muted");
  });

  it("shows the state of a row as a pill and the last test under it, and the kind as a tag", () => {
    const out = html(en, createElement(BackupTargets, { ...props, initial: { targets: [S3, { ...S3, id: S3.id.replace("a", "d"), name: "Paused", enabled: false }, S3_ARCHIVED], localRootConfigured: true } }));
    const row = (name: string) => out.split("<tr").find((r) => r.includes(name)) ?? "";
    expect(row("Offsite")).toMatch(/data-tone="ok"[^>]*>(?:<[^>]+><\/span>)?Enabled/);
    expect(row("Paused")).toMatch(/data-tone="idle"[^>]*>(?:<[^>]+><\/span>)?Disabled/);
    expect(row("Old bucket")).toMatch(/data-tone="idle"[^>]*>(?:<[^>]+><\/span>)?Archived/);
    // An archived row has no test line: it is read only.
    expect(row("Old bucket")).not.toContain(en.admin.backups.targets.state.neverTested);
    expect(row("Offsite")).toContain(en.admin.backups.targets.state.neverTested);
    expect(row("Offsite")).toContain(en.admin.backups.targets.kind.s3);
  });

  it("offers Delete only for an unused, non-legacy row and Archive for a live one", () => {
    expect(canDeleteTarget(S3)).toBe(false); // legacy and in use
    expect(canDeleteTarget({ ...S3, usage: { policies: [], copies: 0, applications: 0 } })).toBe(false); // legacy
    expect(canDeleteTarget(S3_ARCHIVED)).toBe(true);
    expect(canDeleteTarget({ ...S3_ARCHIVED, usage: { policies: [], copies: 3, applications: 0 } })).toBe(false);
    // An application that chose it keeps it (ADR-0038 K14): archived or not, the page does not offer Delete.
    expect(canDeleteTarget({ ...S3_ARCHIVED, usage: { policies: [], copies: 0, applications: 1 } })).toBe(false);
  });

  describe("the menu of a destination row", () => {
    const { archive, delete: del } = en.admin.backups.targets;
    const SPARE = target({ id: "bkt_99999999999999999999999999999999", kind: "s3", name: "Spare" });
    const menus = (targets: AdminBackupTargetDto[], m: Messages = en) =>
      targetMenus({ ...props, initial: { targets, localRootConfigured: true } }, m);

    it("holds Archive, a separator and the destructive Delete, in that order, for a live row that nothing uses", () => {
      expect(menus([SPARE])).toEqual([{ who: "Actions for Spare", entries: [archive.button, "--", `${del.button}!`], disabled: [] }]);
    });

    it("holds only Archive for a live row that is in use or the original settings", () => {
      expect(menus([S3])).toEqual([{ who: "Actions for Offsite", entries: [archive.button], disabled: [] }]);
    });

    it("holds only Delete for an archived row that nothing uses, with no separator", () => {
      expect(menus([S3_ARCHIVED])).toEqual([{ who: "Actions for Old bucket", entries: [`${del.button}!`], disabled: [] }]);
    });

    it("has no menu for an archived row that holds backups or was chosen by an application", () => {
      const held = { ...S3_ARCHIVED, usage: { policies: [], copies: 3, applications: 0 } };
      const chosen = { ...S3_ARCHIVED, id: "bkt_88888888888888888888888888888888", usage: { policies: [], copies: 0, applications: 2 } };
      expect(menus([held, chosen])).toEqual([]);
    });

    it("has one menu per row that has something to offer, named after its row, in both languages", () => {
      expect(menus([S3, S3_ARCHIVED, SPARE]).map((x) => x.who)).toEqual(["Actions for Offsite", "Actions for Old bucket", "Actions for Spare"]);
      const it2 = menus([SPARE], itMsgs as unknown as Messages);
      expect(it2[0]!.who).toBe("Azioni per Spare");
      expect(it2[0]!.entries).toEqual([itMsgs.admin.backups.targets.archive.button, "--", `${itMsgs.admin.backups.targets.delete.button}!`]);
    });

    it("keeps the buttons of rows out of the cells: the markup holds no Archive or Delete button", () => {
      const out = html(en, createElement(BackupTargets, { ...props, initial: { targets: [SPARE, S3_ARCHIVED], localRootConfigured: true } }));
      expect(out).not.toContain(`>${archive.button}<`);
      expect(out).not.toContain(`>${del.button}<`);
      expect(out).toContain(`aria-label="Actions for Spare"`);
    });
  });

  it("says how many applications chose a destination, in both languages", () => {
    const chosen = (name: string, applications: number) =>
      target({ id: `bkt_${(applications + 9).toString(16).repeat(32)}`, kind: "s3", name, archivedAt: NOW, usage: { policies: [], copies: 0, applications } });
    const row = (out: string, name: string) => out.split("<tr").find((r) => r.includes(name)) ?? "";
    const three = row(html(en, createElement(BackupTargets, { ...props, initial: { targets: [chosen("Three apps", 3)], localRootConfigured: true } })), "Three apps");
    expect(three).toContain(format(en.admin.backups.targets.applicationsCount, { count: 3 }));
    const one = row(html(en, createElement(BackupTargets, { ...props, initial: { targets: [chosen("One app", 1)], localRootConfigured: true } })), "One app");
    expect(one).toContain(format(en.admin.backups.targets.applicationsCountOne, { count: 1 }));
    const italian = html(itMsgs as unknown as Messages, createElement(BackupTargets, { ...props, initial: { targets: [chosen("Tre", 3), chosen("Una", 1)], localRootConfigured: true } }), "it");
    expect(italian).toContain(format(itMsgs.admin.backups.targets.applicationsCount, { count: 3 }));
    expect(italian).toContain(format(itMsgs.admin.backups.targets.applicationsCountOne, { count: 1 }));
    // Nothing chose it: no line.
    const none = row(html(en, createElement(BackupTargets, { ...props, initial: { targets: [S3_ARCHIVED], localRootConfigured: true } })), "Old bucket");
    expect(none).not.toContain("Chosen by");
  });

  it("offers a destination no Delete while an application's choice holds it, in both languages", () => {
    const chosen = (applications: number) =>
      target({ id: `bkt_${(applications + 9).toString(16).repeat(32)}`, kind: "s3", name: "Chosen", archivedAt: NOW, usage: { policies: [], copies: 0, applications } });
    for (const m of [en, itMsgs as unknown as Messages]) {
      expect(targetMenus({ ...props, initial: { targets: [chosen(1), chosen(3)], localRootConfigured: true } }, m)).toEqual([]);
    }
  });

  it("states the last test with its problem text, in both languages", () => {
    const failed = target({
      id: "bkt_dddddddddddddddddddddddddddddddd",
      kind: "local",
      lastTest: { at: NOW, outcome: "failed", problem: "local_target_unmounted", availableBytes: null, totalBytes: null },
    });
    for (const [m, locale] of [[en, "en"], [itMsgs, "it"]] as const) {
      const text = targetStateText(m, failed, locale);
      expect(text).toContain(m.admin.backups.problem.local_target_unmounted);
      expect(text).toContain(m.admin.backups.targets.state.testFailed.replace(/\{when\}.*$/, "").trim());
    }
    const ok = target({ id: "bkt_eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee", kind: "local", lastTest: { at: NOW, outcome: "ok", problem: null, availableBytes: 5 * GIB, totalBytes: 10 * GIB } });
    expect(targetStateText(en, ok, "en")).toContain(en.admin.backups.targets.state.testOk.replace(/\s*\(\{when\}\)$/, ""));
    expect(targetStateText(en, S3_ARCHIVED, "en")).toBe(en.admin.backups.targets.state.archived);
    expect(targetStateText(en, { ...S3, enabled: false }, "en")).toContain(en.admin.backups.targets.state.disabled);
  });

  it("maps BACKUP_TARGET_IN_USE to its own text and anything else to the catalog", () => {
    expect(targetErrorText(en, "BACKUP_TARGET_IN_USE")).toBe(en.admin.backups.targets.inUse);
    expect(targetErrorText(en, "")).toBe(en.admin.backups.targets.saveFailed);
    expect(targetErrorText(en, "RATE_LIMITED")).toBe(en.errors.RATE_LIMITED);
  });

  it("says that a destination chosen for an application cannot be deleted and leaves it without backups (#62)", () => {
    for (const text of [en.admin.backups.targets.inUse, en.errors.BACKUP_TARGET_IN_USE]) {
      expect(text).toContain("chosen for an application");
      expect(text).toContain("no backups until an administrator chooses again");
    }
    for (const text of [itMsgs.admin.backups.targets.inUse, itMsgs.errors.BACKUP_TARGET_IN_USE]) {
      expect(text).toContain("scelta per un'applicazione");
      expect(text).toContain("senza backup finché un amministratore non sceglie di nuovo");
    }
  });

  it("flags low space like the health alert: under 1 GiB or under a tenth of the disk", () => {
    const test = (a: number | null, t: number | null) => ({ at: NOW, outcome: "ok" as const, problem: null, availableBytes: a, totalBytes: t });
    expect(isLowSpace(null)).toBe(false);
    expect(isLowSpace(test(null, null))).toBe(false);
    expect(isLowSpace(test(GIB / 2, 100 * GIB))).toBe(true);
    expect(isLowSpace(test(5 * GIB, 100 * GIB))).toBe(true);
    expect(isLowSpace(test(20 * GIB, 100 * GIB))).toBe(false);
  });

  describe("local panel", () => {
    it("is hidden when the capability is false", () => {
      const out = html(en, createElement(BackupTargets, { ...props, localAvailable: false, initial: { targets: [LOCAL], localRootConfigured: true } }));
      expect(out).not.toContain(en.admin.backups.targets.local.title);
      expect(out).not.toContain(SPEC_WARNING_EN);
    });

    it("offers adding one (name only, never a path) when no live local target exists, with the warning visible", () => {
      for (const [m, warning, locale] of [[en, SPEC_WARNING_EN, "en"], [itMsgs, SPEC_WARNING_IT, "it"]] as const) {
        const out = html(m, createElement(BackupTargets, { ...props, initial: { targets: [S3], localRootConfigured: true } }), locale);
        expect(out).toContain(m.admin.backups.targets.local.title);
        expect(out).toContain(m.admin.backups.targets.local.add);
        expect(out).toContain(warning);
        expect(out).toContain('role="note"');
        expect(out).not.toMatch(/name="(path|root|localRoot)"/);
      }
    });

    it("hides the add form once a live local target exists and shows its root read-only, mount state and capacity", () => {
      const local = target({
        id: "bkt_ffffffffffffffffffffffffffffffff",
        kind: "local",
        local: { root: "/mnt/backups", initializedAt: NOW },
        lastTest: { at: NOW, outcome: "ok", problem: null, availableBytes: 40 * GIB, totalBytes: 100 * GIB },
      });
      const out = html(en, createElement(BackupTargets, { ...props, initial: { targets: [S3, local], localRootConfigured: true } }));
      expect(out).not.toContain(en.admin.backups.targets.local.add);
      expect(out).toContain("/mnt/backups");
      expect(out).toMatch(/<code[^>]*>\/mnt\/backups<\/code>/);
      expect(out).not.toMatch(/<input[^>]*value="\/mnt\/backups"/);
      expect(out).toContain(en.admin.backups.targets.local.initialise);
      expect(out).toContain(en.admin.backups.targets.test.button);
      expect(out).toContain(en.admin.backups.targets.local.initialised.replace(/\{when\}.*$/, ""));
      expect(out).toMatch(/40(\.0)? GB|40 GiB|40(\.0)? GiB/);
      expect(out).not.toContain(en.admin.backups.targets.lowSpace.slice(0, 20));
    });

    it("says it is not initialised, explains missing capacity and warns on low space", () => {
      const fresh = html(en, createElement(BackupTargets, { ...props, initial: { targets: [LOCAL], localRootConfigured: true } }));
      expect(fresh).toContain(en.admin.backups.targets.local.notInitialised);
      expect(fresh).toContain(en.admin.backups.targets.capacityUnknown);
      const low = target({
        id: "bkt_11111111111111111111111111111111",
        kind: "local",
        lastTest: { at: NOW, outcome: "ok", problem: null, availableBytes: GIB / 4, totalBytes: 100 * GIB },
      });
      const out = html(en, createElement(BackupTargets, { ...props, initial: { targets: [low], localRootConfigured: true } }));
      expect(out).toContain(en.admin.backups.targets.lowSpace.slice(0, 24));
    });

    const initialised = target({
      id: "bkt_ffffffffffffffffffffffffffffffff",
      kind: "local",
      local: { root: "/mnt/backups", initializedAt: NOW },
      lastTest: { at: NOW, outcome: "ok", problem: null, availableBytes: 40 * GIB, totalBytes: 100 * GIB },
    });
    const detailsOf = (t: AdminBackupTargetDto, m: Messages = en) => {
      const page = mountWithHooks(BackupTargets as (p: object) => never, { ...props, initial: { targets: [t], localRootConfigured: true } }, m);
      const part = els(page.tree).find((e) => typeof e.type === "function" && e.type.name === "LocalDetails");
      page.unmount();
      return part ? callHooks(part.type as (p: object) => never, part.props, m).tree : null;
    };

    it("puts Initialise and Test in the panel's header, with an icon each, and the facts under it", () => {
      const page = mountWithHooks(BackupTargets as (p: object) => never, { ...props, initial: { targets: [initialised], localRootConfigured: true } }, en);
      const panel = els(page.tree).filter((e) => e.type === Panel).find((e) => e.props.title === en.admin.backups.targets.local.title)!;
      page.unmount();
      const buttons = els(panel.props.actions).filter((e) => e.type === Button);
      expect(buttons.map((b) => textOf(b))).toEqual([en.admin.backups.targets.local.initialise, en.admin.backups.targets.test.button]);
      for (const b of buttons) expect(els(b.props.children).some((c) => typeof c.type !== "string" && c.props["aria-hidden"] !== undefined)).toBe(true);
      // The add form has no header buttons: a destination that is not there has nothing to initialise or test.
      const bare = mountWithHooks(BackupTargets as (p: object) => never, { ...props, initial: { targets: [S3], localRootConfigured: true } }, en);
      const barePanel = els(bare.tree).filter((e) => e.type === Panel).find((e) => e.props.title === en.admin.backups.targets.local.title)!;
      bare.unmount();
      expect(barePanel.props.actions).toBeUndefined();
    });

    it("reads the folder, the state and the free space as three facts", () => {
      const facts = els(detailsOf(initialised)).find((e) => e.type === Facts)!;
      const items = facts.props.items as { label: string; value: unknown }[];
      expect(items.map((i) => i.label)).toEqual([
        en.admin.backups.targets.local.root,
        en.admin.backups.targets.columns.state,
        en.admin.backups.targets.local.space,
      ]);
      expect(textOf(items[0]!.value)).toBe("/mnt/backups");
      expect(textOf(items[1]!.value)).toBe(en.admin.backups.targets.state.enabled);
      expect(items[2]!.value).toBe(format(en.admin.backups.targets.capacity, { free: "40 GB", total: "100 GB" }));
    });

    it("sets suppressHydrationWarning on the lines that hold a date", () => {
      const facts = els(detailsOf(initialised)).find((e) => e.type === Facts)!;
      const status = (facts.props.items as { context?: { props: { children: unknown[] } } }[])[1]!.context!;
      const lines = els(status.props.children).filter((e) => e.type === "span");
      expect(lines.map((l) => textOf(l))).toEqual([
        format(en.admin.backups.targets.local.initialised, { when: formatDateTime(NOW, "en") }),
        targetTestText(en, initialised, "en"),
      ]);
      for (const l of lines) expect(l.props.suppressHydrationWarning).toBe(true);
    });

    it("says a folder that was never initialised is not, and that its space is not measured", () => {
      const facts = els(detailsOf(LOCAL)).find((e) => e.type === Facts)!;
      const items = facts.props.items as { value: unknown; context?: unknown }[];
      expect(items[2]!.value).toBe("\u2014");
      expect(items[2]!.context).toBe(en.admin.backups.targets.capacityUnknown);
      expect(textOf(items[1]!.context)).toContain(en.admin.backups.targets.local.notInitialised);
      expect(textOf(items[1]!.context)).toContain(en.admin.backups.targets.state.neverTested);
    });

    it("a disabled local destination is an idle pill, an enabled one an ok pill", () => {
      const pill = (t: AdminBackupTargetDto) =>
        (els(detailsOf(t)).find((e) => e.type === Facts)!.props.items as { value: { props: { tone: string } } }[])[1]!.value.props.tone;
      expect(pill(LOCAL)).toBe("ok");
      expect(pill({ ...LOCAL, enabled: false })).toBe("idle");
    });

    it("adds a destination in one field row, whose submit has no icon and whose input is labelled", () => {
      const out = html(en, createElement(BackupTargets, { ...props, initial: { targets: [], localRootConfigured: true } }));
      expect(out).toMatch(/<label[^>]*for="local-target-name"[^>]*>Name<\/label>/);
      expect(out).toMatch(/<form[^>]*>/);
      const submit = out.match(/<button[^>]*type="submit"[^>]*>.*?<\/button>/)?.[0] ?? "";
      expect(submit).toContain(en.admin.backups.targets.local.add);
      expect(submit).not.toContain("<svg");
    });

    it("an archived local target does not block adding a new one", () => {
      const out = html(
        en,
        createElement(BackupTargets, { ...props, initial: { targets: [{ ...LOCAL, archivedAt: NOW }], localRootConfigured: true } }),
      );
      expect(out).toContain(en.admin.backups.targets.local.add);
    });
  });
});

describe("BackupPolicyForm (policy tab)", () => {
  const panel = policy({ scope: "panel", scheduleHourUtc: null, retentionDays: 30 });
  const mount = (over: Partial<Parameters<typeof BackupPolicyForm>[0]> = {}, m: Messages = en) =>
    html(m, createElement(BackupPolicyForm, { csrfToken: "csrf", siteDefault: policy(), panel, targets: [S3, LOCAL, S3_ARCHIVED], ...over }));

  it("renders both policies as panels with hour (UTC and local), retention and a destination choice of live targets only", () => {
    const out = mount();
    expect(out).toContain(en.admin.backups.policy.sites.title);
    expect(out).toContain(en.admin.backups.policy.panel.title);
    expect(out).toContain(en.admin.backups.policy.sites.hour);
    expect(out).toContain(en.admin.backups.policy.sites.retention);
    expect(out).toContain(format(en.admin.backups.policy.panel.schedule, { utc: "02:00", days: 30 }));
    expect(out).toContain(format(en.admin.backups.policy.option, { name: "Offsite", kind: "S3" }));
    expect(out).toContain(format(en.admin.backups.policy.option, { name: "This server", kind: "Local" }));
    expect(out).not.toContain("Old bucket");
    expect(out).not.toContain('type="radio"');
    expect(out.match(/type="checkbox"/g)).toHaveLength(4); // 2 targets x 2 cards: up to two destinations
    expect(out.match(/type="checkbox"[^>]*checked/g)).toHaveLength(2);
    expect(out).toContain(en.admin.backups.policy.destinationsHint);
  });

  it("is two panels with a form each: a native select for the hour, and Save as the last control of a form", () => {
    const out = mount();
    expect(out.match(/<section/g)).toHaveLength(2);
    expect(out).not.toContain("rounded-xl");
    expect(out.match(/<form/g)).toHaveLength(2);
    const hour = out.match(/<select[^>]*id="policy-default-hour"[^>]*>/)?.[0] ?? "";
    expect(hour).toContain("appearance-none");
    expect(out.match(/<select/g)).toHaveLength(1);
    // Save closes the form: nothing but its row comes after it.
    for (const form of out.split("<form").slice(1)) {
      const body = form.slice(0, form.indexOf("</form>"));
      expect(body.match(/<button[^>]*type="submit"/g)).toHaveLength(1);
      expect(body.trimEnd()).toMatch(new RegExp(`<button[^>]*type="submit"[^>]*>${en.admin.backups.policy.save}</button></div>$`));
    }
    expect(mount({}, itMsgs)).toContain(`>${itMsgs.admin.backups.policy.save}</button></div></form>`);
  });

  it("names the destinations with a legend that looks like a label, and keeps the hint under them", () => {
    const out = mount();
    expect(out).toMatch(new RegExp(`<legend[^>]*text-label[^>]*>${en.admin.backups.policy.sites.destination}</legend>`));
    expect(out).toContain(en.admin.backups.policy.destinationsHint);
  });

  it("shows both destinations of a two-target policy ticked, with the mandatory warning", () => {
    const both = policy({
      targets: [
        { targetId: S3.id, kind: "s3", priority: 1, required: true },
        { targetId: LOCAL.id, kind: "local", priority: 2, required: true },
      ],
    });
    const out = mount({ siteDefault: both });
    expect(out.match(/type="checkbox"[^>]*checked/g)).toHaveLength(3); // 2 on the sites card + 1 on the panel card
    expect(out).toContain(SPEC_WARNING_EN);
    expect(mount({ siteDefault: both }, itMsgs)).toContain(itMsgs.admin.backups.policy.destinationsHint);
  });

  it("stops at two destinations: with two ticked the third is disabled and a ticked one can be cleared", () => {
    const third = target({ id: "bkt_dddddddddddddddddddddddddddddddd", kind: "s3", name: "Second bucket" });
    const both = policy({
      targets: [
        { targetId: S3.id, kind: "s3", priority: 1, required: true },
        { targetId: LOCAL.id, kind: "local", priority: 2, required: true },
      ],
    });
    const sitesCard = mount({ siteDefault: both, targets: [S3, LOCAL, third] }).split('name="policy-panel-target"')[0] ?? "";
    const boxes = sitesCard.match(/<input[^>]*type="checkbox"[^>]*>/g) ?? [];
    expect(boxes).toHaveLength(3);
    expect(boxes.filter((b) => b.includes("disabled"))).toHaveLength(1);
    expect(boxes.find((b) => b.includes("disabled"))).toContain(third.id);
    expect(toggleTarget([S3.id, LOCAL.id], third.id)).toEqual([S3.id, LOCAL.id]);
    expect(toggleTarget([S3.id, LOCAL.id], S3.id)).toEqual([LOCAL.id]);
    expect(toggleTarget([LOCAL.id], S3.id)).toEqual([LOCAL.id, S3.id]);
    expect(toggleTarget([], S3.id)).toEqual([S3.id]);
  });

  it("shows the mandatory warning only when the chosen set holds a local target", () => {
    expect(mount()).not.toContain(SPEC_WARNING_EN);
    const local = policy({ targets: [{ targetId: LOCAL.id, kind: "local", priority: 1, required: true }] });
    expect(mount({ siteDefault: local })).toContain(SPEC_WARNING_EN);
    expect(mount({ panel: { ...local, scope: "panel", scheduleHourUtc: null } }, en)).toContain(SPEC_WARNING_EN);
    expect(mount({ siteDefault: local }, itMsgs)).toContain(SPEC_WARNING_IT);
  });

  it("tells the administrator there is nothing to choose without a live destination, as an empty state with no form", () => {
    const out = mount({ targets: [S3_ARCHIVED] });
    expect(out).toContain(en.admin.backups.policy.noTargets);
    expect(out).not.toContain("<form");
    expect(out).not.toContain('role="status"');
  });

  it("marks a disabled destination the policy still uses, in its label, and leaves an enabled one as it was (#386)", () => {
    const disabledLocal = { ...LOCAL, enabled: false };
    const unusedDisabled = target({ id: "bkt_dddddddddddddddddddddddddddddddd", kind: "s3", name: "Spare", enabled: false });
    const usesLocal = policy({ targets: [{ targetId: LOCAL.id, kind: "local", priority: 1, required: true }] });
    for (const [m, locale] of [[en, "en"], [itMsgs, "it"]] as const) {
      const out = html(m, createElement(BackupPolicyForm, { csrfToken: "csrf", siteDefault: usesLocal, panel, targets: [S3, disabledLocal, unusedDisabled] }), locale);
      const t = m.admin.backups;
      expect(out).toContain(format(t.policy.optionDisabled, { name: "This server", kind: t.targets.kind.local }));
      expect(out).toContain(format(t.policy.option, { name: "Offsite", kind: t.targets.kind.s3 }));
      // A disabled destination nobody uses is still not offered.
      expect(out).not.toContain("Spare");
    }
    expect(en.admin.backups.policy.optionDisabled).toContain("disabled");
    expect(itMsgs.admin.backups.policy.optionDisabled).toContain("disattivata");
  });

  it("gives a refusal for an unusable ticked destination its own sentence, and reads every other refusal by its code (#386)", () => {
    expect(en.admin.backups.policy.targetUnavailable).toBe(
      "A ticked destination is disabled or archived: untick it, or enable it on the Destinations tab.",
    );
    expect(itMsgs.admin.backups.policy.targetUnavailable).toBe(
      "Una destinazione selezionata è disattivata o archiviata: deselezionala oppure riattivala nella scheda Destinazioni.",
    );
    for (const m of [en, itMsgs]) {
      const unusable = { code: "VALIDATION_ERROR", field: "targetIds", message: "target_unavailable" };
      expect(policyErrorText(m, unusable)).toBe(m.admin.backups.policy.targetUnavailable);
      expect(policyErrorText(m, { code: "VALIDATION_ERROR", field: "targetIds", message: "too_many_targets" })).toBe(errorMessage(m, "VALIDATION_ERROR"));
      expect(policyErrorText(m, { code: "VALIDATION_ERROR" })).toBe(errorMessage(m, "VALIDATION_ERROR"));
      expect(policyErrorText(m, { code: "csrfStale" })).toBe(errorMessage(m, "csrfStale"));
      expect(policyErrorText(m, { code: "" })).toBe(m.errors.generic);
    }
  });

  it("builds a PATCH body with only the changed fields, valid for the contract schemas", () => {
    const base = policy();
    expect(policyPatch(base, { scheduleHourUtc: 2, retentionDays: 14, targetIds: [S3.id] })).toEqual({});
    expect(policyPatch(base, { scheduleHourUtc: 3, retentionDays: 14, targetIds: [S3.id] })).toEqual({ scheduleHourUtc: 3 });
    expect(policyPatch(base, { scheduleHourUtc: 2, retentionDays: 30, targetIds: [LOCAL.id] })).toEqual({
      retentionDays: 30,
      targetIds: [LOCAL.id],
    });
    const patch = policyPatch(base, { scheduleHourUtc: 5, retentionDays: 7, targetIds: [LOCAL.id] });
    expect(UpdateDefaultSiteBackupPolicyInputSchema.safeParse(patch).success).toBe(true);
    // The panel card sends destinations only.
    expect(policyPatch(base, { scheduleHourUtc: 2, retentionDays: 14, targetIds: [S3.id, LOCAL.id] })).toEqual({
      targetIds: [S3.id, LOCAL.id],
    });
    const twoPatch = policyPatch(base, { targetIds: [S3.id, LOCAL.id] });
    expect(UpdateDefaultSiteBackupPolicyInputSchema.safeParse(twoPatch).success).toBe(true);
    const panelPatch = policyPatch(panel, { targetIds: [LOCAL.id] });
    expect(panelPatch).toEqual({ targetIds: [LOCAL.id] });
    expect(UpdatePanelBackupPolicyInputSchema.safeParse(panelPatch).success).toBe(true);
  });
});

describe("BackupDisasterRecovery (recovery tab)", () => {
  const out = (targets: AdminBackupTargetDto[], m: Messages = en) => renderToStaticMarkup(createElement(BackupDisasterRecovery, { m, targets }))
    .replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, "&");

  it("is text only: no button, no form, no link that acts", () => {
    const markup = out([S3, LOCAL]);
    expect(markup).not.toContain("<button");
    expect(markup).not.toContain("<form");
    expect(markup).not.toContain("<input");
  });

  it("is one panel, with the key and each destination as a step under its own heading", () => {
    const markup = out([S3, LOCAL, S3_ARCHIVED]);
    expect(markup.match(/<section/g)).toHaveLength(1 + 3); // the panel, and the key, the S3 and the local step
    expect(markup).toMatch(new RegExp(`<h2[^>]*>${en.admin.backups.recovery.title}</h2>`));
    expect(markup.match(/<h3/g)).toHaveLength(3);
    // One sentence under the title, and the rest as the first line of the body, above the first step.
    const t = en.admin.backups.recovery;
    expect(t.intro.match(/[.!?]/g)).toHaveLength(1);
    expect(markup).toContain(`<p class="text-caption text-muted">${t.intro}</p>`);
    expect(markup).toContain(`<div class="divide-y divide-border-soft"><p class="px-5 py-4 text-body text-muted">${t.introMore}</p><section`);
    expect(markup).not.toContain("rounded-xl");
    // The commands are code on the surface's second ground, and an archived destination has no step.
    expect(markup.match(/<pre[^>]*bg-surface-2/g)).toHaveLength(2);
    expect(markup).not.toContain(S3_ARCHIVED.id);
  });

  it("says when there is no destination of a kind, with no step for it", () => {
    const none = out([]);
    expect(none.match(/<h3/g)).toHaveLength(1);
    expect(none).toContain(en.admin.backups.recovery.s3.empty);
    expect(none).toContain(en.admin.backups.recovery.local.empty);
    expect(none).not.toContain("<pre");
  });

  it("names backup.key and fills the real target ids and values into the commands", () => {
    const markup = out([S3, LOCAL, S3_ARCHIVED]);
    expect(markup).toContain("/etc/hosting-panel/backup.key");
    expect(markup).toContain(
      "hp-restore-panel --endpoint https://s3.example.com --region eu-west-1 --bucket panel-bkp --prefix hp/main",
    );
    expect(markup).toContain(S3.id);
    expect(markup).toContain(`hp-restore-panel --local-repo /var/lib/hosting-panel/local-repos/${LOCAL.id}/panel`);
    expect(markup).toContain(en.admin.backups.recovery.local.exits);
    expect(markup).toContain(en.admin.backups.recovery.local.lostDisk);
    expect(markup).not.toContain("{");
    expect(markup).not.toContain("AKIA1234");
  });

  it("drops --prefix when the S3 destination has none, and shows the empty texts", () => {
    const noPrefix = target({ id: "bkt_22222222222222222222222222222222", kind: "s3", s3: { ...S3.s3!, prefix: "" } });
    const markup = out([noPrefix]);
    expect(markup).toContain("--bucket panel-bkp");
    expect(markup).not.toMatch(/--prefix\s*</);
    expect(markup).toContain(en.admin.backups.recovery.s3.noPrefix);
    expect(markup).toContain(en.admin.backups.recovery.local.empty);
    expect(out([LOCAL])).toContain(en.admin.backups.recovery.s3.empty);
  });

  it.each([["en", en], ["it", itMsgs]] as const)("the local note says why the command stops and names no exit code (#389, %s)", (_l, m) => {
    // The command turns the fetch step's codes 7 and 8 into exit 1 and a message, so no one ever sees them.
    const text = out([S3, LOCAL], m).replace(/<[^>]+>/g, " ");
    expect(text).toContain(m.admin.backups.recovery.local.exits);
    expect(text).not.toMatch(/\b[78]\b/);
    expect(m.admin.backups.recovery.local.exits).not.toMatch(/\d|exit|esce|uscita/i);
    expect(m.admin.backups.recovery.local.exits).toMatch(_l === "en" ? /not mounted.*not safe/i : /non è montato.*non è sicura/i);
  });

  it("renders in Italian with the same commands", () => {
    const markup = out([S3, LOCAL], itMsgs);
    expect(markup).toContain(itMsgs.admin.backups.recovery.title);
    expect(markup).toContain(`--local-repo /var/lib/hosting-panel/local-repos/${LOCAL.id}/panel`);
  });
});

describe("admin backups page tabs", () => {
  const envelope = (data: unknown) => ({ ok: true, status: 200, data: { data } });
  const route = (tab: string | undefined, upstream: Record<string, unknown>) => {
    fetchUpstream.mockImplementation(async (path: string) => {
      const hit = Object.entries(upstream).find(([p]) => path === p || path.startsWith(`${p}?`));
      return hit ? hit[1] : { ok: false, status: 500 };
    });
    return AdminBackupsPage({ searchParams: Promise.resolve(tab === undefined ? {} : { tab }) });
  };
  const targetsDto = { targets: [S3, LOCAL], localRootConfigured: true };
  const upstream = {
    "v1/admin/backups": envelope(legacySettings()),
    "v1/admin/backups/sites": envelope([]),
    "v1/admin/backup-targets": envelope(targetsDto),
    "v1/admin/backup-policies/default": envelope(policy()),
    "v1/admin/backup-policies/panel": envelope(policy({ scope: "panel", scheduleHourUtc: null })),
    "v1/me": envelope({ platformCapabilities: { localBackupTargetsAvailable: true } }),
  };
  const render = async (tab: string | undefined, extra: Record<string, unknown> = {}) =>
    html(en, (await route(tab, { ...upstream, ...extra })) as ReactElement);

  beforeEach(() => {
    fetchUpstream.mockReset();
    getServerSession.mockReset();
    getRequestLocale.mockReset();
    getServerSession.mockResolvedValue({ accessToken: "tok", csrfToken: "csrf" });
    getRequestLocale.mockResolvedValue("en");
  });

  it("links the three tabs as plain navigation and marks the current one", async () => {
    const out = await render(undefined);
    for (const tab of ["destinations", "policy", "recovery"]) expect(out).toContain(`href="/admin/backups?tab=${tab}"`);
    expect(out).toContain(`aria-label="${en.admin.backups.tabs.label}"`);
    expect(out.match(/aria-current="page"/g)).toHaveLength(1);
    expect(out).toMatch(/aria-current="page"[^>]*>[^<]*Destinations|Destinations<\/a>/);
  });

  it("defaults to destinations: the legacy S3 form, then the targets, then the local card", async () => {
    for (const tab of [undefined, "destinations", "bogus"]) {
      const out = await render(tab);
      expect(out).toContain(en.admin.backups.endpoint);
      expect(out).toContain(en.admin.backups.targets.title);
      expect(out).toContain(en.admin.backups.targets.local.title);
      expect(out.indexOf(en.admin.backups.endpoint)).toBeLessThan(out.indexOf(en.admin.backups.targets.title));
      expect(out).not.toContain(en.admin.backups.policy.title);
    }
  });

  it("hides the local card unless the server reports the capability", async () => {
    const out = await render("destinations", { "v1/me": envelope({ platformCapabilities: { localBackupTargetsAvailable: false } }) });
    expect(out).toContain(en.admin.backups.targets.title);
    expect(out).not.toContain(en.admin.backups.targets.local.title);
  });

  it("still shows the legacy form when the target list can't be loaded", async () => {
    const out = await render("destinations", { "v1/admin/backup-targets": { ok: false, status: 500 } });
    expect(out).toContain(en.admin.backups.endpoint);
    expect(out).toContain(en.admin.backups.targets.loadFailed);
  });

  it("policy tab loads both policies and the targets, and mounts only the policy form", async () => {
    const out = await render("policy");
    expect(out).toContain(en.admin.backups.policy.sites.title);
    expect(out).not.toContain(en.admin.backups.endpoint);
    const paths = fetchUpstream.mock.calls.map((c) => c[0]);
    // The settings are read too, only to know whether this server can make backups at all.
    expect(paths).toEqual(
      expect.arrayContaining(["v1/admin/backup-policies/default", "v1/admin/backup-policies/panel", "v1/admin/backup-targets", "v1/admin/backups"]),
    );
    expect(paths).not.toContain("v1/admin/backups/sites");
  });

  it("policy tab says it could not load when a policy is missing", async () => {
    const out = await render("policy", { "v1/admin/backup-policies/panel": { ok: false, status: 500 } });
    expect(out).toContain(en.admin.backups.policy.loadFailed);
  });

  it("recovery tab is read-only text built from the targets", async () => {
    const out = await render("recovery");
    expect(out).toContain(en.admin.backups.recovery.title);
    expect(out).toContain(LOCAL.id);
    expect(out).not.toContain("<form");
    expect([...fetchUpstream.mock.calls.map((c) => c[0])].sort()).toEqual(["v1/admin/backup-targets", "v1/admin/backups"]);
  });

  describe("when this server cannot make backups", () => {
    const off = { "v1/admin/backups": envelope({ ...legacySettings(), available: false, configured: false }) };

    it.each(["destinations", "policy", "recovery", undefined])(
      "tab %s shows the header, the tabs and the one empty state, and no other part",
      async (tab) => {
        const out = await render(tab, off);
        const t = en.admin.backups;
        // What stays.
        expect(out).toContain(t.title);
        expect(out).toContain(`aria-label="${t.tabs.label}"`);
        for (const name of ["destinations", "policy", "recovery"]) expect(out).toContain(`href="/admin/backups?tab=${name}"`);
        expect(out).toContain(t.state.notAvailableTitle);
        expect(out).toContain(t.state.notAvailable);
        // What goes: the key notice, the destinations, the local panel, both policies, the recovery steps.
        for (const gone of [
          t.keyWarning,
          t.keyWarningMoreLabel,
          t.state.title,
          t.endpoint,
          t.targets.title,
          t.targets.empty,
          t.targets.local.title,
          t.policy.sites.title,
          t.policy.loadFailed,
          t.recovery.title,
          t.recovery.key.title,
        ]) {
          expect(out, gone).not.toContain(gone);
        }
        expect(out).not.toContain("<table");
        expect(out).not.toContain("<form");
        expect(out).not.toContain("<details");
        expect(out).not.toContain('role="alert"');
        expect(out).not.toContain("/etc/hosting-panel/backup.key");
        expect(out.match(/<section/g) ?? []).toHaveLength(0);
      },
    );

    it("is the same in Italian", async () => {
      getRequestLocale.mockResolvedValue("it");
      const out = html(itMsgs, (await route("destinations", { ...upstream, ...off })) as ReactElement);
      expect(out).toContain(itMsgs.admin.backups.state.notAvailableTitle);
      expect(out).not.toContain(itMsgs.admin.backups.keyWarning);
      expect(out).not.toContain(itMsgs.admin.backups.targets.title);
    });

    it("says nothing of the kind when the settings could not be read: the tab keeps what it can show", async () => {
      const broken = { "v1/admin/backups": { ok: false, status: 500 } };
      expect(await render("policy", broken)).toContain(en.admin.backups.policy.sites.title);
      expect(await render("recovery", broken)).toContain(en.admin.backups.recovery.title);
      const destinations = await render("destinations", broken);
      expect(destinations).toContain(en.admin.backups.targets.title);
      expect(destinations).not.toContain(en.admin.backups.state.notAvailableTitle);
    });
  });

  it("a tab array or unknown value falls back to destinations before any data is read", async () => {
    getServerSession.mockResolvedValue(null);
    await expect(AdminBackupsPage({ searchParams: Promise.resolve({ tab: ["policy"] }) })).rejects.toThrow("REDIRECT:/login");
    expect(fetchUpstream).not.toHaveBeenCalled();
  });
});
