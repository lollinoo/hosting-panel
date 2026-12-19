import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const root = resolve(__dirname, "../../..");

function walkMarkdown(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      out.push(...walkMarkdown(full));
    } else if (entry.endsWith(".md")) {
      out.push(full);
    }
  }
  return out.sort();
}

/** GitHub-style heading slug for anchor verification. */
function slugifyHeading(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[`*_~]/g, "")
    .replace(/[^a-z0-9\s-]/g, "")
    .replace(/\s+/g, "-");
}

function headingSlugs(markdown: string): Set<string> {
  const slugs = new Set<string>();
  const counts = new Map<string, number>();
  let inFence = false;
  for (const line of markdown.split("\n")) {
    if (/^```/.test(line.trimStart())) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const match = line.match(/^#{1,6}\s+(.+)$/);
    if (!match) continue;
    const base = slugifyHeading(match[1]!);
    const seen = counts.get(base) ?? 0;
    counts.set(base, seen + 1);
    slugs.add(seen === 0 ? base : `${base}-${seen}`);
  }
  return slugs;
}

function extractRelativeLinks(markdown: string): string[] {
  const links: string[] = [];
  let inFence = false;
  for (const line of markdown.split("\n")) {
    if (/^```/.test(line.trimStart())) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    for (const match of line.matchAll(/\[[^\]]*\]\(([^)]+)\)/g)) {
      const target = match[1]!.trim();
      if (/^(?:https?:|mailto:|tel:)/.test(target)) continue;
      links.push(target);
    }
  }
  return links;
}

describe("repository documentation integrity", () => {
  const docFiles = [
    join(root, "README.md"),
    join(root, "GLOSSARY.md"),
    ...walkMarkdown(join(root, "docs")),
  ];

  it("keeps contract and machine-verified files intact", () => {
    for (const rel of ["AGENTS.md", "HARNESS.md", "DESIGN.md", "CHANGELOG.md", "docs/api/openapi.yaml"]) {
      expect(existsSync(join(root, rel)), rel).toBe(true);
    }
  });

  it("indexes every docs/**/*.md file from docs/README.md", () => {
    const index = readFileSync(join(root, "docs/README.md"), "utf8");
    const docsMarkdown = walkMarkdown(join(root, "docs")).filter((f) => !f.endsWith("/docs/README.md"));
    expect(docsMarkdown.length).toBeGreaterThanOrEqual(10);
    for (const full of docsMarkdown) {
      const relFromDocs = relative(join(root, "docs"), full).replaceAll("\\", "/");
      expect(index, `docs/README.md should link to ${relFromDocs}`).toContain(`(${relFromDocs})`);
    }
  });

  it("resolves every relative link and heading anchor across README, GLOSSARY, and docs/", () => {
    for (const file of docFiles) {
      const relFile = relative(root, file);
      const content = readFileSync(file, "utf8");
      for (const rawTarget of extractRelativeLinks(content)) {
        const [rawPath, anchor] = rawTarget.split("#");
        const targetPath = rawPath ? resolve(dirname(file), rawPath) : file;
        expect(existsSync(targetPath), `${relFile} -> ${rawTarget}`).toBe(true);
        if (anchor && targetPath.endsWith(".md")) {
          const targetContent = readFileSync(targetPath, "utf8");
          const slugs = headingSlugs(targetContent);
          expect(slugs.has(anchor), `${relFile} -> ${rawTarget} (missing heading #${anchor})`).toBe(true);
        }
      }
    }
  });

  it("keeps .devflow/packages version anchors in README.md synchronized with package.json", () => {
    const { version } = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { version: string };
    const readme = readFileSync(join(root, "README.md"), "utf8");
    expect(readme).toMatch(new RegExp(`^V=${version.replaceAll(".", "\\.")}$`, "m"));
    expect(readme).toContain(`hp-update --version ${version}`);
  });

  it("keeps runtime doc hints pointing to existing documentation files", () => {
    const guard = readFileSync(join(root, "apps/docker-executor/src/local-target-guard.ts"), "utf8");
    const matches = [...guard.matchAll(/\((docs\/[^)]+\.md)\)/g)].map((m) => m[1]!);
    expect(matches.length).toBeGreaterThan(0);
    for (const rel of matches) {
      expect(existsSync(join(root, rel)), `local-target-guard.ts -> ${rel}`).toBe(true);
    }
  });
});
