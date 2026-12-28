# Design system

The panel's colours, type, shape, components and rules for using them. Written for the people and the agents who change the panel's interface.

## What this is

This file is the source of truth for how the panel looks and how its interface is built. Every pull request that changes the interface follows it, and updates it in the same pull request when it adds or changes a token, a component or a pattern. A design reviewer checks each step of the redesign against it: tokens instead of raw colours, the same component for the same job, the type scale, spacing, both themes, every state (empty, loading, error), focus and keyboard, and copy in both languages.

The design itself is argued in `docs/superpowers/specs/2026-12-06-panel-redesign-design.md`. This file holds what the code does. Where the two differ, the code is what ships and this file describes the code.

**Status.** The redesign is built in steps, and each step is one pull request: 1 foundation, 2 components, 3 shell, 4 branding, 5 terminal, then the page groups. Steps 1, 2, 3, 4, 5 and 6 are done. Step 6 covers the eleven page groups, the shared parts they use, and the five pages no group covered, the two admin terminal pages and the three not-found pages. The page groups were the sign-in and account pages, the Health page, the Server and Updates pages, the Certificates, Firewall and Registry logins pages, the Templates pages, the Email, Backups and Notifications pages, the Users, Activity log and Logs pages, the administrator's Applications pages, the customer's lists and creation wizards, a customer site's pages, its Databases, Backups and WordPress pages, and a customer's application pages. Step 1 built the colour tokens for both themes, the accent pairs, the shadcn mapping, the theme choice and its menu, the fonts, the contrast test and the raw-colour test. Step 2 built the components: the 14 restyled ones, the status pill, the page parts, and the empty, loading and error states, with the terminal left to step 5. Step 3 built the shell: the grouped sidebars of both roles, the switchers, the sidebar footer, the top bar and its breadcrumb, the application's pages in the customer's sidebar (the site tabs are gone), the drawer that opens the sidebar below `lg`, and the Ctrl K search. Step 4 built the branding: the stored name and accent, the Branding page where the administrator sets them with a preview in both themes, `data-accent` written on `<html>` from the stored choice, and the name in the sidebar mark, the sign-in pages and the tab title. Step 5 built the terminal: its palette in the tokens, the coloured prompt and output, and the frame with its title bar, screen and footer. Step 6 began with the parts every page group uses, so each of the pull requests that followed applied one recipe: the row actions menu, the native select, the field row, the toolbar, the action icons and the panel's actions, with the users table and the firewall block form as the two pilots (see "Rows and alignment" and "Icons"). The first page group applied the recipe to the sign-in pages, the account page and the notifications page (see "Sign-in and account pages"). Page group 2 restyled the administrator's Health page, with `TopBarActions` for the controls that sit in the top bar (see "Top bar" and "The Health page"). Page group 3 restyled the admin Server pages (the list and a server's page) and the Updates page, and added the log view that the pages showing logs share (see "Detail page" and "LogView"). Page group 4 restyled the administrator's Applications pages: the list with its customers' limits, the domains page and an application's page (see "The Applications pages"). Page group 5 restyled the ten Templates pages, with `FeatureOff` and `PageLoadError` for a page whose feature is off or whose data could not be read (see "The Templates pages", "A feature that is off" and "Form page"). Page group 6 restyled the administrator's Certificates, Firewall and Registry logins pages, with a filter bar over a table and the state as a pill with the action as a verb (see "The Certificates, Firewall and Registry logins pages"). Page group 7 restyled the administrator's Email, Backups and Notifications pages, with `LinkTabs` and `Disclosure` as the two new parts and the `archive` and `check` verbs (see "The Email, Backups and Notifications pages"). Page group 8 restyled the administrator's Users, Activity log and Logs pages, and added the pager under a long list (see "Pager", "The Users, Activity log and Logs pages"). Page group 9 restyled the customer's lists and creation wizards for sites and applications, with `CatalogCard` for the catalogue (see "The customer's lists and wizards"). Page group 10a restyled a customer site's pages (the Overview, the web addresses, the files, SFTP and the logs), with the site's header drawn once by the site layout (see "The customer's site pages"). Page group 10b restyled a customer site's Databases, Backups and WordPress pages and the WordPress import (see "The site's databases, backups and WordPress pages" and "The customer's site pages"). Page group 11 began by splitting a customer's application into its own pages, listed in the sidebar like a site's (see "The shell"). Page group 11b restyled those six pages: the layout's header with the application's status, a Panel for each section, and a row menu on every table (see "A customer's application pages").

Where each part lives:

| Part | File |
|---|---|
| Colour values, the only place a colour is written | `apps/web/src/theme/tokens.ts` |
| Generated CSS: the variables, the Tailwind colours, the `dark` variant | `apps/web/src/app/tokens.css` (generated, never edited by hand) |
| Radius, font stacks, the type scale, page ground | `apps/web/src/app/globals.css` |
| Class merger `cn`, which knows the type scale | `apps/web/src/lib/utils.ts` |
| Contrast maths, and `toHex`, which writes a blended colour as a hex | `apps/web/src/theme/contrast.ts` |
| Theme choice | `apps/web/src/theme/theme.ts`, `apps/web/src/theme/server.ts`, `apps/web/src/theme/provider.tsx` |
| Theme menu | `apps/web/src/components/shared/theme-menu.tsx` |
| The stored public branding, read once per request with a fallback | `apps/web/src/lib/branding.ts` |
| The public branding for client components | `apps/web/src/branding/provider.tsx` (`BrandingProvider`, `useBranding`) |
| The brand logo (light/dark CSS variable swap) and customer brand header | `apps/web/src/components/shared/brand-mark.tsx` (`BrandLogo`, `CustomerBrandHeader`) |
| The institutional copyright and links footer (auth & sidebar) | `apps/web/src/components/shared/brand-footer.tsx` (`BrandFooter`) |
| The mark, drawn from the name when no logo is uploaded | `brandMark` in `apps/web/src/lib/initials.ts` |
| The tab title of a page | `apps/web/src/lib/page-title.ts` (`pageTitle`) |
| The sign-in pages' header, tagline, footer and ground | `apps/web/src/components/auth/auth-frame.tsx` (`AuthFrame`, `SignInHeader`) |
| Global, customer and delegated branding editors | `apps/web/src/app/admin/branding/page.tsx`, `apps/web/src/components/admin/branding-form.tsx`, `branding-preview.tsx`, `branding-assets-panel.tsx`, `branding-login-preview.tsx`, `branding-email-panel.tsx`, `branding-domain-panel.tsx`, `branding-draft.ts`, `apps/web/src/app/(customer)/account/branding/page.tsx` |
| The BFF routes for branding settings, asset uploads/proxy, and test email | `apps/web/src/app/api/admin/branding/route.ts`, `apps/web/src/app/api/admin/branding/assets/[slot]/route.ts`, `apps/web/src/app/api/admin/branding/test-email/route.ts`, `apps/web/src/app/api/branding/assets/[slot]/route.ts` |
| The branding rules, raster asset validator and shared pure HTML email renderer | `packages/contracts/src/branding.ts`, `branding-assets.ts`, `branding-email.ts` |
| Fonts | `apps/web/src/app/fonts.ts`, `apps/web/src/fonts/README.md` |
| Snapshot of the generated CSS | `apps/web/test/theme-tokens.test.ts` |
| Contrast test | `apps/web/test/theme-contrast.test.ts` |
| Type scale and `cn` test | `apps/web/test/type-scale.test.ts` |
| Raw-colour test | `apps/web/test/raw-colours.test.ts` |
| Branding tests | `apps/web/test/branding-read.test.ts` (the read and its fallback), `branding-sign-in.test.ts`, `branding-page.test.ts` (the page, the form, the swatches and the preview) and `branding-bff.test.ts` (the route); the accent and the tab title in the layout are pinned by `root-layout.test.ts` |
| Terminal palette (the one place its colours are written) | `terminal` and `TERMINAL_PARTS` in `apps/web/src/theme/tokens.ts` |
| Terminal component | `apps/web/src/components/admin/terminal-console.tsx` |
| Terminal tests | `apps/web/test/terminal-console-look.test.ts`, `apps/web/test/terminal-colours.test.ts` |
| Row actions menu | `apps/web/src/components/ui/row-actions.tsx` (`RowActions`, `RowActionsItem`, `RowActionsSeparator`, `returnFocusToRowActions`), pinned by `apps/web/test/ui-row-actions.test.ts` |
| Native select | `apps/web/src/components/ui/native-select.tsx`, pinned in `apps/web/test/ui-controls.test.ts` |
| Field row and toolbar | `apps/web/src/components/ui/field-row.tsx` and `apps/web/src/components/ui/toolbar.tsx`, pinned by `apps/web/test/ui-field-row.test.ts` and `apps/web/test/ui-page-parts.test.ts` |
| Link tabs | `LinkTabs` and the two class strings it shares with `Tabs` (`tabsListClass`, `tabsTriggerClass`), in `apps/web/src/components/ui/tabs.tsx`, pinned by `apps/web/test/ui-link-tabs.test.ts` |
| Disclosure | `apps/web/src/components/ui/disclosure.tsx`, pinned by `apps/web/test/ui-disclosure.test.ts` |
| Action icons | `apps/web/src/components/ui/action-icons.ts` (`ACTION_ICON`), pinned by `apps/web/test/action-icons.test.ts` |
| Layout-rule scan | `apps/web/test/layout-rules.test.ts` |
| The sign-in and account pages | `apps/web/src/components/auth/`, `apps/web/src/app/(customer)/account/page.tsx`, `apps/web/src/components/account/` (`AccountPasswordPanel`, `TotpCard`, `AccountLanguagePanel`) and `apps/web/src/components/shared/notification-settings.tsx`, pinned by `apps/web/test/sign-in-pages.test.ts`, `account-pages.test.ts` and `notifications.test.ts` |
| A page's controls in the top bar | `apps/web/src/components/layout/top-bar-actions.tsx` (`TopBarActions`), pinned by `apps/web/test/top-bar-actions.test.ts` |
| The Health page | `apps/web/src/app/admin/health/page.tsx`, its tables in `apps/web/src/components/admin/health-tables.tsx`, its top bar controls in `apps/web/src/components/admin/health-top-bar.tsx` and the restart in `apps/web/src/components/admin/restart-dialog.tsx` (`useRestart`), pinned by `apps/web/test/admin-health.test.ts`, `admin-health-tables.test.ts` and `admin-restart.test.ts` |
| The Server pages | `apps/web/src/app/admin/hosts/page.tsx`, `apps/web/src/app/admin/hosts/[hostId]/page.tsx`, `apps/web/src/components/admin/` (`ClustersPanel`, registered servers table, host topology/NAT drawer and safe delete dialog, `node-pools-panel.tsx`, `node-enrollment-panel.tsx`, `shared-readiness-panel.tsx`, `host-drain-panel.tsx`, `host-detail-actions.tsx`), and `apps/web/src/lib/admin-api-error.ts` (`resolveAdminApiError`), pinned by `apps/web/test/admin-hosts-list.test.ts`, `admin-host-detail.test.ts`, `admin-node-enrollment.test.ts` and `admin-node-pools.test.ts` |
| A page whose feature is off, or whose data could not be read | `apps/web/src/components/shared/page-notice.tsx` (`FeatureOff`, `PageLoadError`), pinned by `apps/web/test/page-notice.test.ts` and `apps/web/test/message-flag-names.test.ts` |
| The Templates pages | `apps/web/src/app/admin/templates/**` (ten pages), with `apps/web/src/components/admin/template-catalog.tsx`, `site-template-detail.tsx`, `site-template-editor.tsx`, `app-template-detail.tsx`, `app-template-editor.tsx`, `app-template-image-form.tsx`, `app-template-compose-import.tsx` and `code-editor.tsx` |
| The Certificates page | `apps/web/src/app/admin/certificates/page.tsx`, `apps/web/src/components/admin/certificates-catalog.tsx`, `certificate-inventory.tsx`, `dns-provider-form.tsx`, `tls-alerts.tsx`, `edge-tls-fleet-panel.tsx` and `edge-dns-failover-panel.tsx`, pinned by `apps/web/test/admin-certificates.test.ts`, `admin-tls-inventory.test.ts` and `admin-edge-tls-dns.test.ts` |
| The Email, Backups and Notifications pages | `apps/web/src/app/admin/mail/page.tsx` with `apps/web/src/components/admin/mail-relay-form.tsx`; `apps/web/src/app/admin/backups/page.tsx` with `backup-settings.tsx` (the state and the dialogs) and, beside it, `backup-settings-lib.ts` (the pure rules), `backup-key-notice.tsx`, `backup-not-available.tsx`, `backup-s3-form.tsx`, `backup-connection-test.tsx`, `backup-site-status.tsx`, `backup-targets.tsx`, `backup-policy.tsx` and `backup-disaster-recovery.tsx`, all in `apps/web/src/components/admin/`; `apps/web/src/app/admin/notifications/page.tsx`. Pinned by `apps/web/test/admin-mail-page.test.ts`, `admin-backups.test.ts`, `admin-backup-targets.test.ts`, `backup-menus.ts` (the helper that opens a row's menu) and `notifications.test.ts` |

## Principles

1. **Status is a word plus a colour.** Each status keeps the word the panel uses for it today ("Online", "Setting up", "Problem", "Stopped"…) and takes one of five tones: `ok` (working), `warn` (needs someone's attention, or the panel could not tell: an `unknown` status is `warn`), `down` (failed or broken), `busy` (the panel is working on it: wait) and `idle` (not in use, at rest). A state the panel could not check is never shown as failed. Status is never a colour alone and never an icon alone. Which tone each status takes is decided page group by page group.
2. **Every alert says what to do next,** with one link to the place where it can be done.
3. **Dense but calm.** The body text is 14 px. Lists are tables, and cards are used only for task tiles and key facts. There are no decorative shadows or gradients.
4. **One accent, for "you are here" and "do this".** It marks the current place, the primary action and links. It is never used to show a status.
5. **The same job uses the same component,** on every page and for both roles.
6. **One set of tokens for both themes.** Components never style a theme by hand (no `dark:` variants in components).
7. **Monospace only for machine values:** identifiers, addresses, versions and the terminal. Labels and headings are never monospace.

## Colour tokens

Status: built in step 1.

Every token has two names that read the same value:

- a CSS variable, `--hp-<token>`, for example `--hp-surface`;
- a Tailwind colour of the same name, so the utilities are `<prefix>-<token>`: `bg-surface`, `text-muted`, `border-border-soft`, `ring-accent`.

Components use the Tailwind class. A value written in a component is a raw colour, which the tests refuse (see "Raw colours"). The tables give the class each token is mostly used with.

### Light theme

Light values are the defaults on `:root`, `[data-theme="light"]` and `[data-theme="system"]`. The system theme follows the OS dark preference through the later media query. This gives a nested company picker its own default blue even inside a page with another accent.

| Token | Class | Variable | Value | Use |
|---|---|---|---|---|
| `bg` | `bg-bg` | `--hp-bg` | `#F5F6F8` | Page ground |
| `chrome` | `bg-chrome` | `--hp-chrome` | `#FFFFFF` | Sidebar, top bar |
| `surface` | `bg-surface` | `--hp-surface` | `#FFFFFF` | Panels, inputs, buttons |
| `surface-2` | `bg-surface-2` | `--hp-surface-2` | `#F8F9FB` | Table heads and footers, search field |
| `hover` | `bg-hover` | `--hp-hover` | `#F0F2F5` | Hovered nav rows, hovered menu items and rows |
| `border` | `border-border` | `--hp-border` | `#E2E5EA` | Panel and chrome borders. Also every plain `border`, `border-b`, `border-r` and `border-t`, through the base rule in `globals.css` |
| `border-soft` | `border-border-soft` | `--hp-border-soft` | `#EEF0F3` | Row dividers |
| `border-strong` | `border-border-strong` | `--hp-border-strong` | `#CDD2DA` | Buttons, kbd |
| `text` | `text-text` | `--hp-text` | `#15181D` | Primary text |
| `text-2` | `text-text-2` | `--hp-text-2` | `#3D4450` | Nav items |
| `muted` | `text-muted` | `--hp-muted` | `#4F5866` | Secondary text, subtitles, captions |
| `muted-2` | `text-muted-2` | `--hp-muted-2` | `#5B6472` | Labels: table heads, fact labels, tags, breadcrumbs |
| `faint` | `text-faint` | `--hp-faint` | `#6B7380` | Sidebar group labels, nav icons (on `chrome` and `surface` only) |
| `ok` | `text-ok` | `--hp-ok` | `#126B3E` | Working, Online: text and dot |
| `ok-bg` | `bg-ok-bg` | `--hp-ok-bg` | `#E6F4EC` | Working, Online: pill ground |
| `warn` | `text-warn` | `--hp-warn` | `#8F4D00` | Attention, Being connected, Not checked: text and dot |
| `warn-bg` | `bg-warn-bg` | `--hp-warn-bg` | `#FDF1E1` | Attention, Being connected, Not checked: pill ground |
| `down` | `text-down` | `--hp-down` | `#B42326` | Down, failed, destructive: text, dot and destructive button |
| `down-bg` | `bg-down-bg` | `--hp-down-bg` | `#FCE9E9` | Down, failed: pill ground |
| `idle` | `text-idle` | `--hp-idle` | `#4F5866` | Not in use, Stopped: text and dot |
| `idle-bg` | `bg-idle-bg` | `--hp-idle-bg` | `#EEF0F3` | Not in use, Stopped: pill ground |
| `busy` | `text-busy` | `--hp-busy` | `#4F5866` | Setting up, Updating: text and ring (the dot is a ring) |
| `busy-bg` | `bg-busy-bg` | `--hp-busy-bg` | `#EEF0F3` | Setting up, Updating: pill ground |
| `control-border` | `border-control-border` | `--hp-control-border` | `#858E9C` | Edges of inputs, checkboxes, radios, switches (`border-input`) |
| `on-down` | `text-on-down` | `--hp-on-down` | `#FFFFFF` | Text on a destructive button |
| `overlay` | `bg-overlay` | `--hp-overlay` | `rgba(21, 24, 29, 0.45)` | The dimmed page behind a dialog or the drawer |

### Dark theme

The dark values are declared for `data-theme="dark"`, and again for `data-theme="system"` inside the OS dark media query. The tokens, classes and variables are the same as in the light theme, and so is what each one is used for.

| Token | Class | Variable | Value | Use |
|---|---|---|---|---|
| `bg` | `bg-bg` | `--hp-bg` | `#10141C` | Page ground |
| `chrome` | `bg-chrome` | `--hp-chrome` | `#0C1018` | Sidebar, top bar |
| `surface` | `bg-surface` | `--hp-surface` | `#161B25` | Panels, inputs, buttons |
| `surface-2` | `bg-surface-2` | `--hp-surface-2` | `#1B2130` | Table heads and footers, search field |
| `hover` | `bg-hover` | `--hp-hover` | `#1C2331` | Hovered nav rows, hovered menu items and rows |
| `border` | `border-border` | `--hp-border` | `#262E3D` | Panel and chrome borders. Also every plain `border`, `border-b`, `border-r` and `border-t`, through the base rule in `globals.css` |
| `border-soft` | `border-border-soft` | `--hp-border-soft` | `#1F2633` | Row dividers |
| `border-strong` | `border-border-strong` | `--hp-border-strong` | `#364055` | Buttons, kbd |
| `text` | `text-text` | `--hp-text` | `#E8ECF3` | Primary text |
| `text-2` | `text-text-2` | `--hp-text-2` | `#C9D0DC` | Nav items |
| `muted` | `text-muted` | `--hp-muted` | `#A9B2C3` | Secondary text, subtitles, captions |
| `muted-2` | `text-muted-2` | `--hp-muted-2` | `#A9B2C3` | Labels: table heads, fact labels, tags, breadcrumbs |
| `faint` | `text-faint` | `--hp-faint` | `#8A94A6` | Sidebar group labels, nav icons (on `chrome` and `surface` only) |
| `ok` | `text-ok` | `--hp-ok` | `#5BE0A4` | Working, Online: text and dot |
| `ok-bg` | `bg-ok-bg` | `--hp-ok-bg` | `rgba(91, 224, 164, 0.12)` | Working, Online: pill ground |
| `warn` | `text-warn` | `--hp-warn` | `#F4BC5B` | Attention, Being connected, Not checked: text and dot |
| `warn-bg` | `bg-warn-bg` | `--hp-warn-bg` | `rgba(244, 188, 91, 0.12)` | Attention, Being connected, Not checked: pill ground |
| `down` | `text-down` | `--hp-down` | `#FF8A8A` | Down, failed, destructive: text, dot and destructive button |
| `down-bg` | `bg-down-bg` | `--hp-down-bg` | `rgba(255, 138, 138, 0.12)` | Down, failed: pill ground |
| `idle` | `text-idle` | `--hp-idle` | `#A9B2C3` | Not in use, Stopped: text and dot |
| `idle-bg` | `bg-idle-bg` | `--hp-idle-bg` | `rgba(169, 178, 195, 0.12)` | Not in use, Stopped: pill ground |
| `busy` | `text-busy` | `--hp-busy` | `#A9B2C3` | Setting up, Updating: text and ring (the dot is a ring) |
| `busy-bg` | `bg-busy-bg` | `--hp-busy-bg` | `rgba(169, 178, 195, 0.12)` | Setting up, Updating: pill ground |
| `control-border` | `border-control-border` | `--hp-control-border` | `#6A768C` | Edges of inputs, checkboxes, radios, switches (`border-input`) |
| `on-down` | `text-on-down` | `--hp-on-down` | `#0D1526` | Text on a destructive button |
| `overlay` | `bg-overlay` | `--hp-overlay` | `rgba(5, 7, 10, 0.7)` | The dimmed page behind a dialog or the drawer |

### Accent

Status: the pairs and their rules are built in step 1. `data-accent` is built in step 4: the root layout writes it on `<html>` from the stored choice (see "Theme" and "Branding").

The administrator picks one accent, and each accent has a light and a dark value. The accent is used for the current place, the primary action and links, and never to show a status. Three tokens carry it:

| Token | Class | Variable | What it is |
|---|---|---|---|
| `accent` | `bg-accent`, `text-accent`, `ring-accent` | `--hp-accent` | The accent colour, and the focus ring. |
| `on-accent` | `text-on-accent` | `--hp-on-accent` | Text on a surface filled with the accent. |
| `accent-soft` | `bg-accent-soft` | `--hp-accent-soft` | The accent at 10 % (light) or 14 % (dark) over `surface`: the current nav row. It is computed in `token-css.ts` as a hex, once for each accent in each theme, so `tokens.css` holds no `color-mix`. |

The accent pairs. Each pair meets 4.5:1 for text on the accent and for the accent as link text on `surface` and `bg`, in its theme.

| Accent | Attribute | Light | Text on it (light) | Dark | Text on it (dark) |
|---|---|---|---|---|---|
| Blue (default) | `data-accent="blue"` | `#1F4FD8` | `#FFFFFF` | `#8AB4FF` | `#0D1526` |
| Teal | `data-accent="teal"` | `#0F6E66` | `#FFFFFF` | `#7FD4C8` | `#0D1526` |
| Violet | `data-accent="violet"` | `#5B3CC4` | `#FFFFFF` | `#C3A6FF` | `#0D1526` |
| Rose | `data-accent="rose"` | `#A3245A` | `#FFFFFF` | `#F0A6C8` | `#0D1526` |

Blue is the default. A missing or unknown `data-accent` gives blue, so `data-accent="blue"` needs no rule. The other three accents have their own rules for each theme (see "Theme"). The four keys are one list in two places, `ACCENT_KEYS` in `tokens.ts` and `BRANDING_ACCENT_KEYS` in the contracts, and `theme-tokens.test.ts` fails if they differ.

### Tones

The five tones give a status its colour. A tone is always shown with its status word, never as a colour or an icon alone. A state the panel could not check is never shown as failed. Each tone has a text token and a ground token, for example `text-ok` on `bg-ok-bg`.

| Tone | Meaning | Words it carries | Tokens |
|---|---|---|---|
| `ok` | Working | Working, Online | `ok`, `ok-bg` |
| `warn` | Needs someone's attention, or the panel could not tell (`unknown`) | Attention, Being connected, Not checked | `warn`, `warn-bg` |
| `down` | Failed or broken | Down, failed, destructive actions | `down`, `down-bg` |
| `busy` | The panel is working on it: wait | Setting up, Updating (the dot is a ring) | `busy`, `busy-bg` |
| `idle` | Not in use, at rest | Not in use, Stopped | `idle`, `idle-bg` |

The words in the third column are the examples the design gives. Which tone each status takes is decided page group by page group, and the status keeps the word the panel uses today.

### Contrast rules

`apps/web/test/theme-contrast.test.ts` computes the WCAG 2 contrast ratio of every pair below, the focus ring included, in both themes, from `tokens.ts`. A change that breaks a pair fails the test.

- **Text, 4.5:1** (WCAG 1.4.3). `text`, `text-2`, `muted` and `muted-2` on `bg`, `chrome`, `surface`, `surface-2` and `hover`.
- **`faint`, 4.5:1, and only on `chrome` and `surface`.** Do not put `faint` text on any other ground.
- **Tones, 4.5:1.** Each tone's text token on `surface` and on `bg`, and on its own ground token laid over `surface` and over `bg`. In the dark theme the ground tokens are translucent, so the test blends them over that ground first. `on-down` on `down` is 4.5:1 too.
- **An error line in the sidebar, 4.5:1.** `down` on `chrome`, for the sidebar footer's refusal (`text-destructive` reads `down`). The tones rule above stops at `surface` and `bg`, so this pair is tested on its own.
- **The support banner's error line, 4.5:1.** `down` on `warn-bg` laid over `bg`, the ground the notice row sits on (`text-destructive` reads `down`), for the refusal under the banner's Leave. The tones rule above tests `down` on its own `down-bg`, not on `warn-bg`, so this pair is tested on its own: 5.87:1 in the light theme and 6.45:1 in the dark one.
- **Accents, 4.5:1, for each of the four accents in each theme.** `on-accent` on the accent, the accent as link text on `surface`, `bg` and `chrome`, and the accent, `text` and `muted` on `accent-soft` (the hex `tokens.css` declares). `muted` is there because a cell in a selected table row may hold muted text.
- **The progress bar, 3:1** (WCAG 1.4.11). `busy` on `idle-bg`, the track it fills, laid over `surface` and over `bg`. The bar is a graphic, so it is held to the lower ratio, and a `busy` text on its ground is held to 4.5:1 by the tones rule above.
- **The meter's fill, 3:1.** `muted-2`, `warn` and `down` on the same `idle-bg` track, laid over `surface` and over `bg`, for the same reason.
- **`overlay` has no pair.** It is a dimmed ground with no text on it, so the test only checks that it is a colour it can read.
- **Control edges, 3:1** (WCAG 1.4.11). `control-border` on `surface`, on `bg` and on `chrome`. `chrome` is there because the edges of the two search triggers sit on it (see "Search"): 3.31:1 in the light theme and 4.16:1 in the dark one. Inputs, checkboxes, radios and switches use `control-border`, not `border-strong`, which is only about 1.5:1 in the light theme.
- **The focus ring, 3:1.** The ring is the accent (`ring-ring` and `ring-accent` both read `accent`). The test holds `accent` to at least 3:1 against `surface`, `bg`, `chrome`, `surface-2` and `hover`, for each of the four accents in each theme. On `surface`, `bg` and `chrome` the accent pairs above, at 4.5:1, already cover it. `surface-2` and `hover` have their own pairs at 3:1.

Some things stay soft because something else already identifies them: panel borders and row dividers are decoration, a text button is identified by its label, a status dot repeats a word, and a meter writes its percentage (or its caller shows the figure beside it). `border`, `border-soft` and `border-strong` are therefore not held to 3:1.

The test reads values written as `#RRGGBB` or `rgba(r, g, b, a)` and refuses anything else, so write tokens in one of those two forms.

### How to change a token

1. Edit `apps/web/src/theme/tokens.ts`. It is the only place a colour value is written. A new token goes in `TOKEN_NAMES` and in both palettes, in the same position in each, because `apps/web/test/theme-contrast.test.ts` asserts that each palette's keys are in `TOKEN_NAMES` order. A new text or edge token also needs its pairs in that test. `accent-soft` is not written by hand: `token-css.ts` computes it from the accent, `ACCENT_SOFT_PERCENT` and the theme's `surface`, so changing any of those and regenerating updates it. A new accent is more than a token: its key goes in `ACCENT_KEYS` and in `BRANDING_ACCENT_KEYS` (`packages/contracts/src/branding.ts`), the database's list of accepted accents needs a new migration, and its name goes in both languages under `admin.branding.accents`.
2. Regenerate the CSS: `corepack pnpm exec vitest run apps/web/test/theme-tokens.test.ts -u`. This rewrites `apps/web/src/app/tokens.css`. Never edit that file by hand.
3. Run `corepack pnpm exec vitest run apps/web/test/theme-contrast.test.ts` and keep it green. When a pair fails, change the value, not the test.
4. Update this file in the same pull request: the tables above, and anything else that names the token.

## shadcn names

Status: built in step 1.

The panel's components came from shadcn and still read its names. `globals.css` imports `tokens.css`, which maps each name onto a token, so the components follow the palette.

| shadcn name | Class | Reads token | Variable |
|---|---|---|---|
| `background` | `bg-background` | `bg` | `--hp-bg` |
| `foreground` | `text-foreground` | `text` | `--hp-text` |
| `card` | `bg-card` | `surface` | `--hp-surface` |
| `popover` | `bg-popover` | `surface` | `--hp-surface` |
| `card-foreground` | `text-card-foreground` | `text` | `--hp-text` |
| `popover-foreground` | `text-popover-foreground` | `text` | `--hp-text` |
| `primary` | `bg-primary` | `accent` | `--hp-accent` |
| `primary-foreground` | `text-primary-foreground` | `on-accent` | `--hp-on-accent` |
| `secondary` | `bg-secondary` | `surface-2` | `--hp-surface-2` |
| `secondary-foreground` | `text-secondary-foreground` | `text` | `--hp-text` |
| `muted-foreground` | `text-muted-foreground` | `muted` | `--hp-muted` |
| `destructive` | `bg-destructive` | `down` | `--hp-down` |
| `destructive-foreground` | `text-destructive-foreground` | `on-down` | `--hp-on-down` |
| `input` | `border-input` | `control-border` | `--hp-control-border` |
| `ring` | `ring-ring` | `accent` | `--hp-accent` |

- **`bg-background` is the page ground, and only that.** The page body, the admin layout and a tab track use it. Anything raised on a page or a card (buttons, dialogs, inputs, tab chips, and the default alert) uses `bg-surface`, so a selected tab chip is lighter than its track in both themes.
- **The hover colour is `bg-hover`.** shadcn's `accent` was a hover colour. Here `accent` is the accent (a filled button, a link, the ring), so `hover:bg-accent` would paint a hovered row in the accent colour. Hovered rows, menu items and nav rows use `hover:bg-hover` or `focus:bg-hover`, with `text-foreground` for their text. `--color-accent-foreground` no longer exists.
- **`bg-muted` was retired for `bg-surface-2`.** Here `muted` is a text colour (secondary text), so `bg-muted` would fill an area with the colour of text. Use `bg-surface-2` for a quiet area such as a table head. Menu separators use `bg-border-soft`. `text-muted-foreground` stays, and reads `muted`. The test in `apps/web/test/theme-tokens.test.ts` fails if `bg-muted` or `accent-foreground` comes back in a `.ts` or `.tsx` file under `apps/web/src`, and if a `bg-accent` with a state in front of it and no opacity after it (`hover:bg-accent`, `data-[state=open]:bg-accent`) does.
- **A component added from shadcn later must be renamed on the way in.** The shadcn source uses `bg-accent`, `text-accent-foreground`, `bg-muted` and the like with their old meaning. Rename its `accent` hover classes to `bg-hover` and `text-foreground`, and its `bg-muted` to `bg-surface-2`, before it is committed.

## Theme

Status: built in step 1, and moved to the sidebar footer in the shell step (step 3). `data-accent` is built in step 4, the branding step.

- **The choice.** A person picks System, Light or Dark. The choice is kept in the `hp_theme` cookie, with the value `system`, `light` or `dark`. Any other value, or no cookie, is read as `system`. The cookie lasts a year and is written by the browser when the person picks.
- **The server renders it.** The root layout reads the cookie and writes `data-theme` on `<html>` before the page is sent, so the first paint is right and no theme flashes. `resolveTheme` returns one of the three known values and never the cookie's own text, so the cookie cannot reach the markup.
- **System follows the OS, live.** `data-theme="system"` uses the light values, and inside `@media (prefers-color-scheme: dark)` the dark ones. It is CSS only, with no script, so it changes at once when the OS setting changes. The same rules set `color-scheme`, so form controls and scrollbars follow the theme.
- **Picking a theme.** `ThemeMenu` (System, Light, Dark) calls `setTheme` from `useTheme()`. That writes the cookie and the `data-theme` attribute on `<html>` and re-renders, with no reload. The menu is in the sidebar footer (see "Sidebar footer").
- **The trigger is named after the choice.** Its name and tooltip read "Theme: System", "Theme: Light" or "Theme: Dark" ("Tema: Sistema", "Tema: Chiaro", "Tema: Scuro" in Italian), the same "name: value" form as the account and language buttons beside it, and it is as tall as the language button beside it (32 px, `h-8`).
- **The provider follows the server.** `ThemeProvider` starts from the theme the root layout rendered. When that value changes (another tab picked a theme, and this page refreshed) the provider takes the new value, so the trigger icon and the checked item are right. A pick made in this tab stands until the server's value changes again.
- **Accents.** `data-accent` (`blue`, `teal`, `violet` or `rose`) is built in step 4. The root layout reads the stored choice (see "Branding") and writes it on `<html>` next to `data-theme`, before the page is sent, so the first paint has the stored colour and no script runs. The theme menu only ever sets `data-theme`, so picking a theme never takes the accent away. Each non-default accent has a light rule, `[data-accent=…]`, and a dark rule, `[data-theme="dark"][data-accent=…]`, repeated for `data-theme="system"` inside the media query. Blue, the default, has no rule of its own: the theme's own rule declares it.
- **Showing a theme and an accent in a box (the preview rule).** An element that has `data-theme` and `data-accent` on the same element shows that pair, whatever the page around it is set to. It holds for the light theme as for the dark one, so a light box can sit in a dark page and the reverse; the Branding page's preview and its swatches use it (see "Branding"). Rules for using it:
  - Set both attributes on one element. Use `light` or `dark` for the preview and the request theme for the company picker. An element with `data-theme` alone takes the blue of that theme, since the theme's rule declares the accent tokens too. A `data-accent` alone on a child of a dark page matches only the bare light accent rule, so the child would take the light colours of its accent, `accent-soft` among them.
  - Components inside the box need nothing special. `bg-accent` and the other token classes read their variable on the element they sit on, so they take the box's values (the Tailwind colours are `@theme inline`).
  - **The one exception is `dark:`.** The `dark:` variant matches `[data-theme="dark"] *`, so in a dark page (or a system page on a dark OS) it still matches inside a light box, and the box would show dark values for that utility. A box therefore holds no `dark:` class. Nothing in the preview or the swatches uses one, and the raw-colour test already keeps `dark:` out of components.
  - **A deliberate deviation from the first plan.** The plan was a compound light rule, `[data-theme="light"][data-accent=…]`, next to the dark and system ones. It is not there. Only the light base selector was widened, to `:root, [data-theme="light"], [data-theme="system"]`, and the bare light accent rules (`[data-accent=…]`, at the same specificity and written after the base) follow it and win by order. A compound light rule would add nothing, because no dark rule matches an element whose `data-theme` is `light`, so nothing stands in the way of the bare one. A dark box needs no change: its compound rules, more specific than the bare light ones, already won. `apps/web/test/theme-tokens.test.ts` resolves each theme and accent pair, on a box and on the page, from the generated rules, so the CSS is checked without a browser.
- **No `dark:` in components.** Tokens change with the theme, so a component never styles a theme by hand. The `dark:` variant is defined, as `@custom-variant dark` in `tokens.css`: it follows the chosen theme (`data-theme="dark"`, or `system` inside the OS media query), and nothing uses it. The raw-colour test counts `dark:` as a raw colour (see "Raw colours").

## Branding

Step 4 established the global brand. `FEAT-80` added custom assets and email templates. `FEAT-83` adds customer overrides and delegated publication.

The Platform Operator configures the global brand and customer overrides for the panel. These include the name, accent colour, optional raster logos (light and dark), optional browser favicon, localized sign-in/metadata/footer copy, institutional links, and structured outbound email templates. When no logo is uploaded, the mark falls back automatically to initials drawn from the panel name.

- **What is stored.**
  - **Public branding (`GET /v1/branding`):** `name` (trimmed, 1–40 UTF-16 chars, no control or bidi override/isolate chars; default `"Hosting Panel"`), `accent` (`blue`, `teal`, `violet`, `rose`; default `blue`), `hideNameWithLogo`, `assets` metadata (`logoLight`, `logoDark`, `favicon`), localized `IT`/`EN` `loginTagline`, `metaDescription`, `footerText` (cross-locale fallback when filled in one language), and strict `https://`/email `links` (`supportEmail`, `supportUrl`, `websiteUrl`, `privacyUrl`, `termsUrl`). Never exposes email template internals or `Reply-To`.
  - **Raster assets (`panel_branding_assets`, PostgreSQL):** `logo_light` and `logo_dark` (`PNG`/`WebP`/`JPEG`, max 256 KB, max 2048×1024 px) and `favicon` (`PNG`/`ICO`/`WebP`, max 64 KB, max 512×512 px), validated strictly by magic bytes and header dimensions (`packages/contracts/src/branding-assets.ts`; SVG and external URLs are refused). Stored in PostgreSQL so Control Plane HA and `pg_dump` backups include them automatically, and served via `GET /api/branding/assets/:slot?v=<sha256>` with `ETag`, `Cache-Control: immutable`, `nosniff`, and `Content-Security-Policy: default-src 'none'; sandbox`.
  - **Admin-only email branding (`GET/PATCH /v1/admin/branding`):** `fromName`, optional `replyTo`, optional `subjectPrefix`, `headerStyle` (`accent` / `surface` / `minimal`), `showLogo` (CID inline attachment `cid:brand-logo@panel` in `multipart/related`), localized `headerTitle`, `headerSubtitle`, `email.footerText`, and localized overrides for `passwordReset`, `emailConfirmation`, `emailApproval`, `emailChanged` (`subject`, `intro`, `ctaLabel`, `outro`) and `notification` (`intro`, `ctaLabel`, `outro`) with strict placeholder validation (`{{panel_name}}`, `{{support_email}}`, `{{support_url}}`, `{{website_url}}`, and `{{expiry_minutes}}` for password reset, address confirmation and approval). Empty template override fields fall back to the panel's built-in copy in the recipient's language.
- **Theme-aware logo switching.** `globals.css` declares `--hp-logo-light-display` and `--hp-logo-dark-display` on `:root, [data-theme="light"], [data-theme="system"]`, `[data-theme="dark"]`, and `[data-theme="system"]` under `prefers-color-scheme: dark`. Because CSS custom properties inherit from the nearest `[data-theme]` ancestor, `.hp-logo-light` and `.hp-logo-dark` work with zero JS, zero flash, and inside nested light/dark preview boxes without using `dark:` classes.
- **The page.** `/admin/branding`, "Branding" ("Marchio" in Italian): for the server administrator only.
  - **Scope.** Below the `PageHeader`, `LinkTabs` switch between Global and Customer. In Customer, choose the organization with a labeled `NativeSelect` and Open. The selector includes all customer organizations, even those without an owner or allocated server. The customer row menu and each membership in the Users menu link to the same editor at `/admin/branding?orgId=<id>`. The customer name stays above the editor. Each scope has its own draft.
  - **Layout.** A single form (`space-y-6`) uses three tabs for the global brand and a fourth for customer domains and permissions. The tabs wrap on narrow screens so the active one stays visible.
    1. **Identity & Look** (`Identità e Aspetto`): panel name (`maxLength` 40, inline `aria-invalid` + polite live region error), 4-swatch accent `radiogroup` (keyboard arrow/Home/End navigation, light+dark chip, check icon), `hideNameWithLogo` `ToggleSwitch`, 3-slot `BrandingAssetsPanel` (local thumbnails on light and dark surfaces), and live side-by-side Light/Dark `BrandingPreview`.
    2. **Sign-in & Footer** (`Accesso e Footer`): `IT`/`EN` content selector for `loginTagline`, `metaDescription`, and `footerText`; institutional links grid (`supportEmail`, `supportUrl`, `websiteUrl`, `privacyUrl`, `termsUrl`); and live non-interactive `BrandingLoginPreview`.
    3. **Email & Templates** (`Email e Template`): sender/header configuration (`fromName`, `replyTo`, `subjectPrefix`, `headerStyle`, `showLogo`, localized header/footer copy), per-template copy editor (`password_reset`, `notification`, `email_confirmation`, `email_approval`, `email_changed`) with clickable placeholder chips, inline placeholder diagnostics, and **Reset to defaults**; live 1:1 email preview (`renderBrandedEmail` shared with `hp-docker-executor`) in a `<iframe sandbox="" srcDoc={...}>` HTML view or plain-text `<pre>` view; and **Send test email** (`POST /api/admin/branding/test-email`) against the saved branding configuration with an unsaved-changes notice and a link to `/admin/mail` when the relay is unconfigured.
    4. **Domain & permissions** (`Dominio e permessi`) has independent owner switches for identity and access, initially off. Revocation keeps the current brand. A stale editor cannot replace or disable a newer assignment. The domain card shows the DNS A and TXT records, a status pill, diagnostics and the latest check and certificate expiry when available. Set up, Check now and confirmed Disable domain act separately from brand publication. A domain warning on Health opens this tab.
  - **Field controls.** Each customer field has a text tag for inherited, customized, hidden or default. Editing a field creates an override. Inherit restores the latest global value in the preview and follows subsequent updates. Hide removes an optional value even if the global setting changes. Apply these choices independently to each logo, the favicon, each language and each template field. Use default restores the panel name for the sender or the built-in subject or button label for the selected language. Clearing the introduction or closing note hides it. Inherit template restores all fields of the selected customer template in both languages. The global editor keeps Reset to defaults.
  - **Owner editor.** Account → Branding (`/account/branding`) appears for the active organization's owner with at least one grant. Only granted tabs appear. A single granted tab contains both previews. With identity alone, the sign-in preview has its own language selector. The selected language applies to the simulated form, links and localized text, while the editor keeps the account language. Owner publication updates the panel immediately. An administrator can approve individual owner edits for outgoing messages. The email preview uses the approved identity plus pending administrator edits. Test delivery uses the last published message settings of the selected scope.
  - **Save and publish.** Image validation and preview happen locally. A single CSRF-protected PATCH publishes text, colours and files together. Global edits use `/api/admin/branding`. Customer edits send changed fields, inheritance, approvals and the loaded revision to `/api/admin/branding/customers/:orgId` or `/api/bff/orgs/:orgId/branding/editor`. A successful save refreshes the layout. Refused changes stay in the form for review.
- **Where branding shows.**
  - **Sign-in pages (`AuthFrame` / `SignInHeader`):** `BrandLogo` + name (or `sr-only` when `hideNameWithLogo` is active with an uploaded logo), optional `loginTagline`, and `BrandFooter` below the card.
  - **Admin sidebar (`AdminSwitcher`):** `BrandLogo` in place of the initials square, plus discreet `BrandFooter` in `SidebarFooter` when copyright/links are configured.
  - **Customer sidebar (`CustomerBrandHeader` + `SidebarFooter`):** compact company logo header above `CustomerSwitcher` when a custom logo is uploaded, plus discreet `BrandFooter` when configured.
  - **Browser metadata (`RootLayout.generateMetadata`):** tab title via `pageTitle`, dynamic `<meta name="description">`, and dynamic `<link rel="icon">` favicon when uploaded.
  - **Outbound emails & notifications:** all panel emails (password recovery, email changes, notifications, relay and branding tests) render `multipart/alternative` HTML + plain text with inline CID logo; Telegram and webhook notifications use the configured panel name when customized. On the central panel a customer alert checks the named company against current memberships after sign-in. An active match opens the applications list. Otherwise, a single company button asks the customer to confirm the switch. An unavailable membership returns a missing page.
- **The mark fallback.** When no logo is uploaded, `BrandLogo` renders the `size-8 rounded-md bg-accent text-on-accent text-label font-semibold` square using `brandMark(name)` from `lib/initials.ts`.
- **Brand resolution.** Before sign-in, `getBranding()` reads `GET /v1/branding` for the request hostname. An unknown or inactive address returns a missing page. With a company selected, the layout reads its authorized `GET /v1/organizations/{orgId}/branding`. Both reads use a 1.5 s timeout and `normalizePublicBranding()` to fall back on individual defaults.

## Type

Status: the families are built in step 1, and the scale classes in step 2. The weights are applied by the components and the pages.

- **Families.** Instrument Sans for everything, and JetBrains Mono for machine values and the terminal.
  - Both are loaded with `next/font/local` in `apps/web/src/app/fonts.ts`, from files in `apps/web/src/fonts/`. They are served by the panel itself, and the browser asks no other host for them.
  - The files are `apps/web/src/fonts/instrument-sans/InstrumentSans-Variable.woff2` and `apps/web/src/fonts/jetbrains-mono/JetBrainsMono-Variable.woff2`, each with its `OFL.txt` next to it.
  - `apps/web/src/fonts/README.md` gives each file's upstream source and SHA-256, and `apps/web/test/fonts.test.ts` checks them. A new font or other web asset needs the owner's approval first.
  - Use `font-sans` and `font-mono`. The fallback is the system UI stack, and the system monospace stack for mono.
- **Weights.** Instrument Sans 400, 500 and 600. JetBrains Mono 400 and 500. The files are variable fonts and cover more weights, but the system uses only these. No page uses 700: the one `font-bold` left is the terminal's bold run (see "Screen"). The panel's mark is `font-semibold`.
- **Scale.** Seven classes, declared in the `@theme` block of `apps/web/src/app/globals.css`. Each sets the size and the line height, and the weight and letter spacing where the role has them, so a text needs only the class. A `font-*` class written after it still wins. A size class that a caller merges in through `cn` (`text-xs`, `text-sm`) replaces the scale class, and the weight and letter spacing that came with it go too. So a part that needs its weight writes `font-medium` or `font-semibold` beside the scale class, and never counts on the scale for it.

| Role | Class | Size | Line height | Weight | Letter spacing |
|---|---|---|---|---|---|
| Page title | `text-title` | 26 px (`1.625rem`) | 32 px (`2rem`) | 600 | -0.01em |
| Page subtitle | `text-subtitle` | 14.5 px (`0.90625rem`) | 22 px (`1.375rem`) | not set: 400 | not set |
| Section title | `text-section` | 15 px (`0.9375rem`) | 22 px (`1.375rem`) | 600 | not set |
| Body | `text-body` | 14 px (`0.875rem`) | 20 px (`1.25rem`) | not set: 400 | not set |
| Table | `text-table` | 13.5 px (`0.84375rem`) | 20 px (`1.25rem`) | not set: 400 | not set |
| Caption | `text-caption` | 12.5 px (`0.78125rem`) | 18 px (`1.125rem`) | not set: 400 | not set |
| Label (field labels, table heads, fact labels, pills and tags, sidebar group labels) | `text-label` | 12 px (`0.75rem`) | 16 px (`1rem`) | 500 | not set |

- **Where a weight is not set, the text takes the weight it inherits,** which is 400 on the page body.
- **No raw size.** A text is never `text-xs`, `text-sm`, `text-base`, `text-lg` or a pixel size such as `text-[11px]`. Outside `components/ui/`, `apps/web/test/layout-rules.test.ts` fails on any `.tsx` under `src/` that uses one. The terminal is exempt, and so is the scan's one exempt pair, `text-base md:text-body`, the fields' zoom guard: a field is 16 px on a phone so that iOS does not zoom into it. Its allowlist is empty now, so any new raw size fails the test.
- **Mono has no class of its own.** Machine values use `font-mono` with the size class that fits the text around them, which puts them between 12 and 13.5 px.
- **`cn` knows the scale.** tailwind-merge reads any `text-<name>` it does not know as a text colour, so `cn("text-section", "text-muted")` would drop the size, and `cn("text-sm", "text-body")` would keep both sizes. `cn` in `apps/web/src/lib/utils.ts` is built with the seven names as font sizes. It keeps `text-section text-muted` together, and in `cn("text-sm", "text-body")` the last size wins. A new name goes in `globals.css` and in that list, and `apps/web/test/type-scale.test.ts` checks both.

- **Monospace only for machine values:** identifiers, addresses, versions and the terminal. Labels and headings are never monospace.
- **Sentence case everywhere.** No all-caps labels, and no labels above headings.

## Shape and space

Status: the radius and the border colour are built in step 1. The control heights, the focus recipes, the row dividers and the removal of shadows from the button, input, textarea, select trigger, card and tabs are built in step 2, and so are the dialog's radius and the dropdown menu's. The top bar, the sidebar and the content column are built in step 3, with the shared frame (see "The shell"). The rest of the spacing was applied as the components and the page groups were built.

| Rule | Value |
|---|---|
| Controls (buttons, inputs, nav rows) | Radius 6 px: `rounded-md` |
| Panels, tiles and the terminal | Radius 8 px: `rounded-lg` |
| Status pills | Fully rounded: `rounded-full` |
| Control height | 34 px: `h-8.5` (small 30 px: `h-7.5`, large 40 px: `h-10`) |
| Nav row height | 34 px: `h-8.5`, the control height (see "The shell") |
| Group label padding | 18 px above, 10 px at the sides, 6 px below: `pt-4.5 px-2.5 pb-1.5` (see "The shell") |
| Top bar height | 56 px: `h-14` (built in step 3) |
| Sidebar width | 240 px: `w-60`, from `lg` up (built in step 3) |
| Drawer width | 288 px: `w-72`, at most 85% of the screen: `max-w-[85vw]`, below `lg` (built in step 3) |
| Content column | At most 1440 px, centred (`mx-auto`), padded 28 px at the top, 40 px at the bottom, and 16 px at the sides on a phone and 32 px from `sm`: `max-w-360 px-4 pt-7 pb-10 sm:px-8` (built in step 3, widened in FEAT-73) |
| Support banner | The content column's box, as the `main` has it: the row has no side padding and each inner box is `mx-auto w-full max-w-360 px-4 sm:px-8`, so the padding is inside the box; `text-body` (built in step 3, widened in FEAT-73) |
| Between sections | 24 px |
| Grid gaps | 20 px |
| Between tiles | 12 px |
| Label to its field | 6 px: `mb-1.5` on the label in a `FieldRow`, `space-y-1.5` between the label and the field of a stacked field (a form that stacks its fields in a `div`), and the help or the error under a field is 6 px too (`mt-1.5`) |
| Fields across a `FieldRow` | 12 px: `gap-x-3` |
| Controls in a `Toolbar` | 8 px: `gap-2` |
| Fields stacked in a form | 16 px: `space-y-4`, what the panel's stacked forms use |

- `rounded-md` and `rounded-lg` come from `--radius` in `globals.css` (0.5 rem, which is 8 px): `rounded-lg` is the radius itself, and `rounded-md` is 2 px less. `rounded-sm` (4 px) is kept for `Kbd`, a key chip that is a little tighter than a control on purpose, for the summary of `Disclosure` (`components/ui/disclosure.tsx`), and for the focus outline of a few text links (the file list's) and a colour chip. No other ui component uses it.
- **Borders.** A plain `border`, `border-b`, `border-r` or `border-t` paints `--hp-border`, through a base rule in `globals.css` that sets `border-color: var(--hp-border)` on every element. Tailwind 4 sets no border colour of its own, so without the rule these borders would take the text colour. A control edge uses `border-input` (`control-border`). Row dividers use `border-border-soft` (a table row, built in step 2). A class that names a colour, such as `border-input` or `border-destructive`, still wins over the base rule.
- **Control heights.** A button, input and select trigger are 34 px tall: `h-8.5` (Tailwind 4 reads `8.5` as 8.5 × 0.25 rem, which is 34 px). A small button is `h-7.5` (30 px) and a large one `h-10` (40 px). An icon button is `size-8.5`, a 34 px square. The textarea has no fixed height: its minimum is 60 px. A caller that gives a button its own `h-*` or `w-*` class overrides these.
- **Two focus recipes,** both in `apps/web/src/components/ui/focus.ts`. Both show for the keyboard only (`focus-visible`), and both are drawn in the `ring` token, which is the accent, held to 3:1 against the grounds it sits on (see "Contrast rules").
  - `FOCUS_RING`, for something people click (a button, a link, a tab): `focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring`. A 2 px outline of the accent, 2 px away from the element. `outline-none` must never sit beside it: it would turn this outline off and leave nothing in its place.
  - `FIELD_FOCUS`, for something people type into (an input, a textarea, a select trigger): `focus-visible:outline-hidden focus-visible:border-ring focus-visible:ring-1 focus-visible:ring-ring`. The edge turns to the accent and a 1 px ring of the accent joins it, so the field does not grow. Fields hide the browser's own outline with `outline-hidden`, which would otherwise double the ring. Tailwind 4's `outline-hidden` keeps a transparent outline that Windows forced-colours mode still shows, which `outline-none` does not. A field never uses `outline-none` either.
  - Select items are the one exception: Radix moves focus onto an item, and its focus look is `focus:bg-hover`, so an item keeps `outline-none` and takes no recipe.
- **Borders, not shadows.** The only shadows are on menus, dialogs and drawers, which float above the page: the select's menu and the dropdown menu (content and sub-content) keep `shadow-md`, and the dialog's content, the navigation drawer (`sheet.tsx`, built in step 3) and the configuration drawer (`drawer.tsx`) keep `shadow-lg`. The button, input, textarea, select trigger, card, tabs, alert, status pill, badge, catalog and switch carry none (built in step 2). `apps/web/test/ui-status.test.ts` keeps it: it reads every `.tsx` file in `apps/web/src/components/ui/` and fails when one other than `dialog.tsx`, `drawer.tsx`, `dropdown-menu.tsx`, `select.tsx` and `sheet.tsx` names a `shadow-*` class.

## Rows and alignment

Status: written in step 6, with the shared parts (`RowActions`, `NativeSelect`, `FieldRow`, `Toolbar`, the Panel's `actions`) and two pilots, the users table and the firewall block form. Every page group applies the rules to its pages; the sign-in and account pages were the first group (see "Sign-in and account pages").

The parts of one row line up, whatever the row is: a line of fields, a toolbar, a row of a table.

- **One control height per row: 34 px** (`h-8.5`, see "Shape and space"). An input, a select (`Select` or `NativeSelect`), a default-size button and an icon button in one row are all 34 px, so their edges line up. The small button (30 px) is for tables and dense lists only, and **never sits beside a field**: it would end 4 px short of it. The visit banners also use a small button with `ACTION_ICON.leave` to end access. Each banner is a slim notice row (`py-2`, a 20 px line), and the small button keeps the row at 46 px where a 34 px one makes it 50 px. A button inside an `Alert` is default size, with its verb's icon, in a `Toolbar` under the text (the file editor's conflict alerts, the files panel's Dismiss and the folder picker's Retry): an alert is not a table or a dense list.
- **A line of controls above a list or a table is a `Toolbar`** (see "Toolbar"). **A row of labelled fields and a button is a `FieldRow`** (see "FieldRow"), except one that is too wide for the panel: the Activity log's filter row has its own `flex flex-wrap` form (see "The Users, Activity log and Logs pages"). A label always sits above its field, never beside it, and the button lines up with the controls, not with the labels or the help under them.
- **Text and icons in a row are centred on the line** (`items-center`). The Panel's header is `items-center` when it has actions, so a 34 px button sits level with a one-line title, and `items-start` when it has none.
- **Tables.**
  - The actions column is narrow and right-aligned, with a visually hidden head (see "Table").
  - Every row's actions are one `RowActions`, never a `Button` beside the data (see "RowActions"). A row with and a row without a menu are the same height.
  - A row's own name links to its page when it has one.
  - Numbers and sizes are right-aligned with `tabular-nums`, so the digits line up.
- **A section's buttons go in its `Panel` header** (`actions`), **and a page's in its `PageHeader`** (`actions`), except the refresh in the top bar (see "Top bar"): not above the table, and not in the body.
- **Two of these rules are kept by a scan.** `apps/web/test/layout-rules.test.ts` reads every `.tsx` under `src/` except `components/ui/` and keeps two allowlists, both empty now: the files with a hand-made `<select>` (a field is a `NativeSelect`) and the files with a `Button`, a `buttonVariants(` call or a `ConfirmAction` (which draws a `Button`) in a `TableCell` (a row's actions are a `RowActions`; for a `ConfirmAction` see "Table"). The firewall's blocks table has left that list: its "Sblocca" is an item of the row's `RowActions`. The test fails on any match, so a new hand-made `<select>` or a button in a cell cannot come in, and a file put on a list while it is clean fails too. The same test keeps a third, from "LoadError": the files under `src/app` that return a bare `LoadError` for a whole page, and a fourth, from "Type": the files that use a raw text size, both empty now. The scan reads source text, so it does not see a button that a helper component puts in a cell: the reviewer looks for those.

## Icons

Status: built in step 6. `apps/web/src/components/ui/action-icons.ts`, pinned by `apps/web/test/action-icons.test.ts`.

Icons come from `lucide-react`. An icon says what an action is beside its word; it is never added for looks.

- **Size and place.** 16 px (`size-4`: the button's base sets `[&_svg]:size-4`, and a menu item's icon is `size-4` too), placed before the label (the one exception is a step forward, such as the Pager's "Next", whose arrow follows the word), and `aria-hidden` (lucide sets it). The word is the name.
- **A named action takes its icon from `ACTION_ICON`:** a button or a link that starts one in a page header, a panel header, a toolbar or a menu. One verb has one icon on every page and for both roles, so a page never picks its own.
- **A form's own submit and cancel have no icon.** Save, Cancel and the confirm button of a dialog carry their words, which is why the map has no `save`. A dialog's destructive confirm is already red. The submit of a form has none inside a `FieldRow` either ("Block" in the firewall's form is a word and no `ShieldBan`). A `Toolbar` button that acts at once (refresh, export) is not a submit, so it carries its `ACTION_ICON`.
- **An icon-only button has an `aria-label`** and, where its meaning is not obvious, a `title`. The three dots of `RowActions` are the example: the label names the row.
- **No icon is decoration:** one icon per control, and none beside a heading for looks. (The icon of a `TaskTile` is the one mark of the tile, see "TaskTile".)
- **Where the sidebar has an icon for a thing, the action about that thing reuses it:** `logs` is the sidebar's `ScrollText`, `backup` its `Archive`, `certificate` its `ShieldCheck` and `domain` its `Globe`.
- **Archiving a template takes the `archive` icon.** A template that is archived stays, its sites and applications keep it, and nothing new uses it: that is the `archive` verb (`FolderArchive`), not `delete`. `Archive` is the icon of `backup`, and a glyph has one verb. The Archive button in the Details panel of both kinds of template uses it; the confirm button in the dialog it opens carries no icon.
- **One icon, one verb, among the actions.** Among the icons of actions (a page header, a panel header, a toolbar, a menu and an icon button) a verb has one icon and an icon has one verb: `action-icons.test.ts` fails when two verbs share a glyph. The sidebar's icons for pages are a separate family: a page may share a glyph with an action (the Updates page and `update` are both `CircleArrowUp`, the Registry logins page and `password` both `KeyRound`), because a page's icon names a place and an action's names what happens. When a page's icon would be a poor choice for the action (the Account page's `UserCog` for `owner`), the action takes another, as `owner` does with `UserPen`. Adding a verb adds a row here and an entry in `action-icons.test.ts`.

| Group | Verb | Icon | For |
|---|---|---|---|
| Objects and pages | `add` | `Plus` | Create or add a thing |
| | `edit` | `Pencil` | Change a thing |
| | `delete` | `Trash2` | Remove a thing for good |
| | `unlink` | `Unlink` | Take a thing off another without deleting it, such as a domain from a site |
| | `open` | `ArrowRight` | Go to a page of the panel (`ArrowUpRight` reads as a link out of it, which is `external`) |
| | `external` | `ExternalLink` | Open a page in a new tab |
| | `back` | `ArrowLeft` | Go back |
| | `settings` | `Settings` | The settings of a thing |
| Running things | `start` | `Play` | Start |
| | `stop` | `Square` | Stop; also cancelling a transfer that is running (an upload) |
| | `restart` | `RotateCw` | Restart; also recreating an application's component (one glyph for both: both create the container again) |
| | `retry` | `RotateCcw` | Try again what failed |
| | `refresh` | `RefreshCw` | Read the state again |
| | `apply` | `Check` | Apply a change that is ready |
| | `update` | `CircleArrowUp` | Put a newer version in place: the panel's, the system's packages, a site's image, an application's install, reinstall and upgrade. `download` is for a file only |
| Data | `copy` | `Copy` | Copy a value |
| | `download` | `Download` | Download a file |
| | `upload` | `Upload` | Upload a file |
| | `import` | `FileUp` | Import data; also replacing an imported certificate |
| | `backup` | `Archive` | Make a backup |
| | `restore` | `ArchiveRestore` | Restore a backup |
| | `rollback` | `Undo2` | Go back to an earlier release of an application: a version, not a backup |
| | `archive` | `FolderArchive` | Retire a thing that others still point at (a backup destination, a template): it stays, nothing new goes to it. Not `Archive`, which is the sidebar's icon and means making a backup |
| Files | `move` | `FolderInput` | Move the selected files to another folder |
| | `rename` | `TextCursorInput` | Change a name; `edit` is for what is inside a file |
| | `compress` | `Package` | Zip the selected files |
| | `extract` | `PackageOpen` | Unzip an archive |
| Places | `logs` | `ScrollText` | The logs |
| | `terminal` | `SquareTerminal` | The terminal |
| | `files` | `Folder` | The files |
| | `database` | `Database` | A database |
| | `domain` | `Globe` | A domain |
| | `certificate` | `ShieldCheck` | A certificate |
| People and access | `password` | `KeyRound` | Suggest, reset or change a password |
| | `twoFactor` | `Smartphone` | Reset or manage the second factor |
| | `disable` | `Ban` | Disable an account or a thing |
| | `enable` | `CircleCheck` | Enable it again |
| | `owner` | `UserPen` | Change the owner (`UserCog` is the Account page's icon) |
| | `limit` | `Gauge` | Set limits |
| | `block` | `ShieldBan` | Block an address |
| | `unblock` | `ShieldOff` | Lift a block |
| | `leave` | `LogOut` | Sign out, or end a support visit (the banner's Leave, the switcher's "Back to Administration") |
| Lists | `search` | `Search` | Search |
| | `filter` | `Filter` | Filter |
| | `clear` | `X` | Clear a field or a filter; also close a notice, a finished list or a panel (the upload list's Close, the operation timeline's dismiss, a Dismiss) |
| | `details` | `FileText` | Open the record behind a row (the Activity log's "Show details") |
| | `test` | `Send` | Send a test message (the mail relay's) |
| | `check` | `PlugZap` | Check that a connection works (a backup destination's test). `Send` is for sending a message, so the two never share a button |

## Components

Status: built in step 2, and the terminal in step 5. Step 4 added `AuthFrame`, `BrandingForm` and `BrandingPreview`, and step 6 added `RowActions`, `NativeSelect`, `FieldRow`, `Toolbar`, `Pager`, `Disclosure` and `LogView` (see the table), and `LinkTabs` in the tabs file. Step 2 restyled the 14 existing components, added the new ones, and wrote each component's job and states here: the button, the fields (input, textarea, select trigger) and the label, the select's menu, the surfaces (card, table, tabs, separator, progress), the alert, the dialog, the dropdown menu, the status pill, the badge and the tag, the page parts (page header, panel, task tile, facts, alert row, key and meter), and the empty, loading and error states (see "States").

Restyled from the existing 14 in `apps/web/src/components/ui/`: alert, badge, button, card, dialog, dropdown-menu, input, label, progress, select, separator, table, tabs, textarea.

Added:

| Component | Job | Status |
|---|---|---|
| StatusPill | A dot plus a word, with tone `ok`, `warn`, `down`, `busy` or `idle`. The badge and the customer's site and certificate pills render it. | Built in step 2 |
| Tag | The neutral label of a kind of thing (Primary, Protected, Legacy, Built in): a bordered span with no dot, no ground and no tone. Props: the span's own, and `className?`. It lives in `badge.tsx`. A status is a `Badge`, never a `Tag`. | Built in step 2 |
| PageHeader | Title, subtitle, actions on the right, an optional status pill. Props: `title`, `subtitle?`, `status?`, `actions?`. | Built in step 2 |
| Panel | A section with a header (title, one-line description, buttons and one link on the right) and a body that holds a table, rows or facts. Props: `title`, `description?`, `actions?`, `link?` (`{ href, label }`), `children`, `className?`. | Built in step 2; `actions` in step 6 |
| TaskTile | An icon in the accent, a title, and one line saying what the task does. At most three or four per page. Props: `href`, `icon`, `title`, `description`. | Built in step 2 |
| Facts | A row of key facts (label, value, one line of context) divided by soft rules. Props: `items` (each with `label`, `value`, `context?`). | Built in step 2 |
| AlertRow | A status pill, one sentence, and a single "what to do" link. Props: `tone`, `status`, `children`, `action?` (`{ href, label }`). | Built in step 2 |
| Kbd | A keyboard key. Props: `children`, `className?`. First user: the search trigger, which shows "Ctrl K" in it (see "Search"). | Built in step 2 |
| Meter | A thin bar for a level, such as disk or memory use, coloured by threshold: neutral, then `warn`, then `down`. Props: `value`, `label`, `warnAt?` (80), `downAt?` (90), `showValue?` (true). | Built in step 2 |
| EmptyState | A dashed block that says what is missing and offers the one action that fills it. Props: `title`, `body?`, `icon?`, `action?`. | Built in step 2 |
| LoadingState | A busy ring and a word, so an area waiting for data is never blank. Props: `label`. | Built in step 2 |
| ErrorState | A block that says what failed and what to do, announced as an alert. Props: `title`, `body`, `action?`. The shared `LoadError` renders it. | Built in step 2 |
| Sheet | The drawer: a panel that slides in from the left over an overlay and holds the sidebar below `lg`. A modal Radix dialog; an overlay, so it may carry a shadow. Parts: `Sheet`, `SheetTrigger`, `SheetContent`, `SheetTitle`. See "Drawer". | Built in step 3 |
| AuthFrame | The ground of the pages a person sees before they reach the panel (`main`, centred, `bg-surface-2/30`), with `SignInHeader` (the panel's mark and name) above its children. Props: `children?`. See "Branding". | Built in step 4 |
| BrandingForm | Shared editor for the global brand, administrator customer settings and the delegated owner view. See "Branding". | Built in step 4 |
| BrandingPreview | The sample of the name and the accent in the light theme and in the dark one, in two boxes that each set `data-theme` and `data-accent` (see "Theme"). Props: `name`, `accent`. | Built in step 4 |
| Terminal | The shell session as a terminal: a frame with a title bar, a screen and a footer, drawn in the terminal palette. See "Terminal" and "The terminal palette". | Built in step 5 |
| RowActions | The actions of a table row as one three-dot button that opens a menu. Parts: `RowActions` (`label`, `children`, `align?`), `RowActionsItem` (`icon`, `children`, `onSelect?`, `href?`, `disabled?`, `tone?`) and `RowActionsSeparator`. See "RowActions". | Built in step 6 |
| NativeSelect | The browser's own `<select>` with the look of an input and an arrow drawn by the panel. Props: a `<select>`'s own and `wrapperClassName?`. See "NativeSelect". | Built in step 6 |
| FieldRow | Labelled fields and a button on one line, lined up whatever a field carries. Parts: `FieldRow` (`columns?`), `FieldRowField` (`label`, `htmlFor`, `help?`, `error?`, `helpId?`, `errorId?`) and `FieldRowActions`. See "FieldRow". | Built in step 6 |
| Pager | The steps of a list read page by page, in the foot of its panel: the page on the left, "Previous" and "Next" on the right. Props: `label`, `page`, `previous?`, `next?`. See "Pager". | Built in step 6 |
| Toolbar | A line of controls above a list or a table, wrapping on a narrow screen. Props: `children`, `className?`. See "Toolbar". | Built in step 6 |
| Disclosure | The part of a text that only some people need: a summary with a chevron, and the rest under it. A native `<details>`. Props: `summary`, `children`, `defaultOpen?`, `className?`. See "Disclosure". | Built in step 6 |
| LinkTabs | Tabs that are pages of one thing, each with a URL of its own, looking exactly like `Tabs`. Props: `label`, `items` (each with `href`, `label`, `current`), `className?`. See "Tabs". | Built in step 6 |
| LogView | Log output on the terminal's screen, read-only and with no session: a dark frame with an optional title bar, in the terminal palette. Props: `label`, `lines`, `title?`, `meta?`, `empty?`, `className?`. See "LogView". | Built in step 6 |

### Button

Status: built in step 2. `apps/web/src/components/ui/button.tsx`.

A button starts an action: save, create, delete, cancel. With `asChild` it gives its look to a link, such as the back link above a form.

| Variant | Job | Classes |
|---|---|---|
| `default` | The primary action of a view. There is one at a time. | `bg-accent text-on-accent hover:bg-accent/90` |
| `destructive` | An action that deletes or cannot be undone. | `bg-down text-on-down hover:bg-down/90` |
| `outline` | A secondary action beside the primary one. | `border border-border-strong bg-surface text-foreground hover:bg-hover` |
| `ghost` | A tool in a toolbar or a row, and an icon button. | `text-text-2 hover:bg-hover hover:text-foreground` |
| `link` | An action written as a link. | `text-accent underline-offset-4 hover:underline` |

| Size | Height | Classes |
|---|---|---|
| `default` | 34 px | `h-8.5 px-3.5` |
| `sm` | 30 px | `h-7.5 px-2.5 text-caption` |
| `lg` | 40 px | `h-10 px-5` |
| `icon` | 34 px square | `size-8.5` |

- **Base.** `inline-flex items-center justify-center gap-2 rounded-md text-body font-medium`, with `FOCUS_RING`. A small button swaps `text-body` for `text-caption`. `buttonVariants` merges its result through `cn`, so a link that borrows the look (`buttonVariants({ size: "sm" })`) gets the same classes as the button.
- **States.**
  - Rest: the variant's classes.
  - Hover: the ground turns to `bg-hover` (outline, ghost) or the fill to 90 % (default, destructive), or the link is underlined.
  - Focus: `FOCUS_RING` (see "Shape and space").
  - Disabled: half opacity, no pointer events.
- **No shadow, and no `ring`.** A button has an edge or a fill, never a shadow. The focus look is the outline, not a ring.
- **The outline button's edge is `border-strong`,** not `control-border`. A button is named by its word, so its edge does not carry the 3:1 a field's does (see "Contrast rules").
- **Colours are tokens.** The default button is the accent, and never shows a status. The destructive button is the `down` tone, so it reads the same in both themes.

### Fields

Status: built in step 2. `apps/web/src/components/ui/input.tsx`, `textarea.tsx`, `select.tsx` (the trigger) and `label.tsx`.

An input, a textarea and a select trigger look the same, so a form reads as one set.

- **Look.** `border border-input bg-surface text-foreground`, radius `rounded-md`, no shadow. The input and the select trigger are `h-8.5`, and the textarea is at least 60 px tall. A field sits on `surface`, never transparent, so it reads the same on a page, a card and a dialog.
- **The edge is `control-border`,** which is the `input` name (`border-input`), held to 3:1 against `surface` and `bg` (see "Contrast rules"). A field's edge is the only thing that shows where an empty field is, and nothing inside it can say so.
- **Text.** The input and the textarea are 16 px on a phone (`text-base`), so iOS does not zoom into the field, and `text-body` (14 px) from the `md` breakpoint. The select trigger is `text-body`.
- **States.**
  - Rest: as above, with the placeholder in `text-muted-2`. A select trigger with no value takes the same colour from Radix's `data-placeholder` attribute, because the `placeholder:` variant styles an input's own placeholder and nothing on a button.
  - Focus: `FIELD_FOCUS` (see "Shape and space"): the edge and a 1 px ring turn to the accent.
  - Invalid: `aria-invalid="true"` turns the edge to `down` (`aria-invalid:border-down`). The edge stays `down` while the field has focus, and the ring stays the accent.
  - Disabled: half opacity and a `not-allowed` cursor.
- **A prefixed field** (the site database's name, which starts with the site's prefix) is one wrapper that looks exactly like an `Input`: `flex h-8.5 overflow-hidden rounded-md border border-input bg-surface`, with `FIELD_FOCUS` written as `focus-within:` variants (`focus-within:border-ring focus-within:ring-1 focus-within:ring-ring`) and `has-aria-invalid:border-down`. The prefix is a `span` in `text-caption text-muted font-mono` on `bg-surface-2/50` with a right edge, and the `Input` inside is bare (`h-full rounded-none border-0 shadow-none focus-visible:ring-0 disabled:opacity-100`), so the wrapper draws the one edge and the one focus ring. When the `Input` is disabled the wrapper dims instead (`has-disabled:opacity-50 has-disabled:cursor-not-allowed`), so the prefix dims with it.
- **The label** is `text-label font-medium text-text-2` (12 px, weight 500), in sentence case. The weight is written beside the size, so a caller that sets its own size does not take the weight away (see "Card"). `peer-disabled` dims it when the field before it, marked `peer`, is disabled. The text of an option beside a checkbox or a radio is not a label: it is `text-body`.
- **A fieldset's `legend`** looks like a field label (`text-label font-medium text-text-2`), and is `sr-only` when a visible heading already names the group.
- **The select's trigger** also holds `[&>span]:line-clamp-1`, so a long value is cut to one line, with a 16 px `ChevronDown` in `muted-2` on the right: the colour `NativeSelect` draws its chevron in, so two selects side by side show the same grey.

### NativeSelect

Status: built in step 6. `apps/web/src/components/ui/native-select.tsx`, pinned in `apps/web/test/ui-controls.test.ts`.

The browser's own `<select>` with the look of a field, for a short list in a form where the browser's list is the right control. The select above, which opens the panel's own menu, is for a list that needs the panel's look.

- **Look.** The input's: `h-8.5 w-full rounded-md border border-input bg-surface pl-3 pr-8 text-base text-foreground md:text-body`, `FIELD_FOCUS`, `aria-invalid:border-down`, half opacity and a `not-allowed` cursor when disabled. The browser's arrow is taken away (`appearance-none`) and a 16 px `ChevronDown` in `muted-2` is drawn on the right of a `relative` wrapper, with `pointer-events-none` so a click on it opens the list. The page's `color-scheme` (see "Theme") makes the browser's list follow the theme.
- **Props.** A `<select>`'s own, and the ref goes to it. `className` is for the select; `wrapperClassName` is for the wrapper, where a width goes.
- **A hand-made `<select>` is not allowed outside `components/ui/`.** `apps/web/test/layout-rules.test.ts` keeps an empty allowlist and fails on any match (see "Rows and alignment").

### Card

Status: built in step 2. `apps/web/src/components/ui/card.tsx`.

A card groups a block of content on the page: a form, a set of facts, a short list. It is a surface with a border, and it has no shadow.

| Part | Classes |
|---|---|
| Card | `rounded-lg border bg-surface text-foreground` |
| CardHeader | `flex flex-col space-y-1.5 p-5` |
| CardTitle | `text-section font-semibold text-foreground`; an `h3`, or the child's own element with `asChild` |
| CardDescription | `text-caption text-muted` |
| CardContent | `p-5 pt-0` |
| CardFooter | `flex items-center p-5 pt-0` |

- **Borders, not shadows.** A card is told apart from the page by its `border` and by `bg-surface` on the `bg` ground. It carries no `shadow-*` class.
- **Padding is 20 px (`p-5`)** on the header, the content and the footer. The content and the footer have no top padding (`pt-0`), so they sit under the header at the header's own spacing.
- **Text.** The title is `text-section` (15 px) with `font-semibold` written beside it. `text-section` carries weight 600 already, but `cn` reads it as a size, so a caller that sets another size (`text-base`) removes it, and the weight with it. The explicit `font-semibold` keeps the title bold then. The description is `text-caption` in `muted`. A caller's own `className` wins, so a title can take another text colour or size.
- **`CardTitle` is an `h3` unless it is the page's title.** With `asChild` it gives its classes to its one child (Radix `Slot`), so `<CardTitle asChild><h1>…</h1></CardTitle>` is a first-level heading that looks like any card title. The four sign-in cards do this, because their card is the whole page.
- **States.** A card has none. Something that acts on a click is a button or a link inside it.

### Table

Status: built in step 2. `apps/web/src/components/ui/table.tsx`.

A table lists records, one per row, with the same columns in each. `Table` wraps the `<table>` in a `div` with `overflow-auto`, so a wide table scrolls on a phone.

| Part | Classes |
|---|---|
| Table | `w-full caption-bottom text-table` |
| TableHeader | `bg-surface-2 [&_tr]:border-b [&_tr]:border-border [&_tr]:hover:bg-transparent` |
| TableHead | `h-9 px-3 text-left align-middle text-label font-medium text-muted-2` |
| TableRow | `border-b border-border-soft transition-colors hover:bg-hover data-[target]:bg-accent-soft data-[state=selected]:bg-accent-soft` |
| TableCell | `px-3 py-2.5 align-middle` |
| TableFooter | `border-t bg-surface-2 font-medium [&>tr]:last:border-b-0` |
| TableCaption | `mt-4 text-caption text-muted` |

- **Header.** The head row sits on `surface-2`, with a `border` under it, which is a stronger line than the soft dividers between rows. It does not take the hover fill: `[&_tr]:hover:bg-transparent` keeps it still. Head cells are 36 px tall, in the label size (`text-label`) with `font-medium` written beside it, and `muted-2`. As with the card title, the explicit weight keeps a head at 500 when a caller sets another size and `cn` removes `text-label`.
- **Rows.** The divider between rows is `border-border-soft` (see "Shape and space"). The body's last row has no divider (`[&_tr:last-child]:border-0`).
- **States of a row.**
  - Rest: the soft divider, on the ground the table sits on.
  - Hover: the ground turns to `bg-hover`, with a colour transition.
  - Selected: `data-state="selected"` fills the row with `accent-soft`, the tint of the accent. It marks a choice the person made, so it is the accent's job, and it shows no status.
  - Target: the row that the page is pointed at has `data-target` and takes the same `accent-soft` ground (`data-[target]:bg-accent-soft`), so a person who was taken to a row sees which one it is. The page holds the target, not the address: CSS `:target` would not do, because the browser sets it only on a load or a fragment navigation, and the search sends a pick through the router, which pushes a history entry that does not count as one. So the rows that the search names (`user-<id>` on `/admin/users`, `customer-<id>` on `/admin/sites`) take their props from `targetRow(target, id)` and read the target from `useTargetId()` (`apps/web/src/components/layout/target-row.ts`). The hook is empty on the server and on the first render, then reads the fragment of the address on mount, again at every `hashchange`, and takes the id of the event `hosting-panel:target`, which the search sends after `router.push` with the fragment of the href it picked (empty for an href with none, which puts the light out). So the row is lit on a load with a fragment, after a pick from another page (the table mounts on the new address), and after a pick on the same page, where a pick of B puts A out. A new row that the search can name takes its id and its mark from the same two functions. The ground is there or not, with no animation of its own and so no `motion-safe:` variant. It paints a ground only, so a control inside the row keeps its focus ring (the accent, held to 4.5:1 on `accent-soft` in both themes, see "Contrast rules"), and the text, the muted text and the accent on `accent-soft` are tested in both themes.
- **Cells** are 12 px across (`px-3`) and 10 px down (`py-2.5`), and a cell or a head that holds a checkbox keeps its helper classes: no right padding, and the box nudged 2 px down to meet the text. In a Panel the first and the last cell of a row sit 20 px from the edge (`pl-5`, `pr-5`), so the table lines up with the panel's header, its facts and its alert rows. The Panel's body sets that, as `[&_tr>:first-child]:pl-5 [&_tr>:last-child]:pr-5`; the table's own cell stays `px-3`, so a table outside a panel is unchanged.
- **The actions column.** A row's actions are one `RowActions` (see "RowActions") in a column that is narrow and right-aligned, with a head that is visually hidden: `<TableHead className="w-12 text-right"><span className="sr-only">Actions</span></TableHead>`, the word from the console's texts. A screen reader still has the column's name, and the column takes no room for a word the three dots already say. The body cell has the same width class, `<TableCell className="w-12 text-right">`, so the column is the same width in every table. **The column exists only when some row has a menu.** A table whose rows may or may not have one (the Updates page's containers, which have a menu only while one is behind or running, and its sites, a stopped one having none) draws the head and every row's cell when at least one row has a menu, and draws neither when none does: a column of empty cells and a head nobody can use is a gap the table carries for nothing. The decision is the table's, taken from its rows, so the head and the cells stay in step. No `Button`, no `buttonVariants(` and no `ConfirmAction` goes in a `TableCell`; the layout-rules rule of `apps/web/test/layout-rules.test.ts` (see "Rows and alignment") fails on any match.
- **A row action that confirms and sends.** A `ConfirmAction` in a row is a button in a cell like any other, so it moves into `RowActions`: an item that opens the confirm dialog. `ConfirmAction` is a button, a status line and a dialog around one hook, `useConfirmAction` (`apps/web/src/components/admin/confirm-action.tsx`), and a row takes the hook without the button. The row's own small component calls `useConfirmAction(props)` and puts `start` on a `RowActionsItem` (`onSelect={start}`, `disabled={disabled || busy}`: the page's own disabled state, which the hook does not take, plus the hook's `busy`), `status` in the row's state cell, and `dialog` after the menu, outside it. `start` opens the dialog, or sends at once when the action has none. The dialog's content carries `onCloseAutoFocus={returnFocusToRowActions}` already, so focus goes back to the row's three dots (see "RowActions"); and on a page that uses `ConfirmAction` as a button the handler finds no record and does nothing.
- **`ConfirmRowCells` is that small component, for a table of two trailing cells.** `apps/web/src/components/admin/confirm-row-cells.tsx` (a client component) takes the hook's options, a `state` (the row's pill), `menuLabel` (the three dots' name, built by the page: "Actions for sftp"), `label` (the item's), `icon` (the verb's key in `ACTION_ICON`, a string because a server page cannot hand a component to a client one) and `disabled?`. It returns the state cell, which holds the pill and under it the status line (`flex flex-col items-start`, and an empty line takes no room, so a row at rest is as tall as a row with no action), and the actions cell (`w-12 text-right`), which holds the three dots with the one item, then the dialog. A row that has no action takes the same two cells, with its pill and an empty actions cell. The Updates page's two tables use it, and `apps/web/test/admin-updates.test.ts` pins it.
- **`ConfirmAction` as a button takes a size, an icon and a class.** `size` is `"sm"` (the default: a button in a table or a dense line) or `"default"` (34 px, for a Panel's or a page's header, where it sits with other buttons that are 34 px), `icon` is drawn before the label, and `className` is the wrapper's, merged after `space-y-1`. A header button with a status line under it passes a wrapper class that stops the line from stretching the header (the Updates page's check and update: `space-y-0 self-start max-w-sm`, and the line takes `mt-1` only when it holds text).
- **On a phone a table keeps three kinds of column.** Below `sm` a table keeps its name column, at most one state column and the actions column, so the three dots are in view at 360 px without scrolling sideways. Every other column takes `hidden sm:table-cell` on its head and on every one of its cells, or `hidden md:table-cell` when it is the one a person needs least. The hide is on both, so the head and the cells stay in step; a column that hides on one and not the other shifts the rest. The table's own scroller (`overflow-auto`) stays for content that is still wider, such as a long name or a pill that wraps badly; it is the last resort and not the plan. The users table is the model: Role is `hidden sm:table-cell`, two-step verification `hidden md:table-cell`, and the name, the status and the menu stay (`apps/web/test/admin-administrators.test.ts` pins the classes). A new table copies the same shape: pick the name column, the one state column and the actions column, hide the rest, and pin the classes in its table's test.
- **A record column** names a record by what a person knows it as, and keeps the machine word under it. The line above is the name or the phrase (`text-table`, the table's size), the line under is the code or the id in `text-caption text-muted-foreground font-mono`. With no name there is only the id. A code with no phrase is shown as the code alone, never blank. The Activity log's "Who", "Action" and "Subject" are the model. A JSON or other long value is not a column: it opens from the row's menu in a Dialog, in a `LogView`. A time column is right-aligned with `tabular-nums`, on the head and on the cells.
- **Text.** The table is `text-table`, 13.5 px, and a cell takes it from the table. A head is `text-label`. The caption is `text-caption` in `muted`, under the table (`caption-bottom`).
- **Footer.** A footer row sits on `surface-2` at full strength, with a `border-t`, in weight 500.

### Tabs

Status: built in step 2. `apps/web/src/components/ui/tabs.tsx`.

Tabs switch between views of one thing, such as the tabs of a host page. A person sees one view at a time. These are the panel's only tabs: the accent-underline route tabs of a site (`SiteTabs`) are gone, and a site's pages are rows of the customer's sidebar (see "Customer sidebar"), so a page that is a place to go to is a sidebar row and never a tab. The exception is a page that is several views of one thing and keeps each view in its own address (the Backups and Server pages): it uses `LinkTabs`, below.

| Part | Classes |
|---|---|
| TabsList | `inline-flex h-9 max-w-full items-center justify-start overflow-x-auto rounded-lg bg-background p-1 text-muted` |
| TabsTrigger | `rounded-md border border-transparent px-3 py-0.5 text-body font-medium text-muted transition-colors hover:text-foreground`, `FOCUS_RING`, and `data-[state=active]:bg-surface data-[state=active]:border-control-border data-[state=active]:text-foreground`, on top of `inline-flex items-center justify-center whitespace-nowrap` |
| TabsContent | `mt-3`, and `FOCUS_RING` |

- **A chip in a track.** The list is a track on the page ground (`bg-background`, with `p-1`). The active tab is a chip: `bg-surface` with a `control-border` edge, so it is told from its neighbours at 3:1 in both themes. On the page ground the track itself does not show, and the chip's edge does the work. The trigger is `py-0.5` (2 px above and below) with a 20 px line and a 1 px border above and below: 26 px, which fits inside the 28 px of the 36 px list. The list centres it and does not stretch it. Every trigger already has a 1 px `border-transparent`, so the chip appearing does not move the text.
- **The list takes the room its labels need, and on a phone it scrolls inside itself.** It is as wide as its triggers (`inline-flex`, no `grid` and no width of its own: three equal cells are narrower than an Italian label, and the labels would overlap), left-aligned (`justify-start`: a centred row that is wider than its box is cut at the left edge) and never wider than the page (`max-w-full overflow-x-auto`). So at 360 px no trigger overlaps or is cut, the list scrolls sideways within its own box, and the page never does. A page does not put a `className` of its own on the list.
- **States of a trigger.**
  - Rest: `muted` text, on the track.
  - Hover: the text turns to `foreground`.
  - Active (`data-state="active"`): `surface` ground, `control-border` edge, `foreground` text.
  - Focus: `FOCUS_RING`, for the keyboard only (see "Shape and space").
  - Disabled: half opacity, no pointer events.
- **The panel** is 12 px under the list and takes `FOCUS_RING` too, because Radix makes it focusable.
- **Pinned classes.** `apps/web/test/theme-tokens.test.ts` reads `bg-background p-1` on the list and `data-[state=active]:bg-surface ` (with the space after it) on the trigger, so the trigger keeps another class after that one.
- **The two class strings are exported.** `tabsListClass` and `tabsTriggerClass` are the list's and the trigger's classes, written once in `tabs.tsx`: `TabsList`, `TabsTrigger` and `LinkTabs` all draw from them, so there is one look to keep.

**LinkTabs.** Tabs that are pages of one thing, each with a URL of its own: picking one loads the page again, and the address says which view it is (`/admin/backups?tab=policy`, `/admin/hosts?tab=clusters`). It looks exactly like `Tabs`, because it takes the same two class strings, and it is the same track with the same chip.

| Part | What it is |
|---|---|
| Strip | A `nav` named by `label` ("Backup sections"), with `tabsListClass`. It is a navigation landmark, not a `tablist`. |
| Tab | A `next/link` with `tabsTriggerClass`, with the chip read from `aria-current` instead of Radix's state (`aria-[current=page]:bg-surface aria-[current=page]:border-control-border aria-[current=page]:text-foreground`). The tab the person is on has `aria-current="page"`, and only that one. |

- **A link, so a link's focus.** Each tab keeps `FOCUS_RING` and never `outline-none`, because a link is clicked and tabbed to.
- **When to use which.** `Tabs` for views that live in one page and one address, with state kept in the page. `LinkTabs` when the server reads a different thing for each view, so a view not shown is not read at all. A place in the panel stays a sidebar row (see "Sidebar navigation"), never either.
- **No chip of a page's own.** A page that has tabs draws none by hand: `apps/web/test/theme-tokens.test.ts` fails when the Backups page writes the track or the chip itself.

### Disclosure

Status: built in step 6. `apps/web/src/components/ui/disclosure.tsx`, pinned by `apps/web/test/ui-disclosure.test.ts`.

The part of a text that only some people need. It shows a summary with a chevron, and the rest of the text under it once the person opens it. It is a native `<details>`, so the browser gives it its own keyboard and screen-reader behaviour (Enter and Space open it, the state is announced) and it works before the page's script has run.

| Part | Classes |
|---|---|
| `details` | `group`, and the caller's `className` |
| `summary` | `inline-flex cursor-pointer list-none items-center gap-1.5 rounded-sm text-body font-medium text-foreground`, `FOCUS_RING`, and the browser's own marker hidden (`[&::-webkit-details-marker]:hidden`) |
| Chevron | `ChevronRight`, 16 px (`size-4`), `aria-hidden`, turning a quarter (`group-open:rotate-90`) and not animating for a person who asked for less motion (`motion-reduce:transition-none`) |
| Body | `mt-3`, under the summary |

- **Closed by default.** `defaultOpen` opens it when the page is first drawn; nothing else in the part keeps state.
- **For the second sentence, never the first.** What the person must read stays outside it. The Backups page's key notice shows the file to copy in one sentence and puts what the key protects behind a `Disclosure` (see "The Email, Backups and Notifications pages").
- **The summary is a few words** or a node, in `text-body` with `font-medium` written beside it (see "Page parts"). It is a control, so it keeps the focus ring.

### Separator

Status: built in step 2. `apps/web/src/components/ui/separator.tsx`.

A separator is a rule between two blocks of content: a 1 px line in `bg-border`, full width when horizontal and full height when vertical (`orientation="vertical"`). It is decorative by default (`decorative`), so a screen reader skips it. The soft divider between table rows is `border-border-soft`, and the menu's own separator is `bg-border-soft` (see "The menu recipe"): a separator that stands alone is the stronger `border`.

### Progress

Status: built in step 2. `apps/web/src/components/ui/progress.tsx`.

A progress bar shows work under way, such as an upload or a task that finishes by itself. It is a `busy` thing, which is the tone for "the panel is working on it: wait", so it is not the accent.

| Part | Classes |
|---|---|
| Track | `relative h-1.5 w-full overflow-hidden rounded-full bg-idle-bg` |
| Indicator | `h-full w-full flex-1 bg-busy transition-all` |

- **The track is `idle-bg` and the bar is `busy`,** held to 3:1 (see "Contrast rules"). The bar is as wide as the value, from the left.
- **A level is not progress.** Disk use, memory and other levels use the Meter (see "Page parts"). A bar that shows how full something is changes its colour by threshold, and a progress bar does not. The host page's CPU, memory and storage levels and the Health page's disk rows were progress bars and are meters now.

### Alert

Status: built in step 2. `apps/web/src/components/ui/alert.tsx`.

An alert is a box that tells someone something about the page they are on: a failure, a warning, a note. It is not a toast, and it has no states of its own. It sets `role="alert"`, and a caller that only informs passes `role="status"`. Every alert says what to do next (see "Principles"). That is the caller's job: the alert shows the children it is given and does not check that they hold a link or a button.

| Variant | Job | Classes |
|---|---|---|
| `default` | A neutral note. | `border-border bg-surface text-foreground` |
| `ok` | Something worked, or is working. | `border-ok/30 bg-ok-bg text-ok` |
| `warn` | Something needs attention. | `border-warn/30 bg-warn-bg text-warn` |
| `down` | Something failed or is broken. | `border-down/30 bg-down-bg text-down` |
| `idle` | A note about something not in use. | `border-idle/30 bg-idle-bg text-idle` |

- **Base.** `relative w-full rounded-lg border px-4 py-3 text-body`. The tone's ground sits on `bg` or on `surface`, and each tone's text on its own ground over both is held to 4.5:1 (see "Contrast rules"). The edge is the tone at 30 %: a decoration, so it is not held to 3:1.
- **The tone names are the ones to use.** `destructive`, `warning` and `info` are legacy aliases of `down`, `warn` and `idle`, kept for the callers that still pass them. `alert.tsx` writes each tone's classes once and points both names at them, so an alias renders the very same classes as its tone. New code passes the tone name.
- **The icon** is a child `svg`. It is placed at the left (`[&>svg]:absolute [&>svg]:left-4 [&>svg]:top-4`), the text is padded 28 px past it (`[&>svg~*]:pl-7`), and the icon takes the colour of the text (`[&>svg]:text-current`), so it follows the tone. A tone is never shown by the colour or the icon alone: the alert's words say it.
- **Text.** The description is `text-body`. The title is `mb-1 font-medium`. It has no size class of its own: it takes `text-body`, with its line height, from the alert, so it has no `leading-none` and no `tracking-tight`, and a caller that sets a size on it changes only the size. `ui-overlays.test.ts` checks it.
- **No accent.** The accent never shows a status, so no alert variant uses it.

### StatusPill

Status: built in step 2. `apps/web/src/components/ui/status-pill.tsx`.

A status pill says what state something is in: a site is online, a certificate is about to end, a task is under way. It is a dot and a word, and the word comes from the caller, because a ui component has no words of its own. Its tone is one of the five: `ok`, `warn`, `down`, `idle` and `busy` (see "Colour tokens"). `TONES` lists them and `Tone` is their type. The accent never shows a status, so no tone uses it.

| Tone | Meaning | Ground and text | Dot |
|---|---|---|---|
| `ok` | Working, online | `bg-ok-bg text-ok` | `size-1.5 rounded-full bg-ok` |
| `warn` | Needs attention, or could not be read (`unknown`) | `bg-warn-bg text-warn` | `size-1.5 rounded-full bg-warn` |
| `down` | Down, failed | `bg-down-bg text-down` | `size-1.5 rounded-full bg-down` |
| `idle` | Not in use, stopped | `bg-idle-bg text-idle` | `size-1.5 rounded-full bg-idle` |
| `busy` | The panel is working on it: wait | `bg-busy-bg text-busy` | `size-2 rounded-full border-[1.5px] border-busy` |

- **Base.** `inline-flex items-center gap-1.5 whitespace-nowrap rounded-full px-2 py-0.5 text-label font-medium`, then the tone's ground and text, then the caller's `className`. The span carries `data-tone` with the tone's name, written after the caller's props so that a caller cannot change the tone the pill reports. The word is `text-label` (12 px) with `font-medium` written beside it, for the reason given under "Card": a caller that sets a size such as `text-xs` removes the scale class, and `font-medium` keeps the weight.
- **The dot is decoration.** It is an `aria-hidden` span, first in the pill, and the word follows it. The tone is never told by the colour alone: the word says it.
- **An icon may sit between the dot and the word.** A status may carry an icon (the warning triangle of a partial backup is one) after the dot and before the word. The icon is decoration too, and `aria-hidden`: the word still carries the meaning, and a status is never an icon alone.
- **Busy is a ring.** A settled state has a filled dot. `busy` has a ring (a border and no fill), a little larger, so a thing in progress looks unlike a thing that is done even to someone who cannot tell the colours apart.
- **Contrast.** Each tone's text on its own ground is held to 4.5:1 in both themes (see "Contrast rules"). The dot is not text and a word sits beside it, so it is not held to 3:1.
- **The classes are written out in full,** as two `Record<Tone, string>` in the file, so Tailwind finds each one in the source.
- **The customer's pills are adapters.** `customer/status-pill.tsx` turns a site's status into a tone: `ready` is `ok`, `deploying` is `busy`, `degraded` is `down`, `stopped` is `idle` and `maintenance` is `warn`. A `ready` site whose running setup has drifted from what was asked for is `warn`, with its own word, "Da verificare" ("Needs checking" in English). "Problem" belongs to `degraded`, which is `down`: two tones never share a word. `customer/certificate-pill.tsx` keeps `domainView`'s own tones and maps them: `ok` to `ok`, `warn` to `warn`, `error` to `down` and `muted` to `busy`, because a name being set up, secured or given a new certificate is the panel at work, as the domains panel shows it. A certificate with an end date shows it as a `LocalTime`.

### Badge and Tag

Status: built in step 2. `apps/web/src/components/ui/badge.tsx`.

The file has two parts, one for each of the two things a short mark next to a name or a number can be. A status is a `Badge`. A kind of thing is a `Tag`. The two do not share a component, so a status can never fall back to a tag.

**Badge** is a status. Its `variant` is required, and it takes only these names:

| Variant | Renders |
|---|---|
| `ok`, `warn`, `down`, `idle`, `busy` | The status pill of that tone. |
| `success`, `warning`, `destructive` | The status pill of `ok`, `warn` and `down`. The names the callers use today. |

- **A status is a pill.** `BADGE_TONE` in the file maps each variant to its tone, and `Badge` returns a `StatusPill` for it, so a badge with `success` and a pill with `ok` are the same markup. `BadgeVariant` lists the eight names and nothing else: `secondary`, `outline` and `default` are gone, and the type checker refuses them, so a status that does not name a tone does not compile.
- **`success`, `warning` and `destructive` are legacy aliases** of `ok`, `warn` and `down` (`badge.tsx` maps each name to its tone), kept for the callers that still pass them. New code uses the tone names. `badgeVariants` is gone: nothing outside the file used it.
- **The status maps name tones.** The application status, component health, backup status and link state maps, `DOMAIN_TONE` (in `lib/domain-view.ts`, read by both the domains panel and the certificate pill) and the two status functions of the operation timeline (`operationTone`, `stepTone`) return a tone, not a variant name. So do the other maps and status marks of the pages. `ui-status.test.ts` holds the maps it imports to the five tones. The type of `variant` holds the rest, since it accepts only a tone or a legacy alias. They are: the Health page's states, the backup copy and backup settings statuses, the certificate expiry tiers, the status of a server, of an allocation and of its daemon, the on and off badges (users, the mail relay, notifications), the states of a site template and of an application template, the component image state of the updates page, the firewall state, the address, certificate and task run statuses of an application. What the panel is working on (queued, deploying, starting, stopping, updating, deleting, a backup or a step that is running, setting up, securing) is `busy`, so work in progress shows the busy ring wherever it appears, and what is at rest (a draft, stopped, deleted, cancelled, skipped, not in use, off) is `idle`. In the operation timeline only the step that is running is `busy`: a step not reached yet (`pending`) is `idle`, though a queued operation is `busy`. A warning stays `warn` (so does a state the panel cannot tell: unknown) and a failure `down`. A copy of a backup that is no longer there is `down`, since it cannot be restored from. A certificate that is valid with a renewal ahead (the `notice` tier) is `ok`: the sentence says how long is left.
- **A step icon wears its tone.** The icons of the operation timeline keep their shapes (done, failed, running, unknown, waiting) and take the text colour of the step's tone, `text-ok`, `text-down`, `text-busy`, `text-warn` or `text-idle`, so the icon and the pill beside it agree. The icon is decoration (`aria-hidden`): the pill says the status in words.
- **A caller's `className` merges last,** so a badge can take a margin. It never takes a text size, a weight or a colour: a status reads the same size and tone everywhere. A badge is a `span`, so it sits inside a line of text.
- **No shadow, no focus ring.** A badge is not a control.

**Tag** is the neutral label of a kind of thing: Primary, Protected, Legacy, Built in, "must change password", "token set", the runtime backend, a category, an action. It is `inline-flex items-center whitespace-nowrap rounded-md border border-border px-1.5 py-0.5 text-label font-medium text-muted-2`, then the caller's `className`. It has no variant, no dot, no ground and no tone.

- **A tag is not a status.** It says what kind of thing something is, not what state it is in, and it never carries a state. If the mark can change as the thing is working, failing or at rest, it is a `Badge` with a tone.
- **A tag is no longer a filled accent chip** (the old `default` badge): the accent never shows a status, and a tag is not an action.
- **It takes the same text size as the pill.** A caller that needs a margin passes it in `className`; the tag keeps its border and its text colour.
- **The mark of a kind is a `Tag`.** The hosting mode of a server (Dedicated, Shared) is a `Tag` on both of the hosts pages, with no colour of its own. The Default mark of a template's version is a `Tag` on both template detail pages: it says which kind of row the version is, not what state it is in, so it never takes a tone. A built-in template's "Built in" mark is a `Tag` beside its state pill.

### Catalog and drawer

Status: built for `FEAT-65`. `apps/web/src/components/ui/catalog.tsx`, `apps/web/src/components/ui/drawer.tsx`, and `apps/web/src/components/ui/switch.tsx`.

Configuration and operations pages that hold several independent settings groups use the **Catalog + Drawer** layout instead of stacking multiple full-width form boxes on the page:

- **Top summary strip (`SummaryCard`).** Optional 3- or 4-column grid of compact status cards (`rounded-lg border border-border bg-surface p-4`) with a muted `text-caption` label, a concise status pill or `tabular-nums` value, and at most one quick action.
- **Catalog (`CatalogSection`, `CatalogList`, `CatalogRow`).** One bordered surface (`rounded-lg border border-border bg-surface`) per logical group, headed by an `h2` (`text-section font-semibold`). Each item is a `CatalogRow` (`divide-y divide-border-soft`): a 40 px icon tile (`bg-accent-soft text-accent` when active/highlighted, `bg-surface-2 text-muted` otherwise), an `h3` title with status pills and neutral `Tag`s, a one-line summary, and compact action buttons on the right.
- **Right configuration drawer (`Drawer`).** Built on Radix `Dialog`, fixed to the right edge (`fixed inset-y-0 right-0 z-50 h-dvh w-full max-w-xl border-l border-border bg-surface shadow-lg`) over `bg-overlay`. Traps focus, closes on Escape and backdrop click, respects `motion-safe:`, and uses `m.common.close` on its close button. Detailed forms, credentials, multi-field rules, and secondary tables open inside the drawer so the main page stays scannable.
- **Switch controls (`ToggleSwitch`, `ChipToggle`).** `ToggleSwitch` renders a `role="switch"` pill using `bg-accent` / `bg-surface-2` and `border-control-border` tokens (never bare browser checkboxes for on/off states). `ChipToggle` renders `aria-pressed` multi-select chips for option sets such as notification alert groups.
**Cloud backups.** The administrator sees Cloud as a destination type. In the neutral customer copy selector, number remote copies together across all providers. Never show account addresses, credentials or provider paths in a shared selector.

**Panel updates.** Reserve the green “Up to date” pill for a successful version comparison. Before the first check show only the installed tag and a neutral sentence. Show a warning pill when a release is newer or the check is inconclusive. The check button shows progress while disabled. Announce the result with its timestamp, including seconds, so repeated checks are visible.

- **Pages using Catalog + Drawer:** Admin Email (`/admin/mail`), Admin and Customer Notifications (`/admin/notifications`, `/account/notifications`), Admin Backups (`/admin/backups`), Customer Site and Application Backups (`/sites/[siteId]/backups`, `/apps/[stackId]/data`), Account (`/account`), Admin Branding (`/admin/branding`), Admin Firewall (`/admin/firewall`), Admin Certificates (`/admin/certificates`), Admin Registry Logins (`/admin/registry-logins`), Admin Applications (`/admin/sites`), and Admin Updates (`/admin/updates`).

### Dialog

Status: built in step 2. `apps/web/src/components/ui/dialog.tsx`.

A dialog asks for a decision or a small amount of input and keeps the rest of the page out of reach until it is answered: confirm a deletion, fill a short form. It is one of the kinds of thing that keep a shadow, with the menus and the drawer (see "Shape and space").

| Part | Classes |
|---|---|
| Overlay | `fixed inset-0 z-50 bg-overlay`, with the fade in and out in 200 ms (only when motion is welcome, see "Motion" below) |
| Content | `rounded-lg border bg-surface shadow-lg`, with `p-6 gap-4`, at most `max-w-lg`, and centred; it fades in and out and zooms from 95 % (only when motion is welcome), and slides from the centring offsets unless it asks for `motion="zoom"` |
| Close button | `absolute right-4 top-4 rounded-md text-muted transition-colors hover:text-foreground`, and `FOCUS_RING` |
| Title | `text-section font-semibold` |
| Description | `text-body text-muted` |

- **The overlay is the `overlay` token** (`bg-overlay`), which is a dimmed page ground in each theme (see "Colour tokens"). It is never `bg-black`, which would not follow the theme.
- **The content is a surface with a border and a shadow.** The radius is `rounded-lg` at every width, so a dialog is a panel on a phone too. It sits on `bg-surface`, so the fields inside it read as they do on a card.
- **The close button** is an icon that turns from `muted` to `foreground` on hover, and takes `FOCUS_RING` for the keyboard (see "Shape and space"). It never carries `outline-none`. Its name for a screen reader comes from the console's texts (`common.close`), because a ui component has no words of its own.
- **The title** is `text-section` with `font-semibold` beside it, for the reason given under "Card": a caller that sets another size removes the scale class and its weight with it. The scale gives the title its line height, so it has no `leading-none`.
- **The header and the footer** keep their layout: the header stacks and centres its text on a phone, and the footer puts its buttons in a row from the `sm` breakpoint.
- **Motion.** Every `animate-in`, `animate-out`, `fade-*`, `zoom-*` and `slide-*` class of the overlay and the content carries the `motion-safe:` variant, as the drawer's do, so a person who asked for less motion (`prefers-reduced-motion: reduce`) sees the dialog appear and disappear with none. The overlay and the content both take 200 ms (`motion-safe:duration-200` on the overlay, `duration-200` on the content), as the drawer's panel and overlay do (see "Drawer"), so the page dims and the dialog settles together; without the class tw-animate would fade the overlay in its default 150 ms.
  - **`motion` on `DialogContent`.** `"slide"`, the default, fades, zooms from 95 % and slides from the centring offsets (from half its width to the left and 48 % of its height above where it settles): right for a dialog that is centred, which is the one place it settles. `"zoom"` leaves the slide out and grows in place with the fade and the zoom. A dialog that is not centred asks for it: the search sits 12vh from the top, so the slide would take it diagonally from a spot that is not its own (see "Search"). The prop is a class choice and is not passed on to the element. `tailwind-merge` cannot take a tw-animate class away through a caller's `className`, which is why it is a prop. `apps/web/test/ui-dialog-motion.test.ts` pins both.

### The menu recipe

Status: built for the select and the dropdown menu in step 2.

A menu floats above the page, so it is the one place besides a dialog that carries a shadow.

| Part | Classes |
|---|---|
| Content | `rounded-lg border bg-surface text-foreground shadow-md` |
| Item | `rounded-md text-body focus:bg-hover focus:text-foreground`, and `outline-none`: Radix moves focus onto an item, and `focus:bg-hover` is its focus look |
| Label | `text-label font-medium text-muted-2` |
| Separator | `bg-border-soft` |

- **Who uses it.** The select and the dropdown menu, and so the sidebar footer's account and language menus, which are dropdown menus (see "Sidebar footer").

### Dropdown menu

Status: built in step 2. `apps/web/src/components/ui/dropdown-menu.tsx`.

A dropdown menu lists the actions of one thing, such as the row actions of a table or the user menu. It opens from a trigger and closes when one is chosen. It takes the menu recipe above, so it looks the same as the select's menu. The row actions of a table are always `RowActions` (see below), which is the dropdown menu's row form.

| Part | Classes |
|---|---|
| Content and sub-content | `z-50 min-w-[8rem] overflow-hidden rounded-lg border bg-surface p-1 text-foreground shadow-md` |
| Item, checkbox item, radio item, sub-trigger | `rounded-md px-2 py-1.5 text-body outline-none focus:bg-hover` (an item, checkbox item and radio item add `focus:text-foreground`) |
| Label | `px-2 py-1.5 text-label font-medium text-muted-2` |
| Separator | `-mx-1 my-1 h-px bg-border-soft` |
| Shortcut | `ml-auto text-caption tracking-widest text-muted-2` |

- **States of an item.** Rest: `foreground` text on the menu. Focus, which is the keyboard's place and the pointer's hover (Radix moves focus to the item under the pointer): `bg-hover`. Disabled: half opacity, no pointer events. A sub-trigger also takes `bg-hover` while its sub-menu is open.
- **Items keep `outline-none`,** like the select's: the `bg-hover` ground is the focus look, so no `FOCUS_RING` is added.
- **Radius.** The content is `rounded-lg`, like the select's content and every panel. The items are `rounded-md`, so they sit inside it with their own softer corner, and nothing in the file is `rounded-sm`.
- **Text.** The label is `text-label` with `font-medium` beside it, for the reason given under "Card". The shortcut is `text-caption` in `muted-2` and has no opacity on top, because an opacity would thin it below 4.5:1.
- **The shadow** is `shadow-md` on the content and on the sub-content, and nowhere else in the file.

### RowActions

Status: built in step 6. `apps/web/src/components/ui/row-actions.tsx` (a client component), pinned by `apps/web/test/ui-row-actions.test.ts`.

The actions of a table row, as one three-dot button that opens a menu. It is the dropdown menu's row form and takes its look unchanged.

| Part | Job |
|---|---|
| `RowActions` | The trigger and the menu. Props: `label`, the accessible name the caller builds ("Actions for shop.example.com"); `children`; `align?`, `"end"` by default or `"start"`: the side of the trigger the menu lines up with and the side of its cell the trigger sits on. |
| `RowActionsItem` | One action. Props: `icon` (a lucide component, from `ACTION_ICON`), `children` (the label), `onSelect?`, `href?` (the item is a link, through `asChild`), `disabled?`, `tone?` (`"default"` or `"destructive"`). |
| `RowActionsSeparator` | The rule before the destructive items. |

- **The trigger** is a ghost icon button with `MoreHorizontal` (16 px), 28 px square (`size-7`) with `-my-1`. Its margin box is 20 px, which is the line of a table's text (`text-table` has a 20 px line), and it sits in a block of its own (`flex items-center`), because in a line of text the strut and the baseline would add height. So a row with the menu is exactly as tall as a row without one: a 20 px line and `py-2.5` in the cell. Its own hover and its open state are `bg-border`, not the ghost button's `bg-hover`: a hovered row is `bg-hover` too, and a trigger of the same ground would show no hover inside the row it is in. `bg-border` is an existing token, so the step is one rung darker and no token is added. While its menu is open it keeps that ground, so a person sees which row the menu belongs to.
- **Items.** An icon (16 px, `muted-2`) before the label. A destructive item is `text-down` with `focus:bg-down-bg focus:text-down`, and its icon takes the text colour. A disabled item cannot be chosen, and a disabled link is not a link.
- **Order rule: destructive items come last, after a separator.** Outside production, `RowActions` throws when a destructive item is followed by another item, or follows an item with no `RowActionsSeparator` between them. Fragments and conditions that leave nothing are read through. A menu with destructive items only needs no separator.
- **A dialog from an item.** An item that asks for confirmation sets the caller's state in `onSelect`, and the `Dialog` lives outside the menu, controlled by that state. The menu closes on the choice, and the dialog has no trigger of its own, so Radix would send focus to the page's `body` when it closes. The dialog's `DialogContent` takes `onCloseAutoFocus={returnFocusToRowActions}` (exported from the same file): it stops that and focuses the three dots of the row whose item was chosen. `RowActions` gives its items its trigger through a context, and `RowActionsItem` records it just before it calls the caller's `onSelect` (a link and an item with no handler record nothing), and it clears the record again two frames later when no dialog is open (see below). The handler acts only when a record is set and its row is still there (an action that removed the row leaves none to focus, and the record is cleared); with no record it does nothing and does not stop the event, so Radix's own return runs. When it acts and no other dialog is open, it focuses the three dots and clears the record. A menu that was opened and dismissed without a choice therefore leaves nothing behind. The menu is modal, and no other setting is needed. So focus is in the dialog when it opens, goes back to that row's three dots when it closes, and the page stays clickable. A second dialog that follows the first (a confirmation, then a temporary password) takes the same handler, and the chain returns on the last close: when a dialog closes while another is still open (`[role="dialog"][data-state="open"]` or `[role="alertdialog"][data-state="open"]` finds it; the one that is closing is already `data-state="closed"`, and a dialog that holds the row's three dots is not counted), the handler stops Radix's return, keeps the record and does not focus anything, since the open dialog's trap holds focus. The close of the last dialog finds none open, so it focuses the row's three dots and clears the record.
- **When the handler is safe on a dialog that other triggers also open.** It is safe on a dialog that a header button (an "Add") and a row item (an "Edit") both open: a close that follows a row's choice returns to that row's dots, and a close that follows the header button finds no record and leaves the return to Radix, which sends focus to the `DialogTrigger`. An item that acts at once with no dialog (an "Enable" that sends its request) records its row as well, but it does not leave the record: two animation frames after `onSelect` (a `requestAnimationFrame` inside another, the second for Radix to mount a dialog) `RowActionsItem` clears the record if no other dialog is open (`[role="dialog"][data-state="open"]` or `[role="alertdialog"][data-state="open"]` finds none), and only if the record is still that row's trigger, so a row chosen in the meantime keeps its own. A dialog that the item opened keeps the record until the handler uses and clears it. So the handler is safe on a dialog that other triggers also open, whether or not the page's rows have an item that acts at once, and no page needs to keep Radix's own return for that reason. One limit comes from the check running two frames after the choice: an item that opens its dialog only after an `await` in `onSelect` loses the record, because the check finds no dialog, so open the dialog first and show the wait inside it. A `RowActions` inside a dialog has no such limit: both the check and the handler skip an open dialog that contains the row's three dots (`dialog.contains(trigger)`), since that dialog is open all the time and is not one an item opened, so an item that acts at once clears its record there too, and a second dialog that an item opens returns to the dots when it closes.
- **A row's own page stays a link in its row.** `RowActionsItem` with `href` is for another page; a name that leads to the row's own page is a link in its cell.

### Terminal

`apps/web/src/components/admin/terminal-console.tsx` holds `TerminalConsole`, which both terminal pages mount (the site's and an application component's), `TerminalOutput`, the screen, and `runClass`, which gives a run its class. `apps/web/test/terminal-console-look.test.ts` pins the look; `apps/web/test/admin-terminal.test.ts` and `apps/web/test/m5c-web-qa.test.ts` pin what it does. The colours are the terminal palette (see "The terminal palette") and nothing else: the frame does not follow the theme or the accent.

- **Page.** A `PageHeader` (see "PageHeader"): the title, the introduction as its subtitle (the first sentence of it; the sentence on the activity log is in the frame's limits line) and, only on an application component's terminal, the way back: "Back to {name}", an outline button with `ACTION_ICON.back`, since the application's page is one the breadcrumb does not name (see "Detail page"). The site's terminal has no back button: its way back is the breadcrumb. The tab is "Terminal" then the panel's name (`pageTitle`), the same for both pages. The page never repeats its introduction inside the frame. When the site list cannot be read, the page is a `PageLoadError` titled "Terminal".
- **Frame.** One `section`, named "Terminal of {place}", with everything inside it: the title bar, the screen, the code form and the footer. `scheme-dark rounded-lg border border-term-border bg-term-ground font-mono text-[13.5px] leading-[1.55] text-term-text`, so its radius is the panels' 8 px, its type is monospace (which the terminal is allowed, see "Principles") at 13.5 px with a line height of 1.55, and its scrollbars are dark in both themes (`scheme-dark` sets `color-scheme`, which the page's theme would otherwise decide).
- **Title bar.** `bg-term-chrome` over a `border-term-border` edge, and it wraps. From the left: the state, a 8 px dot and a word, which is a `role="status"`; who and where, `{user} in {place}` when a page gives the user and the place alone when it does not (neither terminal page does today: the shell's user is the site type's to say, and the prompt on the screen names it); then, pushed to the right, the time the session ends and three buttons. The state is green when connected, yellow when reconnecting, and dim for "Not connected" and for "Ended": the word says which, and the dot never carries the state by itself. The end time and the buttons exist only while the session is open: Ctrl-C and Ctrl-D in the terminal's text colour, Close session in red (`term-1`). They are 26 px tall with a 5 px radius and a `term-border` edge, and they are plain `button` elements, not the shared `Button`: its colours follow the theme, and these must not.
- **Screen.** `bg-term-ground`, 24 em tall (36 em from `lg`) and never taller than 70 % of the viewport, scrolling on its own and staying at the end unless the visitor scrolled up. The finished lines are a polite `log`; the line in progress and what is being typed are outside it, so a screen reader is not told every keystroke. The first line says when the session began and when it ends by itself, in the dim colour. A line is a row of at most 64 runs (past that, more characters join the last run in its style, so a program that changes colour at every character cannot make a span for each), drawn by a memoised `TerminalLine` keyed by its running number, so a read draws only the lines it adds. A run is a `span` whose class comes from a fixed list of 16 `text-term-<n>` literals, `text-term-dim` for dim and `font-bold` for bold. A class is never built from what the shell printed, because Tailwind finds a class only where it is written in full, and because nothing the shell prints may choose one.
- **Mirror and cursor.** What is typed and not yet sent is drawn after the prompt as text, with the cursor over the character at the caret: a solid block in the terminal's text colour with the ground colour on it, or a space at the end of the line. It blinks while the input has focus, on for half of 1.1 s and off for the other half, in one step with no fade. Without focus it is a one-pixel outline of the same colour and does not blink. The mirror is `aria-hidden`: the real input is what a screen reader and a phone's keyboard meet. That input is visually hidden but not removed, is 16 px so a phone does not zoom in when it takes focus, follows the caret through `onChange` and `onSelect`, and gets focus on a click on the screen unless the click ended a selection, which is for copying. Enter sends the line, so there is no Send button; the form around the input is what an Android keyboard's Go key submits.
- **Footer.** A bar like the title bar: `bg-term-chrome` under a `border-term-border` edge, in the dim colour at 12 px. It holds the hints (Enter, Ctrl-C and Ctrl-D, one line at a time), and the same place shows a refusal or a failure in their stead, red and as an `alert`: a code that was wrong, a line that was not sent, and the sentence that says why the session ended. The input names the hints in `aria-describedby` only while they are there. Before a session, the code field, its hint and its button sit in the frame under the screen, in the same palette, and the frame's limits line, which also says what the activity log records and keeps to `max-w-[80ch]`, sits above them.
- **Focus.** The frame has a 2 px `term-4` outline, drawn inside its edge (`-outline-offset-2`, so it lies on the title bar, the footer and the ground and never on the page, where in the light theme `term-4` is 1.93:1), whenever focus is anywhere inside it (`focus-within`); the three buttons, the code field and its button each have their own 2 px `term-4` outline under `focus-visible`. The screen takes the keyboard (`tabindex="0"`) so it can be scrolled, and has no outline of its own: the frame's is the one the visitor sees. The screen is `relative`, so a browser paints it after that outline, and it stands `mx-px`, 1 px in from each side of the frame, so its ground does not cover the ring's inner pixel there: the frame's own ground, the same colour, shows in the gap and the ring stays 2 px wide.
- **Reduced motion.** The blink is `animate-term-blink` with `motion-reduce:animate-none`, so under `prefers-reduced-motion` the cursor is a steady block. The keyframes are `term-blink` in `globals.css`, which turns the opacity off at half time and fades nothing. Nothing else in the frame moves or transitions.
- **Colours kept.** The reset, bold, dim, and the 8 normal and 8 bright foreground colours. A background colour, a 256-colour or true-colour code is dropped and the text it applies to stays, in the colour it had. Dim takes the dim colour over whatever colour the text has; bold is a weight and never changes a colour.
- **At 360 px.** The title bar wraps: the state and the place come first, and the end time and the buttons drop to the next line, the buttons wrapping among themselves. The place breaks anywhere (`break-all`) so a long address never widens the frame. The screen's lines wrap (`whitespace-pre-wrap break-all`) and its width is the page's, so there is no horizontal scroll; the code form is at most `max-w-sm`.

### LogView

Status: built in step 6. `apps/web/src/components/ui/log-view.tsx`, pinned by `apps/web/test/ui-log-view.test.ts`. First user: `SiteLogs`, which shows a site's logs, an application's and the journal of the panel's updater (the Updates page).

Log output on the terminal's screen: read-only, with no session and no input. Every page that shows a log uses it, so the logs of an application, a site and the panel look the same, and look like the terminal (see "Terminal" and "The terminal palette"). A server component.

| Part | Classes |
|---|---|
| Frame, a `div` | `scheme-dark overflow-hidden rounded-lg border border-term-border bg-term-ground font-mono text-[13px] leading-[1.55] text-term-text`, with the focus ring below |
| Title bar, only when `title` or `meta` has content | `flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-term-border bg-term-chrome px-3 py-2 text-[12.5px]`: the title at the left, the meta pushed to the right in `text-term-dim` |
| Screen, `role="region"` named by `label` | `relative mx-px max-h-[min(24em,70vh)] overflow-auto bg-term-ground p-3 whitespace-pre-wrap break-all lg:max-h-[min(36em,70vh)]`, with `tabindex="0"` |
| Line, a `div` | one for each entry of `lines`, in the order given; an empty line is a space, so it keeps its height |
| Empty, a `p` | `text-term-dim`, only when there is no line |

- **Props.** `label` is the screen's accessible name (what the lines are: "Visits", "Errors"), and it is a string. `lines` is a list of entries: a string is plain text and a node lets a caller dim a time stamp (`<time className="text-term-dim">`). `title` and `meta` are the bar's two sides, `empty` is the sentence for no line, `className` merges last.
- **The text is never parsed.** A line is drawn as text, so markup in it is escaped and a colour code stays as written; a class is never built from what a line says. The colours are the terminal palette and nothing else, so the frame is dark in both themes and does not follow the accent.
- **Scrolling and the keyboard.** The screen is 24 em tall (36 em from `lg`), never over 70 % of the viewport, and scrolls on its own. It is a tab stop, so the keyboard can scroll it. Lines wrap at any character (`break-all`), so a long line never widens the page.
- **Focus.** The frame draws the one ring, a 2 px `term-4` outline inside its edge (`focus-within:outline-2 focus-within:-outline-offset-2`), as the terminal's does; the screen has none of its own and stands 1 px in from the frame's sides (`mx-px`) so the ring keeps its inner pixel.
- **No chrome of its own.** There is no reload button, no counter, no filter and no heading in it: the viewer around it puts them in a row above the frame, and the frame stays one thing to look at. That row is `SiteLogs`'s (next bullet).
- **The heading row.** `SiteLogs` takes an optional `heading` (a string). With one, it draws a single row above the frames, `flex items-center justify-between gap-3`: the heading on the left, in `text-body font-medium text-foreground` that is an `h3` by default and an `h2` when the page passes `headingLevel={2}`, and the reload button on the right, level with it. Without one, the button is alone on the right (`flex justify-end`), as before. With a heading and one stream (the journal), the frame has no title bar: the heading is its title, and a bar that said it again would repeat it. With several streams (a site's output and errors) each frame keeps its stream's name in its bar, and the heading is the block's. The screen's accessible name is the heading when the frame has no bar (the heading is what the lines are, so a word shown nowhere does not name them), and each stream's name when there are several. The button reads "Reload" / "Ricarica", never "Refresh" / "Aggiorna": that word is the page's update action on the Updates page, so one page does not say it for two things (the package list's button reads "Reload the package list" / "Ricarica l'elenco dei pacchetti" for the same reason, with its refresh icon). The Updates page passes its heading; the admin Logs page passes none, because its panel's title is the heading, and the customer's site logs page passes its own (the tab's name) with `headingLevel={2}`, because it sits right under the layout's `h1`. The Updates page's heading stays under its Panel's title, as an `h3`.
- **Not for a session.** A screen that takes input, keeps a cursor or reads a socket is the terminal, not this.

## Page parts

Status: built in step 2, and `FieldRow`, `Toolbar` and `Pager` in step 6. Seven small parts in `apps/web/src/components/ui/`, one file each: `page-header.tsx`, `panel.tsx`, `task-tile.tsx`, `facts.tsx`, `alert-row.tsx`, `kbd.tsx` and `meter.tsx`; step 6 added `field-row.tsx`, `toolbar.tsx` and `pager.tsx`. The pages are composed from them. `apps/web/test/ui-page-parts.test.ts` pins their markup and classes, and `apps/web/test/ui-field-row.test.ts` pins the field row's.

- **Server components.** None has `"use client"` or state. The panel's `useId`, which names its title for a screen reader, works in a server component.
- **No words of their own.** Every word comes from the caller, who takes it from the console's texts (`src/i18n`). A part takes a `ReactNode` where the caller may need markup (a title, a value) and a `string` for a name that is only text (a label, a status word).
- **An optional part is shown when it has content, and the number 0 is content.** The subtitle and actions of a page header, the description of a panel and the context of a fact test with `hasContent` (`ui/has-content.ts`), not with truthiness: null, undefined, a boolean and an empty string draw nothing, and `0` (no stopped sites) is drawn.
- **Weights are written beside the size.** The scale classes carry a weight (see "Type"), but a caller's size class drops it through `cn`, so the title, the section title, the fact's label and value, the key and the links each keep an explicit `font-*` next to their `text-*`, for the reason given under "Card". `ui-page-parts.test.ts` checks them.
- **The links are links,** with `FOCUS_RING` and never `outline-none`. A page part that is clickable is a `next/link`.

### PageHeader

The top of a page. A `header` that wraps (`flex flex-wrap items-start justify-between gap-4`), so the actions fall under the title on a phone.

| Part | Classes |
|---|---|
| Title, an `h1` | `text-title font-semibold text-foreground` |
| Status, beside the title | whatever the caller passes, usually a `StatusPill`, in a row with the title (`flex flex-wrap items-center gap-3`) |
| Subtitle, a `p` | `mt-1.5 max-w-[68ch] text-subtitle text-muted` |
| Actions, on the right | `flex flex-wrap items-center gap-2` |

- **One `h1` per page,** and this is it. With no subtitle, status or actions, the header is the `h1` alone: nothing else is drawn.
- **No states.** The part does nothing on its own. Its actions are buttons and links with their own states.

### Panel

A section of a page: a header over a body. It is a `section` named by its heading (`aria-labelledby` is the heading's id, from `useId`), on a bordered surface: `rounded-lg border bg-surface`. A caller's `className` merges last.

| Part | Classes |
|---|---|
| Header | `flex flex-col items-start gap-4 sm:flex-row border-b px-5 py-3.5`, with `sm:items-center` when the panel has actions: a column below `sm`, a row from `sm` |
| Title block | `min-w-0`, and `sm:flex-1` from `sm`: it takes the room the actions leave |
| Title, an `h2` by default | `text-section font-semibold text-foreground`, at every level |
| Description, a `p` | `text-caption text-muted` |
| Actions, on the right | `flex flex-wrap items-center gap-2`, and `sm:shrink-0` from `sm`: they never give up room, so the title is the one that wraps. They hold the actions and then the link |
| Link, a `next/link` | `text-body font-medium text-accent hover:underline`, and `FOCUS_RING` |

- **The heading level is a prop.** `headingLevel` is 2 (the default), 3 or 4, and the look is the same at every level. A panel on a page draws an `h2` under the page's `h1`; one inside a section or a step that has a heading of its own takes the next level down, so the order never skips back (the upload list in an import step passes 4). The `section` is named by whichever heading it draws.
- **The body is unpadded.** It is a plain `div`, so a table or a row of facts reaches the panel's edges, and a caller that holds text pads it itself.
- **The body is optional.** A panel with no children (`children` omitted, `null`, `false` or an empty string) is its header alone: it draws no body, and the header takes no `border-b`, because that rule would sit on the section's own bottom edge and double it. A section whose state can leave it with nothing to say still gives the header a body line to keep the rule (the two-step panel's off state, see "Account pages").
- **One link, optional.** It sits on the right of the header and goes to the place that shows more (all sites, the full list). The description is optional and is one sentence on one line: a second sentence is the body's first line (`px-5 py-4 text-body text-muted`, above the table, with a rule under it), never a wrapped description, so the header keeps its height. The Updates page's containers are the model: the description says the images are pinned, and the body's first line says newer ones arrive with a newer version.
- **Actions, optional, two at most.** `actions` are the buttons of the section (Add, Refresh), on the right of the header and before the link. Each is a 34 px button with its icon from `ACTION_ICON` (see "Icons"). A section's status pill (a `Badge` or a `StatusPill`) may also sit in `actions`, with its buttons, on the right, and it does not count. **A panel's `actions` hold two buttons at most.** A third goes in a `Toolbar` as the first line of the body (`p-5`, the sentence that belongs with it under the bar), with the primary one last: a header with three buttons and a title crowds a 360 px screen and a narrow desktop column alike, and a toolbar is the part built to wrap. The OS packages panel is the model: its refresh, its link to the log and its install sit in a toolbar over the list, the install last, and its header keeps the title and the count. With actions the header is `sm:items-center`, so a 34 px button sits level with a one-line title; without them it stays `items-start`.
- **The header stacks only on a phone.** Below `sm` the header is a column: the title, then the actions under it, wrapping among themselves, so nothing is cut off and the page never scrolls sideways. From `sm` it is a row: the title block is `min-w-0 flex-1` and the actions stay on its right (`shrink-0`), never under it, however long the title or the description. A header that wrapped by itself (`flex-wrap`) put the buttons under the title on a wide screen as soon as the title was a little long; the break is the viewport's now, not the content's.
- **States.** Only the link has any: hover underlines it and the keyboard shows `FOCUS_RING`.
- **`ACTION_LINK`,** exported from `panel.tsx`, is the link's classes, so the alert row's link looks the same.

### TaskTile

A link to a task a person does often: an icon in the accent, the task's name, and one line about it. **Three or four per page at most.**

| Part | Classes |
|---|---|
| Tile, a `next/link` | `flex items-start gap-3 rounded-lg border bg-surface p-4 transition-colors hover:border-border-strong hover:bg-hover`, and `FOCUS_RING` |
| Icon | `size-5 shrink-0 text-accent`, with `aria-hidden="true"` |
| Title | `text-body font-semibold text-foreground` |
| Description | `text-caption text-muted` |

- **States.** Rest: a border on `surface`. Hover: the edge turns to `border-strong` and the ground to `hover`, with a colour transition. Focus: `FOCUS_RING`, for the keyboard only.
- **The accent marks the task, not a status.** The icon is bare, `size-5 text-accent`, the "do this" job of the accent (see "Principles"). `accent-soft` is the ground of the current nav row (see "Sidebar navigation"), so a tile does not use it. The icon is decoration, so a screen reader reads the title and the description only.

### Facts

A row of key facts, each a label, a value and an optional line of context, divided by soft rules. A `dl` that is a column on a phone and a row from the `sm` breakpoint: `flex flex-col divide-y divide-border-soft sm:flex-row sm:divide-x sm:divide-y-0`.

| Part | Classes |
|---|---|
| Item, a `div` | `min-w-0 flex-1 px-5 py-4`, so the items share the row equally |
| Label, a `dt` | `text-label font-medium text-muted-2` |
| Value, a `dd` | `mt-1 text-section font-semibold text-foreground` |
| Context, a `dd`, only when there is one | `mt-0.5 text-caption text-muted` |

- **It sits in a panel,** whose body is unpadded, so the dividers run the panel's full height and width.
- **Facts above a list.** A list page's panel puts its totals in `Facts` on top and the table under them, in a `div` with `border-t` (the Server list: the number of servers, the CPU they add up to, fault domains and clusters, the hosting mode). When the list is empty, the same `div` holds the `EmptyState` in `p-4`. Facts that need a second row sit in their own `border-t` `div`, one `Facts` for each row (the server page's telemetry panel: the three levels, then the kernel, uptime and Docker, then the two daemons; and the configuration panel: identity and reviews, then cluster, fault domain, roles and fencing epoch, then transport mode, WireGuard IP and outbound tunnel).
- **The label is the item's key,** so it is a string and is unique within one row of facts.
- **States.** None: a fact is text. A value that leads somewhere carries its own link.

### AlertRow

A row of a list of things that need attention: a status pill, one sentence, and a single "what to do" link on the right. It is the row, not the box: it has no border or ground, and it sits in a panel body (see "Alert" for the box).

| Part | Classes |
|---|---|
| Row, a `div` | `flex flex-wrap items-start gap-x-3 gap-y-1 px-5 py-3` |
| Pill | a `StatusPill` of the row's `tone`, holding the `status` word |
| Sentence, a `p` | `min-w-0 flex-1 text-body text-foreground` |
| Action, a `next/link` | `ACTION_LINK` and `ml-auto` |

- **The status is a word and a tone** (see "Principles"), so the row says "Attention" or "Critical" in words and never by the colour alone. The word comes from the caller.
- **A row says what to do** with its `action`, as every alert does (see "Principles"). The prop is optional in the code, so a row with no place to send the person still renders.
- **It wraps.** On a phone the link falls under the sentence. The row aligns to the start, so the pill and the link stay on the first line of a sentence that runs to two.

### Kbd

A keyboard key, such as the Esc in a hint or the Ctrl K of the search trigger. A `kbd` that is a small chip: `inline-flex h-5 min-w-5 items-center justify-center rounded-sm border border-border-strong bg-surface-2 px-1 font-mono text-label font-medium text-text-2`. A caller's `className` merges last. It is mono because a key is a machine value (see "Type"). Its radius is `rounded-sm` (4 px), a little tighter than a control's.

### Meter

A thin bar for a **level**: how full a disk is, how much memory is in use. Progress is for work under way (see "Progress"), and the two are not interchangeable: a level has thresholds, and work under way has none.

| Part | Classes |
|---|---|
| Row, a `div` | `flex items-center gap-3` |
| Track, with `role="meter"` | `h-1.5 flex-1 overflow-hidden rounded-full bg-idle-bg` |
| Fill | `h-full`, its width the value, and one of the three colours below |
| Percent, a `span` | `w-10 text-right text-caption tabular-nums text-muted` |

| Value | Fill |
|---|---|
| Below `warnAt` | `bg-muted-2`, neutral |
| From `warnAt` up to below `downAt` | `bg-warn` |
| From `downAt` up | `bg-down` |

- **Thresholds.** `warnAt` is 80 and `downAt` is 90 unless the caller passes others. They are compared with the value after it is rounded, so 89.6 is 90 and is `down`.
- **The value is rounded and held to 0–100.** `NaN` reads as 0 only as a guard, so a bad number cannot break the bar. A failed read is not a level: the page shows it as a failure and never hands it to a meter.
- **For a screen reader** the track is a `meter` named by `label`, with `aria-valuemin` 0, `aria-valuemax` 100, `aria-valuenow` the value and `aria-valuetext` the value and a percent sign (`50%`). The label is the thing measured (the disk's name, the card's title), and the part has no words of its own.
- **`showValue`** (default true) writes the percent after the bar. A caller that already shows the figure beside it passes `false`: the text is not drawn, and `aria-valuetext` stays.
- **First users.** The host page's CPU, memory and storage levels are facts in its telemetry panel: the value of each is the headline number with a meter under it (`mt-2`) that passes `showValue={false}`, because the number is the only place the level is written, and the label is the fact's own. The Health page's disk rows use the default, so the meter writes the percent and the caption under it keeps only "used of total".
- **A status colour is a threshold, not a state.** The fill goes `warn` and `down` by value, so it says the level is high in colour, and the percent beside it says the number. It never uses `busy` or the accent.
- **States.** None: a meter is a reading.
- **Contrast.** Each fill on the track is held to 3:1 in both themes (see "Contrast rules").

### FieldRow

Status: built in step 6. `apps/web/src/components/ui/field-row.tsx`, pinned by `apps/web/test/ui-field-row.test.ts`. First user: the firewall's block form.

Labelled fields and a button on one line.

| Part | Job |
|---|---|
| `FieldRow` | The grid. Props: `children`, `className?`, `columns?`, the template from `sm` up (such as `"2fr 1fr auto"`); by default one `1fr` for each `FieldRowField` and `auto` for the `FieldRowActions`. |
| `FieldRowField` | One field: the `Label` above its control, then the help or the error. Props: `label`, `htmlFor`, `help?`, `error?`, `helpId?`, `errorId?`, `children` (the control, which carries the `id` that `htmlFor` names). |
| `FieldRowActions` | The button of the row. Props: `children`. |

- **From `sm` up** the row is a grid with three rows (label, control, help: `sm:grid-rows-[auto_auto_auto]`) and 12 px between columns. Each field takes all three through a subgrid (`sm:row-span-3 sm:grid-rows-subgrid`), so the controls line up whatever a field carries above or below its control. `FieldRowActions` sits in the control row (`sm:row-start-2`) and in the last column, so its 34 px button lines up with the 34 px controls. **Below `sm`** the row is one column: each field is a block, then the button, 12 px apart. `sm` is the viewport's breakpoint, not the row's width.
- **No row gap.** The 6 px between label, control and help are margins (`mb-1.5` on the label, `mt-1.5` on the help), not a gap: with no help anywhere the third row is empty, and a row gap would add space under the controls for nothing.
- **Help and error.** The help is `text-caption text-muted`. The error is `text-caption text-down` and replaces the help; the two are never shown together, and neither is drawn when empty. Their ids are `${htmlFor}-help` and `${htmlFor}-error`, for the control's `aria-describedby`. A field that moves here with ids of its own passes them as `helpId` and `errorId`, so nothing that points at them breaks (the firewall's note keeps `firewall-block-note-hint`).
- **The control belongs to the caller,** with its `id`, `name`, value and the rest. The row has no role: it groups nothing a screen reader should announce.
- **Copy beside a value: one look.** A value the person copies out of a dialog or a form (a temporary password) is a read-only `Input` with `font-mono` in a `FieldRowField` whose label says what it is, and the Copy button is a default-size outline button in `FieldRowActions`, with `ACTION_ICON.copy` and the word (`TempPasswordBody`), so the box and the button are both 34 px and level. When the value lives in the form's own password field and cannot move, `RoutePasswordSuggest` stands under the field: Suggest with `ACTION_ICON.password` and Copy with `ACTION_ICON.copy`, both default size, in one line. It serves the password field of a protected address (the domain options), the private-value dialog (`app-stack-secrets.tsx`), the wizard's database password and the domains list's route password. A copy button inside a table, `Facts` or a code block stays the small `CopyValue` (see "The customer's site pages"). **One feedback for every Copy:** the button stays as it is, and a `role="status"` line in `text-caption` says "Copied" (`text-muted`) or that the clipboard is unavailable, as `CopyValue` does.

### Form page

Status: built in step 6, group 5. The pages that are one long form: the two template editors, the image form and the Compose import (see "The Templates pages").

A form page is a `PageHeader` with its title and a subtitle, then the form under it. The page has no back button: the sidebar and the breadcrumb are the way out.

- **Width.** The form is one stack, `max-w-3xl space-y-6`, under the header. The header keeps the full width; the form does not stretch with it, so a line of fields stays short enough to read.
- **Sections are panels.** A form with several groups of fields puts each in a `Panel` with a title and no description, and the fields in its body (`space-y-4 p-5`, because a panel body is unpadded). A short form does not need panels: the stack is enough.
- **Labels above, help under.** Each field is a `FieldRowField`, so the label sits above its control and the help under it, in `text-caption text-muted`. An error replaces the help, in `text-caption text-down` (see "FieldRow"). A field that ends a row alone takes `columns="1fr"`, or a width such as `minmax(0,24rem)` for a short value like a slug. A select is a `NativeSelect`.
- **A field that is not a text input still has the same frame.** The code editor is drawn as a field: its label above, the editor's own frame (`rounded-md border border-input bg-surface`, with the focus ring when it has focus), then its hint and its status line in `text-caption`. The status line is the error when the source is wrong, in `text-down`, and `role="status"` so that it is announced.
- **Buttons at the end, the primary one last.** The form's buttons follow its last field: "Check" is an outline button and comes before the primary "Create" or "Save". With one panel the button sits at the right of the panel's last row; with several panels it sits left under the last one, beside its one-line note.
- **A form's own submit has no icon** (see "Icons"). A button that is not the submit, such as "Remove" on a repeated group or "Add" for another row, takes its verb's icon from `ACTION_ICON` ("Back to form" `back`, "Choose the category again" `retry`, "Import again" `import`, "Open the application" `open`: they step around the form and are neither its submit nor its cancel); the form's closing row (Save, Test, and Remove of the whole item, as a channel's) has none.
- **A refusal is an alert in the form,** `role="alert"`, with what to change. A save that cannot be sent yet says why in a `warn` alert with `role="status"`.

### Toolbar

Status: built in step 6. `apps/web/src/components/ui/toolbar.tsx`, pinned by `apps/web/test/ui-page-parts.test.ts`.

A line of controls above a list or a table: a search field, filters, a button. `flex flex-wrap items-center gap-2`, so it wraps on a narrow screen and its controls are centred on the line. Props: `children`, `className?`.

- **It sets no height.** Every control inside is 34 px: inputs, `NativeSelect`, `Select`, default-size buttons. **A small button never sits beside a field** (see "Rows and alignment").
- **No `toolbar` role.** The role promises arrow-key moves between the controls, which this part does not do: each control is a tab stop of its own.

### Pager

Status: built in step 6, group 8. `apps/web/src/components/ui/pager.tsx`, pinned by `apps/web/test/admin-audit-restyle.test.ts`. First user: the Activity log.

The steps of a list that is read page by page, in the foot of the Panel that holds the list: `<nav aria-label>` with `flex flex-wrap items-center justify-between gap-3 border-t px-5 py-3`. Props: `label` (the nav's name), `page` (the words "Page 2"), `previous?` and `next?` (`{ href, label }`).

- **Left, the page** in `text-body text-muted tabular-nums`. **Right, the two steps** as outline default-size buttons (34 px) that are links: "Previous" with `ACTION_ICON.back` before it, "Next" with `ACTION_ICON.open` after it, previous first. A step with no address is not drawn, so the first page has no "Previous" and the last no "Next".
- **A note** about the list (the Activity log's "narrow the range") goes under the pager, in `text-caption text-muted-foreground`, inside the panel.

### Detail page

Status: written in step 6 with the server's page, the first record page restyled. `apps/web/src/app/admin/hosts/[hostId]/page.tsx`, pinned by `apps/web/test/admin-host-detail.test.ts`.

The page of one record (a server) is the list's page in the other direction: the same parts, with the record's own name on top.

- **The header is the record.** A `PageHeader` whose `title` is the record's name (the one `h1`), whose `status` holds the record's status as a `StatusPill` and then its kinds as `Tag`s (the hosting mode, the runtime backend: a kind never takes a tone), each in a word of the console's language and in the text face (a server's engine reads "Docker", "Local simulator" or "Engine off", and one the console does not know reads "Unknown engine", never the raw code), said once in the header and not repeated as a tag in a panel below, and whose `subtitle` is one line that identifies it, with a machine value (a host name, an address) in `font-mono`. The record's own actions go where the thing they act on is shown: a section's buttons in its Panel's header, the page's own in the header's `actions` (see "Rows and alignment").
- **No back button.** The sidebar's current row and the breadcrumb are the way back (see "Breadcrumb"); a page with a "back to the list" button repeats them. The exception is a page under a record that the breadcrumb does not name: an application component's terminal has one way back to its application, an outline button with `ACTION_ICON.back` in its `PageHeader`'s actions (see "Terminal"). The site's terminal has none, as the site's domains page has none.
- **Then panels, one after another** (`space-y-6`). A panel holds `Facts` for the readings of the record (a level with its `Meter` under the number, a status as a pill, a time as a time) and a table for a list of its parts. A record with several kinds of content splits them in `Tabs` (a server: Overview, Allocations, Boundaries), and each tab's content is `mt-6 space-y-6`. The tab list is the plain one of "Tabs", with no grid and no class of the page's: on a phone it scrolls inside itself, so no tab overlaps another or is cut, and the page does not scroll sideways.
- **A list of actions is not a list of records.** The server's maintenance and security panels are a `ul` in `divide-y divide-border-soft` of action rows: what the action is and does on the left (`text-body font-medium` name, `text-caption text-muted` description) and its own default-size button, with its `ACTION_ICON`, on the right. A row of actions has no `RowActions` menu, because each row is one thing to run and not a record with several verbs.
- **The operation timeline is a `Panel`.** The server's page shows it above the action panels, at the top of the Boundaries tab: the title (an `h2`), the operation's id in `font-mono` as the description, and its status pill, its kind and, when it can be closed, a dismiss icon button (`ACTION_ICON.clear`, with an `aria-label`) in the `actions`. The alerts, and the line for no steps, are a `space-y-4 p-5` block drawn only when one of them shows. The steps sit flush in the body, as a `divide-y divide-border-soft` list with rows at `px-5 py-3` (no box of their own, like the lists of the panels around it), with times in `font-mono text-caption`; while the operation loads the body is a `LoadingState`. It has no shadow.
- **A part that failed to read is one block, not the page.** The panel it belongs to holds a `LoadError` and the rest of the page stays; a value the page does not have is a word ("Unknown", "Never"), never a dash and never an empty cell.
- **A record's tab title is its section's,** not its name: a static `generateMetadata` calls `pageTitle` with the section's title (the server's page is titled Server, as its list is).

## States

Status: built in step 2. Three parts in one file, `apps/web/src/components/ui/states.tsx`: `EmptyState`, `LoadingState` and `ErrorState`. `apps/web/test/ui-states.test.ts` pins their markup and classes.

Next to showing its data, a page or a panel can be in one of three other states: there is nothing to show yet, the data is on its way, or it could not be read. Each has one look, so the same situation reads the same on every page and for both roles.

| State | Use it when | Says | Look |
|---|---|---|---|
| Empty | A list, a table or a panel has nothing in it, and the read worked. | What is missing, and the one action that fills it. | A dashed block with an optional quiet chip. |
| Loading | The data is not here yet. | A busy ring and a word. It never leaves an area blank. | A ring and a label, with no box. |
| Error | The data could not be read, or the thing could not be done. | What failed and what to do about it. It does not apologise. | A solid block with a `down` chip, announced as an alert. |

- **A failed read is an error, never an empty state.** An empty list says there is nothing. A list the panel could not read says that it could not read it. Showing the second as the first would tell someone their data is gone.
- **Server components, with no words of their own.** None has `"use client"` or state. The caller passes every word, taken from the console's texts (`src/i18n`), in both languages. `title` and `body` take a `ReactNode`, and the loading `label` is a `string`.
- **Pages use them.** Every page group draws its empty, loading and error states with these parts, and `LoadError` is the error state (see below).
- **Contrast.** The pairs the states use are held in both themes by `theme-contrast.test.ts` (see "Contrast rules"): `idle` on `idle-bg`, `down` on `down-bg`, `busy` and `muted` on the page grounds.

### Empty and error: the shared block

An empty and an error state are one pattern, a centred block, and differ in a few classes.

| Part | Classes |
|---|---|
| Block, a `div` | `flex flex-col items-center gap-1 rounded-lg border bg-surface px-6 py-10 text-center` |
| Icon chip, a `span`, only when there is an icon | `mb-2 flex size-9 items-center justify-center rounded-full`, holding the icon at `size-4` with `aria-hidden="true"` |
| Title, a `p` (an `h1` when an `ErrorState` is the whole page) | `text-section font-semibold text-foreground` |
| Body, a `p`, optional in an empty state | `max-w-prose text-body text-muted` |
| Action, a `div`, only when there is one | `mt-3` |

| | Empty | Error |
|---|---|---|
| Block, besides the above | `border-dashed` | `role="alert"` |
| Chip | `bg-idle-bg text-idle`, and only when the caller passes `icon` (a `LucideIcon`) | `bg-down-bg text-down`, always, holding lucide's `CircleAlert` |
| Body | optional | required |

- **The title is a paragraph, not a heading.** A state sits inside a panel or a page whose heading level it cannot know, and a wrong level is worse than none. `LoadError` shows it: it often renders inside the site layout, which already has the site's name as its `h1`. A `LoadError` that fills a whole page is a `PageLoadError` (see "LoadError"). The one exception is an `ErrorState` that is the whole page: it passes `heading`, so its title is the page's `h1` (see "Where it is used").
- **The weight is written beside the size,** `text-section font-semibold`, for the reason given under "Card". `ui-states.test.ts` checks it.
- **The body is capped at `max-w-prose`,** so a long sentence in a wide panel stays readable. The block itself fills the width it is given.
- **The chip is never the message.** The icon is decoration and hidden from a screen reader. The title and the body say what happened, so the state is words first (see "Principles").
- **The action is the caller's:** a button or a link, such as "Add a site" in an empty state or "Try again" in an error. An error that has nothing the person can do says so in its body and leaves the action out.
- **Dashed is for empty.** The dashed edge reads as a place waiting to be filled. An error is a solid block, because something happened.
- **Where it is used.** The three not-found pages: the root one (`app/not-found.tsx`) fills the screen with an `ErrorState` centred in `max-w-md`, and the two customer ones (`(customer)/sites/not-found.tsx`, `(customer)/apps/not-found.tsx`) draw the same block in `mx-auto max-w-md` inside the customer frame, which keeps its own `main`. The block is the whole page, so it passes `heading` and its title is the page's `h1`. Its action is one outline button with `ACTION_ICON.back` to the page's own target. `not-found-pages.test.ts` pins them.

### Loading

The state of an area waiting for its data: a ring and a label in a row, centred, with room around it (`flex items-center justify-center gap-2 px-6 py-10 text-body text-muted`). It is not a box, so it sits in a panel body, a table's place or a page area without a second border.

- **The ring is the busy tone,** the colour of the status pill's busy dot, drawn as a ring with one open quarter so that its turning shows: `size-3.5 animate-spin rounded-full border-2 border-busy border-t-transparent`. It is decoration (`aria-hidden`), and the label carries the meaning.
- **It stands still for a person who asked for less motion:** `motion-reduce:animate-none`. The label stays, so the state still says that work is under way.
- **It is a polite status.** The row has `role="status"` and `aria-live="polite"`, so a screen reader hears the label without being interrupted.
- **The label says what is loading** ("Loading sites"), from the caller.

### LoadError

`apps/web/src/components/shared/load-error.tsx`. The notice the pages show when the panel could not read what they need. It is the error state with `m.shell.loadErrorTitle` and `m.shell.loadErrorBody`, takes `LoadError({ m })` and keeps `role="alert"`. It draws no box of its own, so it fills the width it is given, and its title is a paragraph, not an `h1`.

- **A failure of a whole page is a `PageLoadError`,** so the page keeps its header and its one `h1`. That holds for a page, and for a layout or a read helper that fails for every page below it (a site's or an application's layout, the sites layout).
- **Its title** is the page's `h1` when that is fixed text; otherwise (the `h1` is the name of a record the failed read would have given) the page's tab title, else the list's name. The customer's applications use "Your applications", and "Applications" during a support visit, as the list does, and for an administrator's session when `/v1/me` fails (an administrator is on these pages only during a visit).
- **The header is the title alone:** no subtitle and no actions, since an action may act on what was not read.
- **A bare `LoadError` is right only inside a panel, or under a layout that draws the `h1` on that same failure** (a site's pages, once the site was read). `apps/web/test/layout-rules.test.ts` keeps this by a scan of `src/app`.

### A feature that is off

Status: built in step 6, group 5. `apps/web/src/components/shared/page-notice.tsx`, pinned by `apps/web/test/page-notice.test.ts`.

A page whose feature the server has not turned on is neither an error nor an empty list. Nothing failed, and nothing is missing from the person's data: the feature is not in use. The page says so in one sentence.

- **The header first.** The page keeps its `PageHeader` with its own title, so the heading, the tab title and the breadcrumb still say where the person is. The title is the page's own: the other controls of the page are not drawn.
- **Then one `warn` alert with `role="status"`.** `FeatureOff({ title?, children })` is the stack: a `PageHeader` when it is given a `title` (a page under the site layout gives none, since the layout's header is already there) and an `Alert` with `variant="warn"`, in `space-y-6`. It is a status, not an alert role: it is the page's state on arrival, not something that has just failed, and a screen reader reads it after the heading without interrupting.
- **Why not an `EmptyState`.** An empty state is a dashed block for a list with nothing in it, with the one action that fills it. There is no list here and no action, because the setting is the server's, not something this page changes. A `warn` alert says that something needs attention, which is what the administrator reads: the feature is not on.
- **The sentence is in plain words and names no flag.** "Multi-service templates are not turned on for this server." A flag name is for the person who sets it, not for the page: `message-flag-names.test.ts` fails when a message holds the name of the flag that turns the templates on.
- **A failed read is not a feature that is off.** `PageLoadError({ title, m })` gives its title and then the `LoadError` of the shell, so a page that could not read its data is named too (the title's rule is in "LoadError").
- **Where it is used.** Every page under `app/admin/templates/apps/**` whose read answers that the feature is off. The Registry logins page shows the same sentence in this pattern: its `PageHeader`, then `FeatureOff` (the warn alert), with no form and no table.

## Sign-in and account pages

Status: built in step 6, group 1. The tests are `apps/web/test/sign-in-pages.test.ts`, `account-pages.test.ts` and `notifications.test.ts`.

### Sign-in pages

The sign in, forgotten password, reset password, confirm email and forced password change pages stay a card on the `AuthFrame` ground (see "Branding"), and follow these rules.

- **The card's title is the page's one `h1`.** Each form writes `<CardTitle asChild><h1>…</h1></CardTitle>` (see "Card"), so the heading has the card title's look. The branding header above the card is a `p` and is not a heading.
- **The button is as wide as the card** (`w-full`). The forced change reuses `PasswordForm` with `fullWidth`, so there is one form and the account page's panel gives its button its own width.
- **Temporary password reuse.** The forced change form keeps the user on the card and shows an inline alert asking for a password different from the temporary one. The user can retry in the same session.
- **Language.** The centred card at `max-w-sm` has a `LanguageSwitch` at its foot on sign-in, email confirmation, forgotten password and password reset. The last three use the browser’s choice for the frame, form and tab title even during a session. Switching language preserves the pending action and leaves the account preference alone. Forced password changes show Log out instead.

### Company selection and switching

On the central panel, a customer with one company enters it directly. Suspended companies remain available for read-only access. Archived companies stay out of the list. With more than one, `/organizations` shows “Choose a company” (“Scegli un’azienda”) in the sign-in frame under the global mark. Each company gets a full-width outline button. Long names truncate and keep the full name in the title. A ghost Log out button stays available below the list.

“Switch company” (“Cambia azienda”) opens the same choice from the top of the sidebar's application menu. The picker keeps the central panel’s title, favicon, accent, logos and footer even when a company is already selected. A check and `aria-current` mark the current company. Selection loads `/apps` in a fresh document, so the title, favicon, accent, logos, footer, applications, permissions and notification settings all follow the new company. Other customer tabs on the central panel also reopen `/apps`. A broadcast and a local switch timestamp cover open tabs and pages still loading. Profile and locale come from the current account, with sign-in values as a fallback while the API is unavailable. Restoring a page from the back/forward cache reloads its layout. If a membership ends, the customer confirms a new company before continuing, even when only one remains. The Account group and search show Branding only to a company owner with at least one active delegation.

A verified dedicated address shows its company's mark even before login and offers no switch. An administrator's own tab keeps the global mark. A separate impersonation tab uses the visited company's branding, keeps the sticky banner and has no company switch or account controls.

### Account pages

The account page (`/account`) and the notifications page (`/account/notifications`) are pages of the person's own frame (see "Customer frame").

- **A page header, then panels.** `PageHeader` with the title and one sentence under it, then one `Panel` for each section, at `max-w-3xl` aligned left (no `mx-auto`), 24 px apart (`space-y-6`). There is no back link: the sidebar's Account group is the way back. The tab title comes from `pageTitle` (the page's title, then the name).
- **Account settings** use the catalog and right drawer. Personal details holds one full name. Sign-in email, language, password and two-step verification each have their own drawer. A customer who owns the selected active company sees a separate company name row. Server administrators keep their direct profile and verified email controls.
- **Customer changes.** A row offers “Request change” or, for an open request, a warning pill and “Review request”. A personal change applies across companies. A company rename affects all members of that company. The drawer explains the scope, asks for the new value and a reason, then shows Before and After as two `Facts` with the reason below. Sending requires a new authenticator code when enabled, or the current password. Email requests explain which mailboxes need verification and the 30-minute link lifetime. Open requests show their deadline and offer cancellation. Customers can resend outstanding verification links.
- **My requests and changes.** A separate section lists personal changes and changes for the selected company. Each row gives the field, local time, status and a Details row action. The drawer shows submitted, verified and closed times where applicable, the comparison and any rejection reason. After 90 days the detail says that values and reasons are no longer available. A failed read leaves the independent settings available.
- **Confirmation** opens `/confirm-email` in the sign-in frame. The page clears the link fragment immediately. Only the confirmation button consumes the token. The result receives focus and tells the reader to check the other mailbox, keep using the current address during administrator review, or sign in again after a completed change.
- **Where a form's buttons go.** A form inside one `Panel` ends with its buttons on the right of its last line (`flex justify-end`: the account password form, the two-step forms, a channel's row). A page whose one form spans several cards (the Branding page) puts its buttons under the last panel, on the left edge of the content. A sign-in card's button is as wide as the card.
- **The password button is its own width** at the form's end (`flex justify-end`), and the saved line (`role="status"`, `text-ok`) sits under the form.
- **Two-step verification** starts from the panel's header: the button is a named action with the `twoFactor` icon (see "Icons"), shown only while it is off and no key is on screen. Off, the sentence on what it is for is the body's first line (`text-body text-muted`), not the panel's description, so the panel always has a body under its rule. Once the key is shown, the form takes over with a submit that has no icon, as does the form that turns it off. When the state cannot be read, the panel holds the load error (`role="alert"`) and no button.
- **The language is a `NativeSelect`** under a `Label` ("Panel language" / "Lingua del pannello", while the panel's title stays "Language" / "Lingua"), `max-w-xs`, with its options in their own language ("Italiano", "English"). It saves as soon as it changes, with the request and the reload of the two words on the sign-in cards (`useLanguageChoice`), and says so in a `role="alert"` line when it fails. The sidebar footer's language menu is unchanged.
- **Each notification channel is a `Panel`.** Its state (on, off, or not set up) is a `Badge` in the panel's `actions`: `ok` while it is on, `idle` otherwise. The body is one form with `p-5` and `gap-4`: what the channel is for (`text-body text-muted`: a panel's description is one line, so a longer sentence is in the body), the fields with each help line (`text-caption text-muted`, `aria-describedby`) directly under its own field, the kinds of alert as a `fieldset` with a `legend` (`text-label font-medium text-text-2`), and a row at the end.
- **The row at the end** holds the hint for the test on the left (`text-caption text-muted`) and the buttons on the right, with Save last and a plain button: Test and Remove (outline) come before it and only exist once the channel is saved. They have no icon: they are the form's own closing buttons, not the actions of a header, a toolbar or a menu (see "Icons"). A button inside a form that adds or removes one repeated row is not a closing button and takes its verb's icon (see "Form page").
- **The latest messages are a `Panel` too.** The table keeps the Channel and the Outcome on a phone (the outcome is a `StatusPill`: `sent` is `ok`, `failed` is `down`, `pending` is `busy`, with the problem lines under it in `text-caption text-muted`), with the time under the channel's name; the time, the message and the address are `hidden sm:table-cell` or `hidden md:table-cell` (see "Rows and alignment"). With none, an `EmptyState` sits inside the panel.
- **`notification-settings.tsx` is shared** with the administrator's Notifications page, so the channels there look the same. That page's own header is `PageHeader` too (see "The Email, Backups and Notifications pages").

## The Health page

Status: built in step 6, group 2. `apps/web/src/app/admin/health/page.tsx`, with the tables in `apps/web/src/components/admin/health-tables.tsx`.

The administrator's first page, so it reads from the top down in the order a person acts: what they do next, what needs them, then the detail.

- **Order.** A `PageHeader` with the title and one sentence. Three `TaskTile`s (a new application, the users, the certificates) in `grid gap-3 md:grid-cols-3`, so they are one column on a phone. Then the alerts and the disks side by side from `lg` (`grid gap-5 lg:grid-cols-3`, the alerts in `lg:col-span-2`). Then the panel's parts, the host's services and the sites' containers, a `Panel` each, one under the other. The page is `space-y-6`. The time of the check and the button to check again are in the top bar (see "Top bar"), not at the foot of the page.
- **Alerts are `AlertRow`s in `divide-y divide-border-soft`.** The tone is `down` for critical and `warn` for the rest, and the word is "Critical" or "Attention". The disks are a list of a name, the figures (`tabular-nums`) and a `Meter`, in the same dividers.
- **A state inside a panel sits in a `p-5` block.** A panel's body has no padding of its own, because a table runs to its edges, so an empty or error state, which is a bordered block, goes in a wrapper with `p-5`. A table is the panel's direct child.
- **Each of the three tables ends in one `RowActions` column,** with a visually hidden head, and the menu is named for its row ("Actions for {name}").
  - A panel part that is a container has "Open log" and, when it can be restarted, "Restart". A part that is not a container (the API, the web panel, the database, the executor, the host agent and Docker Engine) has no menu, and its cell is empty, so every row has the same height.
  - A host service always has "Open log" and "Restart".
  - A site has "Open log", "Open terminal" only while its container is running or degraded (`canOpenTerminal`) and "Restart". Its name is plain text: there is no page for a site in the administrator's console yet, so it is not a link (see "Rows and alignment").
- **Restart is an item that opens a dialog.** `useRestart` (in `restart-dialog.tsx`) gives a row `start`, `busy`, `dialog` and `status`. The item's `onSelect` is `start`, and it is disabled while a restart that was accepted is followed. The dialog is put after the menu, in the same cell, so it survives the menu closing, and its `DialogContent` returns focus to the row's three dots (see "RowActions"). The line that follows the restart (`role="status"`) is in the state cell, under the pill, where it is announced as it changes. A row with nothing to restart passes a null target, so every row calls the hook the same way. There is no `RestartButton`.
- **A column shows only when some row has something to say.** The panel parts' "Why" shows when some part has a reason; the sites' "Difference" when some site has a drift reason and "Restarts" when some site has a count. A column of blanks, "None" or dashes says nothing. The restart count of the host's services is always shown, as it is a count that is always there.
- **On a phone each table keeps its name, one state and the menu.** The dates and figures return at `sm`, the customer, the wishes and the reasons at `md`, each hidden on both the head and the cells (see "Table"). The sites' "may be old" caption is under the state, not in the date, so a phone, which has no date column, still reads it.
- **The state is a `StatusPill`,** with the word the page used before. A part's health is `ok`, `warn` (degraded or not read), `down` or `idle` (not in use). A site's container takes its tone from what it should be and what it is: running as wanted is `ok`; stopped or gone as wanted is `idle`; one that should run and does not is `down`; one that runs when it should be stopped, or is degraded or not read, is `warn`.
- **A report that cannot be read is an error, not an empty table.** If the health report fails, the page shows an `ErrorState` and no tables. If only the alerts fail, the alerts panel says so and the rest stays. If the host services cannot be read, the panel says that and not "no services".
- **The tab title** is `pageTitle((m) => m.admin.health.title)`, so it follows the panel's name (see "Branding").

## The Server pages

Status: built in step 6, group 3, extended with multi-node topology and outbound enrollment in Milestone 1 (Wave 1.4), extended with scheduling Node Pools and Shared-Readiness diagnostics in Milestone 2 (Wave 2.4), and redesigned in FEAT-73 with a 4-tab `/admin/hosts` shell, streamlined tables, `ClustersPanel`, Host Topology/NAT & Safe Delete flows, and centralized `resolveAdminApiError` error handling. `apps/web/src/app/admin/hosts/page.tsx`, `apps/web/src/app/admin/hosts/[hostId]/page.tsx`, `apps/web/src/components/admin/` (`ClustersPanel`, registered servers table, host topology/NAT drawer and safe delete dialog, `node-pools-panel.tsx`, `node-enrollment-panel.tsx`, `shared-readiness-panel.tsx`, `host-detail-actions.tsx`), and `apps/web/src/lib/admin-api-error.ts` (`resolveAdminApiError`).

- **The Server list (`/admin/hosts`) and 4-tab `LinkTabs` architecture.** A `PageHeader` followed by URL-synced `LinkTabs` (see "Tabs") with `?tab=servers`, `?tab=clusters`, `?tab=pools`, and `?tab=onboarding`:
  1. **Servers (`?tab=servers`, default):** the `Registered servers` `Panel` (`Facts` for server count, total CPU, fault domains/clusters, and hosting mode, over a streamlined 5-column + `RowActions` table).
  2. **Clusters & Fault domains (`?tab=clusters`):** `ClustersPanel`, providing Cluster and Fault domain CRUD.
  3. **Node pools (`?tab=pools`):** `NodePoolsPanel`, listing scheduling pools with cluster membership and pool assignment.
  4. **Onboarding (`?tab=onboarding`):** `NodeEnrollmentPanel`, providing NAT-aware worker onboarding and enrollment revocation.
  - The tab title stays the page's (`pageTitle`), and each tab focuses on one management workflow rather than stacking every infrastructure section vertically on one page.
- **Streamlined `Registered servers` table (5 columns + `RowActions`).**
  - **Columns:**
    1. `Server`: host name linking to `/admin/hosts/[hostId]` (`hover:underline`, `FOCUS_RING`) with its hostname in `font-mono text-caption text-muted` underneath.
    2. `Status`: unified `StatusPill` combining host health and live outbound tunnel connectivity, so a remote node whose outbound tunnel is disconnected never displays a misleading green `Ready` pill alongside a separate disconnect badge.
    3. `Cluster & fault domain` (`hidden md:table-cell`): cluster and fault domain names (`faultDomainName` or `faultDomainId`), with a muted word when unassigned (never a dash).
    4. `Roles` (`hidden md:table-cell`): compact non-breaking `Tag` chips (`control-plane`, `edge`, `worker`, `data`), never status colours.
    5. `Network` (`hidden sm:table-cell`): primary IPv4 address (`font-mono`), a compact NAT/Public exposure `Tag` (`Public`, `NAT`, `Port-forward`), and the WireGuard IP (`font-mono text-caption text-muted`) underneath when assigned.
    6. `RowActions` (`w-12 text-right`, visually hidden head): **Details** (`ACTION_ICON.open` to `/admin/hosts/[hostId]`), **Edit topology & network** (`ACTION_ICON.edit`), **Assign to pool** (`ACTION_ICON.move`, matching `NodePoolsPanel`), a `RowActionsSeparator`, and destructive **Remove node** (`ACTION_ICON.delete`).
  - Below `sm`, the table keeps `Server`, unified `Status`, and `RowActions` (three columns max, per "Table"). Detailed hardware capacity (vCPU, RAM, storage), hosting mode, and security review status live on `/admin/hosts/[hostId]` instead of crowding the list table.
- **`ClustersPanel` (`?tab=clusters`).** Two `Panel`s providing full Cluster and Fault domain CRUD:
  - **Clusters:** a table of clusters with Name & slug (`font-mono`), Region (muted `Unassigned` word when empty, never a dash), WireGuard network summary (CIDR, UDP port, MTU with `tabular-nums`), Default dedicated node pool (muted `Unassigned` when unset), resource counts (`tabular-nums`), and `RowActions` (Edit, Delete). "Create cluster" (`ACTION_ICON.add`) and row Edit open a right-side `Drawer` (`POST`/`PATCH /api/admin/nodes/clusters`) covering name, slug, description, region, WireGuard CIDR, UDP port, MTU, and default dedicated node pool. Row Delete opens a safe confirmation `Dialog` (`DELETE /api/admin/nodes/clusters/:clusterId`) that displays domain blockers (default cluster protection, attached nodes, pools, managed services, DNS failover records, or pending enrollments) via `resolveAdminApiError`.
  - **Fault domains:** a `Panel` with a `<Toolbar>` cluster filter in the panel body (not inside `Panel.actions`) over a table of fault domains per cluster with provider `Tag` and `RowActions` (Edit, Delete), a Create/Edit right-side `Drawer` (`POST`/`PATCH /api/admin/nodes/fault-domains`), and a confirmation `Dialog` (`DELETE /api/admin/nodes/fault-domains/:faultDomainId`) surfacing protection or reference blockers.
- **Host Topology/NAT drawer & Safe Delete dialog.** Accessible from both the `Registered servers` row menu on `/admin/hosts` and `/admin/hosts/[hostId]`:
  - **Edit topology & network drawer:** a right-side `Drawer` (`PATCH /api/admin/hosts/:hostId/topology`) to update cluster, fault domain, node roles (`ChipToggle`), and NAT exposure profile (`public-direct`, `nat-outbound`, `nat-port-forwarded`, optional `publicIpv4`, and WireGuard endpoint), highlighting invalid inputs (`aria-invalid`) and surfacing domain refusals (such as disallowing `public-edge` on a NAT-outbound node or requiring `publicIpv4` for port-forwarded nodes).
  - **Safe Delete dialog:** a confirmation `Dialog` (`DELETE /api/admin/hosts/:hostId`) with an optional remote cleanup toggle when the node's outbound tunnel is connected. Refuses deletion when the host is a control plane or holds active workloads, renders blockers in a destructive `Alert`, and shows `ManualCleanupNotice` when remote cleanup is skipped or unavailable: an `Alert` with a default-size Copy button (`ACTION_ICON.copy`) inside a `Toolbar` underneath the command block and a separate `role="status"` text line for copy feedback (following the Alert-button and FieldRow copy-feedback rules). Focus returns via `returnFocusToRowActions` on cancel and `forgetRowActionsOpener` after removal.
- **`NodePoolsPanel` (`?tab=pools`, `components/admin/node-pools-panel.tsx`).** A `Panel` listing scheduling node pools with pool name and slug (`font-mono`, plus optional `dedicatedOrganizationId`), cluster membership, isolation policy `Tag` (`Dedicated` / `Shared`), workload scope (`Custom compose allowed` vs `Catalog only`), node counts (`nodeCount` and `sharedReadyNodeCount`, `tabular-nums`), and `StatusPill` (`active` as `ok`, `draining` as `warn`, `disabled` as `idle`).
  - **Create pool drawer.** "Create pool" / "Crea pool" (`ACTION_ICON.add`) opens a right-side `Drawer` where the Platform Operator selects a Cluster (`NativeSelect` when more than one exists), enters a Name and Slug (`font-mono`), picks `dedicated` or `shared` isolation (`NativeSelect`), and submits (`POST /api/admin/node-pools`). Selecting `shared` automatically switches `allowCustomCompose` off, disables its `ToggleSwitch`, hides the optional dedicated organization field, and explains the ADR-0052/0053 catalog-only policy.
  - **Host assignment, cluster compatibility, and `SHARED_MODE_GATED` feedback.** Active pool rows carry a `RowActions` menu (omitted when no hosts or active pools exist) and an "Assign host" / "Assegna server" `Dialog` (`POST /api/admin/node-pools/:poolId/nodes`) that shows the pool's cluster and filters or marks compatible servers upfront to prevent cross-cluster mistakes. If the API refuses admission with `SHARED_MODE_GATED`, the dialog stays open and renders an `Alert` `variant="warn"` listing the failing shared-readiness gates and remediation guidance.
- **`NodeEnrollmentPanel` (`?tab=onboarding`, `components/admin/node-enrollment-panel.tsx`).** A `Panel` listing single-use node enrollments with an "Add node" / "Aggiungi nodo" button (`ACTION_ICON.add`) in its `actions` that opens a right-side `Drawer`.
  - **Inside the drawer.** The Platform Operator selects a Cluster (when more than one exists) and a Fault Domain (`NativeSelect`)—or opens an inline form to create a Fault Domain (`POST /api/admin/nodes/fault-domains`) with name, slug and provider label (such as ServerEasy / Host.it / DC Privato)—enters a Node label, selects one or more Node Roles (`control-plane`, `edge`, `worker`, `data`) with `ChipToggle`, selects a NAT-aware network exposure profile (`auto`, `public-direct`, `nat-outbound`, `nat-port-forwarded`, with optional `publicIpv4` and guidance recommending the one-liner when SSH is not exposed), chooses a token validity (`NativeSelect`), and submits (`POST /api/admin/nodes/enrollments`).
  - **One-time enrollment command.** On creation, the drawer displays the `enroll-worker.sh --control-plane-url ... --token ...` command (including `--network-exposure` and `--public-ipv4` when specified) in a `font-mono` `<pre>` block on `surface-2`, a Copy button (`ACTION_ICON.copy`) with polite `role="status"` feedback, and a `warning` `Alert` stating that the token is shown once only. The command and token live strictly in transient React component state (never written to `localStorage`, `sessionStorage` or cookies) and are wiped when the drawer closes or the page reloads.
  - **Enrollments table and revocation.** Pending and recent enrollments sit in a `Table` with fault domain name + provider `Tag`, intended role `Tag`s, status `StatusPill` (`pending` as `busy`, `enrolled` as `ok`, `revoked`/`expired` as `idle`), and expiry `<LocalTime>`. Pending rows carry a `RowActions` menu with a destructive "Revoke" item that opens a confirmation `Dialog` (`DELETE /api/admin/nodes/enrollments/:id`) and restores focus via `returnFocusToRowActions` on cancel (`forgetRowActionsOpener` once revoked).
- **The Server detail page (`/admin/hosts/[hostId]`).** Follows "Detail page": `PageHeader` with unified status pill and mode/backend tags, then `Tabs` (Overview, Allocations, Services and security).
  - **Hardware, security review, and multi-node/NAT overview facts.** The Configuration `Panel` holds the full hardware specifications, hosting mode, security review status, and multi-node topology/network `Facts`—Cluster, Fault domain, Node Roles (`Tag`s), Fencing Epoch (`font-mono`), Transport Mode, Network exposure as a neutral `<Tag>` (never a `StatusPill` with `warn` tone on a valid NAT config), `privateIpv4` and `publicIpv4` (`font-mono`), WireGuard IP (`font-mono`), WireGuard endpoint (`font-mono`), and Outbound Tunnel connection status (`StatusPill`: `ok` when connected or `local-uds`, `warn` when `remote-outbound` is disconnected)—paired with an **Edit topology & network** action opening `HostTopologyDrawer`, a **`HostDrainPanel` (`components/admin/host-drain-panel.tsx`)** between *Network & topology* and *Danger zone* (displaying hosted sites count, `draining` status as `warn` tone and `drained` as `idle` tone, **Drain & evacuate** confirmation `Dialog` calling `POST /api/admin/hosts/:hostId/drain` with optional peer worker and S3 target `<NativeSelect>` pickers and live `<OperationTimeline>` progress polling `/api/bff/hosts/:hostId/operations/:opId`, and **Resume server** confirmation `Dialog` calling `POST /api/admin/hosts/:hostId/resume`), plus a separate danger `Panel` (`border-down/30`) for **Remove node** (without repeating the configuration facts in a duplicate panel).
  - **`SharedReadinessPanel` (`components/admin/shared-readiness-panel.tsx`).** Mounted on the Services and security (`boundaries`) tab between the service panels and `HostDetailActions`. Displays `Facts` for `nodePoolId`, `diskQuotaBackend` (`xfs-pquota`, `zfs-refquota`, or `none`), overall readiness `StatusPill` (`ok` when ready, `warn` when gated, `idle` when unchecked), and last checked `<LocalTime>`, alongside a "Check readiness" / "Verifica idoneità" button (`ACTION_ICON.check`) calling `GET /api/admin/hosts/:hostId/shared-readiness`. When a report is present, renders the 5-gate ADR-0007/ADR-0053 diagnostics table (`Disk quota`, `cgroup v2`, `userns-remap & hardening`, `Isolated networks`, `Catalog-only policy`) with pass/fail `StatusPill`s (`ok` / `down`) and remediation guidance when failed (suppressing the empty state if a live probe error alert is shown).
- **Centralized admin API error resolution (`resolveAdminApiError`).** `apps/web/src/lib/admin-api-error.ts` provides a single error resolver used across infrastructure and site-placement forms and actions (`Registered servers`, `ClustersPanel`, `NodePoolsPanel`, `NodeEnrollmentPanel`, Host Topology/NAT drawer, Safe Delete dialog, `SharedReadinessPanel`, `EdgeTlsFleetPanel`, `EdgeDnsFailoverPanel`, `AdminNewSite`, `CreateSiteForCustomerDialog`). Given the active message bundle and an API error payload, it maps known infrastructure and placement `details[].reason` codes (and stale CSRF refusals) to localized EN/IT explanations, extracts `details[].field` markers so forms highlight offending fields with `aria-invalid`, and falls back to the API's sanitized `error.message` (with discrete monospace error code) rather than collapsing domain errors into a generic validation sentence.

## The Applications pages

Status: built in step 6, group 4, extended with multi-node site placement and remote host visibility in FEAT-74, and extended to remote Application Stacks in FEAT-75. `apps/web/src/app/admin/sites/page.tsx` with `components/admin/sites-table.tsx`, `components/admin/site-placement-select.tsx` and `customer-site-limits.tsx`, the domains page, and `apps/web/src/app/admin/apps/[stackId]/page.tsx` with the components in `components/app-stacks/`.

- **The list** is a `PageHeader` (a "New application" link to `/admin/sites/new` as its action, matching the Health page's task tile and the empty state), the alerts, a `Panel` of the customers' limits and a `Panel` of the applications. `/admin/sites/new` shows the unified catalogue of WordPress site types and published application templates, opening `/admin/sites/new/wordpress` (with an optional customer owner selector) or `/admin/sites/new/[templateId]` (the shared `AppWizard` with a required customer owner selector). The "older settings" filter is a button in the panel's actions; when the applications cannot be read under it, the alert says so, the table is not drawn (an empty one would say none runs older settings) and the way back stays.
- **Conditional `Server` column in `/admin/sites`.** Whenever the API provides `hostHostname` on any row (omitted only when absent from older APIs or fixtures), the applications table draws a `Server` column (`hidden lg:table-cell`) showing a `font-mono` link to `/admin/hosts/[hostId]` with an optional muted fault-domain caption underneath for **both** managed sites and Application Stacks, with a muted `"-"` fallback when `hostHostname` is absent.
- **Multi-node target server / node pool selector (`SitePlacementSelect`).** On `/admin/sites/new/wordpress`, `/admin/sites/new/[templateId]` (`AppWizard`), and in `CreateSiteForCustomerDialog`, a `<NativeSelect>` (`SitePlacementSelect`) lets administrators choose automatic placement, an active node pool, or a specific worker server. It renders only when ≥ 2 enrolled ready worker hosts exist (hidden on single-node installs), displays the matching server review summary row in both WordPress creation and `AppWizard`, surfaces localized placement refusals via `resolveAdminApiError` with `aria-invalid`, and routes `hostId`/`nodePoolId` field errors back to the Configure step.
- **Each WordPress row ends in a `RowActions` menu** named "Actions for {name}": domains; terminal while the site is ready or degraded; support view (disabled while another action runs); change owner; move to another server (when `hostId` is present and the site is `ready`, `degraded`, or `stopped`, opening `MoveSiteDialog`, which lazily reads `GET /api/admin/sites/:siteId/availability` on open to avoid N+1 requests on `/admin/sites`); update when its template has a newer version; retry when the API says so (a degraded site without that answer); a separator; delete, destructive. A stack row has no menu: its name is the link to the application's page.
- **Each customer's menu** offers Rename organization in a drawer with the same comparison and confirmation as Users. The other actions include the limit of sites, the limit of applications (when applications are on), the resource limits (when applications are on and the customer has a quota), a separator and the removal, destructive. Each item opens a dialog, which gives the focus back to the menu's button (`returnFocusToRowActions`).
- **An application's page** (`/admin/apps/[stackId]`) has the state and kind in the header and no link back (the sidebar is the way). The details are `Facts` in a panel, including the hosting server row (linking to `/admin/hosts/[hostId]`) when `hostHostname` is populated; the components are a table whose menu holds the terminal link and, for a standard component, the recreate item (disabled where the API would refuse it); the logs are a `LogView` with a reload button; each backup has a menu with the download (one item per place when it is kept in several), and none while its archive is being prepared.
- **A panel's description is one sentence;** the rest of the text is the first line of the body (`border-b px-5 py-3 text-caption text-muted`), as the backups hint is. The destinations panel shows an `ErrorState` when its read fails.
- **The actions column is drawn only when a row has a menu:** under the "older settings" filter every row is an application and the table has no such column.
- **The dialogs the menus open stay on while their row exists, and the parent keeps the `keyedSend` keys** (`CustomerSiteLimits`, `AdminAppStackComponents`), so closing and reopening one after a lost reply sends the same Idempotency-Key.
- **When applications are off,** `/admin/apps/{id}` shows a `PageHeader` and an `EmptyState` that says so in a plain sentence, with no flag name.
- **Guard.** The files are off both allowlists of `layout-rules.test.ts`. The tests read menu items from the element tree (`apps/web/test/menu-helpers.ts`), because static markup does not draw a closed menu.

## The Templates pages

Status: built in step 6, group 5. The ten pages under `apps/web/src/app/admin/templates/**`: the catalogue, the new site template, the site template's detail and edit, the new application template (YAML), the new one from an image, the Compose import, and the application template's detail and edit. `/admin/templates/apps` only redirects to the catalogue.

- **Every page is a `PageHeader` first.** The page's create or edit action is in its `actions`, with the icon of its verb from `ACTION_ICON` (see "Icons"), and there is no back button. The catalogue's "New template" is a single button; when the application templates are on, it is a dropdown that names the four kinds in words, because the trigger carries the verb's icon already.
- **The catalogue is one table in one `Panel`.** Both kinds of template are in it. The name links to its page, so the table has no actions column; the link is `hover:underline` with `FOCUS_RING`, like a host's name, and every name link on these pages is the same. Below `sm` it keeps the name and the status; the kind and the sites move out, and the default version shows from `md`. An archived row is drawn at 60 % opacity. With no rows the catalogue is an `EmptyState`.
- **The tab title** is the section's title on the catalogue and on the new, image and import pages, and the static section name (`m.admin.templates.title` or `m.admin.appTemplates.title`) on a record's detail and edit pages, so a name typed by an administrator never reaches `<title>`.
- **A detail page is a header and panels,** the pattern of "Detail page".
  - The header holds the template's name, its description as the subtitle and its states beside the title (a `Badge` for the state, a `Tag` for a built-in one). Its actions are what the whole template does: offer or withdraw it, duplicate it, and add a version or edit its content, with the primary action last. An archived template shows none of the actions that change it.
  - A "Details" panel holds the template's properties as `Facts`, and "Edit details" and, for a template that is not built in, "Archive" in the panel's `actions` (two buttons, the most a panel's header holds; on a phone the header is a column and they wrap under the title, so each label must fit a 360 px panel alone: both kinds of template say "Edit details", and the dialog it opens keeps the long title, "Edit name and description" for a site template and "Edit name, description and category" for an application template). Its description is the one sentence on what offering the template does. A built-in template's notice is a second sentence, so it is the body's first line, above the facts with a rule under it (see "Panel"). Archive is a destructive button with the `archive` icon, and it asks for confirmation in a dialog.
  - A "Versions" panel is a table: the version number links to its page (the same link classes) and carries the Default `Tag`, the date is a `time` with `dateTime` and `suppressHydrationWarning` (the browser's time zone is not the server's), in a column that is `text-right tabular-nums`, its head too, and each row's actions are one `RowActions` in the last column (`w-12 text-right`, with a `sr-only` head). The menu holds what the version offers: open it, make it the default (`apply`, not on the default or on an archived template), and duplicate it or start a new version from it (`copy` or `add`). No version is deleted, so the menu has no destructive entry.
  - Below `sm` a table keeps the version, the Default mark and the row menu; the date and the counts are `hidden sm:table-cell`.
  - The application template's detail has a third panel for the stacks that use it, with an `EmptyState` when none does and an `ErrorState` when the read failed (a failed read is never an empty list, see "States"). Each stack's name in that table links to its page under `/admin/apps`, with the same link classes as the other name links.
- **The dialogs are forms.** The details dialog and the archive dialog follow "Dialog" and "FieldRow": the fields in `FieldRowField`, the cancel and the confirm without an icon, a refusal as an alert inside the dialog because the page is behind it.
- **The two edit pages are one form.** Saving on either of them creates a new version and leaves the one it started from unchanged, so both are headed the same way: the title is "New version of {name}" and the subtitle names the base ("Starting from version vN: saving creates a new one and leaves this one unchanged."), with the editor under it. The words are the site template's (`m.admin.templates.editor.versionTitle` and `baseVersion`), which the application template's page reuses; the slug is not in the header, because it is a field of the details dialog and not of a version.
- **The editors and the two importers are form pages** (see "Form page"), so each has a subtitle of one sentence. The two "new template" pages say what creating does: it saves the template with its first version. The YAML editor frames the source as a field: its hint says the size bound read from the contracts, its status line says whether the source parses, and the lines the check marks are drawn in `down`. "Check" comes before "Create" and "Save".
- **The Compose import's parameters table names each parameter on a phone.** It has three columns, the key, the label and who fills it in. Below `sm` the key column hides, as any phone table's secondary column does, and the key shows as a `font-mono text-caption text-muted` line under the label's input (`sm:hidden`), so a row is never an input with no name.

## The Certificates, Firewall and Registry logins pages

Status: built in step 6, group 6, and extended with per-Edge TLS fleet convergence and Two-Tier Edge DNS failover management in Milestone 3 (Wave 3.4). The pages are `apps/web/src/app/admin/certificates/page.tsx`, `firewall/page.tsx` and `registry-logins/page.tsx`, with their parts in `apps/web/src/components/admin/`. Each has a `PageHeader` and a tab title from `pageTitle`.

- **Filter bar.** A `Toolbar` above a table, inside the table's `Panel`, in a block at `px-5 py-4` over the table. The certificates' bar is a `NativeSelect` for the filter (a tab strip is 36 px, so it cannot sit among 34 px controls), a `NativeSelect` for the site, the search field (`sm:min-w-48`, so the bar is one row at 1280 px), "Cerca" and "Cancella la ricerca" as default-size buttons with the `search` and `clear` icons. It is a GET form, so it works without scripts. A reason that an action is off is a `text-caption text-muted` line under the bar, never a tooltip.
- **Certificates.** One `Panel` "Tutti i certificati" with one sentence for its description (the total, and that imported certificates are the ones bought elsewhere) and "Importa un certificato" (the `import` icon) in its `actions`. The bar's second select is the site ("Tutti i siti" clears it; it stays usable when the chosen site cannot be read). With a site chosen the button opens the import wizard of the customer's page for it; with none, it opens a dialog that asks for the site, keeps Continue busy until the page has the site, then opens the wizard (the wizard stays as it is, so import can be two dialogs). A certificate's state is a `StatusPill`; the table has no actions column, because a row has no action; its empty state is an `EmptyState` in a `p-5` block. The DNS provider is one `Panel` like the mail relay: one sentence as description, its state a `Facts` line (a pill and the sentence under it), then the form at `max-w-2xl` with Save on the right; Remove is in the panel's `actions` (outline, `delete` icon) once a provider is saved, and keeps its confirmation.
- **Manual DNS-01.** The Certificates drawer offers a separate `Panel` linking to the site list. In the administrator’s domain certificate dialog, “Get TXT record” starts or resumes an order independently of the automatic challenge selector. Show the record name and value in labelled read-only monospace fields with Copy actions, the verification deadline in local time and the manual renewal reminder. Keep both fields visible when DNS is still propagating. After issuance, include cleanup instructions and open the usual TLS confirmation only when the administrator chooses “Review and apply…”. The dialog scrolls on short screens.
- **`EdgeTlsFleetPanel` (`components/admin/edge-tls-fleet-panel.tsx`).** Mounted on `/admin/certificates` under the inventory. Displays fleet convergence `Facts` (`desiredGeneration` in `font-mono tabular-nums`, `convergedEdges / totalEdges`, and overall `StatusPill` `ok` when converged vs `warn` when pending/diverged), an outline "Sync Edge fleet" / "Sincronizza nodi Edge" button (`ACTION_ICON.refresh`, `POST /api/admin/edge/tls-sync`), and a per-Edge table with `hostname` (`font-mono`), `faultDomainId` (`hidden sm:table-cell`), `confirmed / desired` generation (`hidden sm:table-cell`, `font-mono tabular-nums text-right`), and convergence `StatusPill` (`ok` / `warn`) with optional `lastError` caption (`text-caption text-down`). Has no row actions column and renders `<LoadError>` instead of `<EmptyState>` when the read fails.
- **`EdgeDnsFailoverPanel` (`components/admin/edge-dns-failover-panel.tsx`).** Mounted on `/admin/certificates` below `EdgeTlsFleetPanel`. When status data is available from `GET /api/admin/edge/dns-failover/status`, it renders a compact live DNS adapter and auto-sync status bar above the table with a `StatusPill` (`live`+ready or `custom` as `ok`, `unconfigured` or `unsupported-provider` as `warn`), automated reconciler interval/paused summary, last automatic sync `<LocalTime>` (plus `lastAutoSyncError` when present, without `role="alert"`), and up to three recent auto-sync events (`hostname` in `font-mono`, outcome `StatusPill` `synced`=`ok` / `skipped-all-down`=`warn` / `error`=`down`, `<LocalTime>`, active IPs, and sanitized error without `role="alert"`). Below the bar, it lists Two-Tier Edge DNS failover records with `hostname` (`font-mono`, plus `lastError` caption without `role="alert"` when present), `mode` `Tag` (`Multi-A` / `Static A` and TTL, `hidden sm:table-cell`), `activeIps` (`font-mono`, `hidden md:table-cell`), `healthStatus` `StatusPill` (`healthy` as `ok`, `degraded`/`unknown` as `warn`, `down` as `down`) with `slaLevel` caption under it, and a `RowActions` column (`w-12 text-right`, omitted when no row has actions) holding "Sync now" (`POST /api/admin/edge/dns-failover/:recordId/sync`, 45 s BFF timeout, surfacing `lastError` as a `down` notice even on HTTP 200 and followed by a best-effort status refresh), non-mutating "Verify (dry-run)" (`POST /api/admin/edge/dns-failover/:recordId/verify`, 45 s BFF timeout, rendering a dismissible `Alert` `ok`/`warn`/`down` with zone name, planned vs remote IPs in `font-mono`, and `toCreate`/`toUpdate`/`toDelete`/`unchanged` breakdown), a separator, and destructive "Remove" (`DELETE /api/admin/edge/dns-failover/:recordId`, 45 s BFF timeout, with confirmation `Dialog` returning focus via `returnFocusToRowActions` on cancel and `forgetRowActionsOpener` on removal). Its "Configure DNS failover" / "Configura failover DNS" button (`ACTION_ICON.add`) opens a right-side `Drawer` (`PUT /api/admin/edge/dns-failover`, 45 s BFF timeout, surfacing `lastError` as a `down` notice even on HTTP 200) where the operator selects cluster, customer organization, hostname, failover mode (`managed-multi-a` for full cross-provider HA vs `static-single-a`, which displays an `Alert` `variant="warn"` explaining that Worker failover works behind the Edge while cross-provider Edge failover requires delegated DNS or Multi-A), TTL (defaulting to `60` s, the minimum custom TTL on Cloudflare Free/Pro/Business, Hetzner DNS, and OVH; lower values such as `30` s apply to Cloudflare Enterprise or self-hosted zone files), and optional target Edge nodes (`ChipToggle`). Renders `<LoadError>` when the initial read fails.
- **Switching a thing on and off.** The state is a `StatusPill` and the action is a verb in the row's menu: a port shows "Open" or "Closed" as a pill, and its `RowActions` says "Apri" or "Chiudi", never the state. Closing a port asks for a confirmation through `useConfirmAction`; opening a port and lifting a block ("Sblocca") happen at once.
- **Firewall.** Panels for the base rules (with "Applica le regole di base" in the `actions`; loaded, a one-sentence description and the rest in the body, otherwise a `warning` `Alert` in the body with what to do), the always-open ports (a list with its note in `text-caption`), the ports and the blocked addresses (the table's empty state is an `EmptyState` in a `p-5` block; the "since" column is right-aligned with `tabular-nums`).
- **Registry logins.** The header is drawn whether the feature is on or off; off, the page shows its `PageHeader` and then `FeatureOff` (the warn alert), see "A feature that is off". The count and the date columns are right-aligned with `tabular-nums`, and "Prova" has the `check` icon. The breadcrumb names the page even when the sidebar hides its entry.

## The Email, Backups and Notifications pages

Status: built in step 6, group 7, and extended with cross-host S3 restore and remote worker S3 target probes in FEAT-75. The pages are `apps/web/src/app/admin/mail/page.tsx`, `backups/page.tsx` and `notifications/page.tsx`, with their parts in `apps/web/src/components/admin/` (see "Where each part lives").

The three pages of the sidebar's Services group. Each has a `PageHeader` (title and one sentence), `space-y-6` between its blocks, and a tab title from `pageTitle` (the page's name, then the panel's). A form is a `Panel` with its body at `px-5 py-4` and the form itself at `max-w-2xl`, with `space-y-4` between its fields, so a line of fields does not run across a wide screen.

- **Email.** Three panels. The settings panel has a `Facts` line for the state of the relay (a `StatusPill`: `ok` working, `down` stopped, `idle` not read or not set up, `busy` starting, `warn` not started) and, under a rule, the form; Remove is an outline button in the panel's `actions` with the `delete` icon, shown only once a relay is saved. The port is a `NativeSelect` (`max-w-xs`), the sender's help lines are `text-caption text-muted` and Save closes the form at the right (`flex justify-end`) with no icon. The test panel is one `FieldRow` (the address and the Send button, which is the form's own submit and has no icon). The failures panel is a table when there are some, with the time hidden on a phone (it goes under the recipient) and the problem too (it goes under the state pill, in `text-caption text-muted`, in a block that is `sm:hidden`: the pattern of the channels' deliveries table), and an `EmptyState` in a `p-5` block when there are none.
- **Backups is one page and three views,** told apart by `LinkTabs` ("Destinations", "Policy", "Lost server"; see "Tabs") at `?tab=destinations`, `?tab=policy` and `?tab=recovery`. The tab title is the page's, not the view's: the tab is on the strip, and the page the person is on is Backups. A view the person is not on is not read.
- **The key warning is one note, once.** The Destinations view starts with `BackupKeyNotice`: an `Alert` of the `warning` tone, `role="note"` with a `KeyRound` icon, that says which file to copy in one sentence and puts what the key protects behind a `Disclosure` (see "Disclosure"). It is not `role="alert"`: it is read once, and it is not a failure. No Backups page opens on two alerts.
- **"Not available" replaces the page.** On a server that cannot make backups, every tab shows the header, the tabs and one `EmptyState` (the `ArchiveX` icon) that says so, and nothing else: no key notice, no form that cannot save, no test that cannot run, no destinations, no policy and no recovery steps. Each tab reads the settings to know it (`BackupNotAvailable` draws the block). A settings read that fails says nothing about it, so the tab keeps what it can show.
- **The state is a panel of `Facts`:** one fact for the sites' backups and one for the panel's own copy, each with a `StatusPill` (working, local only, test failed, not set up for the destinations; made, never, failed for the panel's copy) and a line of context under it.
- **The S3 destination is a `Panel` with the form in it.** Remove is in the panel's `actions` (outline, `delete` icon), once a destination is saved; Save closes the form on the right; the warning that a change will start the copies again is a `warning` `Alert` above Save. The connection test is its own panel, with its button in the `actions` and the `check` verb's icon (see "Icons"): it is a check of the connection, not a message sent.
- **The sites' backups are a table in a panel,** with the panel's description saying the total size. The columns follow the rules of "Table": the name and the state stay on a phone, the owner at `md`, the size at `sm`, the dates at `lg` and `xl`; the size and the two dates are right-aligned with `tabular-nums`, head and cell alike; the dates carry `suppressHydrationWarning` on the cell whose only text is the date. The state is a `StatusPill` (`ok` for made, `down` for failed, `warn` with an icon for partial, `idle` for never), with the problem under it in `text-caption text-down`.
- **Each site row has one `RowActions`** ("Actions for {site}"): "Back up now" (or "Try again" after a failure, with the `retry` icon), then a separator, then "Restore" in the destructive tone, only once the site has a copy. A row that is busy, or a page with no destination, disables the item and does not hide it. Restore opens `RestoreBackupDialog`, which returns focus to the dots (see "RowActions"). When ≥ 2 enrolled ready worker hosts exist and an S3 copy is available, the admin `RestoreBackupDialog` offers an optional destination worker `<NativeSelect>` for cross-host disaster recovery restore (defaulting to in-place restore on the same server).
- **The destinations table** (a `Panel` of its own, with one sentence as its description and the second as the first line of its body, `px-5 py-4 text-body text-muted`: a description is one line) has the name with a `Tag` for a legacy one, the kind as a `Tag` from `sm`, the state as a `StatusPill` with the last test under it and the two switches (in use, offered to customers), and the number of copies at `md`. A row's menu has "Archive" (the `archive` verb, not `Archive`, which is the sidebar's icon and means making a backup; see "Icons"), a separator and, only for a destination that is archived or unused, "Delete" in the destructive tone. A row with neither has no menu, and its cell is empty. When ≥ 1 enrolled ready `remote-outbound` worker exists alongside a live S3 destination, `BackupTargets` renders a `<NativeSelect>` host picker above the table and offers an S3 "Test connection" action in `RowActions` to probe S3 connectivity from the selected remote worker without touching host backup keys, reporting remote probe outcomes inline without overwriting the control plane's `lastTest`.
- **The local destination is a `Panel`** that exists only where the server offers it. Its description is one sentence and the second sentence is the first line of the body (`px-5 py-4 text-body text-muted`, the same as the destinations panel and the lost-server view); the line gives the 16 px above the warning, which is why the warning's block has no top padding of its own. Initialise and Test are in its `actions`, with their icons. Its warning (the disk must be separate from the server's) is a `note` `Alert`. Once saved its figures are `Facts`, and a low-space warning is a `down` alert under them; before it is saved, the body is one `FieldRow` with the name and the Add button.
- **The policy view is two panels** (the sites' default and the panel's own copy), each a form in a `Panel` at `max-w-2xl`: the hour is a `NativeSelect` (`max-w-md`) that names the time in UTC and in the person's own zone; the destinations are a `fieldset` with a `legend` that looks like a label (`text-label font-medium text-text-2`) and a hint under it (`text-caption text-muted`); Save closes the form on the right. With no live destination the view is one `EmptyState` and no form: there is nothing to choose.
- **The lost-server view is one `Panel`** with a one-sentence description (the second sentence is the first line of the body, `px-5 py-4 text-body text-muted`) whose body is steps divided by `divide-border-soft`: the key, then one step for each live S3 destination and each live local one, each with its own title (`h3`, `text-body font-semibold`) and the real command with the destination's own details filled in. A command is a `pre` on `surface-2` in `font-mono text-body`, scrolling sideways when it is long, never wrapping. The recovery drawer opens with a managed key coverage alert and a kit download form. Use two masked password fields, an authenticator code field and one download button. Clear secrets after each request. Keep the command panel read-only and omit archived destinations. A kind with no destination says so in one muted line.
- **Notifications** is `PageHeader` with one sentence under it, then the shared channels (see "Sign-in and account pages") in a `max-w-3xl` block under the header, aligned left. The header is outside the block, so the title and the sentence keep the page's width, and the channels are as wide as on the customer's page, so the two look alike.

## The Users, Activity log and Logs pages

Status: built in step 6, group 8. `apps/web/src/app/admin/users/page.tsx`, `audit/page.tsx` and `logs/page.tsx`, with `components/admin/audit-filters.tsx` and `audit-table.tsx`.

- **Users.** A `PageHeader` with the title and one sentence. "New administrator" (outline) and, while the panel has no customer, "New customer" are default-size buttons with `ACTION_ICON.add`, in the header's `actions`; a dialog's confirm button has no icon and the primary button is last. The table is in a `Panel` ("All accounts").
  - **Account changes.** `LinkTabs` select All, Requests (`?tab=requests`) and History (`?tab=history`). The Requests tab includes the number awaiting review. The sidebar’s Users link includes the count when positive. A failed count leaves the label alone. Requests awaiting mailbox verification are hidden from reviewers.
  - **Review.** The shared change table shows the affected account or company, field, time and a status pill. The drawer compares Before and After and shows the reason, scope and deadline. Approval takes a second explicit confirmation, with a fresh administrator code for email changes and a warning about session revocation. Rejection requires a reason. History includes direct administrator edits and shows the reviewer in the drawer. Values and reasons disappear after 90 days.
  - **Direct correction.** The edit drawer shows the full name and language first, then associated companies and finally the sign-in email. Changing a customer name or company name previews the comparison and who is affected before confirmation. Each active company has its own form and suspended companies stay read-only. Immediate email corrections require matching entries and a new code. The warning explains who will control sign-in and password recovery. A change to another administrator’s address still requires their approval and mailbox verification.
  - **Enter as customer.** The first item in an active, unlocked customer's `RowActions` uses `ACTION_ICON.external`. It requires an active membership and works before the customer's first sign-in. The dialog names the user and email, states the 60-minute limit and explains what goes in the activity log. Two labelled `NativeSelect` fields show the organization and reason. A single organization is preselected. Multiple organizations and the reason require an explicit choice. An optional single-line note and the administrator's six-digit verification code precede the confirm button. Closing the dialog returns focus to the row.
  - **Active access.** The new tab opens on the customer's applications. Users keeps a warning row above the table, aligned with the cells (`px-5`). It shows the same identity and countdown as the customer tab with a "Revoke access" button that still works after that tab closes. The menu action stays disabled until access ends.
- **Activity log.** A `PageHeader`, then one `Panel` holding, from the top: the filters in `p-5`, the table, the pager.
  - **The filter row** uses labelled 34 px controls for organisation, action, activity, from and to. The two search fields have `min-w-48`. The row wraps with `flex flex-wrap items-end gap-3`. “Clear filters” (outline, `clear` icon) and “Apply” (primary, `filter` icon) sit on the right with `sm:ml-auto` and take their own line on a phone. Clear empties all five fields immediately, including unapplied edits, and returns to the first unfiltered page.
  - **Customer impersonation.** The Activity `NativeSelect` defaults to “All activity”. Choosing “Customer impersonation” (“Accesso come cliente”) includes attempts to start a session, actions taken as the customer and session endings. The filter stays in the address across pages. “Who” shows the administrator ID followed by the customer user ID, each under its own label. On a phone both appear in the Action cell.
  - **The table** has "Action", "Who", "Organisation", "Subject", "Time" and the actions column. "Action" is the phrase from `m.admin.audit.actions` with the code under it; a code that map does not know is shown as the code (`auditWord` in `lib/audit-text.ts`, which ignores names from `Object.prototype`). "Subject" is the kind from `m.admin.audit.targets` as a word, the id under it. "Who" is the actor's type as a word (User, System, Service account, from `m.admin.audit.actorTypes`; an unknown type shows as it is) with the id under it: the event does not carry the actor's name. "Organisation" is drawn only when some row has one, and says "None" for a row without. A denied or failed attempt is written under the action's own code, with `details.outcome` saying which, so the Action cell carries a `StatusPill` beside the phrase: "Denied" in `warn`, "Failed" in `down` (any other outcome or shape shows none, and the pill stays on a phone). The row's menu is named by the phrase and the event's id ("Actions for the event Site created, aud_1"), so no two read alike. A row written when work is queued (a site's software update, a data refresh) says it was started. The time is right-aligned with `tabular-nums`, and is a `<time>` with `suppressHydrationWarning`, because the browser's zone is not the server's. On a phone the table keeps the action, the time and the menu.
  - **The details** are not a column: the row's `RowActions` has "Show details", which opens a Dialog with the event's JSON in a `LogView`, and focus returns to the row's three dots.
  - **The pager** is under the table (see "Pager").
- **Logs.** A `PageHeader`, the sites-failed alert above the panel, then one `Panel` ("Read a log"): its description is the sentence about the services, its link goes to the Activity log. The body starts with a `FieldRow` (the source and the line count as `NativeSelect`s with labels above, "Show" at the end, 34 px), then the note about sites, then the log (`SiteLogs` or the choice prompt).
- **The tab titles** are `pageTitle` of each page's title (see "Branding").

## The customer's lists and wizards

Status: built in step 6, group 9. The pages are `/apps`, `/apps/new`, `/apps/new/[templateId]` and `/sites/new` (`/sites` only redirects), with their parts in `apps/web/src/components/app-stacks/` and `apps/web/src/components/customer/`.

Every page has a `PageHeader` and a tab title from `pageTitle`. The list pages carry "New application" in the header's `actions` with the `add` icon; the wizards carry no action.

- **The list** is one bordered `section` named by the page's title (`aria-label`), not a `Panel`: a panel's title would repeat the header's. The name links to its page; the type is a `Tag`; the web address is an external link with the `external` icon, opened in a new tab. A column that no row can fill is left out, never drawn as a column of dashes, and one unknown cell is empty. The type and the address join the name and the status from `sm`, the date (`text-right tabular-nums`) from `md`. An empty list is an `EmptyState` with one sentence and the create action.
- **The catalogue is a grid of `CatalogCard`s** (`apps/web/src/components/app-stacks/catalog-card.tsx`), `gap-5 sm:grid-cols-2`. One card is one template and the whole card is its link, so each entry has one action and no button inside it: the card's accessible name is the short "Choose {name}" (`aria-label`), and its description and facts are its accessible description (`aria-describedby`), so a screen reader says the name first and then what the template is. It shows the name and a `Tag` for the category, one line about it, and under it the facts in `text-caption text-muted-2` (the parts it runs and the resources, then whether it keeps data, has a web address and its version). A `TaskTile` cannot hold the tag and the facts, which is why the card is its own part. The sentence about isolation is the page's subtitle, said once. The filter is a `Toolbar` of full-size buttons in a `role="group"`.
- **Recover a deleted application** appears in a `CatalogSection` below the catalogue when the active customer has usable copies. The labelled `NativeSelect` lists the original name, local date and size when known. A second field names the new application. The form explains that the private installation keeps the original version and credentials. It opens Data and backups, where the original name identifies the selected copy in both its row and the restore dialog. Restoring still requires typing the new application's name.
- **A wizard** follows "Form page": the `PageHeader` (the template's name) keeps the page's width and the steps and the form under it are one `max-w-3xl` block, left-aligned, never `mx-auto`. WordPress creation (`/sites/new`, `SiteWizard`) follows the same five-step wizard (`choose`, `configure`, `domains`, `review`, `install`) as application templates (`AppWizard`), with `RoutePasswordSuggest` beside the password field's show/hide button and a review summary that never shows the password in clear text. Its steps are a numbered ordered list: a number in a ring for each step, a tick for a done one with a visually hidden word, and `aria-current="step"` on the current one. A field has its label above it, its help under it, and an error that takes the place of the help; a list of fields is `space-y-4`. A short list is a `NativeSelect`. Options that only some people need are a `Disclosure` (the site form's "Advanced", which a refused PHP version opens). A line of a field and a button, such as an address and its remove button, is a `FieldRow`, so the button is level with the field; "Remove" and "Add an address" take the `delete` and `add` icons, as the same buttons do in the Templates forms. A refusal is a destructive `Alert` with `role="alert"`, as on the site form. The password's show button is an icon button in the field's row, 34 px, named "Show password" or "Hide password". Buttons sit at the form's end, "Back" first and the primary last, and the primary has no icon.
- **When applications are off** (or a support visit is on), the pages show `FeatureOff` with the page's title (the application's pages use the list's name, "Your applications", or "Applications" in a support visit, the same title as their failed read, see "LoadError"; the wizard: "Choose an application"; `AppsUnavailable` takes it as `title`): the header, then the plain sentence, and no control (see "A feature that is off").

## The customer's site pages

Status: built in step 6, group 10a. The pages are under `apps/web/src/app/(customer)/sites/[siteId]/` (the layout, the Overview, `domains`, `files`, `files/sftp` and `logs`), with their parts in `apps/web/src/components/customer/`.

- **The site's header is drawn once, by the layout.** `layout.tsx` draws the page's one `PageHeader` for every page of the site: the title is the site's name, the status is the site's `StatusPill`, the certificate pill of the main address and, while another address waits for its DNS, the DNS-waiting pill, and the actions are "Visit" (the `external` icon) and the type's admin link ("Open WP Admin" for WordPress). The same model is the application's. A sub-page draws no `PageHeader` and no `h1` of its own: its blocks are `Panel`s, whose titles are `h2`, and a page of one form or one list says what it is in the Panel's title. The tab title still names the page (`pageTitle`: "Web addresses", "Files", "SFTP access", "Logs"). The Domains tab reads the header again (`router.refresh`) when the main address or its certificate changes, as before.
- **The Overview's "Stato" Panel holds the power actions.** Start, Restart and Stop are the Panel's `actions`, and only those the status allows are drawn: a stopped site has Start, a running site has Restart and Stop, a busy site has none. Every button of the card is disabled while a request is on its way, the Delete one too. During an admin support visit only (never exposed to customers), when the single-site admin read (`GET /v1/admin/sites/:siteId`) provides hosting server placement metadata, the "Stato" Panel appends a top-bordered `<Facts>` row inside the panel (for both PHP sites via `SiteActions` `statusExtra` and non-PHP sites) showing the hosting server (`Server` / `Server` with the `font-mono` `/admin/hosts/[hostId]` link and optional fault domain context); outside a support visit or when absent, it is omitted. Likewise exclusively during an active admin support visit, when `GET /v1/admin/sites/:siteId/availability` succeeds, the Overview renders a full-width **`SiteAvailabilityPanel` (`components/admin/site-availability-panel.tsx`)** below the Status overview showing `Facts` for availability tier (`Tag`), current server link + fault domain, healthy worker count, fencing epoch, and warm-failover S3 sync details (`warmFailoverTargetName`, interval, `<LocalTime>` last sync), an **External services** subsection listing bound external services (name, kind `Tag`, mode `Tag`, `envPrefix` `Tag`, and an **Unbind** button outside tables calling `DELETE /api/admin/sites/:siteId/managed-services/:managedServiceId`), a compact **Register external service** secondary button when `clusterId` is available (opening a right-side `Drawer` for registering an external `mariadb-ha`, `s3-ha`, or `valkey-ha` service via `POST /api/admin/sites/:siteId/external-managed-services` with `mode: "external"`, clearing write-only secrets immediately on submit/close, and refreshing availability so the new entry is immediately selectable), a compact `<NativeSelect>` + **Bind** control (`POST /api/admin/sites/:siteId/managed-services`) when eligible unbound external services exist, and—when replicas are present—an **Active replicas** table (`Replica`, `Server` link to `/admin/hosts/[hostId]`, `Fault domain`, `Role` `Tag`, `Status` `StatusPill`). Its two header buttons are **Configure availability** (opening a right-side `Drawer` for `PUT /api/admin/sites/:siteId/availability` with `single`, `warm-failover`, and `active-active` tier selection, tier-specific policy requirements `Alert` `variant="warn"`, S3 target `<NativeSelect>` annotated by fault domain, and sync interval `<NativeSelect>`) and **Move to another server** (opening the reusable **`MoveSiteDialog`** calling `POST /api/admin/sites/:siteId/move` and following progress via `followOperation`; disabled for `active-active` sites with a muted `border-b` hint line at the top of the panel body explaining that the site must be downgraded to single server or warm failover first). The progress card, the outcome line (`aria-live`) and the activity sit around the grid.
- **The danger Panel.** Delete is the destructive button in the actions of a Panel with the danger title ("Danger zone"), whose description says that it cannot be undone. The Panel's border is `border-down/30`, the border of the `down` tone (see "Alert"), and nothing else is tinted. The confirm is the `DeleteSiteDialog`.
- **The web addresses table keeps one row height.** A row is the address (a link out, with the hint as a muted caption under it), its state `Badge`, its use, and the row's `RowActions` (see "RowActions"): "Make main" where allowed, "Certificate…" (only where the dialog holds a control: the administrator's challenge or certificate actions, a customer's choice of source or imported certificates; a row with nothing to change has no such item, and its badge and progress tell the state), "Check now", and, last after a separator, "Remove" for an address that is not the main one. The certificate dialog holds what the row used to carry under it: the choice of Let's Encrypt or an imported certificate, the certificate buttons, the administrator's challenge select and the eviction offer. A refusal of anything the dialog sends is shown inside it (not also on the page behind). It is controlled by the page and returns focus to the row's three dots (`returnFocusToRowActions`); choosing an action that opens a confirm or the import wizard closes it first, and those return focus to the row's dots too. The lines that say a certificate is being applied or has failed stay under the address as captions (`role="status"` and `role="alert"`).
- **`CopyValue` in `Facts` and tables.** A value the person pastes elsewhere (the SFTP host and port, the address records' value) is shown in full with a `CopyValue` beside it, whose label names what is copied. It is not an icon of the `copy` verb on a button of the page's own.
- **SFTP.** A Panel of `Facts` (protocol, host, port) with the intro as its description (one sentence) and the user name hint under it; the server's fingerprint is a `Disclosure`. The users are a table in a Panel with one `RowActions` per user (password, then Delete after a separator). Where SFTP is not offered the page is `FeatureOff` with no title (the layout has the `h1`).
- **The upload list is a `Panel`** (the Files page and the WordPress import): Cancel all or Close in the `actions`, with `ACTION_ICON.stop` and `ACTION_ICON.clear`, and one `RowActions` for each file (named "Actions for the upload of {name}"; Cancel with `stop`, Try again with `retry`) in a `divide-y divide-border-soft` list, with the progress bar under the name. The large-file hint is the body's first line (`border-b px-5 py-4 text-body text-muted`). On the Files page its title is an `h2`; in the import it sits in a step whose title is an `h3`, so it passes `headingLevel={4}` (`UploadList` hands it to `Panel`).
- **Size limits.** Certificate import and file editing use the limits enforced by their validators. Both languages display them with `formatSize`, like the file list.
- **The files toolbar and row menu.** The toolbar has Upload, New folder (`add`) and, for the selection, Move (`move`), Compress (`compress`, not on an application's volume) and Delete; Reload (`refresh`, an icon button) sits beside the path. A row's `RowActions` menu has Download (only for a file), Edit (only for an editable file), Rename, Extract (only for an archive) and, last after a separator, Delete (absent for a protected entry). A row's Delete acts on that row alone and leaves the selection as it was; after a delete the stored focus opener is cleared (`forgetRowActionsOpener`). The "last changed" column is `text-right tabular-nums`, and the focus rings are `FOCUS_RING`.
- **The logs page** passes its title to `SiteLogs` as `heading`, so the heading and Reload sit on one row.
- **New verbs.** `compress` is `Package` and `extract` is `PackageOpen` (see "Icons"); New folder takes `add` and has no verb of its own.
- **Pages restyled with the layout in group 10b:** the Databases, Backups and WordPress pages and the WordPress import (see "The site's databases, backups and WordPress pages").

## The site's databases, backups and WordPress pages

Status: built in step 6, group 10b. It sits next to "The customer's site pages" (group 10a), which draws the header these pages sit under. The site layout draws the page header, so these pages have no `PageHeader`: each is one or more `Panel`s with an h2 title, the main action in the panel's `actions` (two buttons at most), and a tab title from `generateMetadata`. A feature that is off (backups, databases, WordPress tools, the import) is `<FeatureOff>` with no title, in one wording ("... isn't available on this server yet. Ask your hosting provider."); a page whose data cannot be read is `LoadError`; a refusal (403) is a destructive `Alert`. The two groups are one family: the layout, the header and the site's other pages are in "The customer's site pages". No new `ACTION_ICON` verb was needed.

- **Database errors.** On the Databases page and in its dialogs, a confirmed server fault directs the customer to their hosting provider. Temporary outages and uncertain changes keep the retry guidance. A partial grant update keeps its warning even if the list cannot reload.
- **Databases.** `Facts` list the site's database and user by name only (the data holds no host or port) under the panel "The site's database", described in one sentence. The page's intro is the first line of the databases panel's body (so a site without a database still shows it), a note line like it is `border-b px-5 py-3 text-caption text-muted`. That panel, the databases, the database users and phpMyAdmin are four panels; a note a panel needs is its description or the first line of its body, never loose text between panels. A database row has a `RowActions` menu with Delete (destructive). A user row has Grants, Reset password, a separator and Delete (destructive).
- **Backups.** One panel with Back up now in its actions and a table. The date column is right-aligned and tabular; kind, size and expiry hide on narrow screens, and the status cell repeats the expiry as a line. A row's menu has Download (or Prepare download, when the archive is not ready) and Restore, never Delete. A ready archive downloads through a temporary anchor because a menu item with `href` is a link. The Prepare download item points at the "only one download is kept" sentence, a note line at the top of the panel body, with `aria-describedby`. Not available and not set up are `FeatureOff` sentences with no panel (the 200 answer `available: false` is the usual one). The source select keeps its own label inside the status cell. The restore and prepare dialogs return focus to the row's menu button (`returnFocusToRowActions`).
- **WordPress.** The versions are `Facts` (core version, available, last checked). Check now and Update all are the panel's actions; a core update has its own Update button in a `Toolbar` (`border-b p-5`) as the body's first line (the panel rule for a third button). Plugins, themes and administrators are panels with tables; a plugin or theme row has a menu with Update only when it can be updated, and an administrator row has Reset password. An update or progress block is a panel titled by what it shows.
- **The import** is a wizard, as the rule for wizards says: a left-aligned `max-w-3xl` block, numbered steps as the ordered list of the wizard rule (a ring number, a tick with a hidden word for a done step, `aria-current="step"`, each step's body under its item and no box of its own, h3 headings under the page's h2; a step with nothing to show yet is a title only), a `Disclosure` for the choice only some people need (picking a file already on the server), a label above each field and its help under it, a field with a button as a `FieldRow`, the buttons at the end with the primary one last and without an icon, and a refusal as a destructive `Alert` with `role="alert"`. The import card on the WordPress page is a `Panel` with one action: Start (or Follow, while one runs).

## A customer's application pages

Status: built in step 6, group 11b, and extended with workload high availability and Tenant Managed Services in Milestone 4 (Wave 4.4). The pages are the six under `apps/web/src/app/(customer)/apps/[stackId]/` (overview, domains, data, tasks, settings, logs) and their parts in `apps/web/src/components/app-stacks/`. `apps/web/test/app-stacks-detail.test.ts` and `apps/web/test/ha-workloads-ui.test.ts` pin them.

- **One header, drawn by the layout.** `layout.tsx` draws the only `PageHeader` (the application's name, its status as a `StatusPill`, the part a site's header uses, in the `status` slot), then the alerts and the progress. A page draws no `h1`; its content is `Panel`s, each titled by an `h2`, and the `h3` of a row or card comes under it. The tab title is the static one from `pageTitle`.
- **Overview.** A "Stato" ("Status") `Panel` holds the actions: Start, Restart and Stop (the site's order), then Install or Reinstall, Upgrade and Rollback. There are more than two, so they sit in the Panel body, in a `Toolbar` as its first line, and only those the state allows are drawn (the others are not, and no `Toolbar` is drawn when none is allowed). `AppStackActions` draws the Panel itself and the release line is its child, so the notice and the error stay on the page when a refresh leaves no action to offer; the body, with the `aria-live` region at the end of it, is drawn only while there is a `Toolbar`, a line, a notice or an error, and a panel with none of them is its header alone. Then come the components, the connections and the resources, each its own `Panel`, stacked: unlike the site's Overview, the application's has no `md:grid-cols-2`, because its panels hold a `Toolbar` and tables that half a width would squeeze. For an application whose template declares `externalDatabases: false` (e.g., an application with a bundled database), the "Database esterni" ("External databases") `Panel` is omitted when it has no links, and when legacy links remain from an earlier version it shows only those links so they can be disconnected, with no connect form or catalog prompt.
- **Tables sit in a `Panel`** with a `RowActions` menu per row, by verb, the destructive item last after a `RowActionsSeparator`. Domains: make main, options, check, then remove. Backups: restore. Private values: replace or set. Tasks: run now, change schedule, show or hide runs. Connections: disconnect. Managed Services: rotate credentials and bind to application. A date is `text-right tabular-nums`; a state is a `StatusPill` or a `Badge`. A domain's options open in a dialog; a task's schedule and runs are drawn under the table, headed by the task's name (`h3` "Schedule of {name}", "Runs of {name}", the form labelled by it), outside the `TableCell`, so no `Button` sits in a cell (see "RowActions"). The domains' add form sits above the table, as a site's does, an address is an external link that opens in a new tab, and the certificate date shows under the address on a phone. A menu item that is off points at the visible reason (`aria-describedby`).
- **Settings** end with the danger `Panel` (`border-down/30`), as a site's: a description, the delete action in its header, an empty body. Every select is a `NativeSelect`, a button beside a field is a `FieldRow` or a `Toolbar`, and a long optional block is a `Disclosure`. Connection details are `Facts` with a `CopyValue` for each value (host, port, database and user).
- The application backup panel uses the API's `liveCopy` flag for the availability note, the manual confirmation and the nightly schedule. Only eligible running applications display the live backup text. All restore confirmations retain their downtime warning.
- **`WorkloadHaPanel` (`components/app-stacks/workload-ha-panel.tsx`).** Mounted on `/apps/[stackId]/settings` between `AppStackSettings` and the danger `Panel`. Displays `Facts` for the current HA Tier (`single`, `warm-failover`, `active-active` as a neutral `Tag`), desired replicas (`font-mono tabular-nums`), current Fencing Epoch (`font-mono tabular-nums`), and optional node pool, over a table of workload replicas (`replicaIndex` + hostname below `sm`, `faultDomainId` hidden `< sm`, `role` `Tag` hidden `< md`, `fencingEpoch` monospace right-aligned hidden `< md`, and `status` `StatusPill` across `ok` for `running`, `warn` for `degraded`, `down` for `fenced`, `idle` for `stopped`, and `busy` for `provisioning`). Has no row actions column, renders `<LoadError>` inside a `p-5` wrapper when the read fails, and provides a "Configure availability" / "Configura alta disponibilità" button (`ACTION_ICON.settings`) opening a right-side `Drawer` (`PUT /api/bff/orgs/:orgId/app-stacks/:stackId/ha`) with plain-language `Alert` `variant="warn"` guidance stating that `active-active` requires externalized Managed Services and an off-node S3 backup destination in a distinct fault domain.
- **`ManagedServicesPanel` (`components/app-stacks/managed-services-panel.tsx`).** Mounted on `/apps/[stackId]/data` below `AppStackBackups`. Lists Tenant Managed Services in a `Panel` table showing `name` (with neutral `Managed`/`External` mode `Tag`, HA tier `Tag`, and bound prefix `Tag` when attached to the current application), `kind` `Tag` (`PostgreSQL HA`, `MariaDB HA`, `S3 HA`, `Valkey HA`, hidden `< sm`), `endpointHost:endpointPort` (`font-mono`, hidden `< md`), `credentialVersion` (`font-mono tabular-nums`, hidden `< md`), `status` `StatusPill` (`ready` as `ok`, `degraded` as `warn`, `stopped` as `idle`, `provisioning` as `busy`), and a `RowActions` column (`w-12 text-right`, omitted whenever no row has actions or updates are disallowed) with "Rotate credentials" (`ACTION_ICON.password`, calling `POST /api/bff/orgs/:orgId/managed-services/:serviceId/rotate-credentials` and returning focus via `returnFocusToRowActions`—using a 1-click confirmation `Dialog` for `managed` entries and an explicit credential-entry `Dialog` with write-only password/secret clearing for `external` entries) and "Bind to application" (`ACTION_ICON.add`, dialog calling `POST /api/bff/orgs/:orgId/app-stacks/:stackId/managed-services`). Its "Provision managed service" / "Crea servizio gestito" button (`ACTION_ICON.add`) opens a right-side `Drawer` (`POST /api/bff/orgs/:orgId/managed-services`) with a `Managed`/`External` mode `<NativeSelect>` that reveals kind-specific endpoint, TLS/path-style `ToggleSwitch`, and write-only credential fields (cleared immediately on submit or close, and never retained in idempotency ref state) when `external` is chosen. Renders `<LoadError>` instead of `<EmptyState>` when the read fails.

## The shell

Status: built in step 3. The grouped admin sidebar, the sidebar footer, the shared frame (`AppShell` and `Sidebar`), the top bar with its breadcrumb, the administrator's switcher, the customer's sidebar, switcher and breadcrumb, which the customer's layout mounts in the same frame (the old customer top bar and the site tabs are gone), the drawer that opens the sidebar below `lg`, and the Ctrl K search.

The shell is what stays on screen while the pages change: the sidebar with its switcher at the top and the menus in its footer, and the top bar with the path to the page. Its parts keep to the same tokens, type scale and focus recipes as the components.

### Frame

`apps/web/src/components/layout/app-shell.tsx` holds `AppShell`, the frame every shell page sits in, and `Sidebar`, what goes inside its `aside`. `apps/web/test/shell-frame.test.ts` pins them.

- **Slots.** `AppShell` takes `sidebar` (the content of the `aside`), `breadcrumb` (the left of the top bar), `search` (optional, the right of the top bar, after the region for the page's controls), `notice` (optional, a row between the top bar and the page) and the page as `children`. A page never writes a frame of its own: the admin layout and the customer layout (see "Customer frame") fill the slots, and an account page goes through the administrator's layout for an administrator outside a visit and through `CustomerLayout` for anyone else (a customer, or an administrator in a support visit).
- **Order in the markup.** The skip link, then the `aside`, then the top bar, the notice and the `main`. The skip link is an `a` to `#main`, hidden until the keyboard reaches it (`sr-only focus:not-sr-only focus:px-3 focus:py-2`, fixed at the top left over the sidebar, `bg-surface`, with `FOCUS_RING`; `not-sr-only` sets the padding to 0, so it asks for its own), so the first stop of the keyboard is the way past the navigation. The `main` has `id="main"` and `tabIndex={-1}`, so the link moves focus into it, and it carries `outline-hidden` because it is a landing place, not a control.
- **One `main`, one `aside`.** The frame writes the page's only `main` and only `aside`. A page or a layout that is given to the frame writes neither, and the `SidebarNav` inside the aside returns only its `nav`. Below `lg` the same sidebar also sits in the drawer (see "Drawer"), but a closed drawer writes nothing, and an open one is a dialog, not an `aside`.
- **Who scrolls.** The window scrolls the page. The `aside` is `sticky top-0 h-dvh`, so it stays in view, and `Sidebar` lets its navigation scroll on its own (`min-h-0 flex-1 overflow-y-auto`) when it is taller than the room it has, with the switcher above and the footer below it always in view. The footer's top edge (`border-t`) is painted only while the navigation overflows, as a cue that the list goes on above it: `Sidebar` watches the box with a `ResizeObserver` (the box and what it holds, `watchOverflow`) and makes the edge `border-transparent` while the list fits, so the footer never moves when the edge shows. The top bar is `sticky top-0 z-30` with an opaque `bg-chrome`, so the menu button and the search stay in reach while the page scrolls; it is under the overlays (dialog, menu and drawer are `z-50`), and the page sets `scroll-padding-top: 3.5rem` on `html` (the bar's 56 px, in `globals.css`), so a link to a place on the page lands below the bar and not under it. `Sidebar` also takes an optional `search`, a row under the switcher (`px-3 pb-2`) that the administrator's layout fills with the search trigger.
- **Measures.** The `aside` is 240 px wide (`w-60 shrink-0`) with `border-r bg-chrome`, and it is on the page from `lg` (1024 px) up only: below it the `aside` is `hidden` and the sidebar is in the drawer. The top bar is 56 px tall (`h-14`) and the column's full width, with `border-b bg-chrome`, so its ground and its edge reach both sides. Its row is in the same box as the page: `mx-auto flex h-full w-full max-w-360 items-center gap-3 px-4 sm:px-8` (the support banner has it too, see "Customer frame"), so from `lg` the crumb starts where the page's title does (below `lg` the menu button comes first and the crumb follows it), the search ends where the page's content ends at every width, and the page stays centred. The page is `mx-auto w-full max-w-360 flex-1` (1440 px) with `px-4 pt-7 pb-10 sm:px-8`. The column is `min-w-0 flex-1`, so wide content in a page never widens the frame.

### Customer frame

`CustomerLayout`, in `apps/web/src/app/(customer)/sites/customer-layout.tsx`, fills the slots for every customer page: the sites, the applications and the account pages. The `/apps` pages, the `/sites` pages and the account pages share one layout, `apps/web/src/app/(customer)/layout.tsx` (a route group, so it adds nothing to the address), and the pages in it are content only: the frame stays mounted when a person goes between the list, a site, an application and the account page, so the sidebar keeps its scroll and the focus stays where it was. No layout below it mounts a frame: the layout of the site pages (`app/(customer)/sites/layout.tsx`) holds their guards and the load error it answers for them, and nothing else. `apps/web/test/customer-nav.test.ts` pins it.

- **What goes in each slot.** The `sidebar` is a `Sidebar` with the customer's switcher at the top, the customer's navigation inside and the sidebar footer at the foot. The `breadcrumb` is the customer's. The `search` is the compact search trigger (see "Search"), and the whole frame is inside `CustomerSearchProvider`. The `notice` holds the banner for a support visit or customer impersonation and stays empty outside a visit. The old customer top bar and the site tabs are gone: the application's pages are rows of the sidebar and the path to the page is the breadcrumb.
- **The notice row holds the visit banner.** It sits between the top bar and the page, outside the `main`, so the page still has the only `main` and the banner is read before it. Its inner boxes (the text row and the error line) are the `main`'s box, `mx-auto w-full max-w-360 px-4 sm:px-8`, with the padding inside the box and none on the row, so the banner text starts where the page text does at every width (see "Shape and space").
  - **During customer impersonation** the notice holds `ImpersonationBanner`, sticky just below the top bar (`sticky top-14 z-20`). An opaque `bg-background` under `bg-warn-bg` keeps the text legible in both themes. The name, email and organization wrap above the countdown and small outline "End access" button on a phone. The countdown uses `tabular-nums` and `role="timer"` outside the identity's live region so each tick stays silent. Ending the visit, revocation and expiry all return the tab to Users.
- **When `/v1/me` fails** the frame still shows: the switcher names the product, the sidebar lists no application, and the frame's own branch draws `PageLoadError` in the `main` in place of the page. Every customer page is in the shared layout, which passes `pageHandlesLoadError`, so that branch is not reached: each page's own content fills the `main`. The Branding page keeps its heading and shows `PageLoadError` when the account or editor read fails. A missing or revoked grant still gives a 404. The other account pages keep working, because the password form and the notification settings do not depend on the customer's applications, and each `/apps` page shows `PageLoadError` itself. The page answers for its own read failure, and for the site pages the sites layout does, putting `PageLoadError` in the `main` in place of the page.
- **The account pages use the person's own frame.** `/account` and `/account/notifications` are in the shared layout (`app/(customer)/layout.tsx`), which gives an administrator outside a visit the administrator's layout and anyone else `CustomerLayout`, so neither role sees the other's chrome; an administrator who opens `/account/notifications` is sent to `/admin/notifications`. An administrator in a support visit gets the customer's frame, with the banner, on `/account` as on every page of the visit, and the page shows the administrator's own account (their name, their email and their password), not the visited customer's, inside that frame. The `/apps` pages and the sites layout send an administrator outside a visit away (through `getCustomerContext`) before the page is built, so the administrator's frame the shared layout chose is never shown on them, with one exception: when `/v1/me` fails for an administrator, the shared layout cannot see a visit, so on `/apps` and `/sites` it shows the administrator's frame with the load error in it, and no customer data.
- **The switcher shows `ctx.orgName`.** The layout works it out from `getCustomerContext`: the visited customer's name during a visit, otherwise the name of the selected company. A customer without one shows the panel's name (see "Branding"). For a customer, the footer's role line shows the same name; during a visit, the footer shows the administrator who is signed in, with "Administrator" as the role (see "Sidebar footer").
- **The footer is the same part as the administrator's.** `SidebarFooter` takes `who` set to "customer" for a customer and "admin" for an administrator in a support visit (see "Sidebar footer"). The impersonation tab omits the personal account footer and keeps the exit in the sticky banner.
- **Applications during a visit.** (A failed `/v1/me` on an administrator's session, `session.user.isServerAdmin`, is titled "Applications" too.) In a support visit the applications are the visited customer's, not the administrator's own, so each place that names the list says "Applications" ("Applicazioni") and not "Your applications" ("Le tue applicazioni"): the root of the path, the sidebar's row and its way back, the label of the switcher's menu, the search's row for the list, and the title of `/apps`, its tab and its table's name. Each takes the visit from what the layout already has (`ctx.support`: `visit` on the sidebar and the path, the switcher's `support`, `visit` on `CustomerSearchProvider`, and the page's own `ctx`), and nothing outside a visit changes. A new place that names the list reads the visit the same way. The other sections point here.

### Top bar

The top bar is a `header` of the frame: below `lg` the menu button that opens the drawer (see "Drawer"), then the breadcrumb on the left and, on the right (`ml-auto`), a region for the page's own controls (`data-slot="top-bar-actions"`) and then the `search` slot. The region takes no room while it is empty (`empty:hidden`), so it adds no gap before the search, and it is first because a page fills it after it has mounted: the search stays at the edge of the bar and does not move when the controls arrive. The customer's search trigger is the content of the `search` slot (see "Search"); the administrator's slot holds the same compact trigger with `lg:hidden`, so it is on the bar below `lg`, where the sidebar is a drawer, and gone from `lg` up, where the field is in the sidebar. The region is for how fresh the page is, and nothing else. The top bar has no title of its own: the page's `h1` is in the page.

- **The region holds at most two things,** in this order: when the page's data was read (a time), and one icon button that reads it again. The time is `text-caption text-muted tabular-nums` ("Checked at 15:42"). The button is `Button` in the `ghost` variant and the `icon` size, with the `ACTION_ICON.refresh` icon hidden from assistive technology and an `aria-label` that says what it does ("Check again"). No words on a button, no field, no menu, and nothing that changes data.
- **Everything else is elsewhere.** A record's state stays in the `PageHeader`'s `status` (see "PageHeader"), a section's own refresh in its `Panel`'s `actions`, and a page's actions, its refresh excepted, in its `PageHeader` (see "Rows and alignment").
- **`TopBarActions` puts them there.** `apps/web/src/components/layout/top-bar-actions.tsx`, a client component, pinned by `apps/web/test/top-bar-actions.test.ts`. A page renders `<TopBarActions>` with its controls as children, wherever it likes in its tree, and the part carries them into the region with a portal.
- **It draws nothing at first.** The server and the first client render draw nothing, so the markup agrees between them. After the page has mounted, an effect finds the region once with `document.querySelector` and sets it, and the children are drawn there. When the page unmounts the part sets the region back to none and React takes the children out of the bar, so a page's controls never stay on the bar of the next page. A page whose region is not in the document (a frame without the region) draws nothing.
- **The time is drawn from `lg`, in both frames.** Below `lg` it is `sr-only lg:not-sr-only`: a screen reader still reads it, beside the button, and the eye does not see it. `sm` is too early: the customer's search is 280 px wide from `sm`, and at 640 px the crumb would keep about 34 px. It is not folded into the button's `aria-label`: a button has one name, and the time is not part of what the button does. The region's time needs no `suppressHydrationWarning`, because the region is drawn only in the browser and the server never writes it. A date that a client component does render on the server carries it (the Health tables' date cells), as the only text child of its element: the server and the browser write it in their own zones.
- **The button says that it is reading.** It runs the refresh in a transition (`useTransition`) and is `aria-disabled` and `aria-busy` while it runs, because the time shows minutes only and a second click in the same minute would otherwise change nothing that can be seen or heard. It is not natively `disabled`: a disabled button that has the keyboard's focus loses it to the page's body, and the next Enter would do nothing. So a click does nothing while it runs, and the look of a disabled button is written on it (`aria-disabled:pointer-events-none aria-disabled:opacity-50`), as the `Button`'s own `disabled:` classes do not read `aria-disabled`. Health's is "Checked at 15:42" and "Check again", which calls `router.refresh()`.

### Drawer

`apps/web/src/components/ui/sheet.tsx` holds `Sheet`, `SheetTrigger`, `SheetContent` and `SheetTitle`, and `AppShell` uses them to show the sidebar on a phone. `apps/web/test/shell-drawer.test.ts` pins them.

- **Below `lg` only.** Under 1024 px the `aside` is `hidden` and the sidebar opens in a drawer from the menu button; from 1024 px the `aside` is on the page (`lg:flex`) and the button, the drawer and its overlay are `lg:hidden`.
- **The menu button** is the first thing in the top bar, before the breadcrumb: `Button` in the `ghost` variant and the `icon` size (34 px), with a `Menu` icon hidden from assistive technology. It is named "Open the menu" ("Apri il menu", `shell.openMenu`) and it is the drawer's trigger.
- **What it holds.** The same `sidebar` node as the `aside`, under a title that only a screen reader sees (`sr-only`, "Navigation", `shell.navigation`), so the sidebar is in the markup twice and only one copy shows at a given width. The ids of the two copies stay apart, because the group labels take theirs from `useId`.
- **Size and ground.** 288 px wide (`w-72`) but at most 85% of the screen (`max-w-[85vw]`), as tall as the window (`h-dvh`), fixed to the left edge (`fixed inset-y-0 left-0 z-50`) on `bg-chrome` with `border-r`, over an overlay of the `overlay` token (`bg-overlay`, the dialog's). It is an overlay, so it is the one shell part that carries a shadow (`shadow-lg`, as the dialog does; see "Shape and space").
- **It closes** on a navigation, on a pick in the search, on Escape, on a click on the overlay, on its close button, and when the window grows to `lg` (1024 px, Tailwind's own breakpoint, which the app does not override). The close button is an icon button (`X`, 34 px, `FOCUS_RING`) named "Close" from `common.close`, in a row of its own at the top right, above the sidebar, so it never covers the switcher.
  - **A navigation closes it, and going back does not open it again.** `useRouteBoundOpen(pathname)`, in `app-shell.tsx`, keeps the path the drawer was opened on and reports it open only while the current path is that one. It forgets that path on the first render at any other, as state adjusted while rendering and not as an effect. A link in the drawer changes the path, so the drawer is closed by the same navigation; so is a `router.push` from elsewhere in the shell. A link to the page that is already open changes no path, so that is not enough: the drawer's content has one click handler that closes it when the click is on, or inside, an `a[href]` (`closest("a[href]")`), so any link in the sidebar closes it, the one to the page already open included, and a link added later is covered with no second edit. The shell stays mounted in the layout while the page changes, so without the forgetting the Back button would bring the path round again and open the drawer, taking the focus and leaving the page inert.
  - **A pick in the search closes it, whether or not the path changes.** A pick to a row on the page that is already open (a customer's `#customer-<id>` on `/admin/sites`, a user's `#user-<id>` on `/admin/users`) changes no path, so the path alone would leave the drawer open over the row the pick came for. The search's context gives `watchPick(listener)`, which calls the listener at every pick, after `router.push`, and returns the function that stops it; `AppShell` registers one listener in an effect (`useSearch().watchPick`, once, because the function is stable for as long as the provider lives) that closes the drawer through the same ref as `closeWhenWide`. The drawer is closed through its own state, never by reading the page for it, and a pick closes it however the search was opened: the field in the drawer, the top bar's, or Ctrl K. A pick with the drawer closed (from either top bar, the customer's or the administrator's compact trigger, or any pick from `lg` up) closes nothing, because there is nothing to close. Closing the drawer releases the page behind it, so the row the pick came for is not under the overlay.
  - **Growing to `lg` closes it.** Without this, a tablet turned to landscape would hide the drawer (it is `lg:hidden`) but leave its dialog open, with the page inert and the focus held in a hidden panel. `closeWhenWide(mql, close)`, in `app-shell.tsx`, listens for the `change` of the `(min-width: 64rem)` query and calls `close` when it matches; it returns the function that stops listening. `AppShell` subscribes once, in an effect, and closes the drawer through a ref to the latest `setOpen`.
- **Focus.** It is a modal Radix dialog, with no `modal={false}`, `forceMount` or `onCloseAutoFocus` of its own: it keeps the focus inside while it is open, and gives it back to the menu button when it closes.
- **Motion.** The panel slides in from the left and the overlay fades, both in 200 ms (`duration-200` on the panel, `motion-safe:duration-200` on the overlay), only under `prefers-reduced-motion: no-preference`: every `animate-in`, `animate-out`, `slide-in-from-left`, `slide-out-to-left` and fade class carries the `motion-safe:` variant, so a person who asked for less motion sees the drawer appear and disappear with none.
- **Long names** are cut in the drawer as in the `aside`: the sidebar's own `truncate` inside a `min-w-0` box holds at 288 px, and at 85% of a narrow phone.

### Breadcrumb

`apps/web/src/components/layout/breadcrumb.tsx` holds `Breadcrumb`, which takes a list of crumbs (`label`, and an `href` that is null for a crumb with no page of its own). `adminCrumbs`, in `admin-shell.tsx`, builds the administrator's, and `customerCrumbs`, in `apps/web/src/components/customer/customer-breadcrumb.tsx`, the customer's.

- **Markup.** A `nav` named "Breadcrumb" ("Percorso"), with an ordered list in the body size. Between two crumbs there is a `/` in `text-faint`, hidden from assistive technology.
- **The last crumb is the page.** It is `font-medium text-foreground`; when it is not a link it carries `aria-current="page"`. A last crumb that has an address (an application's page, which is under Applications) is a link and does not carry the mark, because its page is not the one the person sees. The crumbs before it are `text-muted-2` and take `hover:text-foreground` when they are links. A last crumb that is a link takes `hover:underline`, since its colour is already `foreground`. Every crumb, a link or not, carries its full text as its `title`, so one that is cut with an ellipsis can still be read.
- **On a phone only the last crumb shows.** The others are `hidden sm:flex`: the path does not fit in the room the top bar has, and the page's own name is the part that tells the person where they are. Every label is `truncate` inside a box that may shrink (`min-w-0`), so a long label ends in an ellipsis and never pushes the actions away.
- **The administrator's path** is "Administration", a link to `/admin/hosts`, then the sidebar entry the page belongs to. The entry is the one with the longest address that stands for the page, found as the sidebar finds its current row, so the crumb and the highlighted row never disagree. The account page has its own crumb, "Account". A page that no entry stands for has "Administration" alone.
- **The customer's path** is the root, then the application, then its page. The root is "Your applications" ("Le tue applicazioni"), a link to `/apps`, or "Account" on the account pages. During a support visit the root is "Applications" (`CustomerBreadcrumb` takes `visit`, see "Customer frame", "Applications during a visit"). The application is named from the list the layout read, and is a link unless the person is on its overview. A site's page is named by the first part of its address after the site (Web addresses, Files, Logs and so on, the names of the sidebar's rows) and is a link when the address goes deeper than the page, as `/sites/<id>/files/sftp` does. "New application" follows the root on `/apps/new` and `/sites/new`, and Notifications follows Account. An application the list does not hold has no name, so its crumb is left out and the page's own crumb stays.

### Account switcher

The block at the top of a sidebar is a different part for each role. The administrator's is `AdminSwitcher`, in `apps/web/src/components/layout/admin-shell.tsx`. The customer's is `CustomerSwitcher`, in `apps/web/src/components/customer/account-switcher.tsx`, and `apps/web/test/shell-customer-nav.test.ts` pins it.

**The administrator's.** `AdminSwitcher` is not a control: an administrator has one server and nothing to switch to.

- **What it shows.** The panel's mark, a 32 px square (`size-8 rounded-md bg-accent text-on-accent text-label font-semibold`) with the letters of the panel's name (`brandMark`: "HP" for the default name, see "Branding"), hidden from assistive technology, and the whole name beside it in `sr-only` text so a screen reader gets it. Next to it "Administration" (`truncate text-body font-semibold`) and under it "Server" followed by the address (`truncate text-caption text-muted-2`, the address in the mono font). Both lines are inside a `min-w-0` box, so a long address ends in an ellipsis, and the address line carries the full address as its `title` ("Server" and the address), so the hidden part can still be read.
- **The block** is `flex min-w-0 items-center gap-2.5 p-1.5`: 50 px high with both lines (`p-1.5` around a 20 px and an 18 px line, which together are taller than the 32 px mark), the same as the customer's switcher, so the sidebar's top does not change height between the two roles. Without the address line it is 44 px (`p-1.5` around the mark). It is not a control, so it has no hover and no pointer.
- **The address** is the one the browser used to reach the server, read from the request in the layout (`apps/web/src/lib/server-address.ts`): `X-Forwarded-Host` first (its first value, when there are several), otherwise `Host`, with the port removed. Only a host name made of letters, digits and hyphens in labels of up to 63 characters (253 in all), or an IPv6 address in brackets, is accepted. Anything else leaves the line out, and the block shows the mark and "Administration" alone. The line is text in a `p`, never markup, so a header that was made to look like markup stays text.

**The customer's.** `CustomerSwitcher` is a control: the button of a menu of the customer's applications. It always shows, so a customer with none still finds "New application".

- **The trigger** is a `button` as wide as the sidebar: `flex w-full min-w-0 items-center gap-2.5 rounded-md p-1.5 text-left hover:bg-hover`, plus `FOCUS_RING` (never `outline-none`). It is named "Switch application: <name>" ("Cambia applicazione: <name>"). It holds the mark, the name, the count and a `ChevronsUpDown` (`size-4 shrink-0 text-muted-2`).
  - The mark is the administrator's square (`size-8 rounded-md bg-accent text-on-accent text-label font-semibold`, hidden from assistive technology) with the initials of the name.
  - The name is `block truncate text-body font-semibold`, with the full name as its `title`. The count under it is `block truncate text-caption text-muted-2`. Both are in a `min-w-0 flex-1` box, so a long name ends in an ellipsis and never widens the 240 px sidebar.
- **The name** is the customer's name, or the panel's name for a customer without one (see "Branding"); the mark follows the name, so the panel's name is drawn as the panel's mark (`brandMark`, the same letters as the administrator's sidebar and the sign-in pages), and a customer's name keeps the first and last word. During a support visit it is the visited customer's name, read from the visit and never from the membership of the person who is visiting. For the applications assigned to no customer it is "Applications with no customer" ("Applicazioni senza cliente").
- **The count** is a sentence: "No applications", "1 application", "3 applications" ("Nessuna applicazione", "1 applicazione", "3 applicazioni"). Zero and one have their own words, as the plural keys do elsewhere.
- **The menu** opens under the trigger (`align="start"`, `w-64`) and uses the menu recipe.
  - It holds the label "Your applications" ("Applications" in a support visit, `AppMenuItems` takes `visit`: see "Customer frame", "Applications during a visit"), a separator, a row for each application, a separator and "New application" with a plus. A row is the application's name (`flex-1 truncate`, with the full name as `title`), its kind in `text-caption text-muted-2`, and a check on the one the person is in, which also carries `aria-current="page"`.
  - With no application the label and the rows are left out, and the menu holds "New application" alone.
  - `AppMenuItems` writes these items.
- **End visit.** During a support visit the menu ends with a separator and "Back to Administration" ("Torna all'amministrazione") with a log-out icon. It sends the request of the banner's Leave ("Leave", and in Italian "Termina visita", so that it is not the word of the sign-out button, "Esci"): `useLeaveVisit`, in `support-banner.tsx`, runs `DELETE /api/admin/support-access` with the CSRF header and then goes to `/admin/sites`. The item is off while the request runs. A refusal shows under the trigger as `<p role="alert">` in `px-1.5 pt-1 text-caption text-destructive`, with the reload sentence for a stale CSRF token.

### Customer sidebar

`apps/web/src/components/customer/customer-sidebar.tsx` holds `CustomerSidebarNav`, the customer's navigation. It is only the `nav` (named "Navigation", "Navigazione"), built from the row and the group label of the administrator's sidebar (see "Sidebar navigation"), so the rows, their current state and the truncation are the same. `apps/web/test/shell-customer-nav.test.ts` pins it.

- **On the list pages** (`/apps`, `/apps/new`, `/sites/new`, the old `/sites` address, and the account pages) it holds one row, "Your applications" (`LayoutGrid`), then the Account group. The row is current on `/apps` and under it, on `/sites` and on `/sites/new`. In a support visit the row says "Applications" ("Applicazioni"), as the crumb does (the rule is in "Customer frame"): the layout passes `visit` to the sidebar.
- **Inside an application** (`/sites/<id>` and under it, or `/apps/<id>`) the sidebar follows the person in. The frame stays mounted as the person goes in and back out (see "Customer frame"), so the sidebar keeps its scroll. It opens with a way back, "Your applications" ("Applications" in a support visit) with an `ArrowLeft`, which is never the current row. Under it comes a card with the application's name and kind, then the application's pages, then the Account group.
  - The card is `rounded-lg border bg-surface px-2.5 py-2`, a border and no shadow. The name is `block truncate text-body font-semibold` with the full name as its `title`; the kind (WordPress and so on) is `block truncate text-caption text-muted-2`. An application the list does not hold has no card.
  - The pages are a list named "Application sections" ("Sezioni dell'applicazione"), rows of the same recipe. A site has Overview, then the pages of its type that this server can serve (WordPress), then Web addresses, Files, Database, Backups and Logs. A site with no known type is not managed and has Overview alone. An application that is a stack has Overview (the actions, the components, the connections and the resources), Web addresses, Data and backups (volumes, private values, backups), Tasks (scheduled tasks, with a line of their own when there are none or they could not be read, then the deployment history), Settings (the settings, then the danger zone last) and Logs, in that order: Logs is last, as a site's are. Each page holds something for a stack of any status, so none is left out. The name, the status, the alerts that say why an action is refused (an outcome to be verified, a stale reading, work of the platform) and the progress of an open operation are in the layout, so they are on every page: an operation started on any page is followed there, and the page is read again when it ends. A failed operation's panel stays until the person leaves the page or starts another operation, and says where the reason is: a failed deployment's is in the Tasks page's history and a failed task run's status and output are in its Scheduled tasks section (for both, the panel links to the Tasks page), and a failed backup or restore's is on the Data and backups page.
  - Overview is current on its own address only. Every other page is current on its address and on any address under it, so `/sites/<id>/files/sftp` marks Files.
- **Where an application's pages come from.** `components/app-stacks/app-pages.ts` holds the one list of a stack's pages (`APP_PAGES`, `appPages`), used by the sidebar, the breadcrumb (the keys of `apps.pages`) and the search. `app/(customer)/apps/[stackId]/layout.tsx` reads the application once (`loadStack`, in `stack-read.tsx`, cached per request), shows its name and status in one `PageHeader` (the status as the `status` slot), then the alerts and the progress (see "Inside an application"), and answers for a missing application (not found), an unavailable feature and a failed read, so each page reads only its own data. The search finds a stack's pages other than Overview by name, with the application's name as their detail, and only for a typed query (the empty query lists the pages and the applications, not these). Each page's tab title is the static name of the page (see "The tab title").
- **Where the pages come from.** `site-pages.ts` holds the one list of a site's pages (`SITE_TABS`, `sitePages`), used by the sidebar. The breadcrumb names a site page from the same keys of `site.tabs` (`customer-breadcrumb.tsx`), so a page's sidebar row and its crumb carry one text. The browser cannot read the site types, because their cards read the API with the session, so a server layout works out each listed site's pages with `siteNavKind`, in `site-nav.ts`, and hands them to the sidebar as plain data. For a site the list does not hold it hands `unknownSiteNav`: the pages of every type this server can serve.
- **The Account group** is the label "Account" and two rows, Notifications (`Bell`) and Account (`UserCog`). Each is current on its own address only. In a support visit the group has the Account row alone, as the footer's account menu does: the notifications page sends an administrator to `/admin/notifications`, out of the visit, so the layout passes `notifications={false}` to the sidebar. The sidebar footer (see "Sidebar footer") sits under the navigation.
- **Page icons** of an application are `LayoutDashboard` for Overview, `Globe` for Web addresses, `Database` for Data and backups, `ListChecks` for Tasks, `Settings` for Settings and `ScrollText` for Logs. A site's are `LayoutDashboard` for Overview, `Wrench` for WordPress, `Globe` for Web addresses, `Folder` for Files, `Database` for Database, `Archive` for Backups and `ScrollText` for Logs, one for each key of `site.tabs`.
- **Colours and type** are tokens only: no palette class, no `dark:`, no shadow, no `text-sm` or `text-xs`.

### Sidebar navigation

`apps/web/src/components/layout/sidebar-nav.tsx` holds the administrator's navigation, and `apps/web/src/components/layout/nav-row.tsx` holds the row and the group label that the customer's sidebar shares. `apps/web/test/shell-admin-nav.test.ts` pins both.

- **`SidebarNav` keeps its name and holds the nav data.** `adminNavGroups(applicationTemplatesAvailable)` returns the groups, and each entry is a key into `admin.nav` (the label comes from the texts, in both languages), an `href` and a lucide icon. Adding a page to the sidebar means adding an entry there and its label to both languages.
- **Six groups, in this order.** Health stands alone, with no label. Then Hosting (Server, Applications, Templates, and Registry logins only where application templates are on), Traffic and security (Certificates, Firewall), Services (Email, Backups, Notifications), People and records (Users, Activity log, Logs) and Panel (Updates, Branding). There are fifteen entries, fourteen without the registry logins; Branding, added in step 4, is the second of the Panel group, after Updates.
- **Why Health stands alone.** It is the page an administrator opens first, and the one that tells them whether any other page needs them. Under a label it would be one entry among many, and the labels group the pages that are looked at for a reason: Health is looked at every time.
- **The row** is the link `NavRow`: `group flex h-8.5 min-w-0 items-center gap-2.5 rounded-md px-2.5 text-body font-medium transition-colors`, plus `FOCUS_RING` (never `outline-none`). It is 34 px tall, like a control, and its colours change with the same transition as the other hover states (the table row, the tab, the tile). The icon is `size-4 shrink-0` and hidden from assistive technology, and the label is a `span` with `truncate`, inside the row's `min-w-0`, so a long label ends in an ellipsis and never widens the 240 px sidebar.
- **The current row** has `bg-accent-soft text-accent`, its icon is `text-accent`, and the link carries `aria-current="page"`. Any other row is `text-text-2` and takes `hover:bg-hover hover:text-foreground`, and its icon is `text-faint`, turning `text-text-2` when the row is hovered. A row is current when the path is its own or a page under it (`/admin/sites/s1/domains` is under `/admin/sites`), and never on a near miss: `/admin/sitesx` marks nothing. `isCurrentPath(pathname, href, exact)` decides; `exact` makes a row current on its own path only, for a row whose child pages are rows of their own.
- **Group labels** are `NavGroupLabel`: a `p` with `px-2.5 pt-4.5 pb-1.5 text-label text-faint`, which is 18 px above, 10 px at the sides and 6 px below. The group is a `div` with `role="group"` and `aria-labelledby` the label's id, so a screen reader announces the group by its name. The rows are a list (`ul`) inside it, 2 px apart.
- **Only the `nav`.** `SidebarNav` returns `<nav aria-label>` and nothing else: no heading row, no `aside`. Its name is "Administration" ("Amministrazione"). The `aside` (240 px wide, `border-r bg-chrome`) is written by the shared frame (see "Frame"), so a page has one `aside` and never one inside another.
- **Colours and type** are tokens only: no palette class, no `dark:`, no shadow, no `text-sm` or `text-xs`.

### Sidebar footer

`apps/web/src/components/layout/sidebar-footer.tsx` is the foot of a sidebar, the same for both roles. `apps/web/src/components/layout/account-menu.tsx` holds the person block and its menu, and `LanguageMenu` lives in `apps/web/src/components/shared/language-switch.tsx`. `apps/web/test/shell-footer.test.ts` pins them. The shared frame mounts the footer under the navigation of both sidebars: the administrator's and the customer's. An administrator in a support visit sees the customer's pages with the administrator's footer: the role line says "Administrator" and the menu has no Notifications, which are the customer's own. The sidebar's Account group leaves the Notifications row out for the same reason.

- **One row, three controls, in this order:** the person, the theme button, the language button (`flex items-center gap-1`). The person is a 50 px block with its two lines (`p-1.5` around a 20 px name line and an 18 px role line), 44 px when there is no role line (`p-1.5` around the 32 px avatar); the theme and language buttons are 32 px (`h-8`) and share its centre line (`items-center`).
- **The person block is the account menu's trigger.** It is a `button` that takes the width the two buttons leave (`min-w-0 flex-1`), with `rounded-md p-1.5`, `hover:bg-hover` and `FOCUS_RING` (never `outline-none`). It is named "Account menu: <name>" ("Menu account: <name>"), and it is off while the sign-out request is running.
  - The avatar is `size-8 rounded-full bg-accent-soft text-accent text-label`, hidden from assistive technology, and holds the initials: the first letter of the first and of the last word of the name in capitals (`toUpperCase`, not the machine's locale), one letter for one word, and "?" for an empty name. A letter is a whole code point, so "Élodie Durand" is "ÉD".
  - The name is `truncate text-body font-medium` with the full name as its `title`. The second line is `truncate text-caption text-muted-2`: "Administrator" ("Amministratore") for an administrator, the customer's name for a customer, and no line for a customer without a name; it also carries its full text as its `title`. Both lines sit in a `min-w-0` box, so a long name ends in an ellipsis and never widens the 240 px sidebar.
- **The account menu** uses the menu recipe. It opens upwards from the person (`align="start" side="top"`) and is `w-56` wide. Its items are, in this order: the e-mail as a label (when it is known), Account, Notifications (a customer's only), a separator and Log out ("Esci"). Log out sends `POST /api/session/logout` with the CSRF header, then goes to `/login` with a full page load, because the root layout drops the account's language with the session.
- **The theme button** is `ThemeMenu` (see "Theme"). Its menu opens upwards and ends at the button's right edge (`side="top" align="end"`), as the language menu does: the footer is at the bottom of the window, where a menu opening downwards would not fit. `ThemeMenu` takes `side`, and a caller that gives none keeps Radix's own place (below the button) with the same right edge.
- **The language button** is `LanguageMenu`: a ghost button `h-8 px-2 text-label` with the two letters of the language in force (`IT`, `EN`), named "Language: English" ("Lingua: Italiano"), which is also its `title`. Its menu, which opens upwards and ends at the button's right edge, is a radio group of the two languages, each written in its own language and carrying its `lang`, with the current one checked. The button is off while a choice is being saved.
- **The footer owns the language choice.** `useLanguageChoice(csrfToken)`, in `language-switch.tsx` (where the `LanguageSwitch` of the sign-in pages is, and which the Account page's language select, `components/account/language-panel.tsx`, uses too), saves the choice on the account with `PATCH /api/account/locale` and refreshes the page. `LanguageMenu` takes the choice as a prop and holds no state, because the footer shows its refusal.
- **A refusal** shows above the row as `<p role="alert">` in `px-1.5 pb-1 text-caption text-destructive`: the reload sentence for a stale CSRF token, the general failure otherwise. Its colour is `down` on `chrome`, held to 4.5:1 in both themes (see "Contrast rules").
- **Colours and type** are tokens only: no palette class, no `dark:`, no shadow (the menus carry their own, see "The menu recipe"), no `text-sm` or `text-xs`.

### Search

`apps/web/src/components/layout/search.tsx` holds `SearchProvider`, `SearchTrigger` and `SearchPanel`. `apps/web/src/components/layout/search-index.ts` holds what the search finds and how it ranks it, as plain code with no React. `admin-search.tsx` (the administrator's provider) sits beside them and `apps/web/src/components/customer/customer-search.tsx` holds the customer's. `apps/web/test/shell-search.test.ts` pins them.

- **The shortcut.** Ctrl K, or Cmd K on a Mac, opens it from anywhere on a shell page. The listener is on the `window`, in the bubble phase, and the search answers a key only when no component has taken it first (`defaultPrevented`): a field that claims Ctrl K keeps it. A key with Alt or Shift, a held key and a key of an input method never open it. When it opens, it calls `preventDefault`, so the browser does not also move to its own address bar. The key chip reads "Ctrl K" (`shell.search.shortcut`) in both triggers and is hidden below `sm`, where there is no keyboard (`hidden sm:inline-flex`); `aria-keyshortcuts="Control+K Meta+K"` names both keys.
- **One provider per shell, and two places for the trigger.** `AdminSearchProvider` wraps the administrator's `AppShell` and `CustomerSearchProvider` wraps the customer's, outside the frame, so there is one dialog, one listener and one list of rows for a shell, and a trigger only asks to open it (`useSearch`). The shell uses the same context to hear of a pick (`watchPick`, see "Opening a row" and "Drawer"). Outside a provider a trigger is a button that does nothing and a listener hears nothing.
  - **The administrator's trigger is in the sidebar,** in the `search` slot of `Sidebar` under the switcher: a full-width field, `flex h-8.5 w-full items-center gap-2 px-2.5 text-body` (34 px, like a control). Below `lg` the sidebar is in the markup twice (the `aside` and the drawer), so there are two fields and both call the same provider. Below `lg` it is also in the top bar, in the `search` slot of `AppShell`: the compact trigger of the next point with `lg:hidden` (`SearchTrigger` takes a `className`), so a phone reaches the search in one tap and not after opening the drawer. From `lg` up the bar's copy is hidden and the sidebar's field is the one on screen.
  - **The customer's trigger is in the top bar,** in the `search` slot of `AppShell`, after the breadcrumb. From `sm` it is a 280 px field (`sm:w-70`) with the word and the key chip (both hold only from `sm`); below `sm` it is an icon button, `size-8.5` (34 px), with the icon alone. Its name does not come from the word, which is hidden there: every trigger carries `aria-label` ("Search", "Cerca"), the icon is hidden from assistive technology, and the key chip is `aria-hidden`.
  - **The recipe is the same.** `rounded-md border border-input bg-surface-2 text-muted-2 transition-colors hover:text-foreground`, plus `FOCUS_RING` (never `outline-none`). Hover turns the text to `foreground` and paints no ground. The edge is `control-border`, held to 3:1 against `chrome`, where both triggers sit (see "Contrast rules").
- **What each role finds.** The rows are in four groups, always in this order: Pages, Applications, Customers, Users.
  - **The administrator:** the pages of the sidebar and the account page; then the applications, from the sites list that the panel's own route gives and from the application stacks of every customer; then the customers and the users, from the same sites list and the users list. The pages come from `adminNavGroups`, the sidebar's own data, so a page added to the sidebar is found with no second edit, and the group a page belongs to is its detail. An application is named by its name, with its primary domain or its owner's name as detail (none for a site with neither). A customer's detail is its owner's e-mail, and a user's is the e-mail. A stack is named by its name, with its customer's name as detail, and opens the administrator's page of the stack. A customer opens its row on `/admin/sites#customer-<id>` and a user opens `/admin/users#user-<id>`, rows that carry those ids.
  - **The customer:** the pages of their sidebar (Your applications, New application, Notifications, Account; the first reads "Applications" in a support visit, see "Customer frame", "Applications during a visit") and their own applications, from the list the layout already read; a customer's application shows its kind as detail. An empty query lists both groups, the pages and then their applications, so a customer sees what they can open before typing. Site and application pages beyond Overview appear for a typed query only (`listed: false`): their label is the page's name and their detail the application's, so the empty query does not repeat them for every application. A site offers the pages its sidebar supports. A query can combine the site name and page name, such as “Blog backups”. There is no read of its own and no request to the server. Notifications is left out in a support visit, as the sidebar leaves it out.
  - **Only what a row shows reaches the browser.** The stacks are read on the server, in the layout, and the browser gets only the id, the name and the customer's name of each (the address is made from the id). A stack read that the server does not support is a server without stacks, not a failure, and adds nothing.
- **The ranking.** The query is compared without accents and without case. A row whose label starts with the query comes first, then one whose label holds it, then one whose detail holds it; rows of equal rank keep the order they were given in, so the ranking is stable. A blank query lists the pages only for the administrator, whose records are read at the first open and are many, and the pages and the applications for the customer, whose applications are already on the page (`SearchProvider` takes `blankGroups`, the groups an empty query lists, and its default is the pages). The list is cut at 30 rows (`RESULT_LIMIT`), and `rankResult` says whether the cut took rows away (`cut`, true only when more rows matched than 30), which `SearchPanel` shows as its last line (see "The cut"). The groups are then put in their order, and the rows keep their rank inside each.
- **The dialog.** A modal `Dialog` with no trigger of its own, `top-[12vh]` from the top of the window (not centred, so it does not jump while the list grows and shrinks), at most `max-w-xl` (576 px) wide, and 16 px from each side on a phone (`w-[calc(100%-2rem)]`). It has a title only a screen reader sees ("Search", `sr-only`) and no description. The content grows in place, with the fade and the zoom and no slide (`motion="zoom"`, see "Dialog"). The field is `h-11` with `border-b`, 16 px on a phone and `text-body` from `md` (`text-base md:text-body`), as every field is (see "Fields"), so a phone does not zoom into it; and under it the list scrolls inside `max-h-80`.
- **The combobox.** The field is the combobox: `role="combobox"`, `aria-expanded="true"`, `aria-autocomplete="list"`, `aria-controls` the list, `aria-activedescendant` the row that is active. The list is `role="listbox"`; each group is a `role="group"` named by its label, with the label written above it (hidden from assistive technology, so it is not read twice); each row is a `role="option"` whose `aria-selected` is a true or false for every row. The active row takes `bg-hover` through the `aria-selected:` variant, so the mark and the look are one thing. The focus never leaves the field.
  - **Keys.** Down and Up move the active row and wrap around the ends; Home and End go to the first and the last; Enter opens the active row; Escape closes. A key of an input method (composition) is left alone. The first row is active after each change of the query, and the active row scrolls into view for the arrow keys only.
  - **The pointer.** Moving over a row makes it active (`onMouseMove`, not `onMouseEnter`, so a list that scrolls under a still pointer does not take the active row away) and a click opens it.
  - **A row's look.** `flex h-9 items-center gap-3 rounded-md px-3 text-body`; the label is `truncate`, and the detail is `ml-auto truncate text-caption text-muted-2`.
- **Opening a row** goes to its address with `router.push`, announces the fragment of the address to the page that is open, which lights the row it names (`announceTarget`, see "Table", "Target"), tells those who listen for a pick (`watchPick`: the shell, whose drawer then closes even when the address is a place on the page that is already open, see "Drawer"), and closes the dialog, which forgets the query. Whichever way it closes, the focus goes back to what had it before the search opened, because the dialog has no trigger for Radix to return it to. When that element is no longer on the page (a pick made from the administrator's field inside the drawer closes the drawer, and the field goes with it), the focus goes to `#main`, the skip link's target, which takes focus because it has `tabIndex={-1}`.
- **Loading and failure.** The pages work from the first key: they are in the markup and need no read. The records are read when the search first opens, and a read that worked is not repeated for the same `loadRecords`: the provider remembers which function its finished read came from. A refresh of the server layout (`router.refresh()`, after a customer, a person or a site is added or deleted) hands the administrator's provider a new stacks promise and so a new `loadRecords`, and the next open reads everything again. While it runs the dialog says "Loading..." and the pages and any rows already there, the earlier read's too, stay usable.
  - **A failed read is tried again at the next open,** except when only the stacks failed. The stacks are the layout's and cannot change until it renders anew, so that failure stands until the next refresh and the sites and users lists, which loaded, are not fetched again (`SearchRecords.retry` is `false`). A failure of either list is tried again at the next open. The users and the sites lists are read separately, so one that arrived is kept when the other did not.
  - **One line says what is missing** (`role="alert"`, `text-down`), for any part that failed: "Some records could not be loaded." ("Alcuni dati non sono stati caricati."). The pages are still listed. A query with no row says "Nothing found".
  - **One live region.** The dialog holds a single `role="status"` region, `sr-only` and mounted for as long as the dialog is, whose text changes between "Loading...", "Nothing found", the cut's line (see "The cut") and nothing (a region inserted with its text already in it is often not announced, WCAG 4.1.3). The region is empty until the first effect after the dialog opens, and the server writes it empty too, so a list that is already loading, empty or cut at that first render (a blank query that lists more than 30 rows) is announced as a change of text inside a region that is there. The visible "Loading..." line and the centred "Nothing found" stay as plain text hidden from assistive technology (`aria-hidden`), so they are never a second live region and nothing is read twice.
- **The cut.** When more than 30 rows matched, the list ends with a last line under the scrolling list, outside the `listbox`: "Only the first 30 results are shown. Type more to narrow them down." ("Sono mostrati solo i primi 30 risultati. Scrivi di più per restringere l'elenco.", `shell.search.capNote`, the count from `RESULT_LIMIT`). It is `border-t px-4 py-2 text-caption text-muted-2`, so it is muted and always in view, not a row of the list: it is no `option`, the arrow keys never reach it, and it is not counted among the rows. It is `aria-hidden` and the live region says it, so a screen reader hears it once, when it appears, and not again at each key that keeps the list cut. A list of 30 rows or fewer, and a query with no row, have no such line.
- **No request writes anything.** The only requests are GETs, from the panel's own routes, and the dialog sends no CSRF header.
- **Colours and type** are tokens only: no palette class, no `dark:`, no shadow of its own (the dialog carries its own), no `text-sm` or `text-xs`, and every text through the messages in both languages.

## Raw colours

A colour is set in one place, `apps/web/src/theme/tokens.ts`. Everywhere else a component names a token. A colour written by hand in a component cannot follow the theme and cannot be held to the contrast rules.

**The test.** `apps/web/test/raw-colours.test.ts` reads every `.ts`, `.tsx` and `.css` file under `apps/web/src`, except the `apps/web/src/theme/` folder, and fails when a file outside the allowlist breaks one of these four rules. Comments are removed before the scan, so prose in a comment never counts.

**What counts.**

1. **A Tailwind palette class.** A colour utility (`bg`, `text`, `border` and its sides (`-t`, `-r`, `-b`, `-l`, `-x` and `-y`), `ring`, `ring-offset`, `outline`, `divide`, `fill`, `stroke`, `from`, `via`, `to`, `decoration`, `placeholder`, `caret`, `accent`, `shadow`) followed by a palette name and a shade, such as `text-amber-700`, or by `black` or `white`, such as `bg-black/80`. Variants in front do not hide it: `hover:text-white` and `data-[state=open]:bg-blue-500` count. The palette names are slate, gray, zinc, neutral, stone, red, orange, amber, yellow, lime, green, emerald, teal, cyan, sky, blue, indigo, violet, purple, fuchsia, pink and rose.
2. **The `dark:` variant,** with no space after the colon, in any compound form (`dark:bg-surface`, `md:dark:text-muted`). An object key such as `dark: Moon`, with a space after the colon, is not the variant and passes.
3. **A hex colour** in a value: `bg-[#0b57d0]`, `"#fff"`.
4. **A colour function:** `rgb(`, `rgba(`, `hsl(`, `hsla(`, `oklch(`, `oklab(`, `lab(`, `lch(` or `color-mix(`.

Token classes such as `text-muted`, `bg-accent-soft`, `text-ok` and `border-control-border` pass.

**The allowlist.** `ALLOWLIST` in the test is empty: no file sets a colour by hand. A file that keeps one for good is an entry of `EXCEPTIONS`, with the reason (the phpMyAdmin forwarder's standalone page, the generated `tokens.css`).

- The test fails on any match outside `EXCEPTIONS`, and on a listed file that is already clean.
- A new file never goes on the list. It uses tokens.

**The exceptions.** `EXCEPTIONS` in the test lists files that keep a raw colour for good, each with its reason. The test fails if a listed file is clean or missing. A new exception needs a reason, given as its value in `EXCEPTIONS`, and it is rare. A pull request that changes `EXCEPTIONS` updates this table.

| File under `apps/web/src` | Reason |
|---|---|
| `lib/phpmyadmin-forwarder.ts` | A standalone HTML page served without the panel's CSS. |
| `app/tokens.css` | Generated from `theme/tokens.ts`. |

The `apps/web/src/theme/` folder is skipped because it is where the values are written, parsed and turned into CSS.

**How to fix a failure.** The failure message lists the files, not the lines, so search the file for the four things above.

1. Replace each colour with the token that means the same thing, not the one that looks closest. A warning text is `text-warn`, a working or success text is `text-ok`, an error text is `text-down`, secondary text is `text-muted`, an area's ground is `bg-surface` or `bg-surface-2`, and a control edge is `border-control-border`. A status keeps its word, and which tone it takes is decided page group by page group.
   - A tinted alert box (`bg-amber-50 text-amber-900`, and the like) becomes `bg-warn-bg text-warn`, or the `ok`, `down`, `busy` or `idle` pair. The support banner, `components/customer/support-banner.tsx`, is the example.
2. Delete every `dark:` variant. The token already changes with the theme.
3. If no token fits, do not write the colour. Ask what it is (a status, a ground, text, an edge) and use that token. If the design really needs a new one, add it as described in "How to change a token", with its contrast pairs, in the same pull request.

## The terminal palette

Status: built in step 5. ADR 0046 (`docs/architecture/adr/0046-terminal-colours-and-prompt.md`) records the change to the shell (the prompt, `TERM=xterm`, which sequences the page keeps).

The terminal has one palette in both themes. It is not a theme token: it has no light and dark value, and no accent changes it, because a terminal looks like a terminal whatever the panel around it is set to. The values are written in one place, `terminal` in `apps/web/src/theme/tokens.ts`, and `token-css.ts` turns them into CSS variables in the light group's rule (`:root, [data-theme="light"], [data-theme="system"]`, which holds the page; `--hp-term-<part>`, under no dark or accent rule, so a dark box takes them from the page and a light box declares the same values itself) and into Tailwind colours (`--color-term-<part>`). A component uses them as `bg-term-ground`, `text-term-2` and the like. The raw-colour test sees no raw colour in the console.

| Part | Class | Value |
|---|---|---|
| Ground | `bg-term-ground` | `#0A0D12` |
| Chrome (the title bar, the footer, the code field) | `bg-term-chrome` | `#12161D` |
| Border | `border-term-border` | `#232A36` |
| Text | `text-term-text` | `#D7DEE8` |
| Dim | `text-term-dim` | `#7D8798` |

The 16 colours are the basic foreground colours of a terminal, `term-0` to `term-15`, in the order of the SGR codes: `30` to `37` for the normal ones and `90` to `97` for the bright ones. Green, blue, yellow and red are the design's; the others are chosen to the same contrast.

| Number | Name | Value | Number | Name | Value |
|---|---|---|---|---|---|
| `term-0` | Black | `#8A93A3` | `term-8` | Bright black | `#A3ACBB` |
| `term-1` | Red | `#FF8A8A` | `term-9` | Bright red | `#FFB3B3` |
| `term-2` | Green | `#5BE0A4` | `term-10` | Bright green | `#8EF0C4` |
| `term-3` | Yellow | `#F4BC5B` | `term-11` | Bright yellow | `#FFD88A` |
| `term-4` | Blue | `#8AB4FF` | `term-12` | Bright blue | `#B3CEFF` |
| `term-5` | Magenta | `#E0A1F7` | `term-13` | Bright magenta | `#F0C4FF` |
| `term-6` | Cyan | `#6FD8E8` | `term-14` | Bright cyan | `#A6EEF7` |
| `term-7` | White | `#D7DEE8` | `term-15` | Bright white | `#F5F8FC` |

- **Black is a grey.** A black on this ground would not be seen, so `term-0` is a mid grey and `term-8` a lighter one. A program that prints in black is read, which is what the program meant.
- **Contrast.** Every colour, and the text and the dim, holds 4.5:1 on the ground and on the chrome, and each bright hue (`term-9` to `term-14`) is never less contrasted than its normal one. `apps/web/test/theme-contrast.test.ts` holds this, once, because there is one palette. When a pair fails, change the value, not the test.
- **The dim rule.** Dim (SGR `2`) is drawn in `term-dim` over any colour the text has, and bold is a weight. So a dim green is dim, not green; this keeps dim text to a contrast that was measured.
- **What the page keeps.** Reset, bold, dim, and the 16 foreground colours. A background colour, a 256-colour or true-colour code, and every other escape sequence (cursor, screen, title, position request) are dropped, and the text they apply to stays. Which sequences, and the limits that count shown characters and never escape bytes, are in ADR 0046 (C5).
- **To change one.** Edit `terminal` in `tokens.ts`, regenerate the CSS as described in "How to change a token", keep the contrast test green, and update the tables here in the same pull request. Radius is 8 px, like panels.

### Cloud backup controls

The Destinations drawer, Account and owner backup pages use the same Cloud backups panel. The header offers Connect storage. Each saved destination has its own Reconnect action. The wizard takes the place of the panel body so schedules, archive permissions and copy choices stay out of the setup steps. Cancel returns focus to the initiating button.

Use the same numbered step list as the site and application wizards, with one current step. Storage offers five keyboard-accessible rows, each describing the account or server needed. Details checks the main panel address and OAuth availability before collecting information. Administrators can register the app with a copyable callback URL or manage access to the exact private host and port. Owners see the appropriate next step when an administrator is needed. Suggest the provider name and keep optional folders and shared drives in a disclosure. Reconnect keeps the original provider, name and folder. Access shows the destination, explains the check and asks only for the selected provider’s credentials or consent. Keep secrets write-only and out of the summary and draft. Report the outcome and explain that selecting a backup destination is a separate action.

Private names appear only in owner controls. The default hosting policy marks mandatory copies with a switch and an explanation of the two-slot limit. Clearing all selections restores inheritance.

### Owner archives

In Cloud connections, each private destination has a disclosure for its age key and version.
Explain the effect on automatic restore before verification. Show the public recipient field first,
then a challenge download and a masked code field. Never ask for a private key. The server
administrator sees the separate template permissions with the database access warning.
### Backup schedules

Each destination has a disclosure for frequency, local time, time zone and retention. Use NativeSelect for frequency and day, Input for time and retention, and inline status feedback. An empty retention field inherits the displayed default.
On a resource page, the disclosure also accepts its locally decrypted archive, with the size limit
and temporary plaintext warning before upload. Ask for confirmation after verification. Restoring
live data remains a separate action on the resulting managed copy.

A disconnected private backup destination keeps its name and a text status in the owner’s connection list. It remains selectable for reconnection only.
OAuth consent starts on the main panel host. On a custom domain, offer a link to the matching page there so the callback can verify the initiating session.
