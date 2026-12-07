# Panel redesign step 3: the shell — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Administrators and customers get one shared frame: a 240 px sidebar (account switcher, the admin search trigger, grouped navigation, a footer with the person, theme and language), a 56 px top bar with a breadcrumb (and the customer search trigger), a drawer below `lg`, and Ctrl K search. It replaces `Header`, the flat `SidebarNav`, `CustomerTopBar` and `SiteTabs`. No function, confirmation or warning goes away, and `DESIGN.md` gains a "The shell" section.

**Architecture:**
- **One frame.** `AppShell` (`components/layout/app-shell.tsx`) has a skip link, an `aside` with the sidebar, a top bar `header`, an optional `notice` row and exactly one `<main id="main">`. Both role layouts fill its slots.
- **The admin nav stays where it is.** Its data and `SidebarNav` stay in `components/layout/sidebar-nav.tsx`, now grouped. The m5d scan exempts only that file from the admin-href check, so the breadcrumb and the search import the nav data from there.
- **Role-specific parts live with their role.**
  - Admin parts: `components/layout/admin-shell.tsx` (switcher, breadcrumb) and `components/layout/admin-search.tsx` (search provider).
  - Customer parts: `components/customer/` (site pages, sidebar nav, switcher, breadcrumb, search provider).
  - Shared parts: `components/layout/`.
- **Server layouts cannot see child params.** The customer sidebar and breadcrumb are client components that read `usePathname()` and `useParams()`. `CustomerLayout` passes them plain data: the `AppLink` list, and each site's page kind keyed by id.
- **Behaviour lives in pure helpers.** Crumbs, site pages, initials, the server address, ranking, the shortcut test and the active option are pure functions. Node tests run them directly or through the `callHooks` trick (see `apps/web/test/csrf-stale-behaviour.test.ts`).
- **Radix overlays render nothing in static markup.** Tests mock `@/components/ui/dropdown-menu` and `@/components/ui/sheet` inline, as `customer-nav.test.ts` already does for the dropdown.
- **Search is mounted once per page.** One provider per shell wraps it and owns the dialog and the one `window` key listener. The triggers only call `useSearch().openSearch()`.
  - The admin trigger sits in the sidebar under the switcher, as in the admin sketch. The sidebar is rendered twice (the `aside` and the drawer), so it may appear twice.
  - The customer trigger sits on the right of the top bar, after the breadcrumb, as in the customer sketch.

**Tech Stack:** Next.js 16 App Router (server layouts, `next/headers`, `usePathname`, `useParams`), Tailwind CSS v4, shadcn on `radix-ui` (Dialog, DropdownMenu), `class-variance-authority`, `lucide-react`, React `cache`, Vitest in the node environment (`createElement` + `renderToStaticMarkup`).

**Spec:** `docs/superpowers/specs/2026-12-06-panel-redesign-design.md`, section "The shell" with its two sketches, and "For every step". Order of work: step 3. Read `DESIGN.md` at the repo root as built by steps 1 and 2. Issue #467.

## Global Constraints

- **Prerequisite:** step 2 is merged in full, Tasks 7 and 8 included, before Task 1 starts. This plan uses step 2's `Kbd` (`components/ui/kbd.tsx`), the `overlay` token (`bg-overlay`), the type scale classes, the restyled `ui/dialog.tsx` and `ui/dropdown-menu.tsx`, the `FLOATING` list of `ui-status.test.ts`, and the `pairsFor` table of `theme-contrast.test.ts`. Branch from `origin/main` after that merge.
- **Dependencies:** none are added. `radix-ui`, `lucide-react`, `class-variance-authority`, `tailwind-merge` and `tw-animate-css` are present. There is no `cmdk`: the search is built by hand.
- **Colours:**
  - Name tokens only. No palette class, hex, colour function or `dark:` (the raw-colour test enforces it).
  - Grounds: `bg-chrome` (sidebar, top bar, drawer), `bg-surface`, `bg-surface-2`, `bg-hover`, `bg-accent-soft`, `bg-overlay`.
  - `text-faint` sits only on `chrome` or `surface`.
  - Status is never told by colour alone.
- **Borders, not shadows:** only the overlays carry a shadow: the drawer content (`sheet.tsx`), the search dialog (through `ui/dialog.tsx`), and menus (through `ui/dropdown-menu.tsx`).
  - The `SHADOW` regex (copy it from `apps/web/test/ui-controls.test.ts` line 14) also matches the bare word in a comment, so no comment in a scanned file says "shadow".
  - `ui-status.test.ts` lets only the files in its `FLOATING` list carry a shadow; Task 6 adds `sheet.tsx` to it.
- **Contrast:** WCAG AA, which is 4.5:1 for text and 3:1 for control edges and the focus ring.
  - A new pair goes in `apps/web/test/theme-contrast.test.ts`, inside `pairsFor(theme, p)`, beside the existing `control-border` pairs. This plan adds two: `down` on `chrome` (Task 2) and `control-border` on `chrome` (Task 7).
  - If a new pair fails, do not change a token and do not stop: finish the task with the failing pair in the test, and report DONE_WITH_CONCERNS with the measured ratio. The controller then picks the nearest passing existing token, and the class is swapped.
- **Strings:**
  - Every visible string comes from `src/i18n/it.ts` (the source) and `src/i18n/en.ts`, added in step; `i18n.test.ts` checks that their keys match.
  - The repo writes an ellipsis as `...`.
  - Plurals use separate keys (`countOne`, `countMany`) with `format()` from `@/i18n`.
  - Every new `shell.*` string, in both languages, avoids the jargon list of `ui-copy.test.ts` (it scans the `shell` section, and `m5a-web-qa` checks it too; "servizi" is on the list, so the admin group labels stay under `admin.nav.groups`).
  - What a customer sees in the customer shell (text, `aria-label`, `title`, `placeholder`) never says "site"/"sites"/"sito"/"siti": `ux-customer-copy.qa.test.ts` checks it with `SITE_WORD`.
  - `ui-copy.test.ts` "admin hard-coded Italian is gone" (lines 86-105) reads every file under `app/admin`, `components/admin`, `components/layout` and `components/shared`: no JSX text holding a letter, and no literal `title`, `placeholder`, `aria-label` or `alt` attribute. A mark that is not copy is written as an expression, as `header.tsx` line 47 does: `{"HP"}`.
- **Type:** sizes come from the scale (`text-title` … `text-label`). Do not use `text-sm`, `text-xs` or `text-[Npx]` in a file this plan creates or restyles. Weights are 400, 500 and 600 only.
- **Focus:**
  - Pressables use `FOCUS_RING`. Fields use `FIELD_FOCUS` (both from `components/ui/focus.ts`).
  - `outline-none` never sits beside either recipe.
  - Everything is reachable by keyboard.
- **Page structure:** every shell page has exactly one `<main>`, and its first focusable element is a skip link to `#main`.
- **Theme:** the root layout and the theme cookie are not touched. The theme button only moves, so no theme flashes.
- **No new API endpoint.**
  - The search reads `GET /api/admin/sites` and `GET /api/admin/users`, which exist, and the lists the customer layout already reads.
  - The admin search's applications come from one existing server read, `fetchServerAdminAppStacks()` (`v1/admin/app-stacks`), made by the admin layout only when `applicationStacksAvailable` is on (Task 7). Until Task 7 the admin layout reads only `v1/me`, and `m6-web-qa-tenancy` pins `["v1/me"]`; Task 7 updates that pin on purpose.
- **Menus:** the shell's menus import only the eight exports that the inline `@/components/ui/dropdown-menu` mocks define: `DropdownMenu`, `DropdownMenuTrigger`, `DropdownMenuContent`, `DropdownMenuItem`, `DropdownMenuLabel`, `DropdownMenuSeparator`, `DropdownMenuRadioGroup` and `DropdownMenuRadioItem`. Any other export breaks the mocks of seven test files.
- **No customer-file regressions:**
  - Files in the `NEW_FILES` list of `ux-customer-tenancy.qa.test.ts` must not use `headers()`, `next/headers`, `cookies()`, `useSearchParams` or `location.pathname|search|href`. No line may hold both `params` and `orgId`/`organizationId`/`orgSlug` (its `ORG_FROM_URL` regex), no file but `app/sites/new/page.tsx` may say `searchParams`, and `app/sites/customer-layout.tsx` may not say `params` at all.
  - Files in the `FILES` list of `ux-customer-copy.qa.test.ts`, and every file under `components/customer`, `components/shared`, `app/account` and `app/sites` (scanned by `ui-copy.test.ts`), must not contain the jargon words in their code.
  - The m5d section-8 scan (`m5d-web-qa.test.ts` line 1053) reads every file under `app/sites`, `app/account`, `app/login`, `components/customer`, `components/account`, `components/shared` and `components/layout`, except `sidebar-nav.tsx`, comments included, and fails on `/admin/firewall`, `/admin/updates`, `host-services`, `os-packages`, `image-update`, `ConfirmAction` or `hp-panel-update`. Only `app/admin/layout.tsx` may contain `<SidebarNav`.
  - A file whose code contains `X-CSRF-Token` (any case) is a sender for `csrf-stale-senders.test.ts`: it must name `refusalCode` or `CSRF_STALE_CODE`, or be listed in its `EXCEPTIONS`.
- **Scope:** `HARNESS.md` holds. Change only the files a task lists, plus the existing tests it names as updated on purpose, and say so in the report.
- **DESIGN.md:** each task updates the sections it names, in the same commit, in plain English, describing the code as it is.
- **Tests:**
  - Line numbers cited for existing tests are hints taken from `main`; find the place by the named `describe`, `it` or constant.
  - Test files are `.ts` and use `createElement`.
  - Run one file at a time. The controller runs the full verify once, at the end, alone.
- **Public repository:** no e-mail addresses, personal details, host paths or real server names. Use `example.com`, `203.0.113.x` and `2001:db8::`.
- **Commands,** run from the worktree root:
  - One test: `corepack pnpm exec vitest run apps/web/test/<file>.test.ts`
  - Typecheck: `corepack pnpm --filter @hosting-panel/web typecheck`
  - Lint: `corepack pnpm exec eslint <files>`

## Review Focus

Each line has a test, added in the task named on it.
- **An administrator who is also a member of a customer.** On `/admin/*` and `/account` they get the admin frame, and the footer reads "Administrator".
  - In a support visit, the switcher names the visited customer (from `ctx.support`), never the membership's.
  - A customer whose `/v1/me` carries a stray `supportAccess` never sees the visited name.
  - *Tasks 3, 5.*
- **A customer with zero applications, or one.**
  - The switcher always shows. Zero reads "No applications" and its menu holds only "New application". One reads "1 application", in both languages.
  - Inside the one application, the card names it.
  - *Task 4.*
- **A support visit.** The banner renders outside `<main>`, in the notice row, and its "Leave" still ends the visit. The switcher's end-visit item sends the same `DELETE /api/admin/support-access` with the CSRF header, goes to `/admin/sites`, and shows a refusal as `role="alert"`. *Tasks 4, 5.*
- **Search returning records the person may not open.**
  - The customer search never fetches: its records are only the `AppLink` list its own layout read.
  - The admin search fetches only the two admin proxies, with `GET` and no CSRF header. Its applications come from the admin layout's server read of `v1/admin/app-stacks`, and only each stack's id, name and customer name cross to the browser.
  - A record carries only `id`, `label`, `detail`, `href` and `group`, taken from names, addresses and e-mails, never another DTO field.
  - *Task 7.*
- **Long names in the 240 px sidebar and the 288 px drawer.** The switcher name, the footer name and role, the site card name and every nav label and crumb have `truncate` inside a `min-w-0` box. The names that may be cut carry a `title` with the full text. On a phone only the current crumb shows. *Tasks 1, 2, 3, 4.*
- **The drawer.**
  - Its open state is tied to the path it was opened on, so a navigation closes it.
  - It is a modal Radix Dialog: it traps focus, Escape closes it, and focus returns to the menu button. No `modal={false}`, `forceMount` or `onCloseAutoFocus` override.
  - It is hidden from `lg` up.
  - *Task 6.*
- **Ctrl K inside a field or the terminal.**
  - The shortcut is Ctrl or Cmd plus K, with no Alt or Shift, not repeated, not composing, and not already `defaultPrevented`.
  - It listens on `window` in the bubble phase, so a component that claims the key with `preventDefault()` keeps it.
  - The terminal's `keyToInput` maps no Ctrl K today.
  - *Task 7.*
- **Every admin entry survives the grouping.** There are 14 entries with application templates on and 13 without, in the spec's group order. Exactly one is `aria-current="page"`, and `/admin/sitesx` marks nothing. *Task 1.*
- **One `<main>` and a skip link on every shell page,** including `/account`, `/account/notifications` and a support visit. The children land inside `<main id="main">`. *Tasks 3, 5.*
- **The server address in the admin switcher.** It comes from the request's host header, with the port removed. A header that is not a host name or an IP literal renders nothing, so it never reaches the markup. *Task 3.*
- **A failed `/v1/me` on a customer page.** The shell still renders and `LoadError` fills `<main>`. The account pages still show the password form. *Task 5.*

---

### Task 1: Grouped admin sidebar

**Files:**
- Modify: `apps/web/src/components/layout/sidebar-nav.tsx`
- Create: `apps/web/src/components/layout/nav-row.tsx`
- Modify: `apps/web/src/app/admin/layout.tsx` (only to wrap `<SidebarNav>` in `<aside className="w-60 shrink-0 border-r bg-chrome p-3">`, until Task 3)
- Modify: `apps/web/src/i18n/it.ts`, `apps/web/src/i18n/en.ts` (`admin.nav.groups`)
- Test: create `apps/web/test/shell-admin-nav.test.ts`
- Update on purpose:
  - `apps/web/test/admin-health.test.ts` "(g)" (find it by its title, about line 552): the entry order. Retitle it so it describes the grouped order: Health first, Firewall after Certificates, then Audit, Logs and Updates in a row.
  - `apps/web/test/notifications.test.ts` lines 570-580: notifications come after backups.
- Modify: `DESIGN.md`

**Interfaces:**
- Consumes: `FOCUS_RING`, `cn`, the type classes.
- Produces, from `@/components/layout/sidebar-nav`:
  - `type AdminNavKey = Exclude<keyof Messages["admin"]["nav"], "label" | "groups">`
  - `type AdminNavGroupKey = "health" | "hosting" | "traffic" | "services" | "people" | "panel"`
  - `interface AdminNavItem { key: AdminNavKey; href: string; icon: LucideIcon }`
  - `interface AdminNavGroup { key: AdminNavGroupKey; items: AdminNavItem[] }`
  - `adminNavGroups(applicationTemplatesAvailable: boolean): AdminNavGroup[]`
  - `SidebarNav({ applicationTemplatesAvailable = false })`. The export and the prop keep their names.
