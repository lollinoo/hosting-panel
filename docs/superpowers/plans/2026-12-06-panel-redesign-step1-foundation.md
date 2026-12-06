# Panel redesign step 1: foundation. Implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Every page of `apps/web` takes the new colour tokens and fonts in light, dark or system theme, chosen from a menu and rendered by the server. Two tests keep the system honest, and `DESIGN.md` becomes its source of truth.

**Architecture:**
- `src/theme/tokens.ts` is the only place that holds colour values.
- A generator turns it into `src/app/tokens.css`, which is committed and checked by a file snapshot. That file holds the CSS variables for light, dark, the system setting and each accent, plus the Tailwind and shadcn names.
- The server reads the `hp_theme` cookie and writes `data-theme` on `<html>`, so no theme flashes. A small client menu changes the cookie and the attribute without a reload.
- The spec's "theme class on `<html>`" is rendered as a `data-theme` attribute. It works the same way, sits next to the spec's `data-accent`, and keeps the three choices in one place. This is Claude's call, recorded in `DESIGN.md`.

**Tech Stack:** Next.js 16 App Router, Tailwind CSS v4 (`@theme inline`, `@custom-variant`), shadcn components on `radix-ui`, `next/font/local`, `lucide-react`, Vitest 5 in the node environment (`renderToStaticMarkup`).

**Spec:** `docs/superpowers/specs/2026-12-06-panel-redesign-design.md`. Read "The design system", "Branding" (only for `data-accent`) and "Order of work", step 1. Issue #463.

## Global Constraints

- **Dependencies:** no new npm dependency. The two font files are assets the owner approved; nothing else is added.
- **Colour values:** they are the spec's, copied exactly from its tables. Components read tokens only, never raw colours. New code never uses `dark:`.
- **Contrast:** WCAG AA, which is 4.5:1 for text and 3:1 for control edges and the focus ring (WCAG 1.4.11). `faint` is allowed only on `chrome` and `surface`.
- **Theme:** it is decided on the server. The wrong theme never flashes while a page loads.
- **Strings:** every visible string is in `src/i18n/it.ts` and `src/i18n/en.ts`. Italian is the default.
- **Scope:** `HARNESS.md` holds. Change only the files each task lists.
- **Tests:**
  - During the work, run only the test files a task touches, one at a time.
  - Run the full verify once, at the end, alone, with 2 workers.
  - Test files are `.ts` (the root `vitest.config.ts` includes only `apps/**/*.test.ts`), so they use `createElement`, not JSX.
- **Local trials:** they use ports 3100 and 4100. Never touch the live panel on 3000 or 4000.
- **Commands:** run them from the worktree root.
  - One test: `corepack pnpm exec vitest run apps/web/test/<file>.test.ts`
  - Build: `corepack pnpm --filter @hosting-panel/web build`
  - Typecheck: `corepack pnpm --filter @hosting-panel/web typecheck`
  - Lint: `corepack pnpm exec eslint apps/web`

## Review Focus

Each line below has a test, added to the task named on it.
- **The system theme follows the OS without a reload.** The person leaves the theme on System and the OS switches between light and dark while the panel is open: the page follows at once, with no reload and no script. The system rules must sit in `@media (prefers-color-scheme: dark)`. *Task 2.*
- **Light chosen on a dark OS.** The legacy `dark:` classes in the allowlisted files must stay off. Tailwind's default `dark:` follows the OS, so the variant is redefined. *Task 2.*
- **Accent plus dark theme.** `data-accent="rose"` with the dark theme, chosen or from the system, must give rose's dark pair, not rose's light pair or blue's dark pair. This depends on rule order and selector weight. *Task 2.*
- **A missing, old or tampered `hp_theme` cookie** renders System, and the cookie's value never reaches the page. *Task 4.*
- **shadcn names whose meaning changed.** If `bg-muted` (now a text grey) or `*-accent-foreground` (now gone) is copied into a file, it paints the wrong colour or none, and nothing would notice. *Task 2.*

---

### Task 1: Colour tokens and the contrast test

**Files:**
- Create: `apps/web/src/theme/tokens.ts`
- Create: `apps/web/src/theme/contrast.ts`
- Test: `apps/web/test/theme-contrast.test.ts`

**Interfaces:**
- Produces, from `@/theme/tokens`:
  - `TOKEN_NAMES`: a readonly tuple in this order: `bg, chrome, surface, surface-2, hover, border, border-soft, border-strong, text, text-2, muted, muted-2, faint, ok, ok-bg, warn, warn-bg, down, down-bg, idle, idle-bg, busy, busy-bg, control-border, on-down`.
  - `type TokenName`
  - `type Palette = Readonly<Record<TokenName, string>>`
  - `light: Palette`, `dark: Palette`
  - `ACCENT_KEYS = ["blue", "teal", "violet", "rose"] as const`, `type AccentKey`, `DEFAULT_ACCENT: AccentKey = "blue"`
  - `type AccentPair = { accent: string; onAccent: string }`
  - `accents: Readonly<Record<AccentKey, { light: AccentPair; dark: AccentPair }>>`
  - `ACCENT_SOFT_PERCENT = { light: 10, dark: 14 } as const`
  - `SHADCN_ALIASES`: a readonly record from each shadcn name to the token it reads.
