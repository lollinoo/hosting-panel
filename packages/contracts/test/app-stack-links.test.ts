import { describe, expect, it } from "vitest";
import { APP_STACK_COMPONENT_KEY_MAX, APP_STACK_ID_PATTERN, APP_STACK_KEY_PATTERN } from "../src/app-templates/limits.js";
import { APP_ID_PREFIXES } from "../src/app-templates/stack-ids.js";
import { appTemplateAcceptsExternalDatabases, appTemplateStoredSpecAcceptsExternalDatabases } from "../src/app-templates/spec.js";
import {
  APP_DATABASE_TEMPLATE_CATEGORY,
  APP_STACK_LINK_OUTCOMES,
  APP_STACK_LINK_STATES,
  AppStackLinkConnectionDtoSchema,
  AppStackLinkDtoSchema,
  AppStackLinksDtoSchema,
  AppStackLinksIpcRequestSchema,
  AppStackLinksIpcResultSchema,
  CreateAppStackLinkInputSchema,
  MAX_APP_STACK_LINKS_PER_APPLICATION,
  MAX_APP_STACK_LINKS_PER_DATABASE,
  appStackLinkAlias,
  appStackLinkNames,
  appStackLinkTarget,
} from "../src/app-templates/stack-links.js";
import { APP_AUDIT_ACTIONS, APP_AUDIT_TARGET_TYPES } from "../src/app-templates/stack-operations.js";
import { findForbiddenPublicDtoKeys, findPlaintextSecretKeys, findUnsafeDockerInputFields } from "../src/resources.js";

const minted = (n: number): string => `stk_${n.toString(16).padStart(24, "0")}`;
const DB = minted(1);
const ORG = "org_0123456789abcdef0123456789abcdef";

