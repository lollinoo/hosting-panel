# Panel redesign step 2: components. Implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The 14 components in `apps/web/src/components/ui/` take the redesign's look, and the new parts (StatusPill, PageHeader, Panel, TaskTile, Facts, AlertRow, Kbd, Meter, and the empty, loading and error states) exist, with tests. `DESIGN.md` records each component's job and states.

**Architecture:**
- The type scale becomes named Tailwind sizes in `globals.css` (`text-title` … `text-label`), and `cn` learns them, so `tailwind-merge` stops treating `text-section` as a colour.
- There is one focus recipe for things you press (an outline) and one for fields (a border plus a ring). Both live in `components/ui/focus.ts`.
- Status has one look: `ui/status-pill.tsx`. Badge renders it for status variants and a neutral label otherwise. The customer site and certificate pills become thin adapters over it, and the status maps name tones.
- Borders, not shadows: only menus (dropdown and select content) and dialog content keep a shadow.
- `--hp-accent-soft` is computed in TypeScript as a hex for each accent and theme. `tokens.css` holds no `color-mix()`, so a browser without it never falls back to the full accent.
- The page parts and the states are new files. Pages adopt them in the page-group steps. `shared/load-error.tsx` adopts `ErrorState` now, because it is shared by 37 files.
- The Terminal component waits for step 5, as the spec's order of work says.

**Tech Stack:** Next.js 16 App Router, Tailwind CSS v4 (`@theme`), shadcn components on `radix-ui`, `class-variance-authority`, `tailwind-merge` 3 (`extendTailwindMerge`), `lucide-react`, Vitest in the node environment (`renderToStaticMarkup`).

**Spec:** `docs/superpowers/specs/2026-12-06-panel-redesign-design.md`. Read "The design system" (Components, Type, Shape), "For every step", and "Order of work" step 2. `DESIGN.md` at the repo root is the design system as built by step 1. Issue #465, PR #466.

## Global Constraints

- **Dependencies:** none are added. `lucide-react`, `radix-ui`, `class-variance-authority` and `tailwind-merge` are already there.
- **Colours:** components name tokens only. Never use a palette class, hex, colour function or `dark:` (the raw-colour test enforces it). The accent never shows status: status uses the five tones `ok`, `warn`, `down`, `idle`, `busy`, each on its `-bg` ground.
- **Borders, not shadows:** only `dropdown-menu.tsx` (content and sub-content), `select.tsx` (content) and `dialog.tsx` (content) may carry a `shadow-*` class.
- **Contrast:** WCAG AA, which is 4.5:1 for text and 3:1 for control edges and the focus ring. A new text-on-ground pair is added to `apps/web/test/theme-contrast.test.ts`.
- **Strings:** a ui component has no words of its own. Its words come from the caller, who takes them from `src/i18n/it.ts` and `src/i18n/en.ts`. Italian is the default.
- **Type:** text sizes come from the scale (Task 1). Do not use `text-sm`, `text-xs` or `text-[Npx]` in the files this plan restyles.
- **Scope:** `HARNESS.md` holds. Change only the files the task lists, plus the tests that pin a class string the task changes on purpose. Say so in the report.
- **DESIGN.md:** each task updates the sections about what it built, in the same task. It is written in plain English and describes the code as it is.
- **Tests:**
  - Test files are `.ts` (the root vitest config includes only `apps/**/*.test.ts`), so they use `createElement`, not JSX.
  - Run only the test files the task touches, one at a time. The controller runs the full verify once, at the end.
- **Public repository:** no e-mail addresses, personal details, host paths or real server names in code, tests or docs. Use `example.com`.
- **Commands,** run from the worktree root:
  - One test: `corepack pnpm exec vitest run apps/web/test/<file>.test.ts`
  - Rewrite the token snapshot: `corepack pnpm exec vitest run apps/web/test/theme-tokens.test.ts -u`
  - Typecheck: `corepack pnpm --filter @hosting-panel/web typecheck`
  - Lint: `corepack pnpm exec eslint <files>`

## Review Focus

Each line has a test, added to the task named on it.
- **A browser without `color-mix()`.** The selected table row and the task tile's icon chip must show the soft accent, never the full accent behind dark text. The fix is that `tokens.css` holds no `color-mix(` and each accent and theme carries its own hex. *Task 1.*
- **A type class next to a colour class.** `cn("text-section", "text-muted")` must keep both. Plain `twMerge` drops the size, so headings would silently lose their scale wherever a caller adds a colour. *Task 1.*
- **Keyboard focus.** Every pressable restyled or new part shows the outline recipe. In Tailwind 4, `outline-none` sets `outline-style: none`, which would erase the recipe, so it must not appear beside it. This covers the button, tab trigger, dialog close, task tile and the Panel and AlertRow links. *Tasks 2, 3, 4, 7.*
- **Legacy variant names in existing callers.** Alert `destructive | warning | info` and Badge `success | warning | destructive | secondary | outline | default` keep rendering a defined look. A neutral label such as "Primary" (`secondary`) never gets a status dot. *Tasks 4, 5.*
- **Meter edge values.** `value` above 100, below 0 or `NaN`, and exactly 80 or 90. It clamps to 0–100, `NaN` reads as 0, and the thresholds include their value. *Task 7.*