- Produces, from `@/components/layout/nav-row`:
  - `isCurrentPath(pathname: string, href: string, exact = false): boolean`
  - `NavRow({ href, icon, label, current }: { href: string; icon: LucideIcon; label: string; current: boolean })`
  - `NavGroupLabel({ id, children })`

- [ ] **Step 1: Write the failing tests** in `shell-admin-nav.test.ts`. Mock `next/navigation` with a mutable `usePathname`.
  - **"the groups, in the spec's order":**
    - `adminNavGroups(true).map(g => g.key)` equals `["health","hosting","traffic","services","people","panel"]`.
    - The `health` group has one item.
  - **"every entry stays, in order":** the hrefs of `adminNavGroups(true)`, flattened, equal `["/admin/health","/admin/hosts","/admin/sites","/admin/templates","/admin/registry-logins","/admin/certificates","/admin/firewall","/admin/mail","/admin/backups","/admin/notifications","/admin/users","/admin/audit","/admin/logs","/admin/updates"]`. With `false`, the same list without `/admin/registry-logins` (13).
  - **"group labels in both languages":**
    - Every group but `health` renders `role="group"` with `aria-labelledby` pointing at a `<p>` whose text is `m.admin.nav.groups[key]`.
    - Italian: "Hosting", "Traffico e sicurezza", "Servizi", "Persone e registri", "Pannello".
    - English: "Hosting", "Traffic and security", "Services", "People and records", "Panel".
    - The label class contains `text-label` and `text-faint`.
  - **"one current row":** on `/admin/sites/s1/domains`, exactly one `aria-current="page"`, on the `/admin/sites` link. Its class contains `bg-accent-soft` and `text-accent`.
  - **"no current row on a near miss":** on `/admin/sitesx`, no `aria-current`.
  - **`isCurrentPath`:**
    - `("/admin/sites","/admin/sites")` → true.
    - `("/admin/sites/x","/admin/sites")` → true.
    - `("/admin/sitesx","/admin/sites")` → false.
    - `("/sites/s1/domains","/sites/s1",true)` → false.
  - **"the row recipe":**
    - Every link contains `h-8.5`, `rounded-md`, `px-2.5`, `text-body`, `font-medium`, `min-w-0` and `FOCUS_RING`, and no `outline-none`.
    - A non-current link contains `text-text-2`, `hover:bg-hover` and `hover:text-foreground`.
    - The label is a `<span class="truncate">` holding the bare text, so `>${label}<` matches.
    - The icon is `aria-hidden`. It is `text-faint group-hover:text-text-2`, or `text-accent` when current.
  - **"the nav":** `<nav aria-label="Administration">`.
  - **"the restyled files":** the sources of `sidebar-nav.tsx` and `nav-row.tsx` match none of `/text-(sm|xs)\b|text-\[\d+px\]/`, the `SHADOW` regex, `bg-primary` or `text-muted-foreground`.

- [ ] **Step 2: Run `shell-admin-nav.test.ts` and see it fail.**

- [ ] **Step 3: Implement.**
  - **`nav-row.tsx`** (`"use client"`):
    - `NavRow` is a `next/link` with these classes: `group flex h-8.5 min-w-0 items-center gap-2.5 rounded-md px-2.5 text-body font-medium`, plus `FOCUS_RING`.
    - Current: `bg-accent-soft text-accent` and `aria-current="page"`. Otherwise: `text-text-2 hover:bg-hover hover:text-foreground`.
    - Icon: `size-4 shrink-0`. Label: `<span className="truncate">`.
    - `NavGroupLabel` renders `<p id className="px-2.5 pt-4.5 pb-1.5 text-label text-faint">`, which is 18/10/6 px.
    - `isCurrentPath`: equal, or (unless `exact`) starts with `href + "/"`.
  - **`sidebar-nav.tsx`:**
    - `adminNavGroups` returns the groups above, with today's icons.
    - `SidebarNav` maps them: the health item first with no label, then each group as `<div role="group" aria-labelledby={useId()-based id}>` holding a `<ul>` of `NavRow`s.
    - The old heading row with the Shield icon goes away; Task 3's switcher names "Administration".
    - `SidebarNav` returns only its `<nav aria-label>` (the health row, then the groups). Its old outer `<aside className="w-64 border-r … min-h-[calc(100vh-4rem)] p-4">` goes: the `aside`, its width, its border and its ground belong to the layout now, and to `AppShell` from Task 3. One complementary landmark, never one inside another.
  - **i18n:** `admin.nav.groups: { hosting, traffic, services, people, panel }`, with the strings above.
  - **`admin/layout.tsx`:** wrap `<SidebarNav>` in the plain `aside` shown above. Nothing else changes yet.

- [ ] **Step 4: Run `shell-admin-nav.test.ts`, then the files that render `SidebarNav`, one at a time.**
  - The files:
    - `admin-health` (update "(g)": `firewall = certificates + 1`, `logs = audit + 1`, `updates = logs + 1`, and `registry = templates + 1` when on);
    - `notifications` (update 570-580: `/admin/notifications` = `/admin/backups` + 1, and rename the test "after the backups");
    - `admin-registry-logins`, `admin-site-templates`, `admin-app-templates`, `admin-backups`, `admin-certificates`, `admin-mail`, `admin-sites`, `site-domains`, `m5d-web-qa`, `i18n`.
  - Then run the typecheck, and lint the changed files.

- [ ] **Step 5: Update DESIGN.md.**
  - Add `## The shell` as a new top-level section after `## States` and before `## Raw colours`, with a status line ("in progress, step 3") and `### Sidebar navigation`: the six admin groups and why Health stands alone, the row recipe, the current row, group labels, and that `SidebarNav` keeps its name and holds the nav data.
  - **Shape and space:** add a "Nav row height, 34 px, `h-8.5`" row (or extend the "Control height" row to name nav rows), and give the group-label padding, 18/10/6 px, its own row.

- [ ] **Step 6: Commit.** Use `feat(web): group the admin sidebar`.

---

### Task 2: Sidebar footer with account, theme and language menus

**Files:**
- Create: `apps/web/src/lib/initials.ts`, `apps/web/src/components/layout/account-menu.tsx`, `apps/web/src/components/layout/sidebar-footer.tsx`
- Modify: `apps/web/src/components/shared/language-switch.tsx` (extract `useLanguageChoice`, add `LanguageMenu`)
- Modify: `apps/web/src/i18n/it.ts`, `en.ts` (`shell.roleAdmin`)
- Test: create `apps/web/test/shell-footer.test.ts`
- Update on purpose:
  - `apps/web/test/theme-menu.test.ts`: "sits in the admin header and in the customer top bar" (lines 54-57) becomes "sits in the sidebar footer for both roles": it renders `SidebarFooter` with `who: "admin"` and with `who: "customer"`, and each holds `aria-label="Theme: System"`. Replace the `Header` and `CustomerTopBar` imports (lines 15-16) with `SidebarFooter`, so Tasks 3 and 5 can delete those files without touching this test. The `h-8 w-8` check (line 49) stays; retitle its test "is as tall as the account button beside it" (line 47) to "is as tall as the footer controls beside it".
  - `apps/web/test/csrf-stale-senders.test.ts`: add `"components/layout/account-menu.tsx": "only signs out, and the sign-out route checks the Origin only"` to `EXCEPTIONS`.
  - `apps/web/test/theme-contrast.test.ts`: add the pair `` `${theme}: down on chrome` ``, `p.down`, `p.chrome`, 4.5, inside `pairsFor`.
- Modify: `DESIGN.md`

**Interfaces:**
- Produces:
  - `initials(name: string): string`
  - `AccountMenu({ name, email, role, csrfToken, notifications }: { name: string; email?: string; role: string | null; csrfToken: string; notifications: boolean })`
  - `type LanguageChoice = { locale: Locale; busy: boolean; failed: string | null; choose(next: Locale): Promise<void> }`
  - `useLanguageChoice(csrfToken?: string): LanguageChoice`
  - `LanguageMenu({ choice }: { choice: LanguageChoice })`, stateless: the footer owns the choice, because the footer shows its error.
  - `SidebarFooter({ name, email, csrfToken, who, customerName }: { name: string; email?: string; csrfToken: string; who: "admin" | "customer"; customerName?: string | null })`. It calls `useLanguageChoice(csrfToken)`, which is its only state hook.

- [ ] **Step 1: Write the failing tests** in `shell-footer.test.ts`.
  - Mock `@/components/ui/dropdown-menu` inline, as `customer-nav.test.ts` does, so the items render.
  - Mock `next/navigation` with `useRouter: () => ({ push: vi.fn(), refresh: vi.fn() })`: `useLanguageChoice` calls it.
  - Move `callHooks` out of `csrf-stale-behaviour.test.ts` into the shared `apps/web/test/hook-runtime.ts`, exported unchanged beside that file's existing `els` and `textOf`. `csrf-stale-behaviour.test.ts` then imports `callHooks`, `els` and `textOf` from `./hook-runtime` and drops its own copies (an update on purpose; its tests must still pass). This file and later tasks import them the same way. Copy only the three-line `STALE` fixture.
  - **`initials`:**
    - `"Maria Rossi"` → `"MR"`; `"  anna   de  luca "` → `"AL"`; `"maria"` → `"M"`.
    - `"Élodie Durand"` → `"ÉD"`; `"😀 Bianchi"` → `"😀B"` (code points, not halves).
    - `""` and `"   "` → `"?"`.
  - **The `AccountMenu` trigger:**
    - It is a `<button>` with `aria-label="Account menu: Maria Rossi"`.
    - It holds an `aria-hidden` avatar with `MR` (`size-8 rounded-full bg-accent-soft text-accent text-label`), the name in `truncate text-body font-medium` with `title="Maria Rossi"`, and the role in `truncate text-caption text-muted-2`.
    - Its class contains `min-w-0`, `flex-1`, `hover:bg-hover` and `FOCUS_RING`, and no `outline-none`.
  - **The `AccountMenu` items, in order:**
    - the e-mail as a `DropdownMenuLabel` when given;
    - `/account` (`m.shell.account`);
    - `/account/notifications` (`m.shell.notifications`), only when `notifications`;
    - a separator;
    - `m.common.logout`.
  - **Sign out:**
    - Stub `fetch` and `window.location.assign`, call the logout item's `onSelect` through `callHooks`.
    - Expect `fetch("/api/session/logout", { method: "POST", headers: { "X-CSRF-Token": "csrf" } })`, then `assign("/login")`.
  - **`LanguageMenu`**, rendered with a plain `choice` object (`{ locale, busy: false, failed: null, choose: vi.fn() }`):
    - In English, the trigger shows `EN`, has `aria-label="Language: English"` and the same `title`, and its class contains `h-8`.
    - It has two radio items, `lang="it"` "Italiano" and `lang="en"` "English", with the current one checked.
    - In Italian, the trigger shows `IT` and `aria-label="Lingua: Italiano"`.
  - **`useLanguageChoice` refused stale:**
    - Call the hook through `callHooks` with a wrapper, `((p: { csrfToken: string }) => useLanguageChoice(p.csrfToken)) as unknown as (p: { csrfToken: string }) => ReactNode`, so `tree` is the hook's result.
    - Stub `fetch` to answer `STALE`. `await tree.choose("it")`.
    - The `PATCH /api/account/locale` call carries `X-CSRF-Token: csrf`, and `sets` holds `errorMessage(en, CSRF_STALE_CODE)`.
  - **The footer shows the refusal:** `callHooks(SidebarFooter, props, en, { 1: "Refused" })` (slot 0 is `busy`, slot 1 is `failed`), then render `tree`: it holds `role="alert"` with `text-destructive` and "Refused". With no state set, there is no `role="alert"`.
  - **`SidebarFooter`:**
    - `who: "admin"` shows the role `en.shell.roleAdmin` ("Administrator"), and the account menu has no `/account/notifications`.
    - `who: "customer", customerName: "Example Furniture"` shows "Example Furniture" and the notifications item.
    - `who: "customer", customerName: null` shows no role line.
    - The footer contains `aria-label="Theme: System"`, the language trigger and the account trigger, in that DOM order: person, theme, language.
  - **"the footer files":** the sources of `account-menu.tsx`, `sidebar-footer.tsx` and `lib/initials.ts` have no size utility, no `SHADOW` and no `outline-none`.

- [ ] **Step 2: Run `shell-footer.test.ts` and see it fail.**

- [ ] **Step 3: Implement.**
  - **`initials`:**
    - Split the trimmed name on whitespace.
    - Take `Array.from(word)[0]` of the first and the last word (one word gives one letter), and uppercase with `toLocaleUpperCase()`.
    - An empty name gives `"?"`.
  - **`AccountMenu`:**
    - Today's `Header` menu plus the customer's notifications link, with the same `logout()`.
    - Content uses the menu recipe: `align="start" side="top"` and `w-56`.
  - **`useLanguageChoice`:** move the hooks (`useMessages`, `useLocale`, `useRouter`, the two `useState` calls) and `choose()` out of `LanguageSwitch` unchanged, into the same file. Keep the `useState` calls in today's order (busy, then failed), so the slot numbers `csrf-stale-behaviour.test.ts` sets stay valid. The `X-CSRF-Token` line and the `refusalCode` mapping stay in `language-switch.tsx`. `LanguageSwitch` keeps its markup and uses the hook.
  - **`LanguageMenu`:**
    - Trigger: `Button variant="ghost" className="h-8 px-2 text-label"`, `disabled={choice.busy}`. Its text is `choice.locale.toUpperCase()`, and its label and title are `${m.common.language}: ${choice.locale === "it" ? m.common.italian : m.common.english}`.
    - Content: a `DropdownMenuRadioGroup` with `value={choice.locale}` and `onValueChange={(v) => void choice.choose(v as Locale)}`.
  - **`SidebarFooter`:**
    - `const choice = useLanguageChoice(csrfToken)`, before any other state hook.
    - `<div className="flex items-center gap-1">` holding `AccountMenu`, `<ThemeMenu />` and `<LanguageMenu choice={choice} />`.
    - `choice.failed` renders above the row as `<p role="alert" className="px-1.5 pb-1 text-caption text-destructive">`.
  - **i18n:** `shell.roleAdmin`: "Amministratore" / "Administrator".
  - `Header` and `CustomerTopBar` are not touched here; Tasks 3 and 5 delete them.