- Produces, from `@/theme/contrast`:
  - `type Rgb = readonly [number, number, number]` (floats, 0–255, sRGB)
  - `parseColour(c: string): { rgb: Rgb; alpha: number }`. It accepts `#RRGGBB` and `rgba(r, g, b, a)` and throws on anything else.
  - `composite(fg: string, bg: string | Rgb): Rgb`. The background is opaque. No rounding.
  - `mix(colour: string, percent: number, over: string | Rgb): Rgb`. It equals CSS `color-mix(in srgb, colour percent%, over)`: gamma-space blending, the same as `composite` at alpha `percent/100`.
  - `contrastRatio(a: string | Rgb, b: string | Rgb): number`, the WCAG 2 relative-luminance ratio.

- [ ] **Step 1: Write the failing test.** `apps/web/test/theme-contrast.test.ts`:

```ts
describe("the contrast helpers", () => {
  it("know the reference values", () => {
    expect(contrastRatio("#FFFFFF", "#000000")).toBeCloseTo(21, 5);
    expect(contrastRatio("#767676", "#FFFFFF")).toBeCloseTo(4.54, 2);
    expect(composite("rgba(0, 0, 0, 0.5)", "#FFFFFF")).toEqual([127.5, 127.5, 127.5]);
    expect(mix("#000000", 10, "#FFFFFF")).toEqual([229.5, 229.5, 229.5]);
  });
  it("refuse a colour they cannot read", () => {
    expect(() => contrastRatio("oklch(0.5 0 0)", "#FFFFFF")).toThrow();
  });
});
```

Then build a `pairs` table for each theme (`["light", light, accents[k].light, ACCENT_SOFT_PERCENT.light]` and the dark one) and run `it.each(pairs)("%s", (_name, fg, bg, min) => expect(contrastRatio(fg, bg)).toBeGreaterThanOrEqual(min))`, so a failure names its pair (for example `dark: warn on warn-bg over bg`). The table holds:

| Pair | Backgrounds | Minimum |
|---|---|---|
| `text`, `text-2`, `muted`, `muted-2` | `bg`, `chrome`, `surface`, `surface-2`, `hover` | 4.5 |
| `faint` | `chrome`, `surface` | 4.5 |
| each tone `ok`, `warn`, `down`, `idle`, `busy` | its `<tone>-bg`, composited over `surface` and over `bg` | 4.5 |
| each tone | `surface`, `bg` | 4.5 |
| `on-down` | `down` | 4.5 |
| `control-border` (non-text) | `surface`, `bg` | 3 |
| each accent's `onAccent` | the accent | 4.5 |
| each accent | `surface`, `bg`, `chrome` | 4.5 |
| each accent and `text` | `mix(accent, ACCENT_SOFT_PERCENT[theme], surface)` | 4.5 |

The focus ring is the accent, and its 3:1 is implied by the 4.5:1 rows.

- [ ] **Step 2: Run the test and see it fail.** `corepack pnpm exec vitest run apps/web/test/theme-contrast.test.ts` fails with "Cannot find module '@/theme/tokens'".

- [ ] **Step 3: Write `tokens.ts`.**
  - Copy every value from the spec's "Colour tokens" tables. Hex is upper case.
  - The dark tone backgrounds are written as `rgba(91, 224, 164, 0.12)`, `rgba(244, 188, 91, 0.12)`, `rgba(255, 138, 138, 0.12)` and `rgba(169, 178, 195, 0.12)` (the last for both `idle-bg` and `busy-bg`).
  - `SHADCN_ALIASES` is exactly:

    | shadcn name | Token |
    |---|---|
    | `background` | `bg` |
    | `foreground` | `text` |
    | `card`, `popover` | `surface` |
    | `card-foreground`, `popover-foreground` | `text` |
    | `primary` | `accent` |
    | `primary-foreground` | `on-accent` |
    | `secondary` | `surface-2` |
    | `secondary-foreground` | `text` |
    | `muted-foreground` | `muted` |
    | `destructive` | `down` |
    | `destructive-foreground` | `on-down` |
    | `input` | `control-border` |
    | `ring` | `accent` |

- [ ] **Step 4: Write `contrast.ts`** to the signatures above.

- [ ] **Step 5: Run the test and see it pass.** The same command passes. The lowest pair is light `control-border` on `bg` at 3.06.

- [ ] **Step 6: Commit.** `git add apps/web/src/theme apps/web/test/theme-contrast.test.ts && git commit -m "feat(web): colour tokens for both themes, with a contrast test"`

### Task 2: Generated token CSS and the shadcn mapping

**Files:**
- Create: `apps/web/src/theme/token-css.ts`
- Create: `apps/web/src/app/tokens.css`. It is generated by the test's file snapshot and never edited by hand.
- Modify: `apps/web/src/app/globals.css`
- Modify: `apps/web/src/components/ui/button.tsx`, `dropdown-menu.tsx`, `select.tsx` and `dialog.tsx`, for the hover rename.
- Modify: every file that `grep -rlE '(^|[^a-z-])bg-muted([^a-z-]|$)' apps/web/src` lists (27 today), for the `bg-muted` rename.
- Test: `apps/web/test/theme-tokens.test.ts`