---

### Task 1: Type scale, `cn`, soft accent as a hex, overlay token

**Files:**
- Modify: `apps/web/src/app/globals.css` (the `@theme` block)
- Modify: `apps/web/src/lib/utils.ts`
- Modify: `apps/web/src/theme/contrast.ts`, `apps/web/src/theme/token-css.ts`, `apps/web/src/theme/tokens.ts`
- Regenerate: `apps/web/src/app/tokens.css` (snapshot)
- Test: create `apps/web/test/type-scale.test.ts`; extend `apps/web/test/theme-tokens.test.ts` and `apps/web/test/theme-contrast.test.ts`
- Modify: `DESIGN.md` (Type, Accent table, both colour tables for `overlay`, "How to change a token" if it names the accent-soft formula)

**Interfaces:**
- Produces:
  - The classes `text-title`, `text-subtitle`, `text-section`, `text-body`, `text-table`, `text-caption` and `text-label`.
  - `cn(...inputs: ClassValue[]): string`, aware of those sizes.
  - `toHex(rgb: Rgb): string` in `@/theme/contrast`.
  - The token `overlay`, which gives the class `bg-overlay`.

- [ ] **Step 1: Write the failing tests.**
  - `type-scale.test.ts`:
    - It reads `src/app/globals.css` and expects each size, line height, weight and letter-spacing in the table below as `--text-<name>`, `--text-<name>--line-height`, `--text-<name>--font-weight` and `--text-<name>--letter-spacing`.
    - `cn("text-section", "text-muted")` is `"text-section text-muted"`.
    - `cn("text-sm", "text-body")` is `"text-body"`.
    - `cn("text-title", "text-label")` is `"text-label"`.
  - `theme-tokens.test.ts`:
    - "tokens.css holds no color-mix": `expect(tokenCss()).not.toContain("color-mix(")`.
    - "each accent and theme carries its own soft hex": for every `AccentKey` and theme, the rule for that accent (the light rule, `[data-theme="dark"]` and the system-dark media rule) declares `--hp-accent-soft: toHex(mix(accent, ACCENT_SOFT_PERCENT[theme], palette.surface))`. `palette` is `light` or `dark`.
    - "the overlay token is declared in both themes".
  - `theme-contrast.test.ts`: `toHex([229.5, 229.5, 229.5])` is `"#E6E6E6"`, `toHex([0, 0, 0])` is `"#000000"`, and `toHex([255, 255, 255])` is `"#FFFFFF"`.

  | Class | Size | Line height | Weight | Letter-spacing |
  |---|---|---|---|---|
  | `text-title` | `1.625rem` (26 px) | `2rem` | `600` | `-0.01em` |
  | `text-subtitle` | `0.90625rem` (14.5 px) | `1.375rem` | | |
  | `text-section` | `0.9375rem` (15 px) | `1.375rem` | `600` | |
  | `text-body` | `0.875rem` (14 px) | `1.25rem` | | |
  | `text-table` | `0.84375rem` (13.5 px) | `1.25rem` | | |
  | `text-caption` | `0.78125rem` (12.5 px) | `1.125rem` | | |
  | `text-label` | `0.75rem` (12 px) | `1rem` | `500` | |

- [ ] **Step 2: Run the three files and see them fail.**

- [ ] **Step 3: Implement.**
  - **`globals.css`:** add the scale to `@theme`.
  - **`utils.ts`:** build `cn` from `extendTailwindMerge({ extend: { theme: { text: ["title", "subtitle", "section", "body", "table", "caption", "label"] } } })`.
  - **`contrast.ts`:** add `toHex`. Round each channel with `Math.round`, clamp it to 0–255, and write uppercase `#RRGGBB`.
  - **`token-css.ts`:**
    - `accentPair(key, theme)` adds `--hp-accent-soft` as a precomputed hex, over the theme palette's `surface`.
    - `themeDecls` stops writing the `color-mix` line.
  - **`tokens.ts`:**
    - Append `overlay` to the end of `TOKEN_NAMES`.
    - The values are light `rgba(21, 24, 29, 0.45)` and dark `rgba(5, 7, 10, 0.7)`.
    - If a test requires every token in a contrast table, `overlay` is not text: exempt it there with a comment.
  - **Snapshot:** regenerate it with the `-u` command. Check that the diff of `tokens.css` touches only `--hp-accent-soft`, `--hp-overlay` and `--color-overlay`.

- [ ] **Step 4: Run the three test files and `theme-contrast.test.ts` one at a time, then the typecheck. All pass.**

- [ ] **Step 5: Update DESIGN.md.**
  - **Type:** replace the scale's prose with the class table, and say why `cn` knows the names.
  - **Accent table:** accent-soft is "computed in `token-css.ts` as a hex", no longer with `color-mix`.
  - **Colour tables:** add the `overlay` rows ("the dimmed page behind a dialog").

- [ ] **Step 6: Commit.** Use `feat(web): type scale classes, soft accent as a hex and an overlay token`.

---

### Task 2: Controls: button, input, textarea, select, label