- [ ] **Step 4: Run `shell-footer`, `theme-menu`, `theme-menu-content`, `csrf-stale-senders`, `csrf-stale-behaviour`, `theme-contrast`, `ui-copy`, `m5a-web-qa`, `customer-nav` (it renders `AccountPage`, which holds `LanguageSwitch`) and `i18n`, one at a time. Then run the typecheck, and lint the changed files.**
  - If `down` on `chrome` fails in either theme, follow the Contrast rule in Global Constraints.

- [ ] **Step 5: Update DESIGN.md.**
  - **The shell:** add `### Sidebar footer`: the person block is the account menu trigger (initials, name, role or customer), then the theme and language buttons, all 32 px (`h-8`). Sign-out is in the account menu.
  - **Theme:** "Until the shell step the menu is in the header … The shell step moves it to the sidebar footer" becomes "The menu is in the sidebar footer." Update the status line.
  - **The menu recipe:** the account and language menus use it.
  - **Contrast rules:** an error line in the sidebar is `down` on `chrome`, now tested.

- [ ] **Step 6: Commit.** Use `feat(web): sidebar footer with account, theme and language menus`.

---

### Task 3: The shared frame, the breadcrumb and the admin switcher

**Files:**
- Create:
  - `apps/web/src/components/layout/app-shell.tsx`
  - `apps/web/src/components/layout/breadcrumb.tsx`
  - `apps/web/src/components/layout/admin-shell.tsx`
  - `apps/web/src/lib/server-address.ts`
- Modify:
  - `apps/web/src/app/admin/layout.tsx`
  - `apps/web/src/app/account/page.tsx` (the admin branch only)
  - `apps/web/src/lib/server-api.ts` (`fetchServerMe` cached)
- Delete: `apps/web/src/components/layout/header.tsx`
- Modify: `apps/web/src/i18n/it.ts`, `en.ts` (`shell.skipToContent`, `shell.breadcrumb`, `shell.switcher.server`)
- Test: create `apps/web/test/shell-frame.test.ts`
- Update on purpose:
  - `apps/web/test/admin-health.test.ts`:
    - `menuOf` (lines 363-381) walks every element-valued prop, not only `children`.
    - "(h)" (lines 383-398): find the `AppShell` element by walking the tree (Task 7 wraps it in a provider), and its `children`'s first element is `AlertLine`.
  - Add `vi.mock("next/headers", () => ({ headers: async () => new Headers({ host: "203.0.113.10:3000" }) }))` to the two existing files that render `AdminLayout` past its guards: `admin-health` and `m6-web-qa-tenancy`. `m5d-web-qa` and `password-change-flow.qa` only test its redirects, which come before `headers()`. If another file fails with "`headers` was called outside a request scope", add the same mock there.
  - `apps/web/test/csrf-stale-senders.test.ts`: remove `components/layout/header.tsx` from `EXCEPTIONS`.
  - No existing test renders the account page for an administrator; `shell-frame.test.ts` covers that case.
- Modify: `DESIGN.md`

**Interfaces:**
- Consumes:
  - from Task 1: `SidebarNav`, `adminNavGroups`, `AdminNavGroup`, `NavRow`;
  - from Task 2: `SidebarFooter`.
- Produces:
  - `AppShell({ sidebar, breadcrumb, search, notice, children }: { sidebar: ReactNode; breadcrumb: ReactNode; search?: ReactNode; notice?: ReactNode; children: ReactNode })`, with `"use client"`. `search` is the top bar's search slot, used by the customer (Task 7).
  - `Sidebar({ switcher, search, footer, children }: { switcher: ReactNode; search?: ReactNode; footer: ReactNode; children: ReactNode })`. `search` is the sidebar's search slot, used by the administrator (Task 7).
  - `type Crumb = { label: string; href: string | null }`
  - `Breadcrumb({ items }: { items: Crumb[] })`
  - `adminCrumbs(m: Messages, pathname: string, groups: readonly AdminNavGroup[]): Crumb[]`
  - `AdminBreadcrumb({ applicationTemplatesAvailable }: { applicationTemplatesAvailable: boolean })`
  - `AdminSwitcher({ serverAddress }: { serverAddress: string | null })`
  - `serverAddress(forwardedHost: string | null, host: string | null): string | null`
  - `getServerAddress(): Promise<string | null>`
  - `fetchServerMe`, now `cache(...)`-wrapped with the same signature.

- [ ] **Step 1: Write the failing tests** in `shell-frame.test.ts`.
  - Mock `next/navigation` (`usePathname: () => "/admin/health"`, `useRouter`, `useParams: () => ({})`, `redirect` throwing), `next/headers` as above, `@/lib/server-session`, `@/lib/upstream` and `@/i18n/server` as `m6-web-qa-tenancy.test.ts` does (lines 13-30), and `@/components/ui/dropdown-menu` inline.
  - **"the frame's order and its one main":** render `AppShell` with sidebar `<p>SIDE</p>`, breadcrumb `<p>CRUMBS</p>`, search `<p>FIND</p>`, notice `<p>NOTE</p>` and children `<p>PAGE</p>`.
    - The markup starts with `<a href="#main"`. Its text is `en.shell.skipToContent`, and its class contains `sr-only`, `focus:not-sr-only` and `FOCUS_RING`.
    - The order is: skip link, `<aside`, `SIDE`, `<header`, `CRUMBS`, `FIND`, `data-slot="top-bar-actions"`, `NOTE`, `<main id="main" tabindex="-1"`, `PAGE`.
    - `<main` appears exactly once. `NOTE`, `CRUMBS` and `FIND` are outside it.
    - Without `search`, the header holds no `FIND` and still holds the actions slot.
  - **"the frame's measures":**
    - The aside class contains `w-60`, `shrink-0`, `border-r`, `bg-chrome`, `sticky`, `top-0` and `h-dvh`.
    - The header class contains `h-14`, `border-b`, `bg-chrome` and `lg:px-8`. The `<div data-slot="top-bar-actions"` is empty and is the header's last element.
    - The main class contains `max-w-290`, `pt-7`, `sm:px-8` and `outline-hidden`.
  - **`Sidebar`:** the order is switcher, search, children and footer. The children box has `min-h-0 flex-1 overflow-y-auto`, and the footer box has `border-t`. Without `search`, no empty search box is rendered.
  - **`Breadcrumb`** with `[{label:"Administration",href:"/admin/hosts"},{label:"Health",href:null}]`:
    - `<nav aria-label="Breadcrumb">` holds an `<ol>`.
    - The first item is `<a href="/admin/hosts"` with `text-muted-2`, `hover:text-foreground` and `FOCUS_RING`, and its `<li>` has `hidden sm:flex`.
    - One `aria-hidden="true"` separator `/` with `text-faint`.
    - The last item is a `<span aria-current="page"` with `text-foreground font-medium`.
    - Every label has `truncate`, and every `<li>` has `min-w-0`.
    - A single item renders no separator. A last item with an `href` renders a link with no `aria-current`.
  - **`adminCrumbs`** with `adminNavGroups(true)` and `en`:
    - `/admin/health` → `[{Administration,"/admin/hosts"},{Health,null}]`.
    - `/admin/hosts` → `[{Administration,"/admin/hosts"},{Server,null}]`.
    - `/admin/sites/s1/domains` → `[{Administration,"/admin/hosts"},{Applications,"/admin/sites"}]`.
    - `/admin/apps/st1` → `[{Administration,"/admin/hosts"},{Applications,"/admin/sites"}]`, because application detail pages belong to the Applications entry.
    - `/account` → `[{Administration,"/admin/hosts"},{Account,null}]`.
    - `/admin/unknown` → `[{Administration,null}]`.
  - **`serverAddress`:**
    - `(null,"panel.example.com:3000")` → `"panel.example.com"`.
    - `("a.example.com, b.example.com","x.example.com")` → `"a.example.com"`.
    - `(null,"203.0.113.10")` → `"203.0.113.10"`.
    - `(null,"[2001:db8::1]:443")` → `"[2001:db8::1]"`.
    - `("","panel.example.com")` → `"panel.example.com"`.
    - `(null,"<img src=x>")`, `(null,null)` and a 254-character name → `null`.
  - **`AdminSwitcher`:**
    - With `"203.0.113.10"`: an `aria-hidden` mark `HP` (`size-8 rounded-md bg-accent text-on-accent text-label font-semibold`; written `{"HP"}` in the source, for the `ui-copy` scan), then `Administration` in `truncate text-body font-semibold`, then `Server <span class="font-mono">203.0.113.10</span>` in `text-caption text-muted-2`. No `<button` and no `<a`.
    - With `null`, there is no `font-mono` span.
  - **"the admin layout":** session as today's admin tests, `fetchUpstream` answering `v1/me` with a `me` whose `platformCapabilities` is `{}`, and the `next/headers` mock. Render the tree with `renderToStaticMarkup`.
    - The markup holds `203.0.113.10`, `<nav aria-label="Administration"`, `<nav aria-label="Breadcrumb"`, the footer name with "Administrator", and one `<main`.
    - The upstream paths equal `["v1/me"]`.
    - With `x-forwarded-host: "<img src=x>"`, the markup does not contain `<img`.
  - **"an administrator who is also a member, on /account":** session `isServerAdmin: true`; `me` with `memberships[0].organizationName: "Own Co"`.
    - The markup holds `<nav aria-label="Administration"`, `en.account.title` once, one `<main` and "Administrator".
    - It holds no `Switch application` and no `Own Co`.
  - **"the request reads me once":** `server-api.ts` matches `/export const fetchServerMe = cache\(/`.
  - **"the old header is gone":** `components/layout/header.tsx` does not exist.
  - **"the frame files":** the sources of `app-shell.tsx`, `breadcrumb.tsx` and `admin-shell.tsx` have no size utility, no `SHADOW`, no `outline-none` and no `dark:`.

- [ ] **Step 2: Run `shell-frame.test.ts` and see it fail.**

- [ ] **Step 3: Implement.**
  - **`AppShell`:**
    - `<div className="flex min-h-dvh bg-background">`.
    - The skip link `<a href="#main" className="sr-only focus:not-sr-only focus:fixed focus:left-3 focus:top-3 focus:z-50 rounded-md bg-surface px-3 py-2 text-body …FOCUS_RING">`.
    - `<aside className="sticky top-0 flex h-dvh w-60 shrink-0 flex-col border-r bg-chrome">{sidebar}</aside>`.
    - The column `<div className="flex min-w-0 flex-1 flex-col">` holds:
      - `<header className="flex h-14 shrink-0 items-center gap-3 border-b bg-chrome px-4 lg:px-8">{breadcrumb}<div className="ml-auto flex shrink-0 items-center gap-2">{search}<div data-slot="top-bar-actions" className="flex items-center gap-2" /></div></header>`. The search sits before the actions region, so the region stays the last element for the page groups to fill.
      - `{notice}`;
      - `<main id="main" tabIndex={-1} className="mx-auto w-full max-w-290 flex-1 px-4 pt-7 pb-10 outline-hidden sm:px-8">`.
    - The window scrolls the page. Only the aside's nav scrolls inside it.
  - **`Sidebar`:** `<div className="flex h-full min-h-0 flex-col">`, then:
    - `<div className="p-3">{switcher}</div>`;
    - `{search ? <div className="px-3 pb-2">{search}</div> : null}`;
    - `<div className="min-h-0 flex-1 overflow-y-auto px-3 pb-3">{children}</div>`;
    - `<div className="border-t p-3">{footer}</div>`.
  - **`Breadcrumb`:** as tested. The `<ol>` is `flex min-w-0 items-center gap-1.5 text-body`.
  - **`adminCrumbs`:**
    - The root is `m.admin.nav.label` linked to `/admin/hosts` (where `/` sends an administrator).
    - `/account` gives `m.shell.account`.
    - Otherwise, the item with the longest `href` that `isCurrentPath` matches, after mapping `/admin/apps` to `/admin/sites`. It is linked unless the path equals its `href`.
    - With no match, the root alone, unlinked.
  - **`AdminBreadcrumb`:** `"use client"`; calls `usePathname`, `useMessages` and `adminCrumbs(m, pathname, adminNavGroups(applicationTemplatesAvailable))`.
  - **`serverAddress`:**
    - Take the first comma-separated value of `forwardedHost` when it is not empty, else `host`. Trim it.
    - Strip a trailing `:port`, keeping a bracketed IPv6.
    - Accept only `^\[[0-9A-Fa-f:.]+\]$` or dot-separated labels of `[A-Za-z0-9-]{1,63}`, at most 253 characters in all. Anything else gives `null`.
  - **`getServerAddress`:** `const h = await headers()`, then `serverAddress(h.get("x-forwarded-host"), h.get("host"))`.
  - **`admin/layout.tsx`:**
    - The guards stay as today.
    - `const [me, address] = await Promise.all([fetchServerMe(), getServerAddress()])`.
    - It returns: `<AppShell sidebar={<Sidebar switcher={<AdminSwitcher serverAddress={address} />} footer={<SidebarFooter who="admin" name={session.user.name} email={session.user.email} csrfToken={session.csrfToken} />}><SidebarNav applicationTemplatesAvailable={…} /></Sidebar>} breadcrumb={<AdminBreadcrumb applicationTemplatesAvailable={…} />}><AlertLine />{children}</AppShell>`. The `Sidebar`'s `search` slot stays empty until Task 7.
    - `applicationTemplatesAvailable` is computed as today.
  - **`account/page.tsx`:**
    - The page content becomes a `<div className="max-w-2xl space-y-6">`, with no `<main>`. The back link stays.
    - When `session.user.isServerAdmin`, `return AdminLayout({ children: content })`. Import the layout's default export as a function, never as `<SidebarNav`: the m5d mount check allows `<SidebarNav` only in `app/admin/layout.tsx`.
    - The customer branch keeps `CustomerTopBar` until Task 5.
  - **`server-api.ts`:** `export const fetchServerMe = cache(async (): Promise<MeDto | null> => …)`, with `cache` from `react`. The body is unchanged.
  - **Delete `header.tsx`.**
  - **i18n:**
    - `shell.skipToContent`: "Vai al contenuto" / "Skip to content".
    - `shell.breadcrumb`: "Percorso" / "Breadcrumb".
    - `shell.switcher.server`: "Server" / "Server".

- [ ] **Step 4: Run each test file one at a time, then run the typecheck, and lint the changed files.**
  - The files: `shell-frame`, `shell-footer`, `admin-health`, `m5d-web-qa`, `m5b-web-qa`, `m5a-web-qa`, `m6-web-qa-tenancy`, `password-change-flow.qa`, `csrf-stale-senders`, `theme-menu`, `notifications`, `customer-nav`, `ui-copy`, `i18n`, and every file Task 1 listed.