**Interfaces:**
- Consumes: everything Task 1 produces from `@/theme/tokens`.
- Produces, from `@/theme/token-css`:
  - `type CssRule = { selector: string; media?: string; decls: Readonly<Record<string, string>> }`
  - `tokenRules(): CssRule[]`, in output order.
  - `tokenCss(): string`. It is a header comment, then the `dark` custom variant, then `@theme inline`, then `tokenRules()` rendered, with rules that share a `media` grouped in one block.
- Produces, CSS variables: `--hp-<token>` for every token, plus `--hp-accent`, `--hp-on-accent` and `--hp-accent-soft`.
- Produces, Tailwind colours:
  - `<token>` for every `TokenName`, plus `accent`, `on-accent` and `accent-soft`. Each is `--color-<name>: var(--hp-<name>);`.
  - The `SHADCN_ALIASES` names, each `--color-<alias>: var(--hp-<token>);`.
  - So `bg-surface`, `text-muted`, `border-control-border`, `bg-ok-bg text-ok` and `bg-accent text-on-accent` all work.

**The rules `tokenRules()` returns, in this order:**
1. `:root`: `color-scheme: light`, every light token, blue's light pair, and `--hp-accent-soft: color-mix(in srgb, var(--hp-accent) 10%, var(--hp-surface))`.
2. `[data-accent="teal"]`, `[data-accent="violet"]`, `[data-accent="rose"]`: that accent's light pair.
3. `[data-theme="dark"]`: `color-scheme: dark`, every dark token, blue's dark pair, and the same `color-mix` at 14%.
4. `[data-theme="dark"][data-accent="<key>"]` for teal, violet and rose: that accent's dark pair.
5. With `media: "(prefers-color-scheme: dark)"`: rules 3 and 4 again, with `[data-theme="system"]` in place of `[data-theme="dark"]`.

The `dark` variant must follow the chosen theme. Tailwind's default follows the OS only:

```css
@custom-variant dark {
  &:where([data-theme="dark"], [data-theme="dark"] *) { @slot; }
  @media (prefers-color-scheme: dark) {
    &:where([data-theme="system"], [data-theme="system"] *) { @slot; }
  }
}
```

- [ ] **Step 1: Write the failing test.** `apps/web/test/theme-tokens.test.ts`. A `rule(selector, media?)` helper finds a rule in `tokenRules()`.

```ts
it("tokens.css is generated from tokens.ts", async () => {
  await expect(tokenCss()).toMatchFileSnapshot("../src/app/tokens.css");
});
it("globals.css imports the generated tokens", () => {
  expect(read("src/app/globals.css")).toContain('@import "./tokens.css";');
});
it.each(TOKEN_NAMES)("%s is a Tailwind colour", (n) => {
  expect(tokenCss()).toContain(`--color-${n}: var(--hp-${n});`);
});
it.each(Object.entries(SHADCN_ALIASES))("shadcn %s reads %s", (alias, token) => {
  expect(tokenCss()).toContain(`--color-${alias}: var(--hp-${token});`);
});
it("declares every light value on :root and every dark value for dark and system", () => {
  for (const n of TOKEN_NAMES) {
    expect(rule(":root").decls[`--hp-${n}`]).toBe(light[n]);
    expect(rule('[data-theme="dark"]').decls[`--hp-${n}`]).toBe(dark[n]);
    expect(rule('[data-theme="system"]', "(prefers-color-scheme: dark)").decls[`--hp-${n}`]).toBe(dark[n]);
  }
});
it("follows the OS only inside the media query, with no script", () => {
  expect(tokenRules().filter((r) => r.selector.includes('"system"') && r.media !== "(prefers-color-scheme: dark)")).toEqual([]);
});
it("gives an accent its own pair in each theme", () => {
  // order: light accent < dark default < dark accent, so the attribute pair wins
  const at = (s: string, m?: string) => tokenRules().findIndex((r) => r.selector === s && r.media === m);
  expect(at('[data-accent="rose"]')).toBeLessThan(at('[data-theme="dark"]'));
  expect(at('[data-theme="dark"]')).toBeLessThan(at('[data-theme="dark"][data-accent="rose"]'));
  expect(rule('[data-theme="dark"][data-accent="rose"]').decls["--hp-accent"]).toBe(accents.rose.dark.accent);
  expect(rule('[data-theme="system"][data-accent="rose"]', "(prefers-color-scheme: dark)").decls["--hp-on-accent"]).toBe(accents.rose.dark.onAccent);
  expect(rule('[data-accent="rose"]').decls["--hp-accent"]).toBe(accents.rose.light.accent);
});
it("makes dark: follow the chosen theme, not the OS alone", () => {
  const css = tokenCss();
  expect(css).toContain('&:where([data-theme="dark"], [data-theme="dark"] *)');
  expect(css).toMatch(/@media \(prefers-color-scheme: dark\)\s*\{\s*&:where\(\[data-theme="system"\]/);
});
it("retires the shadcn names whose meaning changed", () => {
  expect(tokenCss()).not.toContain("--color-accent-foreground");
  expect(sourceFiles().filter((f) => /(?<![\w-])bg-muted(?![\w-])|accent-foreground/.test(read(f)))).toEqual([]);
});
```