**Files:**
- Create: `apps/web/src/components/ui/focus.ts`
- Modify: `apps/web/src/components/ui/button.tsx`, `input.tsx`, `textarea.tsx`, `select.tsx`, `label.tsx`
- Test: create `apps/web/test/ui-controls.test.ts`
- Modify: `DESIGN.md` (Shape and space: heights and focus; Components: Button and Fields)

**Interfaces:**
- Consumes: the type classes and `cn` from Task 1.
- Produces, from `@/components/ui/focus`:
  - `FOCUS_RING = "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"`
  - `FIELD_FOCUS = "focus-visible:border-ring focus-visible:ring-1 focus-visible:ring-ring"`
  - The menu recipe that Task 4 copies: content `rounded-lg border bg-surface text-foreground shadow-md`, items `rounded-md focus:bg-hover focus:text-foreground`.

- [ ] **Step 1: Write the failing tests** in `ui-controls.test.ts`. Render with `createElement` and `renderToStaticMarkup`, and read the class attribute. For the Radix select, read the source with `fs` instead.
  - **"a button carries no shadow and one focus recipe":**
    - For every variant, the class has no `shadow` token (match `/(?<![\w-])shadow(?:-[\w]+)?(?![\w-])/`).
    - It contains `FOCUS_RING`.
    - It does not contain `outline-none`.
  - **"the button variants name tokens":**

    | Variant | Class contains |
    |---|---|
    | default | `bg-accent text-on-accent` |
    | destructive | `bg-down text-on-down` |
    | outline | `border-border-strong bg-surface` |
    | secondary | `bg-surface-2` |
    | ghost | `hover:bg-hover` |
    | link | `text-accent` |
  - **"button heights":**

    | Size | Class contains |
    |---|---|
    | default | `h-8.5` |
    | sm | `h-7.5` |
    | lg | `h-10` |
    | icon | `size-8.5` |
  - **"a field sits on surface with a control edge":** input and textarea each contain:
    - `bg-surface`, `border-input`, `placeholder:text-muted-2`, `aria-invalid:border-down` and `FIELD_FOCUS`;
    - no `bg-transparent` and no shadow.
  - **The select's source:**
    - The trigger has the field classes and `h-8.5`.
    - The content has `rounded-lg border bg-surface` and `shadow-md`.
    - Items have `rounded-md` and `focus:bg-hover`.
    - The source has no `bg-popover`.
  - **The label** contains `text-label` and `text-text-2`.

- [ ] **Step 2: Run it and see it fail.**

- [ ] **Step 3: Implement.**
  - **Button:**
    - The base uses `text-body font-medium` and `FOCUS_RING`, with no `focus-visible:outline-none` and no `ring`.
    - Variants:

      | Variant | Classes |
      |---|---|
      | default | `bg-accent text-on-accent hover:bg-accent/90` |
      | destructive | `bg-down text-on-down hover:bg-down/90` |
      | outline | `border border-border-strong bg-surface text-foreground hover:bg-hover` |
      | secondary | `bg-surface-2 text-foreground hover:bg-hover` |
      | ghost | `text-text-2 hover:bg-hover hover:text-foreground` |
      | link | `text-accent underline-offset-4 hover:underline` |
    - Sizes:

      | Size | Classes |
      |---|---|
      | default | `h-8.5 px-3.5` |
      | sm | `h-7.5 px-2.5 text-caption` |
      | lg | `h-10 px-5` |
      | icon | `size-8.5` |
  - **Input and textarea:**
    - Classes: `border border-input bg-surface text-foreground placeholder:text-muted-2 aria-invalid:border-down`, with `FIELD_FOCUS` and no shadow.
    - Input height `h-8.5`.
    - Keep the 16 px size on phones: `text-base md:text-body`. That stops iOS from zooming into a field.
  - **Select:**
    - Trigger: the same field look, `h-8.5 text-body`.
    - Content: the menu recipe.
    - Items: `rounded-md`, text `text-body`.
    - Label: `text-label text-muted-2`.
    - Separator: `bg-border-soft`.
  - **Label:** `text-label text-text-2`, keeping the `peer-disabled` rules.

- [ ] **Step 4: Run `ui-controls.test.ts`, then the typecheck and lint on the touched files.** Grep `apps/web/test` for any class string you removed (`shadow-sm`, `h-9`, `bg-transparent`, `bg-popover`). Update a test only where it pins the old look on purpose, and list it in the report.

- [ ] **Step 5: Update DESIGN.md.**
  - **Shape and space:** control height is 34 px (`h-8.5`), with sm 30 px and lg 40 px. Write down both focus recipes and why `outline-none` must not sit beside them.
  - **Components:**
    - Button: its job, variants and states (rest, hover, focus, disabled). Say that the outline button's edge is `border-strong`: a button is named by its word, so its edge needs no 3:1.
    - Fields: input, textarea, select trigger and label, with their states (rest, focus, invalid, disabled). Their edge is `control-border` at 3:1, because nothing inside an empty field shows where it is.

- [ ] **Step 6: Commit.** Use `feat(web): restyle buttons and fields with one focus recipe and no shadows`.

---

### Task 3: Surfaces: card, table, tabs, separator, progress

**Files:**
- Modify: `apps/web/src/components/ui/card.tsx`, `table.tsx`, `tabs.tsx`, `separator.tsx`, `progress.tsx`
- Test: create `apps/web/test/ui-surfaces.test.ts`; `apps/web/test/theme-tokens.test.ts` only if its tab test needs it (keep its pinned substrings, see below)
- Modify: `DESIGN.md` (Components: Card, Table, Tabs, Separator, Progress; Shape: row dividers now built)

