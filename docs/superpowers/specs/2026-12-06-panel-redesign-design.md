# Panel redesign: design

Date: 2026-12-06. Issue: #461. Status: waiting for the owner's approval.

## Why

The web panel works, but it looks like the stock component template it was built from. The flat list of fourteen admin links, the zinc greys and the identical cards make it read as generic. The owner wants it to feel as modern and confident as the best infrastructure consoles (Cloudflare was the example) without copying any of them. They also want a design system that every later change follows.

Success means three things:
- an administrator and a customer can each find what needs doing on the first screen they see;
- every page looks like part of one product, in light and in dark;
- a new page can be built from the design system without inventing anything.

## What was decided with the owner

- **Direction: "Console".** The panel is light and dense, with one grouped sidebar, an account switcher at its top and a Ctrl K search. Common tasks are tiles at the top of a page. Lists are tables, and status is shown as a word with a coloured dot. Two other directions were shown, a dark "Night shift" and a roomy "Studio" with top navigation, and were not chosen.
- **Dark theme: the "Night shift" palette applied to the Console layout.** The theme follows the system setting, and the person can switch it by hand.
- **The terminal looks like a real terminal.** It is a dark screen in both themes, the prompt and cursor are on the screen, and typing happens at the prompt. The shell changes too, so the prompt and program output can show colour. This was decided during the review of this document.
- **An application gets its own pages,** as a site does, so the sidebar works the same for both. This was decided during the review of this document.
- **Branding: option 2.** The administrator sets the panel's name and picks the accent from four colours, each tested for contrast in both themes. Uploading a logo is left for later.
- **Fonts:** the Instrument Sans and JetBrains Mono font files, both under the SIL Open Font License, are kept in the repository. The owner approved this.
- **Approach 1** (below): design system first, then the existing pages are restyled in place, one PR per step.
- **Every step gets a design reviewer** that checks the change for design incoherences, and **every step updates `DESIGN.md`** in the same PR.

## Goals

- A design system written in `DESIGN.md` (repository root, next to `AGENTS.md`) and implemented in `apps/web`: tokens, type, spacing, components and page patterns.
- Light and dark themes from the same tokens. The theme follows the system, can be switched by hand and never flashes the wrong one while a page loads.
- A new shell for administrators and customers: a grouped sidebar, the account switcher, a top bar with a breadcrumb, Ctrl K search, and theme and language controls.
- Branding: the panel name and one of four accents, set by an administrator and seen everywhere in the panel and on the sign-in pages.
- All 50 pages restyled to the system. Each page is reshaped to the Console patterns: tasks first, tables for lists, alerts that say what to do next.
- The terminal redesigned as a real terminal, with a coloured prompt and the basic colours programs send.
- A customer's application split into pages, like a site.

## Non-goals

- Branding in notification emails. They keep their current text and look.
- Logo upload. Any accent colour beyond the four tested ones.
- Full-screen programs in the terminal (editors, pagers, top). They would need xterm.js, a new dependency, and a server-side change. That is a separate decision.
- New product features beyond the shell, search, branding and terminal described here. Pages keep their functions and their data.
- Rewriting copy for its own sake. Existing sentences stay unless a new layout needs new or shorter ones, and every new string is added in Italian and English.
- A person who belongs to several customers switching between them. Today a customer sees their first membership, and that stays.

## Anti-goals

The redesign has failed, even if it works, if any of these is true:

- It looks like Cloudflare, or like any other product: its colours, logo shapes, layout signatures or wording.
- It falls back into the template look: every block a rounded card with a soft shadow, gradients as decoration, all-caps labels above headings.
- A status is told by colour alone, anywhere.
- Accessibility is lost: contrast below WCAG AA, focus not visible, keyboard paths broken, screen-reader names lost. The existing a11y tests must keep passing.
- A function, a confirmation or a warning that exists today disappears.
- The wrong theme flashes on load, or the two themes drift apart because a component styles one of them by hand.
- Italian and English fall out of step.

## Constraints