describe("private links between a database and an application (ADR-0039)", () => {
  it("pins the category, the caps, the states and the audit names", () => {
    expect(APP_DATABASE_TEMPLATE_CATEGORY).toBe("database");
    expect(MAX_APP_STACK_LINKS_PER_APPLICATION).toBe(4);
    expect(MAX_APP_STACK_LINKS_PER_DATABASE).toBe(8);
    expect(APP_STACK_LINK_STATES).toEqual(["pending", "active", "removing"]);
    expect(APP_STACK_LINK_OUTCOMES).toEqual(["connected", "already_connected", "pending"]);
    expect(APP_ID_PREFIXES.link).toBe("slnk");
    expect(APP_AUDIT_ACTIONS.linkCreate).toBe("app.stack.link.create");
    expect(APP_AUDIT_ACTIONS.linkRemove).toBe("app.stack.link.remove");
    expect(APP_AUDIT_TARGET_TYPES.link).toBe("app_stack_link");
  });

  describe("appStackLinkAlias", () => {
    it("is the id with a hyphen for every underscore", () => {
      expect(appStackLinkAlias("stk_0123456789abcdef01234567")).toBe("stk-0123456789abcdef01234567");
      expect(appStackLinkAlias("stk_swarmtest_0123456789ab_a")).toBe("stk-swarmtest-0123456789ab-a");
    });

    it("gives every minted id a name, and a different one each", () => {
      const ids = Array.from({ length: 64 }, (_, i) => minted(i * 7919));
      const names = ids.map(appStackLinkAlias);
      expect(names.every((name) => name !== null)).toBe(true);
      expect(new Set(names).size).toBe(ids.length);
    });

    it("is a DNS label that no component key can equal", () => {
      const name = appStackLinkAlias(DB)!;
      expect(name).toMatch(/^[a-z][a-z0-9-]{0,61}[a-z0-9]$/);
      expect(name.length).toBeGreaterThan(APP_STACK_COMPONENT_KEY_MAX);
      expect(name.length).toBeLessThanOrEqual(63);
      // The longest component key is shorter, so the name never takes the place of a component.
      expect(APP_STACK_KEY_PATTERN.test("a".repeat(APP_STACK_COMPONENT_KEY_MAX))).toBe(true);
    });

    it.each([
      ["a short id", "stk_abc"],
      ["an id of exactly the longest component key", `stk_${"a".repeat(APP_STACK_COMPONENT_KEY_MAX - 4)}`],
      ["an id that ends with an underscore", `stk_${"a".repeat(30)}_`],
      ["an id longer than a DNS label", `s${"a".repeat(63)}`],
      ["an empty id", ""],
      ["an id that is no id", `Stk_${"a".repeat(30)}`],
      ["an id with a dot", `stk_${"a".repeat(30)}.evil`],
    ])("gives no name to %s", (_, id) => {
      expect(appStackLinkAlias(id)).toBeNull();
    });

    it("the ids it refuses are either too short, too long or not a label", () => {
      expect(APP_STACK_ID_PATTERN.test(`stk_${"a".repeat(30)}_`)).toBe(true);
      expect(appStackLinkAlias(`stk_${"a".repeat(23)}`)).toBeNull();
      expect(appStackLinkAlias(`stk_${"a".repeat(24)}`)).not.toBeNull();
    });
  });

  describe("appStackLinkTarget", () => {
    it("is the only component on its only port", () => {
      expect(appStackLinkTarget([{ key: "db", expose: [5432] }])).toEqual({ componentKey: "db", port: 5432 });
    });

    it.each([
      ["no component", []],
      ["two components", [{ key: "db", expose: [5432] }, { key: "web", expose: [8080] }]],
      ["a component with no port", [{ key: "db", expose: [] }]],
      ["a component with two ports", [{ key: "db", expose: [5432, 5433] }]],
    ])("is nothing for %s", (_, components) => {
      expect(appStackLinkTarget(components)).toBeNull();
    });
  });

  describe("AppStackLinksIpcRequestSchema", () => {
    const base = { stackId: DB, organizationId: ORG, componentKey: "db", consumerStackIds: [minted(2), minted(3)] };

    it("accepts the declared state of one database, the empty one included", () => {
      expect(AppStackLinksIpcRequestSchema.safeParse(base).success).toBe(true);
      expect(AppStackLinksIpcRequestSchema.safeParse({ ...base, consumerStackIds: [] }).success).toBe(true);
    });

    it.each([
      ["a Docker network name", { ...base, networks: ["hp_ingress_net"] }],
      ["an alias chosen by the caller", { ...base, alias: "db" }],
      ["a container name", { ...base, container: "hp_mariadb" }],
      ["the database among its applications", { ...base, consumerStackIds: [DB] }],
      ["the same application twice", { ...base, consumerStackIds: [minted(2), minted(2)] }],
      ["more applications than the cap", { ...base, consumerStackIds: Array.from({ length: 9 }, (_, i) => minted(i + 10)) }],
      ["an application id that is no id", { ...base, consumerStackIds: ["hp-ingress-net"] }],
      ["a path as application id", { ...base, consumerStackIds: ["../x"] }],
      ["a database whose id gives no name", { ...base, stackId: "stk_short" }],
      ["a component key that is no key", { ...base, componentKey: "DB" }],
      ["a component key longer than the longest", { ...base, componentKey: "a".repeat(APP_STACK_COMPONENT_KEY_MAX + 1) }],
      ["no organisation", { stackId: DB, componentKey: "db", consumerStackIds: [] }],
    ])("refuses %s", (_, value) => {
      expect(AppStackLinksIpcRequestSchema.safeParse(value).success).toBe(false);
    });
  });

  describe("AppStackLinksIpcResultSchema", () => {
    const base = { container: true, links: [{ consumerStackId: minted(2), outcome: "connected" }], disconnected: [minted(4)] };

    it("accepts outcomes by application id", () => {
      expect(AppStackLinksIpcResultSchema.safeParse(base).success).toBe(true);
      expect(AppStackLinksIpcResultSchema.safeParse({ container: false, links: [], disconnected: [] }).success).toBe(true);
    });

    it.each([
      ["a Docker network id", { ...base, networkId: "f".repeat(64) }],
      ["a Docker id inside a link", { ...base, links: [{ consumerStackId: minted(2), outcome: "connected", endpointId: "f".repeat(64) }] }],
      ["an address inside a link", { ...base, links: [{ consumerStackId: minted(2), outcome: "connected", ip: "172.18.0.2" }] }],
      ["a network name as a detached application", { ...base, disconnected: ["hp_appnet_x-y"] }],
      ["an unknown outcome", { ...base, links: [{ consumerStackId: minted(2), outcome: "failed" }] }],
    ])("refuses %s", (_, value) => {
      expect(AppStackLinksIpcResultSchema.safeParse(value).success).toBe(false);
    });

    it("carries no key the public finders refuse", () => {
      expect(findUnsafeDockerInputFields(base)).toEqual([]);
      expect(findForbiddenPublicDtoKeys(base)).toEqual([]);
      expect(findPlaintextSecretKeys(base)).toEqual([]);
    });
  });

  describe("customer DTOs", () => {
    const link = {
      id: "slnk_0123456789abcdef01234567",
      state: "active",
      createdAt: "2026-11-23T10:00:00.000Z",
      databaseStackId: DB,
      databaseName: "Dati del negozio",
      databaseKind: "Database MariaDB",
      applicationStackId: minted(2),
      applicationName: "Negozio",
      connection: { host: appStackLinkAlias(DB), port: 3306, database: "app", user: "app" },
    };
    const list = { stackId: DB, role: "database", connection: link.connection, links: [link], candidates: [], limit: 8, acceptsLinks: false };

    it("accepts a link and a list", () => {
      expect(AppStackLinkDtoSchema.safeParse(link).success).toBe(true);
      expect(AppStackLinkDtoSchema.safeParse({ ...link, connection: null }).success).toBe(true);
      expect(AppStackLinksDtoSchema.safeParse(list).success).toBe(true);
      expect(AppStackLinksDtoSchema.safeParse({ ...list, role: "application", connection: null, limit: 4, acceptsLinks: true }).success).toBe(true);
      expect(AppStackLinksDtoSchema.safeParse({ ...list, role: "application", connection: null, limit: 4, acceptsLinks: false }).success).toBe(true);
    });

    it("names no Docker object and no reserved value", () => {
      for (const value of [link, list]) {
        expect(findUnsafeDockerInputFields(value)).toEqual([]);
        expect(findForbiddenPublicDtoKeys(value)).toEqual([]);
        expect(findPlaintextSecretKeys(value)).toEqual([]);
      }
      expect(JSON.stringify(list)).not.toMatch(/hp_app|hp_appnet|sha256|password/i);
    });

    describe("the names to copy (#68)", () => {
      const host = appStackLinkAlias(DB);
      const named = { host, port: 3306, database: "app", user: "app" };

      it("the connection carries the database name and the user name, or null for each", () => {
        expect(AppStackLinkConnectionDtoSchema.safeParse(named).success).toBe(true);
        expect(AppStackLinkConnectionDtoSchema.safeParse({ host, port: 6379, database: null, user: null }).success).toBe(true);
        expect(AppStackLinkConnectionDtoSchema.safeParse({ ...named, user: null }).success).toBe(true);
        // Both are always said: a missing one is not "none".
        expect(AppStackLinkConnectionDtoSchema.safeParse({ host, port: 3306 }).success).toBe(false);
        expect(AppStackLinkConnectionDtoSchema.safeParse({ host, port: 3306, database: "app" }).success).toBe(false);
        for (const bad of ["", "a".repeat(129), "two\nlines", "tab\tbed", 5]) {
          expect(AppStackLinkConnectionDtoSchema.safeParse({ ...named, database: bad }).success, String(bad)).toBe(false);
          expect(AppStackLinkConnectionDtoSchema.safeParse({ ...named, user: bad }).success, String(bad)).toBe(false);
        }
      });

      it("refuses a key that would carry a secret or say it can be read", () => {
        for (const key of ["password", "adminPassword", "databasePassword", "passwordReadable", "secret", "token", "revealedPassword"]) {
          expect(AppStackLinkConnectionDtoSchema.safeParse({ ...named, [key]: "x" }).success, key).toBe(false);
        }
        expect(findForbiddenPublicDtoKeys({ connection: named })).toEqual([]);
        expect(findPlaintextSecretKeys({ connection: named })).toEqual([]);
        expect(Object.keys(AppStackLinkConnectionDtoSchema.shape).sort()).toEqual(["database", "host", "port", "user"]);
      });

      it("a link and a list pass the names on", () => {
        const connection = { host, port: 3306, database: "shop", user: "shop_user" };
        const link = {
          id: "slnk_0123456789abcdef01234567",
          state: "active",
          createdAt: "2026-11-23T10:00:00.000Z",
          databaseStackId: DB,
          databaseName: "Dati",
          databaseKind: "Database MariaDB",
          applicationStackId: minted(2),
          applicationName: "Negozio",
          connection,
        };
        const parsed = AppStackLinksDtoSchema.parse({ stackId: DB, role: "database", connection, links: [link], candidates: [], limit: 8, acceptsLinks: false });
        expect(parsed.connection).toEqual(connection);
        expect(parsed.links[0]!.connection).toEqual(connection);
      });

      it("derives the names from the plain environment through a closed map", () => {
        const env = (...pairs: [string, string][]) => pairs.map(([name, value]) => ({ name, value }));
        expect(appStackLinkNames(env(["MARIADB_DATABASE", "app"], ["MARIADB_USER", "app"], ["MARIADB_ROOT_HOST", "localhost"]))).toEqual({ database: "app", user: "app" });
        expect(appStackLinkNames(env(["POSTGRES_DB", "shop"], ["POSTGRES_USER", "reader"], ["PGDATA", "/x"]))).toEqual({ database: "shop", user: "reader" });
        // One of the two missing: that one is null, the other is still said.
        expect(appStackLinkNames(env(["MARIADB_DATABASE", "app"]))).toEqual({ database: "app", user: null });
        // Anything else says nothing: another image, nothing, a name outside the map, an empty or unusable value.
        expect(appStackLinkNames([])).toEqual({ database: null, user: null });
        expect(appStackLinkNames(env(["VALKEY_EXTRA_FLAGS", "--x"], ["USER", "root"], ["DATABASE", "d"]))).toEqual({ database: null, user: null });
        expect(appStackLinkNames(env(["MARIADB_DATABASE", ""], ["MARIADB_USER", "x\ny"]))).toEqual({ database: null, user: null });
        // A password or its file is never looked at, whatever the entry is called.
        const passwords = env(["MARIADB_PASSWORD", "Zq9-planted"], ["MARIADB_PASSWORD_FILE", "/run/secrets/database_password"], ["POSTGRES_PASSWORD", "Zq9-planted"]);
        expect(appStackLinkNames(passwords)).toEqual({ database: null, user: null });
        // An entry with no value (a secret of the template) is skipped.
        const reference = { name: "MARIADB_USER", secretParameter: "database_password" };
        expect(appStackLinkNames([reference, ...env(["MARIADB_DATABASE", "app"])])).toEqual({ database: "app", user: null });
      });
    });

    it("the create input is the database to connect and nothing else", () => {
      expect(CreateAppStackLinkInputSchema.safeParse({ databaseStackId: DB }).success).toBe(true);
      for (const value of [{}, { databaseStackId: DB, alias: "db" }, { databaseStackId: DB, port: 3306 }, { databaseStackId: "x y" }]) {
        expect(CreateAppStackLinkInputSchema.safeParse(value).success).toBe(false);
      }
    });

    it("evaluates externalDatabases defaults and database-category exclusion", () => {
      expect(appTemplateAcceptsExternalDatabases({ category: "web" })).toBe(true);
      expect(appTemplateAcceptsExternalDatabases({ category: "web", externalDatabases: true })).toBe(true);
      expect(appTemplateAcceptsExternalDatabases({ category: "web", externalDatabases: false })).toBe(false);
      expect(appTemplateAcceptsExternalDatabases({ category: "database" })).toBe(false);
      expect(appTemplateAcceptsExternalDatabases({ category: "database", externalDatabases: false })).toBe(false);

      expect(appTemplateStoredSpecAcceptsExternalDatabases({ category: "web" })).toBe(true);
      expect(appTemplateStoredSpecAcceptsExternalDatabases({ category: "web", externalDatabases: false })).toBe(false);
      expect(appTemplateStoredSpecAcceptsExternalDatabases({ category: "database" })).toBe(false);
      expect(appTemplateStoredSpecAcceptsExternalDatabases(null)).toBe(true);
    });
  });
});