**Interfaces:**
- Consumes: `FOCUS_RING` and the type classes.

- [ ] **Step 1: Write the failing tests** in `ui-surfaces.test.ts`.
  - **Card:**
    - `rounded-lg border bg-surface`, with no shadow and no `rounded-xl`.
    - CardTitle contains `text-section`.
    - CardDescription contains `text-caption text-muted`.
  - **Table:**

    | Part | Classes |
    |---|---|
    | Table | `text-table` |
    | TableRow | `border-border-soft hover:bg-hover data-[state=selected]:bg-accent-soft` |
    | TableHeader | `bg-surface-2 [&_tr]:border-border` |
    | TableHead | `text-label text-muted-2` |
    | TableFooter | `bg-surface-2`, with no `/50` |
  - **Tabs** (from the source):
    - The trigger contains `data-[state=active]:border-border`, `FOCUS_RING` and `text-body`.
    - It has no `shadow` and no `outline-none`.
    - The list still contains `bg-background p-1`, and the trigger still contains `data-[state=active]:bg-surface ` with its trailing space. `theme-tokens.test.ts` pins both.
  - **Progress** (render or source): the track contains `bg-idle-bg`, the indicator contains `bg-busy`, and there is no `bg-primary`.

- [ ] **Step 2: Run it and see it fail.**

- [ ] **Step 3: Implement.**
  - **Card:**
    - Card: `rounded-lg border bg-surface text-foreground`.
    - The header, content and footer use `p-5` (content and footer keep `pt-0`).
    - Title: `text-section text-foreground`.
    - Description: `text-caption text-muted`.
  - **Table:**

    | Part | Classes |
    |---|---|
    | Table | `text-table` |
    | TableHeader | `bg-surface-2 [&_tr]:border-b [&_tr]:border-border [&_tr]:hover:bg-transparent` |
    | TableHead | `h-9 px-3 text-label text-muted-2` |
    | TableRow | `border-b border-border-soft transition-colors hover:bg-hover data-[state=selected]:bg-accent-soft` |
    | TableCell | `px-3 py-2.5` |
    | TableFooter | `border-t bg-surface-2 font-medium` |
    | TableCaption | `text-caption text-muted` |
  - **Tabs:**
    - The list keeps `bg-background p-1`, with `text-muted`.
    - The trigger uses:
      - `rounded-md border border-transparent px-3 py-1 text-body font-medium text-muted hover:text-foreground`;
      - `FOCUS_RING`;
      - `data-[state=active]:bg-surface data-[state=active]:border-border data-[state=active]:text-foreground`.
    - The content uses `mt-3` and `FOCUS_RING`.
  - **Separator:** `bg-border`.
  - **Progress:**
    - Track: `h-1.5 rounded-full bg-idle-bg`.
    - Indicator: `bg-busy`.
    - Progress shows work under way. A level such as disk use is the Meter (Task 7).

- [ ] **Step 4: Run `ui-surfaces.test.ts` and `theme-tokens.test.ts` one at a time, then the typecheck and lint.** Grep the tests for removed class strings, as in Task 2.

- [ ] **Step 5: Update DESIGN.md.**
  - The job and states of Card, Table (hover, selected on `accent-soft`, header ground), Tabs (active chip on surface with a border), Separator and Progress.
  - Under Shape: row dividers are now built (remove "they move here in step 2" in both colour tables).

- [ ] **Step 6: Commit.** Use `feat(web): restyle cards, tables, tabs and progress on borders and the type scale`.

---

### Task 4: Alert, dialog, dropdown menu

**Files:**
- Modify: `apps/web/src/components/ui/alert.tsx`, `dialog.tsx`, `dropdown-menu.tsx`
- Modify: `apps/web/test/raw-colours.test.ts` (remove `components/ui/alert.tsx` and `components/ui/dialog.tsx` from `ALLOWLIST`)
- Test: create `apps/web/test/ui-overlays.test.ts`
- Modify: `DESIGN.md` (Components: Alert, Dialog, Menus; Raw colours: the count)

**Interfaces:**
- Consumes: `FOCUS_RING`, the menu recipe (Task 2) and `bg-overlay` (Task 1).
- Produces: Alert variants `default | ok | warn | down | idle`, with the aliases `destructive` = `down`, `warning` = `warn` and `info` = `idle`.

- [ ] **Step 1: Write the failing tests** in `ui-overlays.test.ts`.
  - **"an alert tone sits on its ground":** each of `ok | warn | down | idle` renders `bg-<tone>-bg`, `text-<tone>` and `border-<tone>/30`.
  - **"the legacy alert names render their tone":** `destructive`, `warning` and `info` render exactly the class of `down`, `warn` and `idle`.
  - **The default alert:** `bg-surface text-foreground`.
  - **The dialog's source:**
    - The overlay contains `bg-overlay` and no `bg-black`.
    - The content contains `rounded-lg` and `shadow-lg`.
    - The close button contains `FOCUS_RING` and not `outline-none`.
    - The title contains `text-section`.
  - **The dropdown menu's source:**
    - Content and sub-content contain `rounded-lg border bg-surface`.
    - Items contain `rounded-md`.
    - There is no `bg-popover` and no `rounded-sm`.