- **No new npm dependency.** The font files are assets, approved by the owner. Everything else (theme switch, search, terminal colours) is built on what `apps/web` already uses: Next.js, Tailwind v4, the shadcn components on `radix-ui`, `lucide-react`, `cva`, `clsx`, `tailwind-merge` and `tw-animate-css`.
- All `HARNESS.md` rules hold. In particular, the search, the branding endpoint and the terminal expose no Docker IDs, host paths, secrets or ciphertexts. Customers still have no terminal.
- Issue-first devflow: one issue, one branch and one PR per step, squash-merged. Releases are the owner's.
- Italian is the default locale. Every visible string goes through the message files in both languages.
- Mockups and examples use fictional names and documentation addresses (203.0.113.0/24, 2001:db8::/32).

## Approaches considered

1. **Design system first, then restyle the existing pages in place. Chosen.** Tokens and themes come first, then the shared components, then the shell, then branding, then one PR per page group. The panel looks mostly new after the first two steps, because the shared components carry most of the look. It works after every merge, and every PR can be reviewed. The cost is that during the page-group phase, some pages have the new parts but still the old layout.
2. **A second component set beside the old one,** with pages moved one at a time and the old set deleted at the end. This gives a clean cut per page, but two sets live side by side for weeks and the old look stays longer. In practice the old set rarely disappears completely.
3. **One long branch, merged once.** It is coherent on the day it lands, but it would be one huge PR that no review can cover. It would conflict with every bug fix merged meanwhile, and it breaks the one-issue-per-PR rule.

## Mockups and sketches

The mockups the owner chose are on the owner's private design canvas:
- Console light: admin Health, a customer's site, the terminal.
- Console dark: Health and a customer's site.

The lead agent gives the canvas to each step's builder and design reviewer. The mockups show the intended look. They are not in the repository because they are drawings, not code.

What binds the work is this document and `DESIGN.md`. `DESIGN.md` must describe the system well enough that someone can build a page nobody drew.

The sketches below are illustrative:
- An element that needs data the panel does not read today is left out (per-site disk use, for example).
- A task tile links to the page where that task is done today.
- A page may add a read that the person's role already has through an existing endpoint.
- No step adds an API field for the sake of a layout. The only new endpoints are the branding ones.