`read(rel)` reads from `apps/web/`. `sourceFiles()` lists `src/**/*.{ts,tsx}`, with a walker like `test/csrf-stale-senders.test.ts` has.

- [ ] **Step 2: Run the test and see it fail.** `corepack pnpm exec vitest run apps/web/test/theme-tokens.test.ts` fails with "Cannot find module '@/theme/token-css'".

- [ ] **Step 3: Write `token-css.ts`** to the interfaces and the rule order above. Declarations render as `  <prop>: <value>;`, one per line, in the order the token tuple gives. The header comment is: `/* Generated from src/theme/tokens.ts by test/theme-tokens.test.ts. Do not edit: change tokens.ts, then run vitest on that test with -u. */`

- [ ] **Step 4: Generate `tokens.css`.** Run `corepack pnpm exec vitest run apps/web/test/theme-tokens.test.ts -u` to write it. Read it once to check the order.

- [ ] **Step 5: Rewrite `globals.css`.**
  - It starts `@import "tailwindcss"; @import "tw-animate-css"; @import "./tokens.css";`.
  - Remove every colour from it: the old `@theme` colour lines, the zinc `:root` values and the `.dark` block.
  - Keep `--radius: 0.5rem` and the `--radius-sm/md/lg` theme entries. They already give 6 px controls (`rounded-md`) and 8 px panels (`rounded-lg`).
  - The `body` rule reads `var(--hp-bg)` and `var(--hp-text)`.
  - Keep every other non-colour rule.