- [ ] **Step 2: Run it and `raw-colours.test.ts`.** The new test fails. The raw-colour test fails once the two files leave the allowlist while they are still dirty.

- [ ] **Step 3: Implement.**
  - **Alert:**
    - Base: `rounded-lg border px-4 py-3 text-body`. Keep the svg placement rules and use `[&>svg]:text-current`.
    - Variants:

      | Variant | Classes |
      |---|---|
      | default | `border-border bg-surface text-foreground` |
      | ok, warn, down, idle | `border-<tone>/30 bg-<tone>-bg text-<tone>` |
      | `destructive`, `warning`, `info` | aliases that reuse the `down`, `warn` and `idle` strings, so the classes are equal by construction |
    - AlertTitle: `font-medium`.
    - AlertDescription: `text-body`.
  - **Dialog:**
    - Overlay: `bg-overlay`.
    - Content: `rounded-lg border bg-surface shadow-lg`.
    - Close button: `rounded-md text-muted hover:text-foreground` and `FOCUS_RING`, in place of `opacity-70` and the ring classes.
    - Title: `text-section`.
    - Description: `text-body text-muted`.
  - **Dropdown menu:**
    - Content and sub-content: the menu recipe (sub-content keeps `shadow-md`, content moves from `shadow-lg` to `shadow-md`).
    - Items, checkbox items, radio items and sub-trigger: `rounded-md text-body`.
    - Label: `text-label text-muted-2`.
    - Separator: `bg-border-soft`.
    - Shortcut: `text-caption text-muted-2`.

- [ ] **Step 4: Run `ui-overlays.test.ts` and `raw-colours.test.ts` one at a time, then the typecheck and lint.**

- [ ] **Step 5: Update DESIGN.md.**
  - Each part's job and states:
    - Alert: tones, and the legacy names kept as aliases (new code uses tone names).
    - Dialog: the overlay token, and the dialog as one of the two kinds of thing that keep a shadow.
    - Menus.
  - Raw colours: the allowlist count goes from 16 to 14.

- [ ] **Step 6: Commit.** Use `feat(web): alert tones, a themed dialog overlay and menus on surface`.

---

### Task 5: StatusPill, Badge and the customer pills

**Files:**
- Create: `apps/web/src/components/ui/status-pill.tsx`
- Modify: `apps/web/src/components/ui/badge.tsx`, `apps/web/src/components/customer/status-pill.tsx`, `apps/web/src/components/customer/certificate-pill.tsx`
- Modify: `apps/web/test/raw-colours.test.ts` (remove `components/ui/badge.tsx`)
- Test: create `apps/web/test/ui-status.test.ts`; update `apps/web/test/customer-shell.test.ts` where it pins the old tone names (`tls-web.qa.test.ts` and `times-name-their-zone.test.ts` render the certificate pill and must stay green)
- Modify: `DESIGN.md` (Components: StatusPill and Badge; Shape: "Borders, not shadows" is built)

**Interfaces:**
- Produces, from `@/components/ui/status-pill`:
  - `TONES = ["ok", "warn", "down", "idle", "busy"] as const` and `type Tone`
  - `interface StatusPillProps extends React.HTMLAttributes<HTMLSpanElement> { tone: Tone }`
  - `function StatusPill(props: StatusPillProps)`
- Produces, from `@/components/ui/badge`:
  - `type BadgeVariant = Tone | "success" | "warning" | "destructive" | "secondary" | "outline" | "default"`
  - `interface BadgeProps extends React.HTMLAttributes<HTMLSpanElement> { variant?: BadgeVariant | null }`
  - `BADGE_TONE: Readonly<Partial<Record<BadgeVariant, Tone>>>`. It maps each tone to itself, `success` to `ok`, `warning` to `warn` and `destructive` to `down`.
  - `Badge`. `badgeVariants` is removed: nothing outside the file imports it.
- `toSiteStatusView(...)` in `customer/status-pill.tsx` returns `{ tone: Tone; labelKey }`, with `Tone` from the ui pill.

- [ ] **Step 1: Write the failing tests** in `ui-status.test.ts`.
  - **"a pill is a dot plus the word"**, for each tone:
    - The outer span contains `rounded-full`, `bg-<tone>-bg`, `text-<tone>` and `text-label`, and has `data-tone="<tone>"`.
    - Its first child is a `span` with `aria-hidden="true"`.
    - The word follows.
  - **"the busy dot is a ring":** busy's dot contains `border-busy` and `rounded-full`, and no `bg-busy`. Each other dot contains `bg-<tone>`.
  - **"Badge renders the pill for a status":** `Badge` with `ok`, `success`, `warning`, `destructive` and `busy` renders the same markup as `StatusPill` with the mapped tone.
  - **"Badge renders a neutral label otherwise":**
    - `secondary`, `outline`, `default` and no variant render `border-border` and `text-muted-2`.
    - They have no `aria-hidden` dot and no `-bg` ground.
  - **"only menus and dialogs carry a shadow":** for each `.tsx` file in `src/components/ui/`, the source matches `/(?<![\w-])shadow(?:-[\w]+)?(?![\w-])/` only in `dialog.tsx`, `dropdown-menu.tsx` and `select.tsx`.
  - **"the customer site pill speaks in tones":**

    | Status | Tone |
    |---|---|
    | `ready` | `ok` |
    | `ready` with a drift summary | `warn` |
    | `deploying` | `busy` |
    | `stopped` | `idle` |

    Every `toSiteStatusView` tone is in `TONES`.