*(Claude's call.)*

## The design system

`DESIGN.md` is the source of truth. The first step writes it with the content below, and every later step extends it. Components read tokens only, never raw colours.

### Principles

1. **Status is a word plus a colour.** Each status keeps the word the panel uses for it today ("Online", "Setting up", "Problem", "Stopped"…) and takes one of five tones: `ok` (working), `warn` (needs someone's attention), `down` (failed or broken), `busy` (the panel is working on it: wait) and `idle` (not in use, or not known). A state the panel could not check is never shown as failed. Status is never a colour alone and never an icon alone. Which tone each status takes is decided page group by page group. *(Claude's call: the words stay, and `busy` was added for work in progress.)*
2. **Every alert says what to do next,** with one link to the place where it can be done.
3. **Dense but calm.** The body text is 14 px. Lists are tables, and cards are used only for task tiles and key facts. There are no decorative shadows or gradients.
4. **One accent, for "you are here" and "do this".** It marks the current place, the primary action and links. It is never used to show a status.
5. **The same job uses the same component,** on every page and for both roles.
6. **One set of tokens for both themes.** Components never style a theme by hand (no `dark:` variants in components).
7. **Monospace only for machine values:** identifiers, addresses, versions and the terminal. Labels and headings are never monospace.

### Colour tokens

Light theme (from the Console mockups):

| Token | Value | Use |
|---|---|---|
| `bg` | #F5F6F8 | page ground |
| `chrome` | #FFFFFF | sidebar, top bar |
| `surface` | #FFFFFF | panels, inputs, buttons |
| `surface-2` | #F8F9FB | table heads, search field |
| `hover` | #F0F2F5 | hovered nav rows |
| `border` | #E2E5EA | panel and chrome borders |
| `border-soft` | #EEF0F3 | row dividers |
| `border-strong` | #CDD2DA | buttons, kbd |
| `text` | #15181D | primary text |
| `text-2` | #3D4450 | nav items |
| `muted` | #4F5866 | secondary text, subtitles |
| `muted-2` | #5B6472 | captions, table heads, breadcrumbs |
| `faint` | #6B7380 | sidebar group labels, nav icons (on `chrome` only) |
| `ok` / `ok-bg` | #126B3E / #E6F4EC | Working, Online |
| `warn` / `warn-bg` | #8F4D00 / #FDF1E1 | Attention, Being connected |
| `down` / `down-bg` | #B42326 / #FCE9E9 | Down, failed, destructive |
| `idle` / `idle-bg` | #4F5866 / #EEF0F3 | Not in use, Stopped, not checked |
| `busy` / `busy-bg` | #4F5866 / #EEF0F3 | Setting up, Updating (the dot is a ring) |
| `control-border` | #858E9C | inputs, checkboxes, radios, switches |
| `on-down` | #FFFFFF | text on a destructive button |

Dark theme (the "Night shift" palette):

| Token | Value |
|---|---|
| `bg` | #10141C |
| `chrome` | #0C1018 |
| `surface` | #161B25 |
| `surface-2` | #1B2130 |
| `hover` | #1C2331 |
| `border` / `border-soft` / `border-strong` | #262E3D / #1F2633 / #364055 |
| `text` / `text-2` | #E8ECF3 / #C9D0DC |
| `muted` / `muted-2` / `faint` | #A9B2C3 / #A9B2C3 / #8A94A6 |
| `ok` | #5BE0A4 on rgba(91,224,164,.12) |
| `warn` | #F4BC5B on rgba(244,188,91,.12) |
| `down` | #FF8A8A on rgba(255,138,138,.12) |
| `idle`, `busy` | #A9B2C3 on rgba(169,178,195,.12) |
| `control-border` | #6A768C |
| `on-down` | #0D1526 |

Accent pairs: the administrator picks one, and each pair has a light and a dark value. `accent-soft` is the accent at 10 % (light) or 14 % (dark) over the surface. It is used for the current nav row.

| Accent | Light | Text on it (light) | Dark | Text on it (dark) |
|---|---|---|---|---|
| Blue (default) | #1F4FD8 | #FFFFFF | #8AB4FF | #0D1526 |
| Teal | #0F6E66 | #FFFFFF | #7FD4C8 | #0D1526 |
| Violet | #5B3CC4 | #FFFFFF | #C3A6FF | #0D1526 |
| Rose | #A3245A | #FFFFFF | #F0A6C8 | #0D1526 |

Each pair meets WCAG AA (4.5:1) for text on the accent and for the accent as link text on `surface` and `bg`, in its theme. A unit test computes these ratios from the token file, so a later change cannot break them silently. Every text token must also meet AA on the backgrounds it is used on; `faint` is allowed only on `chrome` and `surface`.

AA includes non-text contrast (WCAG 1.4.11). The edge of an input, checkbox, radio or switch, and the focus ring, need at least 3:1 against what surrounds them, so controls use `control-border` rather than `border-strong` (which is only 1.5:1). Some things stay soft because something else already identifies them: panel borders and row dividers are decoration, a text button is identified by its label, a status dot repeats a word, and a meter writes its percentage. The contrast test checks the non-text pairs too. *(Claude's call: this is the smallest change to the approved look that meets AA.)*

The existing shadcn token names (`--background`, `--primary`, `--destructive`, `--muted-foreground`…) are mapped onto these tokens in `globals.css`, so the components that are not yet restyled follow the new palette from step 1.

### Type

- Instrument Sans 400/500/600 for everything, and JetBrains Mono 400/500 for machine values and the terminal. Both are loaded with `next/font/local` from files in `apps/web`, with their `OFL.txt` next to them. The fallback is the system UI and monospace stacks.
- Scale (px, size/weight): page title 26/600 (−0.01em), page subtitle 14.5/400, section title 15/600, body 14/400, table 13.5/400, caption 12.5–13/400, sidebar group label 12/500, mono 12–13.5.
- Sentence case everywhere. No all-caps labels, and no labels above headings.

### Shape and space

- Radius: 6 px for controls (buttons, inputs, nav rows), 8 px for panels, tiles and the terminal, and fully rounded for status pills.
- Heights: 34 px controls, 56 px top bar, 240 px sidebar.
- Content column: at most 1160 px, padded 28 px top and 32 px sides. Sections are 24 px apart, grid gaps are 20 px and tiles are 12 px apart.
- Borders, not shadows. The only shadows are on menus and dialogs, which float above the page.

### Components

Restyled from the existing 14: alert, badge, button, card, dialog, dropdown-menu, input, label, progress, select, separator, table, tabs, textarea. Added:

- **StatusPill:** a dot plus a word, with tone `ok | warn | down | idle`. It replaces `customer/status-pill.tsx` and `customer/certificate-pill.tsx` and the hand-coloured status text.
- **PageHeader:** title, subtitle, actions on the right, an optional status pill.
- **Panel:** a section with a header (title, one-line description, one link on the right) and a body that holds a table, rows or facts.
- **TaskTile:** an icon in the accent, a title, and one line saying what the task does. At most three or four per page.
- **Facts:** a row of key facts (label, value, one line of context) divided by soft rules.
- **AlertRow:** a status pill, one sentence, and a single "what to do" link.
- **Kbd:** a keyboard key.
- **Meter:** a thin bar for disk use, coloured by threshold (neutral, then `warn`, then `down`).
- **Terminal:** see below.

Empty, loading and error states follow one pattern each, written in `DESIGN.md` by the components step.

## The shell

```
+------------------------+------------------------------------------------------+
| [HP] Administration  ^v| Administration / Health      Checked at 15:42 [Again] |
|      Server 203.0.113.10+------------------------------------------------------+
| [ Search...    Ctrl K ]| Health                                               |
|  > Health              | What works on this server now: ...                   |
| Hosting                | [+ New application] [Add a customer] [Certificates]  |
|    Server              | +-- Alerts --------------------------+ +-- Disks --+ |
|    Applications        | | (Down) site restarting  Open log   | | ====-- 41%| |
|    Templates           | +------------------------------------+ +-----------+ |
|    Registry logins     | +-- Panel parts (table) ----------------------------+ |
| Traffic and security   | +-- Sites' containers (table) ----------------------+ |
| Services               |                                                      |
| People and records     |                                                      |
| Panel                  |                                                      |
| ---------------------- |                                                      |
| MF Name    [theme] [EN]|                                                      |
+------------------------+------------------------------------------------------+
```

- **Admin sidebar groups:**
  - Health (alone at the top);
  - Hosting: Server, Applications, Templates, Registry logins (only where application templates are on, as today);
  - Traffic and security: Certificates, Firewall;
  - Services: Email, Backups, Notifications;
  - People and records: Users, Activity log, Logs;
  - Panel: Updates, Branding.
  All fourteen of today's entries stay, plus Branding.
- **Customer sidebar:**
  - On the list pages: "Your applications", then an "Account" group (Notifications, Account).
  - Inside a site or an application: a back link "Your applications", a card with its name and kind, its own pages, and the Account group below.
    - A site's pages are Overview, WordPress, Web addresses, Files, Database, Backups and Logs, as its kind allows. They replace today's site tabs.
    - An application's single page is split into a few pages that group its sections, for example Overview, Logs, Web addresses, Data and backups, Settings, History. The owner chose this so that sites and applications are navigated the same way. `/apps/<id>` stays as the Overview. Nothing in the panel links to a section of today's page, so no link breaks.
    - The administrator's application page stays one page, restyled in place. Administrators reach it from the admin sidebar, and it has no customer sidebar to fill. *(Claude's call.)*
- **Account switcher:** at the top of the sidebar, it names where the person is.
  - For a customer, it shows the customer's name and how many applications they have. It opens the menu that today's top bar has: every site and application they own, then "New application". *(Claude's call: the menu is an existing function and it stays; Ctrl K is a second way in, not a replacement.)*
  - For an administrator, it shows "Administration" and the server's address.
  - During a support visit, it shows the visited customer, with an action to end the visit and go back to Administration. The existing support banner stays.
  - Visits still start only where they start today. The switcher adds no new way into a customer's panel.
- **Top bar:** the breadcrumb on the left, and the page's own status or refresh controls on the right.
- **Ctrl K search:** a dialog that finds pages (from the navigation the person can see) and records the person can open. For a customer, those are their sites and applications. For an administrator, they are also all applications, customers and users. It is built from the list reads the panel already makes, with no new endpoint. It is fully keyboard driven, and Ctrl K or Cmd K opens it from anywhere.
- **Sidebar footer:** avatar initials, name, role or customer, the theme button and the language button.
  - The theme button opens a menu: System, Light, Dark.
  - The choice is kept in a cookie. The server sets the theme class on `<html>` before the page is sent, and "System" is resolved by a CSS media query, so no theme flashes.
  - Sign-out stays in the account menu.
- **Small screens:** below about 1024 px the sidebar becomes a drawer opened from a menu button in the top bar. Every page must work at 360 px wide.

### Customer site page

```
+------------------------+------------------------------------------------------+
| [EF] Example Furniture | Your applications / shop.example.com     [Search ]   |
| < Your applications    +------------------------------------------------------+
| shop.example.com       | shop.example.com (Online) [Back up now] [Open WP ->] |
| WordPress site         | Your site is online and working.                     |
|  > Overview            | +-- Updates | Last backup | Certificate | Disk -----+ |
|    WordPress           | +-- Web addresses (table, with what to fix) ------+ |
|    Web addresses       | +-- WordPress updates --+ +-- Recent activity ---+ |
|    Files ...           |                                                      |
| Account                |                                                      |
| GR Name  [theme] [IT]  |                                                      |
+------------------------+------------------------------------------------------+
```

## Branding

- **Data:** one row holding the panel name and the accent key (`blue | teal | violet | rose`).
  - The name is 1 to 40 characters after trimming, with no control, direction-override or isolate characters. The default is "Hosting Panel" with the blue accent.
  - The step adds a migration, the DTOs in `packages/contracts`, and an ADR with the next number.
- **API:**
  - `GET` and `PATCH /v1/admin/branding`, for server administrators only, like the mail relay settings. Every change writes an audit row, `admin.branding.update`.
  - An unauthenticated `GET /v1/branding` returns only the name and the accent key, so the sign-in pages can show them.
- **Web:**
  - A Branding page in the Panel group: a name field, the four accents shown as labelled swatches with a live preview in both themes, and Save.
  - The name appears in the sidebar mark (initials of its first two words), in browser tab titles ("<page> - <name>") and on the sign-in, password-reset and change-password pages.
  - The accent is set as a `data-accent` attribute on `<html>`, rendered by the server, and the CSS picks the matching pair.

## The terminal

```
+-- (o) Connected   www-data in shop.example.com   Ends at 16:12 [Ctrl-C] [Ctrl-D] [Close session] --+
| Connected at 15:42. The session ends by itself at 16:12.                                            |
| www-data@shop.example.com:/var/www/html$ ls --color                                                 |
| index.php  wp-admin  wp-config.php  wp-content  ...                                                 |
| www-data@shop.example.com:/var/www/html$ wc -l wp-content/debug.log_                                |
+-- Enter runs the line. Ctrl-C stops the running command, Ctrl-D ends the shell. --------------------+
```

- It has one palette in both themes: ground #0A0D12, chrome #12161D, border #232A36, text #D7DEE8, dim #7D8798. The colours are green #5BE0A4, blue #8AB4FF, yellow #F4BC5B and red #FF8A8A, and the remaining basic colours are chosen to the same contrast.
- The screen holds the output and the line being typed. The cursor sits where typing happens, the text wraps at the screen's edge, and the blinking stops under reduced motion.
- **Input** goes to a focused, labelled text field that the screen mirrors at the prompt. Behaviour stays as it is today: one line at a time, Enter sends, and Ctrl-C and Ctrl-D work as they do now and are also buttons in the title bar. The log region stays a polite live region.
- **Colours on the page:** the output keeps the basic SGR colours, drawn in the terminal palette: reset, bold, dim, and the 8 normal and 8 bright foreground colours. Background, 256-colour and true-colour codes are dropped, and the text they apply to stays. Every other escape sequence is still removed. The current protections stay too: the length limits, the bidi filtering and the dropped-output notice. Colour codes never let text get past them.

### The shell changes too

The owner chose to change the shell as well as the page, so the prompt and program output can show colour. This amends the text-only rule of ADR 0027 (sites) and ADR 0041 (application components), so the step starts with a new ADR.
- **Terminal type:** the executor starts the shell with a terminal type that lets programs colour their output, instead of `TERM=dumb`. The ADR names the type after trying it on the images the panel runs: Debian-based images with `dash`, and Alpine with BusyBox `ash`. A terminal type also makes some shells and programs send cursor and screen sequences. The page keeps removing those, and the tests prove it with what these shells really send.
- **Prompt:** `user@name:path$`, with the user and name in green and the path in blue.
  - `name` is the site's main address, or the application's name and component key. The API passes it to the executor, and the executor accepts it only if it holds nothing but letters, digits, dots and hyphens, because the shell expands its prompt.
  - It is never the container's hostname, which Docker sets to part of the container ID.
  - When the shell cannot tell its own user name (application components, ADR 0041), the prompt starts at `name`.
- **What shows colour:** the prompt, and programs that colour their output on a terminal by default. `ls` and `grep` show colour only when asked with `--color`, because the shell has no start-up file to set aliases, and the panel adds none to customers' containers.
- **Title bar:** it names the site or component from what the session already carries. It shows `www-data` for sites, which is always their user (ADR 0027), and no user for application components. No field is added to the session's public data.
- **Unchanged:** the user, the folder, the 24×80 size, line-by-line writing, the time limit, the code to open a session, the audit rows, and that only administrators get a terminal.
- The code field that opens a session sits inside the terminal frame, where the screen will appear.
- The session end time, the reconnecting notice and errors are shown in the terminal's title or footer bars, not as loose paragraphs.

## Order of work

Each step is one issue and one PR:

1. **Foundation:**
   - the tokens in both themes, the accent pairs and the shadcn mapping;
   - the fonts;
   - the theme cookie, server-side class and menu (in the current header until step 3);
   - the contrast test;
   - a test that fails on raw colours in components;
   - `DESIGN.md`.

   The raw-colour test has an allowlist, generated in step 1, of the files that set colours by hand when the step starts: Tailwind palette classes, hex, `rgb()` and `oklch()` values, and `dark:` variants. There are about two dozen today. Each later PR removes its own files from the list, and the list is empty at the end.
2. **Components:** restyle the 14 components and add the new ones. `DESIGN.md` gains each component's job and its states.
3. **Shell:** the admin and customer sidebars, the account switcher, the top bar, the drawer and Ctrl K search. This replaces `Header`, `SidebarNav`, `CustomerTopBar` and the site tabs.
4. **Branding:** the migration, contracts, API, audit, page, and its use in the shell and on the sign-in pages.
5. **Terminal:** the new ADR, the executor's terminal type and prompt, the API passing the prompt's name, and the page.
6. **Page groups,** one PR each, in this order. The builder may split a group that turns out too large.
   1. Sign-in and account pages.
   2. Admin Health.
   3. Admin Server and Updates.
   4. Admin Applications: sites, a site's web addresses, application detail.
   5. Templates: site and application templates, editors, the image form, Compose import.
   6. Traffic and security, plus Registry logins.
   7. Services: Email, Backups, Notifications.
   8. People and records: Users, Activity log, Logs.
   9. Customer lists and the new-site and new-application wizards.
   10. Customer site pages.
   11. Customer application pages: the split into pages, then the restyle. These may be two PRs.

### For every step

- **Design reviewer:** runs in the background next to the code reviewer. It checks the change against `DESIGN.md` and the patterns above: tokens instead of raw colours, the same component for the same job, the type scale, spacing, both themes, every state (empty, loading, error), focus and keyboard, and copy in both languages.
- **Fixes:** what the reviewers find is fixed before the PR is marked ready.
- **`DESIGN.md`:** updated in the same PR whenever the step adds or changes a token, a component or a pattern.
- **Tests:** tests that check markup or classes are updated in the PR that changes them, and only the touched test files run during work. The full verify runs once at the end of the step, alone.
- **Visual check:** when a browser is available, the step's pages are checked in the local trial (ports 3100/4100, never the live panel's 3000/4000) in light and dark, at desktop and phone widths.

## Left to the builder

- The components' exact props, their file layout, and how they are composed with `cva`.
- How the Ctrl K index is assembled from the existing reads, and how it ranks results.
- The exact drawer breakpoint and its animation, which respects reduced motion.
- The empty, loading and error patterns, within the principles above.
- Icons, chosen from `lucide-react` to match the mockups.
- The migration number, the ADR number, and the audit details' field names, following the repository's conventions.
- Splitting a page group into two PRs if it is too large to review.