- [ ] **Step 5: Update DESIGN.md.**
  - **The shell:** add:
    - `### Frame`: the slots, one `<main>`, the skip link, and that the window scrolls while the aside is sticky;
    - `### Top bar`: the breadcrumb on the left; on the right, a search slot (the customer's search trigger, from Task 7) and then an actions region that stays empty until the page groups fill it;
    - `### Breadcrumb`: its rules, and only the current crumb on a phone;
    - `### Account switcher`: the admin block, static, with the address from the host header.
  - **Shape and space:** the top bar, sidebar and content column rows are built.

- [ ] **Step 6: Commit.** Use `feat(web): shared app shell with top bar, breadcrumb and admin switcher`.

---

### Task 4: Customer sidebar, account switcher and site pages

**Files:**
- Create:
  - `apps/web/src/components/customer/site-pages.ts`
  - `apps/web/src/components/customer/customer-sidebar.tsx`
  - `apps/web/src/components/customer/account-switcher.tsx`
  - `apps/web/src/components/customer/customer-breadcrumb.tsx`
- Modify:
  - `apps/web/src/components/customer/site-tabs.tsx`: it imports `SITE_TABS` and `sitePages` from `site-pages.ts` until Task 5 deletes it.
  - `apps/web/src/components/customer/support-banner.tsx`: extract `useLeaveVisit`.
- Modify: `apps/web/src/i18n/it.ts`, `en.ts` (`shell.navigation`, `shell.switcher.countNone|countOne|countMany|endVisit|unassigned`)
- Test: create `apps/web/test/shell-customer-nav.test.ts`
- Update on purpose: the `SITE_TABS` import path, `@/components/customer/site-tabs` → `@/components/customer/site-pages`, in:
  - `site-domains.test.ts` (line 25; `SiteTabs` still comes from `site-tabs` until Task 5);
  - `customer-shell.test.ts`;
  - `site-databases-ui.test.ts`;
  - `site-files-ui.test.ts`;
  - `site-manage.test.ts`.
- Update on purpose: add the four new files (`components/customer/site-pages.ts`, `customer-sidebar.tsx`, `account-switcher.tsx`, `customer-breadcrumb.tsx`) to `NEW_FILES` in `ux-customer-tenancy.qa.test.ts` (line 178) and to `FILES` in `ux-customer-copy.qa.test.ts` (line 407), so the tenancy and jargon scans cover them.
- Modify: `DESIGN.md`

**Watch out:**
- `ORG_FROM_URL` is case-insensitive and has no leading `\b`, so `useParams` counts as `params`: no line of these files may hold both `params`/`useParams` and `organizationId` (keep `support?.organizationId` on its own line).
- The jargon regex bans "organization", "service", "template", "image" and more as whole words in code, string literals and identifiers alike (`organizationId` passes; a variable named `template` does not).
- The switcher's menu imports only the eight mocked dropdown exports (Global Constraints).

**Interfaces:**
- Consumes: `NavRow`, `NavGroupLabel`, `isCurrentPath`, `Crumb`, `Breadcrumb`, `initials`, and `AppLink` and `appHref` from `@/components/app-stacks/app-stack-view`.
- Produces, from `@/components/customer/site-pages`:
  - `SITE_TABS`, the same value, moved.
  - `type SitePage = { key: keyof Messages["site"]["tabs"]; href: string }`
  - `type SiteNavKind = { typeTabs: WebSiteType["tabs"]; managed: boolean }`
  - `sitePages(siteId: string, kind: SiteNavKind): SitePage[]`
  - `siteNavKind(siteType: string | null, caps: PlatformCapabilitiesDto | null | undefined): SiteNavKind`
  - `sitePagesFor(site: { id: string; siteType: string | null }, caps: PlatformCapabilitiesDto | null | undefined): SitePage[]`
  - `unknownSiteNav(caps: PlatformCapabilitiesDto | null | undefined): SiteNavKind`
- Produces:
  - `CustomerSidebarNav({ apps, siteNav, unknownSite }: { apps: readonly AppLink[]; siteNav: Readonly<Record<string, SiteNavKind>>; unknownSite: SiteNavKind })`
  - `switcherCount(m: Messages, n: number): string`
  - `CustomerSwitcher({ customerName, apps, support, csrfToken }: { customerName: string | null; apps: readonly AppLink[]; support: SupportAccessDto | null; csrfToken: string })`
  - `customerCrumbs(m: Messages, pathname: string, params: { siteId?: string; stackId?: string }, apps: readonly AppLink[]): Crumb[]`
  - `CustomerBreadcrumb({ apps }: { apps: readonly AppLink[] })`
  - `useLeaveVisit(csrfToken: string): { busy: boolean; error: string | null; leave(): Promise<void> }`

- [ ] **Step 1: Write the failing tests** in `shell-customer-nav.test.ts`.
  - Mock `next/navigation` with a mutable `usePathname` and `useParams`, and `@/components/ui/dropdown-menu` inline.
  - Fixtures:
    - `apps = [{kind:"site",id:"s1",name:"shop.example.com",label:"WordPress"},{kind:"stack",id:"st1",name:"Wiki",label:"Wiki.js"}]`;
    - the capabilities for which `WEB_SITE_TYPES.wordpress.available(caps)` is true, copied from `site-wordpress-ui.test.ts`.
  - **`sitePages`:**
    - `("s1",{typeTabs:[],managed:true})` → hrefs `["/sites/s1","/sites/s1/domains","/sites/s1/files","/sites/s1/database","/sites/s1/backups","/sites/s1/logs"]`.
    - With `WEB_SITE_TYPES.wordpress.tabs`, `/sites/s1/wordpress` comes second.
    - With `managed:false`, `["/sites/s1"]` only.
  - **`siteNavKind`:**
    - `("wordpress", caps)` → the WordPress tabs, managed.
    - `("wordpress", {})` → `typeTabs: []`, managed.
    - `(null, caps)` and `("unknown", caps)` → not managed.
    - `sitePagesFor({id:"s1",siteType:"wordpress"}, caps)` equals `sitePages("s1", siteNavKind("wordpress", caps))`.
    - `unknownSiteNav(caps)` holds every available type's tabs, managed.
  - **"the list pages":**
    - Pathname `/apps`, no params:
      - a `<nav aria-label="Navigation">`;
      - the first link is `/apps`, with the text "Your applications" and `aria-current="page"`;
      - then a group label "Account", then `/account/notifications` and `/account`.
    - On `/sites/new`, "Your applications" is current.
    - On `/account/notifications`, only Notifications is current. On `/account`, only Account is.
  - **"inside a site":** pathname `/sites/s1/domains`, params `{siteId:"s1"}`, `siteNav {s1: siteNavKind("wordpress", caps)}`.
    - A back link to `/apps` with the text "Your applications" and no `aria-current`.
    - A card (`rounded-lg border bg-surface`) holding `shop.example.com` in `truncate` with `title="shop.example.com"`, and `WordPress` in `text-caption text-muted-2`.
    - A `<ul aria-label="Application sections">` with the seven page hrefs in order. Only `/sites/s1/domains` is current.
    - The Account group follows.
    - On `/sites/s1`, only Overview is current.
  - **"inside an application":** params `{stackId:"st1"}` and pathname `/apps/st1`. The pages are `["/apps/st1"]` (Overview) only, and the card says `Wiki` and `Wiki.js`.
  - **"a site the list does not know":** params `{siteId:"s9"}`. There is no card, and the pages are `sitePages("s9", unknownSite)`.
  - **`switcherCount`:**
    - English: `0` → "No applications", `1` → "1 application", `3` → "3 applications".
    - Italian: "Nessuna applicazione", "1 applicazione", "3 applicazioni".
  - **"the switcher":** `customerName: "Example Furniture"`, `apps`.
    - The trigger is a `<button` with `aria-label="Switch application: Example Furniture"`, `FOCUS_RING` and `hover:bg-hover`.
    - The mark is `aria-hidden` with `EF` (`bg-accent text-on-accent`). The name is in `truncate` with a `title`, and the count says "2 applications".
    - The menu holds the "Your applications" label, both apps (`/sites/s1`, `/apps/st1`, each with its kind word), and `/apps/new` "New application" last.
    - With params `{siteId:"s1"}`, the `/sites/s1` item has `aria-current="page"`.
  - **"zero applications":** the switcher still shows. The count is "No applications", and the menu's only link is `/apps/new`.
  - **"no customer name":** `customerName: null` shows `en.shell.productName`.
  - **"a support visit":** `support {organizationId:"org_v", organizationName:"Visited Co", expiresAt}`.
    - The name is "Visited Co".
    - The menu ends with a separator and an item `en.shell.switcher.endVisit`.
    - Through `callHooks`, its `onSelect` calls `fetch("/api/admin/support-access", { method: "DELETE", headers: { "X-CSRF-Token": "csrf" } })`, then `window.location.assign("/admin/sites")`.
    - A refused answer (copy `STALE`) sets the error, which renders `role="alert"` with `text-destructive`.
    - With `organizationId: PLATFORM_OPS_ORG_ID`, the name is `en.shell.switcher.unassigned`.
    - Without a visit, there is no end-visit item.
  - **`customerCrumbs`** with `en` and `apps`:
    - `/apps` → `[{Your applications,null}]`.
    - `/apps/new` and `/sites/new` → `[{Your applications,"/apps"},{New application,null}]`.
    - `/sites/s1` → `[{Your applications,"/apps"},{shop.example.com,null}]`.
    - `/sites/s1/domains` → `[…,{shop.example.com,"/sites/s1"},{Web addresses,null}]`.
    - `/sites/s1/files/sftp` → `[…,{shop.example.com,"/sites/s1"},{Files,"/sites/s1/files"}]`.
    - `/apps/st1` → `[{Your applications,"/apps"},{Wiki,null}]`.
    - `/account` → `[{Account,null}]`.
    - `/account/notifications` → `[{Account,"/account"},{Notifications,null}]`.
    - An unknown `/sites/s9/logs` → `[{Your applications,"/apps"},{Logs,null}]`.
  - **"the files":**
    - The sources of the four new files have no size utility, no `SHADOW` and no `outline-none`.
    - None of them matches the tenancy ban (`headers\s*\(|next\/headers|cookies\s*\(|useSearchParams|location\.(pathname|search|href)`) or the jargon regex of `ux-customer-copy.qa.test.ts`, after stripping comments and imports.

- [ ] **Step 2: Run `shell-customer-nav.test.ts` and see it fail.**

- [ ] **Step 3: Implement.**
  - **`site-pages.ts`:**
    - Move `SITE_TABS` here as is.
    - `sitePages` keeps today's `SiteTabs` order: `[overview, ...typeTabs, ...rest]` when managed, `[overview]` otherwise.
    - `siteNavKind` is the site layout's rule: `type = findWebSiteType(siteType)`, `typeTabs = type?.available(caps) ? type.tabs : []`, `managed = type !== null`.
    - `unknownSiteNav` takes `Object.values(WEB_SITE_TYPES)` filtered by `available(caps)`, flat-mapped to their tabs, with `managed: true`.
  - **`site-tabs.tsx`:** import from `site-pages.ts`. The `SiteTabs` markup is unchanged.
  - **`CustomerSidebarNav`** (`"use client"`):
    - `const { siteId, stackId } = useParams<{ siteId?: string; stackId?: string }>()`.
    - Inside a site or an application:
      - a back `NavRow` with `ArrowLeft` and `current={false}`;
      - the card `rounded-lg border bg-surface px-2.5 py-2`, with the name in `block truncate text-body font-semibold` plus `title`, and the kind in `block truncate text-caption text-muted-2`;
      - the pages in a `<ul aria-label={m.site.tabsLabel}>`. Overview is matched with `exact`, every other page with a prefix.
    - Otherwise, "Your applications" (`LayoutGrid`), current when `isCurrentPath(p,"/apps") || p === "/sites" || isCurrentPath(p,"/sites/new")`.
    - Then `NavGroupLabel` `m.shell.account`, and the rows Notifications (`Bell`, exact) and Account (`UserCog`, exact).
    - All of it sits in `<nav aria-label={m.shell.navigation}>`.
  - **`CustomerSwitcher`:**
    - A `DropdownMenu`. The trigger is a full-width `<button>`: the mark, the name and the count, then `ChevronsUpDown` in `text-muted-2`.
    - Name: `support?.organizationId === PLATFORM_OPS_ORG_ID ? t.unassigned : customerName ?? m.shell.productName`.
    - The menu is today's `AppSwitcher` menu, moved from `top-bar.tsx`. During a visit it adds a separator and a `DropdownMenuItem` with `LogOut`, `onSelect={leave}`, `disabled={busy}`.
    - The error from `useLeaveVisit` renders under the trigger as `<p role="alert" className="px-1.5 pt-1 text-caption text-destructive">`.
  - **`useLeaveVisit`:** move `busy`, `error` and `leave()` out of `SupportBanner` unchanged, into `support-banner.tsx` itself, keeping the `useState` order (busy, then error). `SupportBanner` uses the hook, and `account-switcher.tsx` imports it from there. Two scans need the code to stay in that file: `csrf-stale-senders` (the `X-CSRF-Token` line and `refusalCode`) and `m5a-web-qa` (it finds the `DELETE /api/admin/support-access` `fetch` literal in `support-banner.tsx`).
  - **`customerCrumbs`:**
    - The root is `m.shell.yourSites` → `/apps`, or `m.shell.account` → `/account` on account paths.
    - Then the app's name from `apps` (looked up by params), linked when deeper.
    - Then the page label from `sitePages` keys (`m.site.tabs[key]`), linked when the path is deeper than the page.
    - `/apps/new*` and `/sites/new` give `m.shell.newSite`.
  - **`CustomerBreadcrumb`:** reads `usePathname` and `useParams` and calls `customerCrumbs`.
  - **i18n:**
    - `shell.navigation`: "Navigazione" / "Navigation".
    - `shell.switcher.countNone`: "Nessuna applicazione" / "No applications".
    - `countOne`: "1 applicazione" / "1 application".
    - `countMany`: "{count} applicazioni" / "{count} applications".
    - `endVisit`: "Torna all'amministrazione" / "Back to Administration".
    - `unassigned`: "Applicazioni senza cliente" / "Applications with no customer".

- [ ] **Step 4: Run each test file one at a time, then run the typecheck, and lint the changed files.**
  - The files: `shell-customer-nav`, `site-domains`, `customer-shell`, `site-databases-ui`, `site-files-ui`, `site-manage`, `site-wordpress-ui`, `site-wordpress-qa`, `support-view`, `csrf-stale-senders`, `csrf-stale-behaviour`, `ux-customer-tenancy.qa`, `ux-customer-copy.qa`, `ui-copy`, `m5a-web-qa`, `m5d-web-qa`, `i18n`.

- [ ] **Step 5: Update DESIGN.md.**
  - **The shell:**
    - `### Customer sidebar`: the list pages, inside a site or an application (the back link, the card, the pages), and the Account group. An application has only Overview until page group 11.
    - `### Account switcher`: the customer and visit parts, the count wording, zero applications, and end-visit.
    - `### Breadcrumb`: the customer roots.
  - **Components > Tabs:** if it mentions the site tabs, say that site pages are sidebar rows now.

- [ ] **Step 6: Commit.** Use `feat(web): customer sidebar, account switcher and site pages`.

---

### Task 5: Customer pages use the shared shell

**Files:**
- Modify:
  - `apps/web/src/app/sites/customer-layout.tsx`
  - `apps/web/src/app/sites/data.ts` (`orgName`, `viewOrgName`)
  - `apps/web/src/app/sites/[siteId]/layout.tsx` (drop `SiteTabs`)
  - `apps/web/src/app/account/page.tsx` (the customer branch)
  - `apps/web/src/app/account/notifications/page.tsx`
  - `apps/web/src/components/customer/support-banner.tsx` (its inner width, padding and type size only)
- Delete: `apps/web/src/components/customer/top-bar.tsx`, `apps/web/src/components/customer/site-tabs.tsx`
- Update on purpose. The switcher keeps a mark (the customer's initials, so `HP` when the name falls back to "Hosting Panel"), but it is no longer a link, so the `LOGO` regex tests are replaced, not retired (ruling R4): the home link they pinned is now the "Your applications" row (`href="/apps"`, the first `/apps` link in the markup) and the breadcrumb root. Each file below replaces its `LOGO` assertion with "the first `<a href="/apps"` holds `m.shell.yourSites`" and "the switcher's mark is `aria-hidden` and not inside an `<a`".
  - **`customer-nav.test.ts`:**
    - `LOGO` (line 93) and `bar()` (line 94) go. `bar(apps)` becomes two helpers: `switcher(apps)` renders `CustomerSwitcher` with `customerName: null`, and `sidebar()` renders `CustomerSidebarNav` with `siteNav: {}` and `unknownSite: unknownSiteNav({})`.
    - `entry()` (line 92) matches the first `<a href="/apps"…>…</a>` and returns its text with the tags stripped; the tests expect `en.shell.yourSites` where they expected `en.apps.nav`.
    - The "top bar" describe (line 173) becomes "customer shell":
      - "logo and «Applications» lead to /apps" uses `sidebar()` and the new home-link pins.
      - "marks the entry on every page": on `/apps`, `/apps/new` and `/sites/new` the row is current; on `/sites/s1` and `/apps/k1`, with `nav.params` set to the matching id, the back link to `/apps` is not current; on `/account` it is not current.
      - The switcher tests use `switcher(apps)`. Their label becomes `` `${en.shell.switchSite}: ${en.shell.productName}` ``, and "marks the current site and the current stack" keeps its `aria-current` checks but no longer expects the app's name in the label (the label names the customer now).
      - "hides the switcher when there is no application" becomes "shows the switcher with No applications": the trigger is there, the count says "No applications", and the menu's only link is `/apps/new`.
    - "who-am-I failing" (line 275): the load error is inside `<main`, the switcher shows `en.shell.productName`, and the new home-link pins replace `LOGO`.
    - The "account page" describe (line 299): the customer's account page now has the switcher. `new Set(reads())` equals `new Set(["v1/me", STACKS])` (`getCustomerContext` and `getSites` are mocked here, and `getSites` is called with `ORG`), and the new home-link pins replace `LOGO`.
  - **`ux-customer-copy.qa.test.ts`:**
    - The two shell screens (lines 300-315): drop `m.apps.nav` from `mustSay`, and the switcher label becomes `` `${m.shell.switchSite}: ${m.shell.productName}` `` (its `context()` has no `orgName`).
    - The Italian and English headline tests (lines 336-358): the `<a href="/apps">Applicazioni</a>` regex becomes "the first `/apps` link's stripped text is «Le tue applicazioni»" (English: «Your applications»), and the label is `aria-label="Cambia applicazione: Hosting Panel"`. The list-page checks stay.
    - `FILES` (line 416): remove `components/customer/top-bar.tsx` (Task 4 added the four new files). Add `components/customer/top-bar.tsx` and `components/customer/site-tabs.tsx` to "the removed files are gone" (line 440).
  - **`ux-customer-flags.qa.test.ts`:**
    - `entry` (line 128) strips the tags of the first `/apps` link and expects `labels.shell.yourSites`. `LOGO` (line 129) and its use (line 222) are replaced by the new home-link pins.
    - Line 224: `aria-current="page"` is checked on the opening tag of the first `<a href="/apps"`, not anywhere in the markup (the breadcrumb's last crumb also carries it).
    - Line 227: the label becomes `` `${en.shell.switchSite}: ${name}` ``, where `name` is the membership's `organizationName` in the cell's `me`, the visited customer's name in a visit, or `en.shell.productName` when the fixture has neither.
    - `nav` (line 14) gains `params: {} as Record<string, string>`, and `useParams` (line 33) returns `nav.params`. "the entry is shown and marked on every customer address" becomes: current on `/apps`, `/apps/new` and `/sites/new`; on `/sites/s1` (`params {siteId:"s1"}`) and `/apps/k1` (`params {stackId:"k1"}`) the back link to `/apps` is there and not current; on `/account` the `/apps` row is not current. Reset `nav.params` in the `beforeEach`.
    - `content` (line 127) also drops the skip link's `#main`, so the expectation `["/sites/s1", "/apps/new"]` (line 226) still holds: on `/apps` the breadcrumb root is not a link, and the sidebar has no other application link.
    - "a flag-off customer with no site … no switcher" (line 244) becomes "… the switcher with No applications": `en.shell.switcher.countNone` is there and the switcher menu's links are `["/apps/new"]`.
  - **`ux-customer-partial.qa.test.ts`** (lines 184-215):
    - Line 196: `` `>${en.apps.nav}</a>` `` becomes the stripped-text check of the first `/apps` link against `en.shell.yourSites`.
    - `menus(h)[0]` now holds the switcher menu followed by the sidebar nav, so add `switcherMenu = (h) => menus(h)[0]?.split("<nav")[0] ?? ""` and read the links from it.
    - The zero case (lines 199-203): the switcher is there, and `switcherMenu(h)`'s links equal `["/apps/new"]`.
  - **`ux-customer-tenancy.qa.test.ts`:**
    - `NEW_FILES` (line 178): remove `components/customer/top-bar.tsx` (Task 4 added the four new files).
    - Lines 227 and 249-264 keep "a customer whose me carries a supportAccess does not show Visited Customer", now checked in the switcher.
    - Add the `viewOrgName` cases below.
  - **`support-view.test.ts`** lines 151-161: one `<main`, the banner text before `<main` and outside it, and the leave text. Add the switcher's visited name ("Customer A").
  - **`app-stacks-catalog.test.ts`** lines 139-175:
    - `appsLink` (line 140) returns the first `/apps` link's opening tag and its stripped text; the tests expect `en.shell.yourSites`.
    - On `/sites/s1`, set `useParams` (line 25) to return `{ siteId: "s1" }` (make the mock read a mutable `nav.params`, as `customer-nav.test.ts` does, and reset it in the `beforeEach`): the back link leads to `/apps` and is not current.
    - The `HP` regex on line 173 is replaced by the new home-link pins.
  - **`notifications.test.ts`:**
    - Lines 581-591 render `AccountMenu` (`role: null`, `notifications: true`) instead of `CustomerTopBar`, and import it from `@/components/layout/account-menu`.
    - The notifications page now goes through `CustomerLayout`, whose real `getCustomerContext` reads `v1/me` and the customer's sites again. Lines 531 and 553 compare sets: `new Set(reads())` equals `new Set(["v1/me", OF_ORG, `v1/organizations/${ORG}/sites?limit=100`])` and `new Set(["v1/me"])`. Add `expect(h.match(/<main/g)).toHaveLength(1)` to the customer case.
  - **`csrf-stale-senders.test.ts`:** remove `components/customer/top-bar.tsx` from `EXCEPTIONS`.
  - **`site-domains.test.ts`** lines 279-286 and **`site-wordpress-ui.test.ts`** lines 92-99: call `sitePages("s1", …)` and compare the hrefs and labels, instead of rendering `SiteTabs`, with the same expectations. Drop the `SiteTabs` imports (`site-domains` line 25, `site-wordpress-ui` line 21).
  - **`site-wordpress-qa.test.ts`:** line 69 drops the `SiteTabs` import; line 288 lists `components/customer/site-pages.ts` instead of `site-tabs.tsx`; `tabsOf` (lines 320-335) uses `sitePagesFor(site, caps)`.
- Modify: `DESIGN.md`

**Interfaces:**
- Consumes: everything from Tasks 2-4.
- Produces:
  - `CustomerLayout({ children, pageHandlesLoadError = false }: { children: ReactNode; pageHandlesLoadError?: boolean })`
  - `getCustomerContext()` gains `orgName: string | null`.
  - `viewOrgName(me: MeDto, isAdmin: boolean): string | null`, in `app/sites/data.ts` beside `viewOrgId`.

- [ ] **Step 1: Write the failing tests.** Add them to `customer-nav.test.ts` (it has the mocks) and to `ux-customer-tenancy.qa.test.ts`.
  - **"the customer layout is the shared frame":** with two apps and `orgName: "Example Furniture"`:
    - one `<main id="main"`, holding the children;
    - an `<aside`;
    - `aria-label="Switch application: Example Furniture"` with "2 applications";
    - `<nav aria-label="Breadcrumb"`, and the footer's name and "Example Furniture";
    - the reads as today.
  - **"who-am-I failing":** with `loadError`:
    - the frame still renders, and `LoadError` is inside `<main`;
    - the switcher shows `en.shell.productName`;
    - nothing more is read.
    - With `pageHandlesLoadError: true`, the children render instead.
  - **"a support visit":** `support` set and `orgName: "Visited Co"`.
    - The banner text comes before `<main` and is outside it.
    - The switcher names "Visited Co" and holds the end-visit item.
    - The footer says "Administrator" and has no `/account/notifications`.
    - There is one `<main`.
  - **"the account page, for a customer"** (`nav.pathname = "/account"`):
    - The frame is there, and the Account row is `aria-current`.
    - The password card is there, with one `<main`.
    - `fetchServerMe` answering `null` still shows the password card.
    - In this file `getCustomerContext` and `getSites` are mocked, so `new Set(reads())` equals `new Set(["v1/me", STACKS])` when the context's flag is on, and `getSites` is called with `ORG`. Vitest does not memoise `cache`, so assert the set of paths, not their count.
  - **"the notifications page, for a customer":** the frame is there, Notifications is `aria-current`, and there is one `<main`.
  - **"the site layout keeps its header and drops the tabs":** `SiteLayout` markup has the `h1` and no `aria-label="Application sections"`. The sidebar owns that list now.
  - **"the old parts are gone":** `components/customer/top-bar.tsx` and `components/customer/site-tabs.tsx` do not exist.
  - **`viewOrgName`** (`ux-customer-tenancy.qa.test.ts`):
    - A customer with `memberships[0].organizationName "Example Furniture"` and a stray `supportAccess` "Visited Co" → "Example Furniture".
    - An administrator who is also a member ("Own Co") in a visit to "Visited Co" → "Visited Co".
    - An administrator with no visit → `null`.

- [ ] **Step 2: Run `customer-nav` and `ux-customer-tenancy.qa` and see them fail.**

- [ ] **Step 3: Implement.**
  - **`data.ts`:**
    - `viewOrgName` mirrors `viewOrgId`: `isAdmin ? me.supportAccess?.organizationName ?? null : me.memberships[0]?.organizationName ?? null`.
    - `getCustomerContext` returns `orgName: me ? viewOrgName(me, isAdmin) : null`.
  - **`CustomerLayout`:**
    - The reads are unchanged.
    - `siteNav = Object.fromEntries((sites ?? []).map((s) => [s.id, siteNavKind(s.siteType, ctx.capabilities)]))`.
    - It returns `<AppShell sidebar={<Sidebar switcher={<CustomerSwitcher customerName={ctx.orgName} apps={apps} support={ctx.support} csrfToken={…} />} footer={<SidebarFooter who={ctx.support ? "admin" : "customer"} customerName={ctx.orgName} name={…} email={…} csrfToken={…} />}><CustomerSidebarNav apps={apps} siteNav={siteNav} unknownSite={unknownSiteNav(ctx.capabilities)} /></Sidebar>} breadcrumb={<CustomerBreadcrumb apps={apps} />} notice={ctx.support ? <SupportBanner … /> : undefined}>{ctx.loadError && !pageHandlesLoadError ? <LoadError m={m} /> : children}</AppShell>`.
  - **`SupportBanner`:** its inner `max-w-5xl` becomes `max-w-290`, its `px-6` becomes `px-4 sm:px-8`, and `text-sm` becomes `text-body`. The text, `role="status"` and the Leave button stay.
  - **`[siteId]/layout.tsx`:** remove the `SiteTabs` import and element. The header stays. Remove the variables that only fed the tabs.
  - **`account/page.tsx`:** the customer branch returns `CustomerLayout({ children: content, pageHandlesLoadError: true })`. `getCustomerContext` guards first, then the page's own `fetchServerMe()`, which is cached per request since Task 3.
  - **`account/notifications/page.tsx`:**
    - It keeps its admin redirect.
    - Its content loses `CustomerTopBar` and its own `<main>`, and returns `CustomerLayout({ children: content, pageHandlesLoadError: true })`.
    - It keeps its own read-failure message.
  - **Delete** `top-bar.tsx` and `site-tabs.tsx`.

- [ ] **Step 4: Run each test file one at a time, then run the typecheck, and lint the changed files.**
  - The files: `customer-nav`, `ux-customer-copy.qa`, `ux-customer-flags.qa`, `ux-customer-partial.qa`, `ux-customer-tenancy.qa`, `support-view`, `app-stacks-catalog`, `notifications`, `csrf-stale-senders`, `csrf-stale-behaviour`, `site-domains`, `site-wordpress-ui`, `site-wordpress-qa`, `customer-shell`, `site-databases-ui`, `site-files-ui`, `site-manage`, `shell-customer-nav`, `shell-frame`, `theme-menu`, `ui-copy`, `password-change-flow.qa`, `m5a-web-qa`, `m5d-web-qa`, `m6-web-qa-tenancy`, `m6-web-qa-a11y`.
  - Then every file that `grep -l "getCustomerContext\|customer-layout\|SitesLayout\|AppsLayout" apps/web/test` lists. A context factory without `orgName` renders the fallback name, so update only the tests that pin a name.

- [ ] **Step 5: Update DESIGN.md.**
  - **The shell:** `### Customer frame`: the notice row holds the support banner; `LoadError` fills `<main>`, and the account pages keep rendering when `/v1/me` fails; the account pages use the person's own frame (admin or customer).
  - **Shape and space:** the banner aligns with the content column.

- [ ] **Step 6: Commit.** Use `feat(web): customer pages use the shared shell`.

---

### Task 6: Navigation drawer below `lg`

**Files:**
- Create: `apps/web/src/components/ui/sheet.tsx`
- Modify: `apps/web/src/components/layout/app-shell.tsx`
- Modify: `apps/web/src/i18n/it.ts`, `en.ts` (`shell.openMenu`)
- Test: create `apps/web/test/shell-drawer.test.ts`. Extend the "frame files" shadow check in `shell-frame.test.ts` so the scan names `sheet.tsx` as the one shell file allowed a shadow.
- Update on purpose: `apps/web/test/ui-status.test.ts`, "only menus and dialogs carry a shadow": add `"sheet.tsx"` to `FLOATING` (it scans every `.tsx` in `components/ui`). The describe's name may become "only menus, dialogs and the drawer carry a shadow".
- Modify: `DESIGN.md`

**Interfaces:**
- Consumes: `AppShell` and `Sidebar` (Task 3); `Dialog as DialogPrimitive` from `radix-ui`; `FOCUS_RING`; `Button`.
- Produces:
  - From `@/components/ui/sheet`: `Sheet` (`DialogPrimitive.Root`), `SheetTrigger`, `SheetTitle`, and `SheetContent({ className, children, ...props })`, which renders Portal, Overlay, Content and a close button.
  - From `@/components/layout/app-shell`: `useRouteBoundOpen(pathname: string): [open: boolean, setOpen: (open: boolean) => void]`.

- [ ] **Step 1: Write the failing tests** in `shell-drawer.test.ts`.
  - **`useRouteBoundOpen`** through `callHooks`:
    - With slot 0 = `"/admin/health"`: on `"/admin/health"`, `open` is true; on `"/admin/hosts"`, it is false.
    - `setOpen(true)` pushes the current pathname, and `setOpen(false)` pushes `null`.
  - **"the shell below lg":** mock `@/components/ui/sheet` inline. `Sheet` renders `<div data-sheet={open ? "open" : "closed"}>`, `SheetContent` renders `<div data-sheet-content>`, `SheetTrigger` renders its child, and `SheetTitle` renders `<h2>`. Then render `AppShell`.
    - The top bar's first child is a `<button` with `aria-label="Open the menu"`, class `lg:hidden` and `size-8.5` (step 2's `Button size="icon"`), and `FOCUS_RING`.
    - The aside class contains `hidden` and `lg:flex`.
    - The sheet content holds an `sr-only` title `en.shell.navigation` and the sidebar node.
    - There is still one `<main`.
  - **"the sheet's recipe"** (source of `sheet.tsx`):
    - The content has `bg-chrome`, `border-r`, `shadow-lg`, `w-72`, `max-w-[85vw]`, `h-dvh` and `lg:hidden`.
    - The overlay has `bg-overlay` and `lg:hidden`.
    - Every `animate-in`, `animate-out`, `slide-in-from-left` and `slide-out-to-left` class is prefixed `motion-safe:`.
    - The close button has `FOCUS_RING` and `aria-label` from `m.common.close`.
    - It has no `outline-none`, `bg-muted`, `accent-foreground`, `modal={false}`, `forceMount` or `onCloseAutoFocus`.
  - **"only the overlays carry a shadow":** the shell files of Tasks 1-5 plus `app-shell.tsx` carry no `SHADOW`. `sheet.tsx` does.

- [ ] **Step 2: Run `shell-drawer.test.ts` and see it fail.**

- [ ] **Step 3: Implement.**
  - **`sheet.tsx`** (`"use client"`), modelled on `ui/dialog.tsx`:
    - Overlay: `fixed inset-0 z-50 bg-overlay lg:hidden` with `motion-safe:` fade.
    - Content: `fixed inset-y-0 left-0 z-50 flex h-dvh w-72 max-w-[85vw] flex-col border-r bg-chrome shadow-lg lg:hidden`, with `motion-safe:data-[state=open]:animate-in motion-safe:data-[state=open]:slide-in-from-left motion-safe:data-[state=closed]:animate-out motion-safe:data-[state=closed]:slide-out-to-left duration-200`.
    - Close: an icon button, top right, `aria-label={m.common.close}`.
  - **`useRouteBoundOpen`:** `const [openAt, setOpenAt] = useState<string | null>(null)`. It returns `[openAt === pathname, (o) => setOpenAt(o ? pathname : null)]`.
  - **`AppShell`:**
    - The aside becomes `hidden … lg:flex`.
    - The header starts with `<Sheet open={open} onOpenChange={setOpen}>`, holding `<SheetTrigger asChild><Button variant="ghost" size="icon" className="lg:hidden" aria-label={m.shell.openMenu}><Menu aria-hidden /></Button></SheetTrigger>` and `<SheetContent><SheetTitle className="sr-only">{m.shell.navigation}</SheetTitle>{sidebar}</SheetContent>`.
    - Radix gives the focus trap, Escape, and the return of focus to the trigger.
  - **i18n:** `shell.openMenu`: "Apri il menu" / "Open the menu".
  - The static markup of the real `Sheet` holds the trigger only (Radix renders a closed dialog's portal as nothing), so the existing layout tests still see one sidebar and one `<main`.

- [ ] **Step 4: Run `shell-drawer`, `shell-frame`, `ui-status`, `ui-overlays`, `ui-surfaces`, `theme-tokens`, `customer-nav`, `ux-customer-copy.qa`, `ux-customer-partial.qa`, `admin-health`, `support-view`, `ui-copy` and `i18n`, one at a time. Then run the typecheck, and lint the changed files.**

- [ ] **Step 5: Update DESIGN.md.**
  - **The shell:** add `### Drawer`: below `lg` (1024 px), opened from the menu button, 288 px but at most 85% of the screen, closed by a navigation, by Escape and by the overlay, with focus back on the button and motion only under `prefers-reduced-motion: no-preference`.
  - **Components:** add a Sheet row, "the drawer; an overlay, so it may carry a shadow".
  - **Shape and space:** in "Borders, not shadows", add `sheet.tsx` to the sentence's list of the files allowed a shadow, so it matches `FLOATING`.

- [ ] **Step 6: Commit.** Use `feat(web): navigation drawer below lg`.

---

### Task 7: Ctrl K search

**Files:**
- Create:
  - `apps/web/src/components/layout/search-index.ts`
  - `apps/web/src/components/layout/search.tsx`
  - `apps/web/src/components/layout/admin-search.tsx`
  - `apps/web/src/components/customer/customer-search.tsx`
- Modify:
  - `apps/web/src/app/admin/layout.tsx`: wrap in `AdminSearchProvider`, start the applications read, and put `<SearchTrigger />` in the `Sidebar`'s `search` slot (under the switcher).
  - `apps/web/src/app/sites/customer-layout.tsx`: wrap in `CustomerSearchProvider`, and put `<SearchTrigger variant="compact" />` in the `AppShell`'s `search` slot (the top bar's right side, after the breadcrumb).
  - `apps/web/src/components/admin/users-table.tsx`: the row at line 118 gets `id={`user-${u.id}`}`.
  - `apps/web/src/components/admin/customer-site-limits.tsx`: the row at line 102 gets `id={`customer-${c.organizationId}`}`.
- Modify: `apps/web/src/i18n/it.ts`, `en.ts` (`shell.search.*`)
- Test: create `apps/web/test/shell-search.test.ts`
- Update on purpose:
  - `apps/web/test/theme-contrast.test.ts` adds `` `${theme}: control-border on chrome` ``, `p["control-border"]`, `p.chrome`, 3, inside `pairsFor`. Both triggers' edges sit on `chrome` (the sidebar and the top bar).
  - `apps/web/test/m6-web-qa-tenancy.test.ts`, "a server administrator gets the shell and the children" (line 493): its `me` has `applicationStacksAvailable: true`, so the admin layout now reads the applications for the search. Find the `appStacks` prop in the tree (it is on `AdminSearchProvider`), `await` it, then pin `paths()` to `["v1/me", "v1/admin/app-stacks"]`. Add a case with `meOf({ platformCapabilities: {} })` that pins `["v1/me"]`, and keep "the layout's redirect happens before the children are produced" as it is.
  - Add `components/customer/customer-search.tsx` to `NEW_FILES` in `ux-customer-tenancy.qa.test.ts` and to `FILES` in `ux-customer-copy.qa.test.ts`.
  - `apps/web/test/shell-frame.test.ts` ("the admin layout") and `apps/web/test/customer-nav.test.ts` (a new case): the placement checks of Step 1.
  - `apps/web/test/admin-administrators.test.ts` and `apps/web/test/admin-site-limit.test.ts`: one new case each, for the row ids.
- Modify: `DESIGN.md`

**Watch out:**
- `components/layout` is in the m5d section-8 scan: `search-index.ts` and `search.tsx` take the admin hrefs from `adminNavGroups`, never as literals (`/admin/firewall` and `/admin/updates` fail the scan, even in a comment).
- No file of this task says `X-CSRF-Token`: the search only reads.
- `customer-search.tsx` is scanned for jargon in its code; it says no "template", "service" or "organization".

**Interfaces:**
- Consumes:
  - `adminNavGroups` and `AdminNavGroup` (Task 1);
  - `AppLink` and `appHref`;
  - `Dialog`, `DialogContent` and `DialogTitle` from `ui/dialog.tsx`;
  - `Kbd` from `ui/kbd.tsx` (step 2);
  - `FIELD_FOCUS` and `FOCUS_RING`;
  - `AdminSitesListDto`, `AdminUserDto` and `AdminAppStacksDto` from `@hosting-panel/contracts`;
  - `fetchServerAdminAppStacks()` from `@/lib/server-api` (it returns `ServerResult<AdminAppStacksDto>`, at most `ADMIN_APP_STACKS_MAX` = 200 stacks, with `truncated`).
- Produces, from `@/components/layout/search-index`:
  - `type SearchGroup = "pages" | "applications" | "customers" | "users"`
  - `interface SearchItem { id: string; label: string; detail: string | null; href: string; group: SearchGroup }`
  - `normalise(s: string): string`
  - `rankItems(items: readonly SearchItem[], query: string, limit = 30): SearchItem[]`
  - `adminPageItems(m: Messages, groups: readonly AdminNavGroup[]): SearchItem[]`
  - `adminSearchRecords(list: AdminSitesListDto, users: readonly AdminUserDto[]): SearchItem[]`
  - `customerSearchItems(m: Messages, apps: readonly AppLink[]): SearchItem[]`
  - `isSearchShortcut(e: { key: string; ctrlKey: boolean; metaKey: boolean; altKey: boolean; shiftKey: boolean; repeat: boolean; isComposing: boolean; defaultPrevented: boolean }): boolean`
  - `nextActive(active: number, key: string, count: number): number`
  - `loadAdminRecords(fetcher?: typeof fetch): Promise<{ items: SearchItem[]; failed: boolean }>`
  - `type SearchRecords = { items: SearchItem[]; failed: boolean }`
  - `adminAppStackItems(r: { ok: true; data: AdminAppStacksDto } | { ok: false; code?: string }): SearchRecords`. It takes the structural shape of `ServerResult`, so this file imports nothing from `server-api.ts` (which is server-only).
- Produces, from `@/components/layout/search`:
  - `SearchProvider({ items, loadRecords, children }: { items: readonly SearchItem[]; loadRecords?: () => Promise<SearchRecords>; children: ReactNode })`
  - `useSearch(): { openSearch(): void }`
  - `SearchTrigger({ variant = "field" }: { variant?: "field" | "compact" })`: `"field"` is the admin sidebar's full-width field; `"compact"` is the customer top bar's trigger.
  - `SearchPanel(props: { items: readonly SearchItem[]; query: string; active: number; loading: boolean; failed: boolean; listId: string; onQuery(q: string): void; onKey(e: KeyboardEvent): void; onPick(item: SearchItem): void; onHover(i: number): void })`
  - `searchShortcutHandler(open: () => void): (e: KeyboardEvent) => void`
- Produces:
  - `AdminSearchProvider({ applicationTemplatesAvailable, appStacks, children }: { applicationTemplatesAvailable: boolean; appStacks: Promise<SearchRecords>; children: ReactNode })`, from `@/components/layout/admin-search`.
  - `CustomerSearchProvider({ apps, children })`, from `@/components/customer/customer-search`.

- [ ] **Step 1: Write the failing tests** in `shell-search.test.ts`, plus the placement, row-id and `m6` cases named below in their own files.
  - Setup: mock `next/navigation` (`useRouter: () => ({ push: vi.fn(), refresh: vi.fn() })`, `usePathname: () => "/admin/health"`). Render through `renderToStaticMarkup` inside `I18nProvider` with `en`. This file renders no layout, so it needs no session, upstream or `next/headers` mock.
  - **`normalise`:** `"Città  Èlite"` → `"citta  elite"`.
  - **`rankItems`:** items Backups (pages), "Shop Example" (applications), "Example Furniture" (customers, detail `owner@example.com`) and "Wiki" (applications, detail `example.com`).
    - The query `"exa"` gives Example Furniture (label prefix), then Shop Example (label substring), then Wiki (detail only).
    - Ties keep their input order.
    - An empty or blank query gives only the `pages` items, in input order.
    - `limit` caps the result.
    - `"citta"` finds "Città".
  - **`adminSearchRecords`:**
    - A site `{id:"s1",name:"shop",primaryDomain:"shop.example.com",owner:{organizationId:"org_1",name:"Example Furniture"},…}` gives `{id:"site:s1",label:"shop",detail:"shop.example.com",href:"/admin/sites/s1/domains",group:"applications"}`. With no `primaryDomain`, the detail is the owner's name. With neither (a platform operations site, `owner: null`), `detail` is `null` and the result row shows only the label: add that case.
    - A customer `{organizationId:"org_1",name:"Example Furniture",ownerEmail:"owner@example.com",…}` gives `href:"/admin/sites#customer-org_1"`.
    - A user `{id:"u 1",name:"Maria Rossi",email:"maria@example.com",…}` gives `href:"/admin/users#user-u%201"`.
    - Every record's keys equal `["id","label","detail","href","group"]`.
    - Fill every other field of the fixtures with the sentinel `"NOT-SHOWN"`. `JSON.stringify(records)` must not contain it.
  - **`adminPageItems(en, adminNavGroups(false))`:**
    - 13 pages plus `/account`, each with `group: "pages"`.
    - The detail is the group label, or `null` for Health and Account.
    - No `/admin/registry-logins`.
  - **`customerSearchItems(en, apps)`:** the pages `/apps`, `/apps/new`, `/account/notifications` and `/account`, then one `applications` item per app with `appHref` and its kind word as the detail.
  - **`isSearchShortcut`**, a table:
    - Ctrl+k, Cmd+k and Ctrl+K → true.
    - Alt+Ctrl+k, Ctrl+Shift+k, repeat, `isComposing`, `defaultPrevented`, plain `k` and Ctrl+j → false.
  - **`searchShortcutHandler`:** on a match it calls `preventDefault` and `open` once. Otherwise it calls neither.
  - **"the terminal claims no Ctrl K":** `keyToInput({ key: "k", ctrlKey: true, altKey: false, metaKey: false }, "ls", false)` is `null`.
  - **`nextActive`:**
    - `(0,"ArrowDown",3)` → 1; `(2,"ArrowDown",3)` → 0; `(0,"ArrowUp",3)` → 2.
    - `(1,"Home",3)` → 0; `(1,"End",3)` → 2; `(1,"x",3)` → 1.
    - Any key with `count` 0 → -1.
  - **`loadAdminRecords`:**
    - A stub fetcher records its calls: exactly `"/api/admin/sites"` and `"/api/admin/users"`, with no `method` other than `GET` and no `X-CSRF-Token`.
    - When both succeed, the items hold all three groups and `failed` is false.
    - When users answer 500, `failed` is true and the site and customer items are kept.
    - When the fetcher throws, `failed` is true.
  - **`SearchPanel`:** three items, `active` 1.
    - The input has `role="combobox"`, `aria-expanded="true"`, `aria-autocomplete="list"`, `aria-controls` equal to the listbox id, and `aria-activedescendant` equal to the second option's id. It has `FIELD_FOCUS`.
    - The `role="listbox"` holds `role="group"` blocks with `aria-label` "Pages" and so on, in the order pages, applications, customers, users.
    - Exactly one `aria-selected="true"`.
    - Each label has `truncate`, and each detail has `text-caption text-muted-2 truncate`.
    - With `loading`, `role="status"` holds `en.shell.search.loading`.
    - With `failed`, `role="alert"` holds `en.shell.search.recordsError` and the page items still render.
    - With no match, `role="status"` holds `en.shell.search.empty`.
    - The input's class has `pr-12`, so text never runs under the dialog's close button.
  - **"the dialog at 360 px"** (source of `search.tsx`): the `DialogContent` class holds `w-[calc(100%-2rem)]`, `max-w-xl`, `top-[12vh]` and `translate-y-0`, and the element has `aria-describedby={undefined}`.
  - **`adminAppStackItems`** (ruling R2):
    - `{ ok: true, data: { stacks: [s], truncated: false } }`, with `s = {id:"st 1",name:"Wiki",organizationName:"Example Furniture",…}`, gives `[{id:"app:st 1",label:"Wiki",detail:"Example Furniture",href:"/admin/apps/st%201",group:"applications"}]` and `failed: false`. Each item's keys equal `["id","label","detail","href","group"]`.
    - Fill every other string field of `s` (`templateId`, `templateName`, `primaryHostname`, and `status` cast) with the sentinel `"NOT-SHOWN"`. `JSON.stringify(result)` must not contain it.
    - `truncated: true` changes nothing: the 200 stacks given are the items.
    - `{ ok: false, code: "NOT_SUPPORTED" }` gives `{ items: [], failed: false }`. `{ ok: false, code: "INTERNAL" }` and `{ ok: false }` give `{ items: [], failed: true }`.
  - **`SearchTrigger`:** render each variant inside a `SearchProvider` with no items, wrapped in `I18nProvider` (mock `next/navigation` with `useRouter`).
    - Both variants: one `<button type="button"` with `aria-label={en.shell.search.label}`, `aria-keyshortcuts="Control+K Meta+K"` and `FOCUS_RING`, and no `outline-none`. The `<kbd` holds `en.shell.search.shortcut` and sits in an `aria-hidden` wrapper.
    - `"field"` (the default): the class has `h-8.5`, `w-full`, `bg-surface-2`, `border`, `border-input` and `text-muted-2`, and the placeholder text is visible.
    - `"compact"`: the class has `size-8.5`, `sm:w-70`, `border-input` and `bg-surface-2`. The placeholder sits in a span with `hidden sm:inline`, and the `Kbd` wrapper has `hidden sm:inline-flex`, so a phone shows only the icon and the `aria-label` names it.
  - **"each role's trigger in its place"** (ruling R1). Two placement checks, added to the files that already render the layouts with every mock in place:
    - In `shell-frame.test.ts` "the admin layout" (Task 3): `aria-keyshortcuts=` appears once in the markup, between `<aside` and `</aside>`, after the switcher's `203.0.113.10` and before `<nav aria-label="Administration"`. It is not between `<header` and `</header>`.
    - In `customer-nav.test.ts`, a new case on `/apps`: `html(await CustomerLayout({ children: child }))` holds `aria-keyshortcuts=` once, between `<header` and `</header>`, after `<nav aria-label="Breadcrumb"` and before `data-slot="top-bar-actions"`. It is not between `<aside` and `</aside>`.
    - The real `Sheet` is closed, so the drawer's copy of the sidebar renders nothing in either file.
  - **"the customer search reads nothing":** the source of `customer-search.tsx` has no `fetch(`, and the customer layout's upstream paths are unchanged from Task 5 (the existing path pins in `customer-nav.test.ts` still hold).
  - **"the rows a record opens":**
    - In `admin-administrators.test.ts`, a new case: `UsersTable` with `user({ id: "usr_d" })` renders `<tr` … `id="user-usr_d"`.
    - In `admin-site-limit.test.ts`, a new case: `CustomerSiteLimits` with a customer named `Example` renders `id="customer-org_example"` (its fixture builds `organizationId` as `org_<name in lower case>`).

- [ ] **Step 2: Run `shell-search.test.ts` and see it fail.**

- [ ] **Step 3: Implement.**
  - **`search-index.ts`** (pure, with no React):
    - `normalise`: `s.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase()`.
    - `rankItems`:
      - Trim the query, then score: 0 when the label starts with it, 1 when the label contains it, 2 when the detail contains it, and out otherwise.
      - Sort by score with a stable sort, then `slice(0, limit)`.
      - A blank query gives the `pages` items.
    - `adminSearchRecords`: map only the named fields, `encodeURIComponent` every id in an href, and prefix the ids `site:`, `customer:` and `user:`.
    - `loadAdminRecords`: run both GETs with `Promise.allSettled`. A rejection or a non-OK answer marks `failed`.
    - `adminAppStackItems`: on `ok`, map each stack to `{ id: "app:" + s.id, label: s.name, detail: s.organizationName, href: "/admin/apps/" + encodeURIComponent(s.id), group: "applications" }` and set `failed: false`; read no other field. Otherwise return `{ items: [], failed: r.code !== "NOT_SUPPORTED" }`, as `app/admin/sites/page.tsx` line 26 treats the same read.
    - The file has no `"use client"` and no React import, and takes the DTOs with `import type`: the admin layout (a server component) imports `adminAppStackItems` from it.
  - **`search.tsx`** (`"use client"`):
    - **`SearchProvider`:**
      - It holds `open`, `query`, `active`, `records`, `loading` and `failed`.
      - In `useEffect`: `window.addEventListener("keydown", handler)`, in the bubble phase with no capture, removed on cleanup.
      - On the first open, and again after a failure, it calls `loadRecords`.
      - It renders `children` and one `<Dialog open onOpenChange>` holding `DialogContent aria-describedby={undefined} className="top-[12vh] w-[calc(100%-2rem)] max-w-xl translate-y-0 gap-0 p-0"`, an `sr-only` `DialogTitle` (`m.shell.search.label`), and `SearchPanel`. `cn` merges these over the dialog's `top-[50%] w-full max-w-lg translate-y-[-50%] gap-4 p-6`, so at 360 px the panel keeps a 16 px margin on each side. `aria-describedby={undefined}` tells Radix there is no description on purpose.
      - Enter or a click calls `router.push(item.href)` and closes the dialog. Escape is Radix's. Arrow keys, Home and End use `nextActive`.
    - **`useSearch`:** reads the context. Outside a provider it returns a no-op `openSearch`, so a stray trigger does nothing rather than crashing a page; the placement checks above prove both layouts mount the provider.
    - **`SearchTrigger({ variant = "field" })`:** a `<button type="button">` calling `useSearch().openSearch`, with `aria-label={m.shell.search.label}`, `aria-keyshortcuts="Control+K Meta+K"` and `FOCUS_RING`. Inside: the `Search` icon (`aria-hidden`, `size-4 shrink-0`), the placeholder, and `<span aria-hidden className="ml-auto …"><Kbd>{m.shell.search.shortcut}</Kbd></span>`.
      - `"field"`: `flex h-8.5 w-full items-center gap-2 rounded-md border border-input bg-surface-2 px-2.5 text-body text-muted-2 hover:text-foreground`. The placeholder is a `truncate` span; the `Kbd` wrapper is `ml-auto inline-flex`.
      - `"compact"`: `inline-flex size-8.5 shrink-0 items-center justify-center rounded-md border border-input bg-surface-2 text-body text-muted-2 hover:text-foreground sm:w-70 sm:justify-start sm:gap-2 sm:px-2.5`. The placeholder is `hidden truncate sm:inline`; the `Kbd` wrapper is `ml-auto hidden sm:inline-flex`. The mockup's field is 280 px (`w-70`) on a `bg-surface-2` fill.
    - **`SearchPanel`:** stateless, as tested.
      - The input: `h-11 w-full border-b bg-transparent pl-4 pr-12 text-body` plus `FIELD_FOCUS`. The `pr-12` keeps typed text clear of the dialog's close button (`absolute right-4 top-4`).
      - The options: `flex h-9 cursor-pointer items-center gap-3 rounded-md px-3 text-body aria-selected:bg-hover`.
      - Group headers: `aria-hidden` `text-label text-muted-2`.
  - **`admin-search.tsx`** (`"use client"`), **`AdminSearchProvider`:**
    - `items = useMemo(() => adminPageItems(m, adminNavGroups(applicationTemplatesAvailable)), …)`.
    - `loadRecords = useCallback(async () => { const [records, apps] = await Promise.all([loadAdminRecords(), appStacks]); return { items: [...apps.items, ...records.items], failed: records.failed || apps.failed }; }, [appStacks])`. The applications from the stacks read come first in the `applications` group, then the sites.
    - The `appStacks` promise is created on the server and awaited only here, when the search first opens, so the read never delays the page. A failed stacks read stays failed until the page is loaded again; a retry repeats only the two browser reads.
  - **`customer-search.tsx`** (`"use client"`), **`CustomerSearchProvider`:** `items = useMemo(() => customerSearchItems(m, apps), [m, apps])`, with no `loadRecords`.
  - **Layouts:**
    - `AdminLayout`, after the guards and after `me` is read:
      - `const stacksOn = me?.platformCapabilities?.applicationStacksAvailable === true` (as `app/admin/sites/page.tsx` line 21 does).
      - `const appStacks: Promise<SearchRecords> = stacksOn ? fetchServerAdminAppStacks().then(adminAppStackItems, () => ({ items: [], failed: true })) : Promise.resolve({ items: [], failed: false })`. Do not `await` it: React streams the resolved records to the browser. The rejection handler also catches a redirect thrown by a dead session, which the `v1/me` read just before has already ruled out.
      - It returns `<AdminSearchProvider applicationTemplatesAvailable={…} appStacks={appStacks}><AppShell sidebar={<Sidebar switcher={…} search={<SearchTrigger />} footer={…}>…</Sidebar>} breadcrumb={…}>…</AppShell></AdminSearchProvider>`: the admin trigger sits in the sidebar, under the switcher.
    - `CustomerLayout` wraps its `AppShell` in `<CustomerSearchProvider apps={apps}>` and passes `search={<SearchTrigger variant="compact" />}` to `AppShell`: the customer trigger sits in the top bar, after the breadcrumb and before the actions region. The `Sidebar` gets no `search`.
    - Only the mapped `SearchRecords` cross to the browser: each stack's id, name and customer name.
  - **Row ids:** as listed. No highlight style is added, so no new contrast pair is needed for tones on a highlighted row.
  - **i18n**, `shell.search`:
    - `label`: "Cerca" / "Search";
    - `placeholder`: "Cerca..." / "Search...";
    - `shortcut`: "Ctrl K" / "Ctrl K";
    - `empty`: "Nessun risultato" / "Nothing found";
    - `loading`: "Caricamento..." / "Loading...";
    - `recordsError`: "Non è stato possibile caricare applicazioni, clienti e utenti. Le pagine si trovano comunque." / "Applications, customers and users could not be loaded. Pages can still be found.";
    - `groups`: `{ pages: "Pagine" / "Pages", applications: "Applicazioni" / "Applications", customers: "Clienti" / "Customers", users: "Utenti" / "Users" }`.

- [ ] **Step 4: Run each test file one at a time, then run the typecheck, and lint the changed files.**
  - The files: `shell-search`, `theme-contrast`, `shell-frame`, `shell-drawer`, `customer-nav`, `admin-health`, `m5b-web-qa`, `m5d-web-qa`, `m6-web-qa-tenancy`, `password-change-flow.qa`, `ux-customer-tenancy.qa`, `ux-customer-copy.qa`, `ux-customer-flags.qa`, `ux-customer-partial.qa`, `support-view`, `notifications`, `app-stacks-catalog`, `admin-terminal` (it tests `keyToInput`, used by "the terminal claims no Ctrl K"), `admin-administrators`, `admin-site-limit`, `admin-app-stack-limit`, `admin-resource-limits`, `admin-customer-removal` (the last three also render `CustomerSiteLimits`), `m5a-web-qa` (it scans `users-table.tsx`), `csrf-stale-senders`, `csrf-stale-behaviour`, `ui-copy` and `i18n`.

- [ ] **Step 5: Update DESIGN.md.**
  - **The shell:** add `### Search`:
    - Ctrl K or Cmd K from anywhere, unless a component claims the key first.
    - Where the trigger sits, per role: the administrator's in the sidebar under the switcher (a full-width field); the customer's in the top bar after the breadcrumb (a 280 px field from `sm`, an icon button with a name below it). One provider per shell.
    - What each role finds. The administrator: pages, then applications (sites from the browser read, and application stacks from the layout's server read when application stacks are on; only id, name and customer name reach the browser), customers and users. The customer: their pages and their own applications, with no read.
    - The ranking, and the combobox pattern.
    - Loading and failure: the pages still work, and the error names what is missing.
    - The dialog: 12vh from the top, at most `max-w-xl`, with a 16 px margin each side on a phone.
  - **Components:** the Kbd row names the search trigger as its first user.
  - **Contrast rules:** `control-border` on `chrome` is tested (both triggers' edges sit on `chrome`).
  - **Status** (the paragraph at the top of the file): steps 1, 2 and 3 are done, and it names what step 3 built.

- [ ] **Step 6: Commit.** Use `feat(web): Ctrl K search`.

---

### After the last task (controller)

- [ ] Run the full verify alone (`VERIFY_CMD` in `.devflow/config`), and fix what fails.
- [ ] Run the design reviewer beside the code reviewer, against `DESIGN.md`. Fix their findings before the PR is ready.
- [ ] **Visual check** in the local trial (ports 3100/4100, never 3000/4000), in light and dark, at 1280 px and 360 px:
  - an administrator on Health;
  - a customer with zero, one and many applications;
  - a site's Web addresses page;
  - a support visit;
  - the drawer, and Ctrl K in a form field;
  - the search triggers: the administrator's under the switcher (and inside the drawer at 360 px, where picking a result opens the page and closes both the dialog and the drawer); the customer's in the top bar, an icon at 360 px beside a truncated breadcrumb and a 280 px field from 640 px;
  - an administrator with application stacks on: Ctrl K finds an application by its customer's name.

## Rulings made while planning

- Ruling (pre-flight F6, controller): the account page's frame is chosen by `session.user.isServerAdmin` alone. A non-administrator who still carries an `activeConsole=admin` cookie gets the customer frame, whose guard sends them on as `/` already does for that cookie today — the server flag is the truth, and the admin frame must never show an administrator's navigation to a customer — cost if wrong: such a person cannot open `/account` until the cookie is cleared, as they cannot open `/` today.
- Ruling (pre-flight F7, controller): `callHooks` moves into the shared `test/hook-runtime.ts` beside `els` and `textOf` — three test files would otherwise hold copies that drift — cost if wrong: one helper file grows.
- Ruling (pre-flight N5, controller): the search triggers keep their `bg-surface-2` ground on hover and darken the text (`hover:text-foreground`) — their `control-border` edge on `hover` measures 2.95:1 in light, under 3:1 — cost if wrong: a quieter hover cue.

- Ruling: the admin nav data stays in `sidebar-nav.tsx` — the m5d scan exempts only that file from the `/admin/firewall|/admin/updates` check, and `<SidebarNav` may be mounted only by `app/admin/layout.tsx` — cost if wrong: the nav would have to be split later, a one-file move.
- Ruling: the admin switcher's address comes from the request's `x-forwarded-host` or `Host`, with the port removed and validated, and is hidden when invalid — `m6-web-qa-tenancy` pins the admin layout's reads (`v1/me`, plus only the applications read that ruling R2 adds for the search), and the hosts read lives only on the Server page — cost if wrong: it shows the panel's own host name instead of the server's IP, which is a one-line change to a hosts read later.
- Ruling: `fetchServerMe` is wrapped in React `cache` — the admin layout and `/account` both read it on the same request — cost if wrong: one extra `/v1/me` call per account page.
- Ruling: the account pages call the layout functions (`AdminLayout(...)` and `CustomerLayout(...)`), and the frame is chosen by `session.user.isServerAdmin` — this keeps one frame and the m5d mount check, and login sets `activeConsole` from the same flag — cost if wrong: an administrator could loop between `/` and the admin guard if the two flags ever disagreed.
- Ruling: the customer account pages now read the org's sites, and its stacks when the flag is on — the switcher needs the list and the count — cost if wrong: two extra upstream reads per account page view.
- Ruling: `CustomerLayout({ pageHandlesLoadError })` lets the account pages render when `/v1/me` fails — the password form must never be lost behind `LoadError` — cost if wrong: none for the other pages, which keep the default.
- Ruling: breadcrumbs are pure pathname mappings per role. Deeper admin pages end at their linked nav entry, and `/admin/apps/*` maps to Applications — no page-to-shell slot is built in step 3 — cost if wrong: deep pages show no own-name crumb until a page group adds one.
- Ruling: the top bar's actions region (`data-slot="top-bar-actions"`) stays empty, with no portal — the page groups move each page's controls there — cost if wrong: a portal is added in the first page group that needs it.
- Ruling (R1, controller): the administrator's search trigger sits in the sidebar under the switcher, and the customer's in the top bar's right side after the breadcrumb, with one provider per shell — the spec sketches (lines 198 and 245) and the mockups Main, A-dark-health, A-site and A-dark-site place them so; this replaces the earlier "sidebar for both roles" ruling — cost if wrong: one trigger moves.
- Ruling: `SearchTrigger` has two variants, `"field"` (the admin sidebar's full-width field) and `"compact"` (the customer top bar: an icon button with an `aria-label` below `sm`, the mockup's 280 px field from `sm`) — a 280 px field does not fit a 360 px top bar beside the menu button and the breadcrumb — cost if wrong: one class string.
- Ruling: in the top bar the search slot comes before the actions region (`{search}` then `data-slot="top-bar-actions"`) — the mockups end the bar with the search field, and the page groups' controls will sit between the breadcrumb and the search only if a page group rules so — cost if wrong: two siblings swap.
- Ruling: search is mounted once per page by a provider around `AppShell` — the admin sidebar is rendered twice (the aside and the drawer) — cost if wrong: none; mounting it per sidebar would double the key listener.
- Ruling: `useSearch()` outside a provider returns a no-op — a stray trigger must not crash a page; the placement checks in `shell-frame` and `customer-nav` prove both layouts mount the provider — cost if wrong: a miswired trigger fails silently instead of loudly, caught by those two checks.
- Ruling: the Ctrl K listener sits on `window` in the bubble phase, works in text fields, and yields to `defaultPrevented` — the spec says "from anywhere", and the terminal maps no Ctrl K today — cost if wrong: if step 5's terminal wants Ctrl K, it calls `preventDefault()` in its own handler.
- Ruling: the admin search covers users and customers through row anchors (`/admin/users#user-<id>` and `/admin/sites#customer-<id>`), because they have no detail pages. Records load on the first open and retry after a failure — cost if wrong: a list with no row highlight; a detail page would change only the href.
- Ruling (R2, controller): the admin search includes application stacks, from the existing server read `fetchServerAdminAppStacks()` made by the admin layout only when `applicationStacksAvailable` is on; only id, name and customer name cross to the browser, the href is `/admin/apps/<id>`, a failure (any code but `NOT_SUPPORTED`) leaves them out and shows the records error, and no endpoint is added — the spec (line 234) lists all applications for the administrator, and there is no browser list proxy for stacks — cost if wrong: one more upstream read per admin layout render (a full load, a refresh or `/account`; client navigation inside `/admin` keeps the layout and does not repeat it).
- Ruling: the admin layout passes the stacks read to the browser as an un-awaited promise, and `AdminSearchProvider` awaits it inside `loadRecords` (with `Promise.all`), not with `use()` — the page never waits for the read, and nothing suspends while the search is closed — cost if wrong: the response stream stays open until the read answers; awaiting it in the layout instead is a one-line change that delays every admin page by that read.
- Ruling: the customer switcher always shows, even with zero applications ("No applications", plus "New application"), and the count is the number of entries in its menu — the spec says it names where the person is — cost if wrong: a failed list read understates the count the same way the menu does today.
- Ruling: end-visit lives in the switcher menu, through `useLeaveVisit`, which is shared with the banner — one request path and one error mapping — cost if wrong: none; the banner's Leave stays.
- Ruling: in a support visit, the footer shows the administrator ("Administrator", no Notifications link) and the switcher shows the visited customer — the footer is the person, the switcher is where they are — cost if wrong: a wording change.
- Ruling: when the site list read fails, a site's sidebar shows every page any available site type has (`unknownSiteNav`), with no card — hiding them would make the pages unreachable from the nav — cost if wrong: an unmanaged site's sidebar links to pages that show their own unavailable state.
- Ruling: the drawer is 288 px wide (`w-72`, at most 85vw), sits below `lg`, closes on a path change, and returns focus to the menu button — Radix defaults, and room at 360 px — cost if wrong: one class.
- Ruling (R4, controller): the `HP` home links in the old header and top bar are replaced by the "Your applications" row and the breadcrumb root (`/admin/hosts`). The switchers keep a mark (`HP` for the administrator, the customer's initials), but not as a link, so the `LOGO` regex tests are replaced, not retired, by "the first `<a href="/apps"` holds «Your applications»" and "the switcher's mark is `aria-hidden` and not inside an `<a`" — R4 retires them only if no step 3 surface keeps a mark — cost if wrong: a lost regression pin on the home link.
- Ruling: customer shell parts live in `components/customer/`, and shared and admin parts in `components/layout/` — this keeps admin hrefs out of customer files and the scans simple — cost if wrong: file moves only.
- Ruling: footer controls are 32 px (`h-8`), like today's theme button — `theme-menu.test.ts` pins `h-8 w-8` — cost if wrong: one class each.
- Ruling: the Account group label reuses `shell.account`, the back link reuses `shell.yourSites`, and the site page list reuses `site.tabsLabel`. `shell.productName` stays as the switcher's fallback, and `apps.nav` (unused once Task 5 removes the top bar's link) and `shell.emptyTitle` are kept even if unused — no unused-key test exists, and pruning is not this step's work — cost if wrong: dead keys to prune later.
- Ruling: `SidebarFooter` owns the language state through `useLanguageChoice(csrfToken)`, and `LanguageMenu` is stateless — the footer shows the refusal line under both controls, so the state must live above the menu — cost if wrong: the hook moves into the menu, one file.
- Ruling (R3, controller): two contrast pairs are added: `down` on `chrome` (Task 2) and `control-border` on `chrome` (Task 7) — the error line and both search triggers' edges sit on `chrome`. Computed from the step 2 tokens, both pass: `down` on `chrome` is about 6.5:1 light and 8.4:1 dark (minimum 4.5), and `control-border` on `chrome` about 3.3:1 light and 4.2:1 dark (minimum 3). If a measured pair fails, the implementer does not change a token and does not stop: it reports DONE_WITH_CONCERNS with the ratio, and the controller picks the nearest passing existing token — cost if wrong: one class swap.
- Ruling: the work is split into seven tasks, not six — the customer side is split into its parts (Task 4) and their adoption (Task 5), so neither commit mixes new components with the rewrite of a dozen tests — cost if wrong: one more commit.

## Self-review

**Spec "The shell", mapped:**

| Requirement | Task |
|---|---|
| Admin groups (Health; Hosting; Traffic and security; Services; People and records; Panel); all 14 entries stay; Registry logins only with application templates | 1 |
| Branding entry in Panel | **Excluded:** step 4 |
| Customer sidebar on list pages: Your applications, then the Account group | 4, 5 |
| Inside a site: back link, card with name and kind, its pages, Account group; pages replace the site tabs | 4, 5 |
| An application's pages split | **Excluded:** page group 11. An application shows Overview |
| The admin application page stays one page | Nothing to do |
| Switcher, customer: name, count, today's menu | 4 |
| Switcher, admin: Administration and the server address | 3 |
| Switcher in a visit: the visited customer, end-visit, the banner stays, no new way in | 4, 5 |
| Top bar: breadcrumb left | 3 |
| Top bar: the customer's search trigger right (sketch line 245) | 3 (the slot), 7 (the trigger) |
| Top bar: the page's own controls right | **Excluded:** an empty region now, filled by the page groups |
| Admin sidebar: the search trigger under the switcher (sketch line 198) | 3 (the slot), 7 (the trigger) |
| Ctrl K: pages and records; admin adds all applications, customers and users; existing reads only; keyboard driven; Ctrl or Cmd K anywhere | 7 |
| Admin search: application stacks (spec line 234) | 7, through the admin layout's existing server read, only with application stacks on (ruling R2) |
| Footer: initials, name, role or customer, theme menu, language button; sign-out in the account menu | 2 |
| No theme flash | Unchanged since step 1; Task 2 only moves the button |
| Drawer below about 1024 px; works at 360 px | 6; truncation in 1-4; visual check after the last task |
| Replaces `Header`, `SidebarNav` (restyled, name kept), `CustomerTopBar`, site tabs | 3, 1, 5, 5 |
| For every step: DESIGN.md per task, touched tests per task, full verify once, design reviewer, visual check | Every task; "After the last task" |

**Names:** these are used with the same spelling everywhere:
- `AppShell`, `Sidebar`, `SidebarNav`, `adminNavGroups`, `NavRow`, `isCurrentPath`;
- `AccountMenu`, `SidebarFooter`, `LanguageMenu`, `useLanguageChoice`, `LanguageChoice`;
- `AdminSwitcher`, `CustomerSwitcher`, `adminCrumbs`, `customerCrumbs`;
- `sitePages`, `siteNavKind`, `sitePagesFor`, `unknownSiteNav`, `useLeaveVisit`, `viewOrgName`;
- `useRouteBoundOpen`, `SearchProvider`, `SearchTrigger`, `SearchPanel`, `SearchRecords`, `isSearchShortcut`, `loadAdminRecords`, `adminAppStackItems`, `AdminSearchProvider`, `CustomerSearchProvider`.

Every i18n key is introduced in the task that first renders it.

**Review Focus:** every line names a task, and that task's Step 1 has the matching assertion. In order: the administrator member (3, 5), zero or one application (4), the visit (4, 5), records not opened (7), long names (1-4), the drawer (6), Ctrl K (7), every admin entry (1), one main (3, 5), the server address (3), the failed `/v1/me` (5).

**Proportion:**
- The plan has seven tasks and no new dependency.
- About 14 new files, of which four are pure helpers, plus one primitive (`sheet.tsx`).
- About 25 existing test files are updated on purpose, each listed in its task.
- One upstream read is added on purpose: the admin layout's `v1/admin/app-stacks`, only with application stacks on (ruling R2).
- The search is about 300 lines in all, with the logic in pure functions.