- [ ] **Step 2: Run it and see it fail.**

- [ ] **Step 3: Implement.**
  - **`StatusPill`:**
    - Outer span: `inline-flex items-center gap-1.5 whitespace-nowrap rounded-full px-2 py-0.5 text-label`, plus the tone's `bg-<tone>-bg text-<tone>`.
    - The dot is `size-1.5 rounded-full bg-<tone>`. Busy's dot is a ring instead: `size-2 rounded-full border-[1.5px] border-busy`.
    - Write the five ground strings and the five dot strings in full, as two `Record<Tone, string>`, so Tailwind sees each class.
  - **`Badge`:** when `BADGE_TONE[variant]` exists, return `StatusPill` with that tone. Otherwise return a `span` with `inline-flex items-center whitespace-nowrap rounded-md border border-border px-1.5 py-0.5 text-label text-muted-2`. `className` merges last, through `cn`.
  - **`customer/status-pill.tsx`:**
    - Its view map uses the five tones. A state where the panel is working (deploying, setting up, updating) is `busy`. An error is `down`. Stopped is `idle`. A ready site that has drifted is `warn`.
    - It renders the ui `StatusPill`, imported under another name because the customer export is also called `StatusPill`.
  - **`customer/certificate-pill.tsx`:** keep `domainView` as it is. Map its tones `ok→ok`, `warn→warn`, `error→down`, `muted→idle`, and render the ui `StatusPill`. Keep `LocalTime` for the expiry date.

- [ ] **Step 4: Run `ui-status.test.ts`, `customer-shell.test.ts`, `tls-web.qa.test.ts`, `times-name-their-zone.test.ts` and `raw-colours.test.ts` one at a time, then the typecheck and lint.**

- [ ] **Step 5: Update DESIGN.md.**
  - **StatusPill:** its job, the five tones, the dot and the ring. The customer pills are adapters over it.
  - **Badge:** status variants render the pill, and the rest are a neutral label. The legacy names stay as aliases, and new code uses tone names.
  - **Shape:** "Borders, not shadows" is built, and the sweep test keeps it.
  - **Raw colours:** the allowlist goes from 14 to 13.
  - **Components table:** mark StatusPill as built.

- [ ] **Step 6: Commit.** Use `feat(web): one status pill for badges and the customer site and certificate pills`.

---

### Task 6: Status maps name tones

**Files:**
- Modify:
  - `apps/web/src/components/app-stacks/app-stack-view.ts` (`APP_STACK_STATUS_TONE`, `COMPONENT_HEALTH_TONE`, and its `Tone` type)
  - `apps/web/src/components/app-stacks/app-stack-backups.tsx` (`APP_STACK_BACKUP_STATUS_TONE`)
  - `apps/web/src/components/app-stacks/app-stack-links.tsx` (`tone()`)
  - `apps/web/src/components/customer/domains-panel.tsx` (`VARIANT`)
  - `apps/web/src/components/shared/operation-timeline.tsx` (`getOperationBadgeVariant` and `getStepBadgeVariant`)
- Test: extend `apps/web/test/ui-status.test.ts`; update the existing tests that pin those maps' values (find them with `grep -rn "APP_STACK_STATUS_TONE\|COMPONENT_HEALTH_TONE\|APP_STACK_BACKUP_STATUS_TONE" apps/web/test`)
- Modify: `DESIGN.md` (one line under Badge: status maps name tones)

**Interfaces:**
- Consumes: `Tone` and `TONES` from `@/components/ui/status-pill` (Task 5).
- Produces: the five maps' values are `Tone`. `app-stack-view.ts` re-exports or imports the ui `Tone` instead of its own badge-variant type.

- [ ] **Step 1: Write the failing test** in `ui-status.test.ts`: "every status map names a tone".
  - Every value of `APP_STACK_STATUS_TONE`, `COMPONENT_HEALTH_TONE` and `APP_STACK_BACKUP_STATUS_TONE` is in `TONES`.
  - So is `domains-panel`'s map, if it is exported. Export it as `DOMAIN_TONE` for the test.
  - For the operation timeline, test the two functions over every status in their source enums, exporting them for the test.

- [ ] **Step 2: Run it and see it fail.**

- [ ] **Step 3: Implement.** The rule is:
  - `success` becomes `ok`, `warning` becomes `warn`, `destructive` becomes `down`.
  - `secondary`, `outline` or `default` becomes `busy` when the state means the panel is working: queued, deploying, starting, stopping, updating, pending, running (for a job), applying, restoring and the like.
  - It becomes `idle` when the state is at rest: stopped, not in use, skipped, cancelled.
  - Keep each status's meaning: a state that was a warning stays `warn`.
  - In `operation-timeline.tsx`, change only the two functions. The file stays on the raw-colour allowlist for its other colours, which its page group cleans.