- [ ] **Step 6: Rename the shadcn classes whose meaning changed.** Keep each variant prefix.
  - In the four ui files: `bg-accent` (shadcn's hover) becomes `bg-hover`, and `text-accent-foreground` becomes `text-foreground`.
  - Everywhere: `bg-muted` becomes `bg-surface-2`, including `bg-muted/30` and `hover:bg-muted/50`. `text-muted-foreground` stays as it is.

- [ ] **Step 7: Run the test and see it pass.** The same command, without `-u`, passes.

- [ ] **Step 8: Check the compiled CSS.** Build. Then `grep -l 'data-theme' $(find apps/web/.next/static -name '*.css')` finds one file. In that file:
  - `prefers-color-scheme:dark` appears next to `data-theme=system`;
  - a legacy class such as `dark\:text-amber-300` sits under both `[data-theme=dark]` and the system media rule;
  - no `dark:` rule sits under a bare media query.

  If Tailwind refuses the two-rule `@custom-variant` block, stop and report. Do not fall back to the default variant.

- [ ] **Step 9: Typecheck and lint pass.** Then commit: `git add -A apps/web && git commit -m "feat(web): generated theme CSS for light, dark, system and the four accents"`

### Task 3: Fonts from the repository

**Files:**
- Create: `apps/web/src/fonts/instrument-sans/InstrumentSans-Variable.woff2` and its `OFL.txt`
- Create: `apps/web/src/fonts/jetbrains-mono/JetBrainsMono-Variable.woff2` and its `OFL.txt`
- Create: `apps/web/src/fonts/README.md`
- Create: `apps/web/src/app/fonts.ts`
- Modify: `apps/web/src/app/layout.tsx`, for the class on `<html>`.
- Modify: `apps/web/src/app/globals.css`, for the font theme entries.
- Test: `apps/web/test/fonts.test.ts`

**Interfaces:**
- Produces, from `@/app/fonts`:
  - `sans`: `localFont` with `variable: "--font-instrument-sans"`, `weight: "400 700"`, `display: "swap"`, `fallback: ["ui-sans-serif", "system-ui", "sans-serif"]`.
  - `mono`: `localFont` with `variable: "--font-jetbrains-mono"`, `weight: "100 800"`, `display: "swap"`, `adjustFontFallback: false`, `fallback: ["ui-monospace", "SFMono-Regular", "Menlo", "monospace"]`.
- Produces, Tailwind: `font-sans` and `font-mono`.

**Sources.** The files are unmodified upstream files, pinned by commit:

| File | Upstream | SHA-256 |
|---|---|---|
| `InstrumentSans-Variable.woff2` (88 784 B, axes wght 400–700 and wdth 75–100) | `https://raw.githubusercontent.com/Instrument/instrument-sans/7fa22308a3d0c94ee2b3cd537a1196b65db34a3e/fonts/webfonts/InstrumentSans%5Bwdth%2Cwght%5D.woff2` | `aa72922aafcc0dc18f36ec1d805b0212057dabe8b9d5b8b57f67035aea1b826d` |
| Instrument Sans `OFL.txt` | same commit, `/OFL.txt` | `9e27a72ed30eb49a08678f6a5d6ed98ec7ba5368f541637ee0683ec9134ef966` |
| `JetBrainsMono-Variable.woff2` (113 672 B, axis wght 100–800) | `https://raw.githubusercontent.com/JetBrains/JetBrainsMono/19371302b95d218af43299bce79ddbddd0bc364d/fonts/webfonts/JetBrainsMono%5Bwght%5D.woff2` | `31ec365b93e4bad6f202ce23352a56d01ca4462b2afc782ed2cf6fa42ca9ac0e` |
| JetBrains Mono `OFL.txt` | same commit, `/OFL.txt` | `a76abf002c49097d146e86740a3105a5d00450b1592e820a1109a8c5680cd697` |

Neither licence names a Reserved Font Name, so renaming the files is allowed. Download each file into its own new, empty folder outside the repository. Check its SHA-256 against the table before copying it in.

- [ ] **Step 1: Write the failing test.** `apps/web/test/fonts.test.ts`:

```ts
const FONTS = [
  ["instrument-sans/InstrumentSans-Variable.woff2", "aa72922aafcc0dc18f36ec1d805b0212057dabe8b9d5b8b57f67035aea1b826d"],
  ["jetbrains-mono/JetBrainsMono-Variable.woff2", "31ec365b93e4bad6f202ce23352a56d01ca4462b2afc782ed2cf6fa42ca9ac0e"],
] as const;
it.each(FONTS)("%s is the pinned upstream woff2", (file, sha) => {
  const buf = readFileSync(join(FONT_DIR, file));
  expect(buf.subarray(0, 4).toString("latin1")).toBe("wOF2");
  expect(createHash("sha256").update(buf).digest("hex")).toBe(sha);
  expect(readFileSync(join(FONT_DIR, "README.md"), "utf8")).toContain(sha);
});
it.each(["instrument-sans", "jetbrains-mono"])("%s carries its licence", (dir) => {
  expect(readFileSync(join(FONT_DIR, dir, "OFL.txt"), "utf8")).toContain("SIL Open Font License, Version 1.1");
});
```

- [ ] **Step 2: Run the test and see it fail.** `corepack pnpm exec vitest run apps/web/test/fonts.test.ts` fails with ENOENT.

- [ ] **Step 3: Add the files and the README.** The README has one section per family: the upstream repository, the commit, the path, the URL, the SHA-256 of both files, the axes, "unmodified, renamed only", and the licence.

- [ ] **Step 4: Write `fonts.ts` and wire it in.**
  - `layout.tsx` puts `sans.variable` and `mono.variable` on `<html>`, with `cn("h-full", sans.variable, mono.variable)`.
  - The variables must be on `<html>`, because `:root` reads them.
  - `globals.css` gains `@theme { --font-sans: var(--font-instrument-sans), ui-sans-serif, system-ui, sans-serif; --font-mono: var(--font-jetbrains-mono), ui-monospace, monospace; }` and `body { font-family: var(--font-sans); }`.

- [ ] **Step 5: Run the test and see it pass.** The same command passes. Then build: `.next/static/media/` holds two `.woff2` files.

- [ ] **Step 6: Commit.** `git add apps/web/src/fonts apps/web/src/app apps/web/test/fonts.test.ts && git commit -m "feat(web): Instrument Sans and JetBrains Mono loaded from the repository"`

### Task 4: The theme choice: cookie, server and provider

**Files:**
- Create: `apps/web/src/theme/theme.ts`
- Create: `apps/web/src/theme/server.ts`
- Create: `apps/web/src/theme/provider.tsx`
- Modify: `apps/web/src/app/layout.tsx`
- Test: `apps/web/test/theme-choice.test.ts`
- Test: `apps/web/test/root-layout.test.ts`

**Interfaces:**
- Consumes: `sans` and `mono` from `@/app/fonts` (Task 3).
- Produces, from `@/theme/theme`:
  - `THEME_COOKIE = "hp_theme"`
  - `THEME_CHOICES = ["system", "light", "dark"] as const`, `type ThemeChoice`
  - `resolveTheme(value: string | null | undefined): ThemeChoice`. Only an exact member passes, and everything else is `"system"`.
  - `themeCookie(choice: ThemeChoice): string`, which returns `hp_theme=<choice>; path=/; max-age=31536000; samesite=lax`. This is the same form as the locale cookie.
  - `applyTheme(choice: ThemeChoice, doc: { cookie: string; documentElement: { dataset: DOMStringMap } }): void`. It writes the cookie and `dataset.theme`.
- Produces, from `@/theme/server`: `getRequestTheme(): Promise<ThemeChoice>`, which reads `cookies()` from `next/headers`.
- Produces, from `@/theme/provider` (`"use client"`):
  - `ThemeProvider({ theme, children }: { theme: ThemeChoice; children: ReactNode })`
  - `useTheme(): { theme: ThemeChoice; setTheme(next: ThemeChoice): void }`
  - Outside a provider it returns `"system"`, and `setTheme` still applies the choice to `document`.

- [ ] **Step 1: Write the failing tests.**

`theme-choice.test.ts`:

```ts
it.each(THEME_CHOICES)("keeps %s", (v) => expect(resolveTheme(v)).toBe(v));
it.each([undefined, null, "", "DARK", "auto", "dark ", "light;dark", '"><script>'])("reads %j as system", (v) => {
  expect(resolveTheme(v)).toBe("system");
});
it("writes a year-long cookie for the whole panel", () => {
  expect(themeCookie("dark")).toBe("hp_theme=dark; path=/; max-age=31536000; samesite=lax");
});
it("applies a choice to the open page at once", () => {
  const doc = { cookie: "", documentElement: { dataset: {} as DOMStringMap } };
  applyTheme("light", doc);
  expect(doc.cookie).toBe(themeCookie("light"));
  expect(doc.documentElement.dataset.theme).toBe("light");
});
```

`root-layout.test.ts`. It mocks `next/headers`: `cookies` returns a jar whose `get("hp_theme")` gives `{ value: jar.value }` when `jar.value` is set and `undefined` otherwise. `const jar = vi.hoisted(() => ({ value: undefined as string | undefined }))` sets it up. It also mocks `@/i18n/server` (`getRequestLocale: async () => "en"`) and `@/app/fonts` (`{ sans: { variable: "font-var-sans" }, mono: { variable: "font-var-mono" } }`). It renders `renderToStaticMarkup(await RootLayout({ children: null }))`.

```ts
it("renders the chosen theme on <html>", async () => {
  jar.value = "dark";
  expect(await render()).toMatch(/<html[^>]*data-theme="dark"/);
});
it.each([undefined, "bogus", '"><b>x</b>'])("renders system for a cookie of %j, and never its value", async (v) => {
  jar.value = v;
  const html = await render();
  expect(html).toMatch(/<html[^>]*data-theme="system"/);
  if (v) expect(html).not.toContain(v);
});
it("puts both font variables on <html>", async () => {
  expect(await render()).toMatch(/<html[^>]*class="[^"]*font-var-sans[^"]*font-var-mono/);
});
```

- [ ] **Step 2: Run both tests and see them fail.** Each one, `corepack pnpm exec vitest run apps/web/test/<file>.test.ts`, fails on the missing module or the missing `data-theme`.

- [ ] **Step 3: Implement** `theme.ts`, `server.ts` and `provider.tsx` to the interfaces.
  - `setTheme` calls `applyTheme(next, document)`, then sets the state.
  - In `layout.tsx`, call `getRequestTheme()` next to `getRequestLocale()`. Render `data-theme={theme}` on `<html>`, and wrap the children in `<ThemeProvider theme={theme}>` inside `I18nProvider`.
  - No inline script: the server already wrote the right attribute.

- [ ] **Step 4: Run both tests and see them pass.**

- [ ] **Step 5: Commit.** `git add apps/web/src/theme apps/web/src/app/layout.tsx apps/web/test/theme-choice.test.ts apps/web/test/root-layout.test.ts && git commit -m "feat(web): the theme is read from a cookie and rendered by the server"`

### Task 5: The theme menu in both headers

**Files:**
- Create: `apps/web/src/components/shared/theme-menu.tsx`
- Modify: `apps/web/src/i18n/it.ts` and `apps/web/src/i18n/en.ts`, in `common`.
- Modify: `apps/web/src/components/layout/header.tsx` and `apps/web/src/components/customer/top-bar.tsx`
- Modify: the `@/components/ui/dropdown-menu` stubs in `apps/web/test/customer-nav.test.ts`, `notifications.test.ts`, `ux-customer-copy.qa.test.ts`, `ux-customer-flags.qa.test.ts`, `ux-customer-partial.qa.test.ts` and `ux-customer-tenancy.qa.test.ts`
- Test: `apps/web/test/theme-menu.test.ts`

**Interfaces:**
- Consumes: `useTheme`, `ThemeProvider` and `resolveTheme` (Task 4).
- Produces: `ThemeMenu({ className }: { className?: string })`.
  - It is a `DropdownMenu`. The trigger is a `Button variant="ghost" size="icon"` with `aria-label` and `title` set to `m.common.theme`.
  - The trigger's icon shows the current choice, always `aria-hidden`: `Monitor` for system, `Sun` for light, `Moon` for dark.
  - The content is a `DropdownMenuRadioGroup` whose `value` is the theme and whose `onValueChange` is `(v) => setTheme(resolveTheme(v))`. It holds three `DropdownMenuRadioItem`s.
- Produces, message keys in `common`:

| Key | it | en |
|---|---|---|
| `theme` | Tema | Theme |
| `themeSystem` | Sistema | System |
| `themeLight` | Chiaro | Light |
| `themeDark` | Scuro | Dark |

- [ ] **Step 1: Write the failing test.** `apps/web/test/theme-menu.test.ts`:
  - It uses the real dropdown, so only the trigger renders on the server.
  - It mocks `next/navigation`: `useRouter`, `usePathname: () => "/apps"` and `useParams`.
  - `html(node, locale = "en")` is `renderToStaticMarkup(createElement(I18nProvider, { locale, messages: getMessages(locale), children: node }))`.

```ts
it.each([["system", "lucide-monitor"], ["light", "lucide-sun"], ["dark", "lucide-moon"]] as const)(
  "shows the %s theme on its trigger", (theme, icon) => {
    expect(html(createElement(ThemeProvider, { theme, children: createElement(ThemeMenu) }))).toContain(icon);
  });
it("names its trigger in both languages", () => {
  expect(html(createElement(ThemeMenu), "en")).toContain('aria-label="Theme"');
  expect(html(createElement(ThemeMenu), "it")).toContain('aria-label="Tema"');
});
it("sits in the admin header and in the customer top bar", () => {
  expect(html(createElement(Header, { userName: "Someone", email: "someone@example.com", csrfToken: "csrf" }))).toContain('aria-label="Theme"');
  expect(html(createElement(CustomerTopBar, { apps: [], userName: "Someone", csrfToken: "csrf" }))).toContain('aria-label="Theme"');
});
```

- [ ] **Step 2: Run the test and see it fail.** `corepack pnpm exec vitest run apps/web/test/theme-menu.test.ts` fails with "Cannot find module '@/components/shared/theme-menu'".

- [ ] **Step 3: Implement** the component and the messages. Place `<ThemeMenu />` just before `<LanguageSwitch …/>` in both headers.

- [ ] **Step 4: Run the test and see it pass.**

- [ ] **Step 5: Extend the six dropdown stubs** with `DropdownMenuRadioGroup: pass, DropdownMenuRadioItem: pass`. Without them the menu renders `undefined` and React throws. Run each of the six files, one at a time. If one counts menus (`data-menu`) or menu text and now sees the theme menu too, narrow its selector to the menu it means; do not weaken what it asserts.

- [ ] **Step 6: Run `apps/web/test/i18n.test.ts`.** It checks that the two message files have the same keys.

- [ ] **Step 7: Commit.** `git add apps/web/src apps/web/test && git commit -m "feat(web): a theme menu in the admin header and the customer top bar"`

### Task 6: The raw-colour test

**Files:**
- Test: `apps/web/test/raw-colours.test.ts`

**Interfaces:**
- Consumes: the files Tasks 1–5 created.

**What counts as a raw colour.** The test scans `apps/web/src/**/*.{ts,tsx,css}`, except `src/theme/`: that folder is where the values live, are parsed and are rendered. Comments are stripped first: block comments everywhere, and `//` line comments in TS, but not `://`. A file is an offender when one of these matches:

```ts
const PALETTE = "slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose";
const RULES = {
  palette: new RegExp(`(?<![\\w-])(?:[\\w\\[\\]=&/.-]+:)*(?:bg|text|border(?:-[trblxy])?|ring|ring-offset|outline|divide|fill|stroke|from|via|to|decoration|placeholder|caret|accent|shadow)-(?:(?:${PALETTE})-\\d{2,3}|black|white)(?![\\w-])`),
  darkVariant: /(?<![\w-])dark:/,
  hex: /(?:\[|["'`:(,\s])#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{3,4})(?![\w-])/,
  colourFunction: /\b(?:rgba?|hsla?|oklch|oklab|lab|lch|color-mix)\(/,
};
```

**Lists.** Paths are relative to `apps/web/src`.
- `ALLOWLIST`: the 17 files that set colours by hand when the step starts. Each later PR removes its own files.
  - `app/admin/audit/page.tsx`
  - `app/admin/hosts/[hostId]/page.tsx`
  - `app/admin/hosts/page.tsx`
  - `components/account/password-form.tsx`
  - `components/account/totp-card.tsx`
  - `components/admin/customer-app-limit.tsx`
  - `components/admin/customer-resource-limits.tsx`
  - `components/admin/customer-site-limits.tsx`
  - `components/admin/host-detail-actions.tsx`
  - `components/app-stacks/app-stack-list.tsx`
  - `components/customer/site-databases.tsx`
  - `components/customer/site-progress.tsx`
  - `components/customer/support-banner.tsx`
  - `components/shared/operation-timeline.tsx`
  - `components/ui/alert.tsx`
  - `components/ui/badge.tsx`
  - `components/ui/dialog.tsx`
- `EXCEPTIONS: Record<string, string>`, each with its reason:
  - `lib/phpmyadmin-forwarder.ts`: "a standalone HTML page served without the panel's CSS".
  - `app/tokens.css`: "generated from theme/tokens.ts".

These rules, run on `main` when this plan was written, find exactly the 17 files above, `lib/phpmyadmin-forwarder.ts` and `app/globals.css` (Task 2 cleans it).

- [ ] **Step 1: Write the test.**

```ts
it("finds no hand-set colour outside the allowlist", () => {
  expect(offenders().filter((f) => !ALLOWLIST.includes(f) && !(f in EXCEPTIONS))).toEqual([]);
});
it("keeps no allowlist entry whose file is now clean, so the list only shrinks", () => {
  expect(ALLOWLIST.filter((f) => !offenders().includes(f))).toEqual([]);
});
it("keeps no exception for a clean or missing file", () => {
  expect(Object.keys(EXCEPTIONS).filter((f) => !offenders().includes(f))).toEqual([]);
});
it.each([
  'className="text-amber-700"', 'className="dark:bg-surface"', 'className="bg-[#0b57d0]"',
  'style={{ color: "#fff" }}', 'const c = "rgb(0 0 0)";', 'const c = "oklch(0.5 0 0)";',
  'className="bg-black/80"', 'className="hover:text-white"', 'className="data-[state=open]:bg-blue-500"',
])("catches %s", (src) => expect(colours(src, "ts")).not.toEqual([]));
it.each([
  'className="text-muted bg-accent-soft text-ok border-control-border"',
  "// fixes #329\nconst a = 1;", 'const url = "https://example.com/#top";',
])("lets %s through", (src) => expect(colours(src, "ts")).toEqual([]));
```

The failure message of the first test says what to do: "use a token from DESIGN.md; see 'Raw colours'".

- [ ] **Step 2: Run it.** `corepack pnpm exec vitest run apps/web/test/raw-colours.test.ts` passes. If the offender set differs from the list above, a file changed since this plan was written. Report the difference, and do not edit the list to fit.

- [ ] **Step 3: Prove it bites.** Add `text-red-500` to a copy of a clean component, see the test fail, then remove the copy.

- [ ] **Step 4: Commit.** `git add apps/web/test/raw-colours.test.ts && git commit -m "test(web): fail on a hand-set colour outside the shrinking allowlist"`

### Task 7: DESIGN.md

**Files:**
- Create: `DESIGN.md`, at the repository root.
- Modify: `AGENTS.md`. Add one line above the devflow markers: "The panel's design system is `DESIGN.md`: every UI change follows it and updates it in the same PR."
- Modify: `.agents/brain/state.md`. Under "Approved Dependency Allowlist", add a "Web assets" line: the two OFL font files, pinned in `apps/web/src/fonts/README.md`, approved by the owner on 2026-12-06.

**Content.** It comes from the spec's "The design system" and from what Tasks 1–6 built. Sections, in order:
1. **What this is:** the source of truth. Every UI PR follows it and updates it, and a design reviewer checks each step against it.
2. **Principles:** the spec's seven, worded as there.
3. **Colour tokens:**
   - one table per theme (token, value, use), with the Tailwind class (`bg-surface`, `text-muted`…) and the CSS variable (`--hp-surface`);
   - the accent pairs and `accent-soft`;
   - the tones `ok`, `warn`, `down`, `busy` and `idle`, each keeping its status word;
   - the contrast rules: 4.5:1, 3:1 for control edges and the focus ring, and `faint` only on `chrome` and `surface`;
   - how to change a token: edit `tokens.ts`, run the snapshot update, keep the contrast test green, then update this file.
4. **shadcn names:**
   - the alias table;
   - the hover colour is `bg-hover`;
   - `bg-muted` was retired for `bg-surface-2`, because `muted` is a text colour here;
   - a component added from shadcn later must rename its `accent` hover classes.
5. **Theme:**
   - the `hp_theme` cookie (system, light or dark), and `data-theme` on `<html>`, rendered by the server;
   - System follows the OS live;
   - the menu is in the header until the shell step;
   - `data-accent` comes with the branding step;
   - no `dark:` in components; the redefined variant exists only for the allowlisted files.
6. **Type:** the two families and their files, the spec's scale, monospace only for machine values, and sentence case.
7. **Shape and space:** the spec's radius, heights, column, gaps, and "borders, not shadows". Use `rounded-md` for controls, `rounded-lg` for panels and `rounded-full` for pills.
8. **Components:** "restyled and added by the components step". List the spec's planned components with one line each, marked as planned.
9. **Raw colours:** the rule, the test, what counts, the allowlist (it only shrinks), the exceptions with their reasons, and how to fix a failure.
10. **The terminal palette:** the spec's fixed values, marked as completed by the terminal step.

- [ ] **Step 1: Write the three files.**
- [ ] **Step 2: Check every class name and variable in `DESIGN.md`** against `tokens.css`. A name that does not exist there is a bug in the document.
- [ ] **Step 3: Commit.** `git add DESIGN.md AGENTS.md .agents/brain/state.md && git commit -m "docs(design): DESIGN.md, the design system's source of truth"`

### Task 8: Close the step

- [ ] **Full verify,** alone, once: `VERIFY_CMD` from `.devflow/config`, with the tests on 2 workers. Fix what fails and re-run the failing files, one at a time.
- [ ] **Reviews,** run side by side:
  - A code reviewer checks the whole branch.
  - A design reviewer checks it against `DESIGN.md` and the spec: tokens only, both themes, the menu's focus and keyboard path, and copy in both languages.
  - Fix what they find before the PR is marked ready.
- [ ] **Visual check** in the local trial on 3100 and 4100:
  - Pages: the admin Health page, a customer site page, the sign-in page and the theme menu.
  - Conditions: System on a light and on a dark OS, Light, Dark, and a reload after each choice (no flash), at desktop and phone widths.
- [ ] **PR:** fill the PR template body, tick it, post the summary comment, mark the PR ready, and squash-merge with a short commit body.