- [ ] **Step 4: Run `ui-status.test.ts` and each updated test file one at a time, then the typecheck and lint.**

- [ ] **Step 5: Update DESIGN.md.** One line under Badge: status maps name tones, so work in progress shows the busy ring wherever it appears.

- [ ] **Step 6: Commit.** Use `refactor(web): status maps name the five tones`.

---

### Task 7: Page parts: PageHeader, Panel, TaskTile, Facts, AlertRow, Kbd, Meter

**Files:**
- Create in `apps/web/src/components/ui/`: `page-header.tsx`, `panel.tsx`, `task-tile.tsx`, `facts.tsx`, `alert-row.tsx`, `kbd.tsx`, `meter.tsx`
- Test: create `apps/web/test/ui-page-parts.test.ts`
- Modify: `DESIGN.md` (Components: the added table, plus each part's job, props and states)

**Interfaces:**
- Consumes: `StatusPill` and `Tone` (Task 5), `FOCUS_RING` (Task 2) and the type classes.
- Produces:
  - `PageHeader({ title, subtitle?, status?, actions? }: { title: ReactNode; subtitle?: ReactNode; status?: ReactNode; actions?: ReactNode })`
    - A `header`. Its title is an `h1` with `text-title text-foreground`, and the status pill sits beside the title.
    - The subtitle is a `p` with `text-subtitle text-muted`.
    - The actions sit on the right in `flex flex-wrap items-center gap-2`.
    - The whole header is `flex flex-wrap items-start justify-between gap-4`, so the actions wrap under the title on a phone.
  - `Panel({ title, description?, link?, children, className? }: { title: ReactNode; description?: ReactNode; link?: { href: string; label: string }; children: ReactNode; className?: string })`
    - A `section` with `aria-labelledby` set to the id of its `h2`, from `useId`. Classes: `rounded-lg border bg-surface`.
    - The header is `flex items-start justify-between gap-4 border-b px-5 py-3.5`. Its `h2` uses `text-section`, and the description is `text-caption text-muted`.
    - The link is a `next/link` with `text-body font-medium text-accent hover:underline` and `FOCUS_RING`.
    - The body has no padding, so a table or facts reach the edges.
  - `TaskTile({ href, icon, title, description }: { href: string; icon: LucideIcon; title: ReactNode; description: ReactNode })`
    - A `next/link` with `flex items-start gap-3 rounded-lg border bg-surface p-4 transition-colors hover:border-border-strong hover:bg-hover` and `FOCUS_RING`.
    - The icon chip is `flex size-8 shrink-0 items-center justify-center rounded-md bg-accent-soft text-accent`, holding the icon with `size-4` and `aria-hidden`.
    - The title uses `text-body font-medium text-foreground`, and the description `text-caption text-muted`.
  - `Facts({ items }: { items: readonly { label: string; value: ReactNode; context?: ReactNode }[] })`
    - A `dl` with `flex flex-col divide-y divide-border-soft sm:flex-row sm:divide-x sm:divide-y-0`.
    - Each item is a `div` with `min-w-0 flex-1 px-5 py-4`.
    - Inside it: a `dt` with `text-label text-muted-2`, a `dd` with `mt-1 text-section text-foreground`, and, when there is context, a `dd` with `mt-0.5 text-caption text-muted`.
  - `AlertRow({ tone, status, children, action? }: { tone: Tone; status: string; children: ReactNode; action?: { href: string; label: string } })`
    - A `div` with `flex flex-wrap items-center gap-x-3 gap-y-1 px-5 py-3`.
    - It holds `StatusPill` with the `status` word, the sentence in a `p` with `min-w-0 flex-1 text-body text-foreground`, and the action link (as in Panel) with `ml-auto`.
  - `Kbd({ children, className? })`: a `kbd` with `inline-flex h-5 min-w-5 items-center justify-center rounded-sm border border-border-strong bg-surface-2 px-1 font-mono text-label text-text-2`.
  - `Meter({ value, label, warnAt = 80, downAt = 90 }: { value: number; label: string; warnAt?: number; downAt?: number })`
    - Markup: a `div` with `flex items-center gap-3`.
    - Track: `role="meter"`, `aria-label={label}`, `aria-valuemin="0"`, `aria-valuemax="100"`, `aria-valuenow={n}` and `aria-valuetext={`${n}%`}`, with `h-1.5 flex-1 overflow-hidden rounded-full bg-idle-bg`.
    - Fill: `style.width` is `${n}%`.
    - Text: `${n}%`, with `w-10 text-right text-caption tabular-nums text-muted`.
    - `n` is `Math.round` of the value clamped to 0–100. `NaN` reads as 0.
    - The fill is `bg-down` when `n >= downAt`, `bg-warn` when `n >= warnAt`, and `bg-muted-2` otherwise.

- [ ] **Step 1: Write the failing tests** in `ui-page-parts.test.ts`, one `describe` per part. The assertions are the markup and classes in the Interfaces block. Also:
  - **PageHeader:** without `subtitle`, `status` and `actions`, it renders only the `h1`.
  - **Panel:** `aria-labelledby` equals the `h2`'s `id`. Without `link`, it renders no `a`.
  - **TaskTile:** the icon has `aria-hidden="true"`, and the link contains `FOCUS_RING` and no `outline-none`.
  - **Facts:** three items render three `dt`. An item without `context` has one `dd`.
  - **AlertRow:** it renders a `StatusPill` of its tone, holding the `status` word.
  - **Meter:**

    | value | aria-valuenow | fill |
    |---|---|---|
    | 150 | 100 | `bg-down` |
    | -5 | 0 | `bg-muted-2` |
    | `NaN` | 0 | `bg-muted-2` |
    | 79 | 79 | `bg-muted-2` |
    | 80 | 80 | `bg-warn` |
    | 89.6 | 90 | `bg-down` |
    | 90 | 90 | `bg-down` |

    `warnAt: 50` makes 60 `bg-warn`.

- [ ] **Step 2: Run it and see it fail.**

- [ ] **Step 3: Implement the seven files** as the Interfaces block says. They are server components: no `"use client"`, no state.

- [ ] **Step 4: Run `ui-page-parts.test.ts`, then the typecheck and lint.**

- [ ] **Step 5: Update DESIGN.md.**
  - The added-components table: each of the seven parts is "Built", with its props in a line.
  - For each part, its job and its states:
    - TaskTile: hover and focus, and three or four per page at most.
    - Meter: the thresholds and their defaults, and that Meter is for levels while Progress is for work under way.
    - Panel: the body is unpadded.
    - Terminal stays "Planned, step 5".

- [ ] **Step 6: Commit.** Use `feat(web): page header, panel, task tile, facts, alert row, key and meter`.

---

### Task 8: Empty, loading and error states

**Files:**
- Create: `apps/web/src/components/ui/states.tsx`
- Modify: `apps/web/src/components/shared/load-error.tsx`
- Test: create `apps/web/test/ui-states.test.ts`; update any test that pins `LoadError`'s old classes (`grep -rn "loadErrorTitle\|LoadError" apps/web/test`)
- Modify: `DESIGN.md` (the states patterns; the Components status line; the Status paragraph at the top)

**Interfaces:**
- Consumes: the type classes.
- Produces, from `@/components/ui/states`:
  - `EmptyState({ title, body?, icon?, action? }: { title: ReactNode; body?: ReactNode; icon?: LucideIcon; action?: ReactNode })`
  - `LoadingState({ label }: { label: string })`
  - `ErrorState({ title, body, action? }: { title: ReactNode; body: ReactNode; action?: ReactNode })`
- One pattern, shared by empty and error:
  - A centred block: `flex flex-col items-center gap-1 rounded-lg border px-6 py-10 text-center`.
  - An optional icon chip: `mb-2 flex size-9 items-center justify-center rounded-full`, with the icon at `size-4` and `aria-hidden`.
  - The title in a `p` with `text-section text-foreground` (see below why it is not a heading).
  - The body in a `p` with `max-w-prose text-body text-muted`.
  - The action in a `div` with `mt-3`.
- How they differ:

  | State | Root | Icon chip | Icon |
  |---|---|---|---|
  | Empty | `border-dashed bg-surface` | `bg-idle-bg text-idle`, when `icon` is given | the caller's |
  | Error | `role="alert"`, `bg-surface` | `bg-down-bg text-down` | always lucide `CircleAlert` |

  - Loading is not a box. It is `role="status"` and `aria-live="polite"`, with `flex items-center justify-center gap-2 px-6 py-10 text-body text-muted`. A ring `size-3.5 animate-spin rounded-full border-2 border-busy border-t-transparent motion-reduce:animate-none`, with `aria-hidden`, sits before the label.
  - The title is a `p` with those classes, not a heading, because the states sit inside panels whose heading level they cannot know.

- [ ] **Step 1: Write the failing tests** in `ui-states.test.ts`.
  - **Empty:** it has `border-dashed`. Without `icon`, it renders no chip. With `icon`, the chip holds an `aria-hidden` svg.
  - **Loading:** it has `role="status"` and `aria-live="polite"`, the ring has `motion-reduce:animate-none` and `aria-hidden`, and the label text is present.
  - **Error:** it has `role="alert"`, the chip has `bg-down-bg text-down`, and the title and body text are present.
  - **LoadError:** in `it` and `en`, it renders `ErrorState` with `m.shell.loadErrorTitle` and `m.shell.loadErrorBody`, and has `role="alert"` and no `shadow` or `rounded-xl`.

- [ ] **Step 2: Run it and see it fail.**

- [ ] **Step 3: Implement** `states.tsx`, and make `LoadError` render `ErrorState` with its two strings. LoadError keeps its props.

- [ ] **Step 4: Run `ui-states.test.ts` and each updated LoadError test one at a time, then the typecheck and lint.**

- [ ] **Step 5: Update DESIGN.md.**
  - A "States" section with the three patterns:
    - Empty: say what is missing and offer the one action that fills it.
    - Loading: a busy ring and a word, never a blank area.
    - Error: say what failed and what to do, with no apology.
  - When to use each, and that pages adopt them in their page-group step, while `LoadError` already does.
  - The Components "Status" line: built in step 2, except Terminal (step 5).
  - The top Status paragraph: step 2 is done.

- [ ] **Step 6: Commit.** Use `feat(web): empty, loading and error states, and the shared load error on them`.
