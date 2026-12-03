import { ApprovedStackPlanSchema, type AppStackPlanComponentV1, type AppTemplateParameterEntry, type ApprovedStackPlan } from "@hosting-panel/contracts";
import { describe, expect, it } from "vitest";
import { diffAppStackPlans } from "../src/app-stacks/app-stack-diff.js";

const IMAGE = `registry.test/acme/web@sha256:${"c".repeat(64)}`;
const OTHER_IMAGE = `registry.test/acme/web@sha256:${"d".repeat(64)}`;

function component(key: string, patch: Partial<AppStackPlanComponentV1> = {}): AppStackPlanComponentV1 {
  return {
    key,
    image: IMAGE,
    runAsUser: null,
    argv: null,
    environment: [],
    secretFiles: [],
    resources: { cpuMilli: 250, memoryBytes: "134217728" },
    expose: [8080, 9000],
    dependsOn: [],
    volumes: [],
    healthcheck: { kind: "tcp", port: 8080, intervalSeconds: 10, timeoutSeconds: 3 },
    ...patch,
  };
}

const db = component("db", {
  secretFiles: [{ envName: "DB_PASSWORD_FILE", parameterKey: "db_password", version: 1 }],
  volumes: [{ volumeKey: "data", containerPath: "/var/lib/db", readOnly: false }],
});
const web = component("web", { dependsOn: ["db"], environment: [{ name: "SITE_TITLE", value: "Hello" }] });

function plan(patch: Partial<ApprovedStackPlan> = {}): ApprovedStackPlan {
  return ApprovedStackPlanSchema.parse({
    schemaVersion: 1,
    stackId: "stk_0123456789abcdef",
    organizationId: "org_acme",
    hostAllocationId: "alloc_0123456789abcdef",
    templateVersionId: "atv_0123456789abcdef",
    revisionId: "srev_0123456789abcdef",
    planHash: "0".repeat(64),
    components: [db, web],
    volumes: [{ key: "data" }],
    ingress: [{ componentKey: "web", port: 8080 }],
    ...patch,
  });
}

const PARAMS: AppTemplateParameterEntry[] = [{ key: "site_title", value: "Hello" }];
const diff = (from: ApprovedStackPlan | null, to: ApprovedStackPlan, toParameters = PARAMS, fromParameters = PARAMS) =>
  diffAppStackPlans({ from, to, fromParameters: from === null ? [] : fromParameters, toParameters });

describe("diffAppStackPlans", () => {
  it("identical plans give an all-unchanged diff without restart, downtime or data risk", () => {
    expect(diff(plan(), plan())).toEqual({
      components: [
        { key: "db", change: "unchanged", restart: false, newImageOnData: false },
        { key: "web", change: "unchanged", restart: false, newImageOnData: false },
      ],
      volumes: [{ key: "data", change: "unchanged" }],
      parameters: [
        { key: "db_password", label: "db_password", change: "unchanged" },
        { key: "site_title", label: "site_title", change: "unchanged" },
      ],
      ingress: [{ componentKey: "web", port: 8080, change: "unchanged" }],
      downtime: false,
      dataRisk: false,
    });
  });

  it("a first install adds everything and restarts nothing", () => {
    const result = diff(null, plan());
    expect(result.components).toEqual([
      { key: "db", change: "added", restart: false, newImageOnData: false },
      { key: "web", change: "added", restart: false, newImageOnData: false },
    ]);
    expect(result.volumes).toEqual([{ key: "data", change: "added" }]);
    expect(result.parameters.map((p) => p.change)).toEqual(["added", "added"]);
    expect(result.ingress).toEqual([{ componentKey: "web", port: 8080, change: "added" }]);
    expect(result).toMatchObject({ downtime: false, dataRisk: false });
  });

  it("an image change updates and restarts that component only and takes the web address down", () => {
    const result = diff(plan(), plan({ components: [db, { ...web, image: OTHER_IMAGE }] }));
    expect(result.components).toEqual([
      { key: "db", change: "unchanged", restart: false, newImageOnData: false },
      { key: "web", change: "updated", restart: true, newImageOnData: false },
    ]);
    expect(result.downtime).toBe(true);
  });

  it("a public parameter change is named without its value", () => {
    const to = plan({ components: [db, { ...web, environment: [{ name: "SITE_TITLE", value: "World" }] }] });
    const result = diff(plan(), to, [{ key: "site_title", value: "World" }]);
    expect(result.parameters).toEqual([
      { key: "db_password", label: "db_password", change: "unchanged" },
      { key: "site_title", label: "site_title", change: "updated" },
    ]);
    expect(JSON.stringify(result)).not.toMatch(/Hello|World/);
  });

  it("a secret version bump is an updated parameter, named without a value or version", () => {
    const bumped = { ...db, secretFiles: [{ envName: "DB_PASSWORD_FILE", parameterKey: "db_password", version: 2 }] };
    const result = diff(plan(), plan({ components: [bumped, web] }));
    expect(result.parameters).toEqual([
      { key: "db_password", label: "db_password", change: "updated" },
      { key: "site_title", label: "site_title", change: "unchanged" },
    ]);
    expect(result.components[0]).toEqual({ key: "db", change: "updated", restart: true, newImageOnData: false });
    expect(JSON.stringify(result.parameters)).not.toMatch(/version|value|DB_PASSWORD_FILE/);
  });

  it("names a parameter that was removed or added", () => {
    const result = diff(plan(), plan(), [{ key: "admin_email", value: "a@example.test" }]);
    expect(result.parameters).toEqual([
      { key: "admin_email", label: "admin_email", change: "added" },
      { key: "db_password", label: "db_password", change: "unchanged" },
      { key: "site_title", label: "site_title", change: "removed" },
    ]);
  });

  describe("the label of a parameter row (#108)", () => {
    const labelled = (toLabels: [string, string][], fromLabels: [string, string][] = [], toParameters = PARAMS, fromParameters = PARAMS) =>
      diffAppStackPlans({
        from: plan(),
        to: plan(),
        fromParameters,
        toParameters,
        toLabels: new Map(toLabels),
        fromLabels: new Map(fromLabels),
      }).parameters;

    it("is the one the version being moved to gives, the key staying the name of the row", () => {
      expect(labelled([["site_title", "Site title"], ["db_password", "Database password"]], [["site_title", "Old title"]])).toEqual([
        { key: "db_password", label: "Database password", change: "unchanged" },
        { key: "site_title", label: "Site title", change: "unchanged" },
      ]);
    });

    it("of a row the new version drops comes from the version the application has", () => {
      const rows = labelled([["db_password", "Database password"]], [["site_title", "Site title"]], [], PARAMS);
      expect(rows).toContainEqual({ key: "site_title", label: "Site title", change: "removed" });
      // a label the new version has for a dropped key is not looked at: that key is not in it
      expect(labelled([["site_title", "New words"]], [["site_title", "Site title"]], [], PARAMS)).toContainEqual({
        key: "site_title",
        label: "Site title",
        change: "removed",
      });
    });

    it("is the key when no version names it, and only a parameter's own words ever reach the row", () => {
      const rows = labelled([["db_password", "Database password"]], [], [{ key: "admin_email", value: "owner@example.test" }]);
      expect(rows).toContainEqual({ key: "admin_email", label: "admin_email", change: "added" });
      expect(JSON.stringify(rows)).not.toContain("owner@example.test");
    });
  });

  it("a component added and one removed", () => {
    const worker = component("worker", { dependsOn: ["db"], healthcheck: null, expose: [] });
    const cache = component("cache", { healthcheck: null, expose: [] });
    const result = diff(plan({ components: [db, web, worker] }), plan({ components: [cache, db, web] }));
    expect(result.components).toEqual([
      { key: "cache", change: "added", restart: false, newImageOnData: false },
      { key: "db", change: "unchanged", restart: false, newImageOnData: false },
      { key: "web", change: "unchanged", restart: false, newImageOnData: false },
      { key: "worker", change: "removed", restart: false, newImageOnData: false },
    ]);
    expect(result.downtime).toBe(false);
  });

  it("a mount added adds the volume; a volume no longer mounted is removed", () => {
    const mounted = { ...web, volumes: [{ volumeKey: "uploads", containerPath: "/srv/uploads", readOnly: false }] };
    const added = diff(plan(), plan({ components: [db, mounted], volumes: [{ key: "data" }, { key: "uploads" }] }));
    expect(added.volumes).toEqual([
      { key: "data", change: "unchanged" },
      { key: "uploads", change: "added" },
    ]);
    expect(added.components[1]).toEqual({ key: "web", change: "updated", restart: true, newImageOnData: false });

    const removed = diff(plan(), plan({ components: [{ ...db, volumes: [] }, web], volumes: [] }));
    expect(removed.volumes).toEqual([{ key: "data", change: "removed" }]);
  });

  it("an ingress port change removes the old route and adds the new one without touching the component", () => {
    const result = diff(plan(), plan({ ingress: [{ componentKey: "web", port: 9000 }] }));
    expect(result.ingress).toEqual([
      { componentKey: "web", port: 8080, change: "removed" },
      { componentKey: "web", port: 9000, change: "added" },
    ]);
    expect(result.components.every((c) => c.change === "unchanged" && !c.restart)).toBe(true);
    expect(result.downtime).toBe(false);
  });

  it("restarts the dependents of a replaced component, as the runtime does", () => {
    const result = diff(plan(), plan({ components: [{ ...db, image: OTHER_IMAGE }, web] }));
    expect(result.components).toEqual([
      { key: "db", change: "updated", restart: true, newImageOnData: true },
      { key: "web", change: "unchanged", restart: true, newImageOnData: false },
    ]);
    expect(result.downtime).toBe(true);
  });

  it("warns about data only when the current plan has volumes and a component changes", () => {
    const changed = { ...web, image: OTHER_IMAGE };
    expect(diff(plan(), plan({ components: [db, changed] })).dataRisk).toBe(true);
    expect(diff(plan(), plan()).dataRisk).toBe(false);
    const stateless = plan({ components: [{ ...db, volumes: [] }, web], volumes: [] });
    expect(diff(stateless, plan({ components: [{ ...db, volumes: [] }, changed], volumes: [] })).dataRisk).toBe(false);
  });

  it("warns about data when only the target plan mounts it (a rollback that mounts retained data again)", () => {
    const stateless = plan({ components: [{ ...db, volumes: [] }, web], volumes: [] });
    const result = diff(stateless, plan());
    expect(result.volumes).toEqual([{ key: "data", change: "added" }]);
    expect(result.components[0]).toMatchObject({ key: "db", change: "updated" });
    expect(result.dataRisk).toBe(true);
  });

  describe("a component that keeps data gets another image (#214)", () => {
    const marked = (result: ReturnType<typeof diff>) => result.components.filter((c) => c.newImageOnData).map((c) => c.key);
    const newDb = { ...db, image: OTHER_IMAGE };
    const stateless = (parts: AppStackPlanComponentV1[]) => plan({ components: parts, volumes: [] });
    const dbWithoutData = { ...db, volumes: [] };

    it("marks a component that mounts a volume and runs another image, and only that one", () => {
      const result = diff(plan(), plan({ components: [newDb, { ...web, image: OTHER_IMAGE }] }));
      expect(marked(result)).toEqual(["db"]);
      expect(result.components.find((c) => c.key === "web")).toMatchObject({ change: "updated", newImageOnData: false });
    });

    it("counts a change of the digest alone, the name staying the same", () => {
      const sameName = `registry.test/acme/web@sha256:${"e".repeat(64)}`;
      expect(marked(diff(plan(), plan({ components: [{ ...db, image: sameName }, web] })))).toEqual(["db"]);
    });

    it("does not mark a component with no volume that gets another image", () => {
      const result = diff(stateless([dbWithoutData, web]), stateless([{ ...dbWithoutData, image: OTHER_IMAGE }, { ...web, image: OTHER_IMAGE }]));
      expect(result.components.map((c) => c.change)).toEqual(["updated", "updated"]);
      expect(marked(result)).toEqual([]);
    });

    it("does not mark a change of the volumes or of the environment while the image stays", () => {
      const moved = { ...db, volumes: [{ volumeKey: "data", containerPath: "/var/lib/other", readOnly: false }] };
      const volumeOnly = diff(plan(), plan({ components: [moved, web] }));
      expect(volumeOnly.components[0]).toMatchObject({ key: "db", change: "updated" });
      const envOnly = diff(plan(), plan({ components: [{ ...db, environment: [{ name: "MODE", value: "fast" }] }, web] }));
      expect(envOnly.components[0]).toMatchObject({ key: "db", change: "updated" });
      expect(marked(volumeOnly)).toEqual([]);
      expect(marked(envOnly)).toEqual([]);
    });

    it("does not mark an added component, a removed one, or any component of a first deploy", () => {
      const worker = component("worker", { dependsOn: ["db"], healthcheck: null, expose: [], volumes: [{ volumeKey: "data", containerPath: "/srv/worker", readOnly: false }] });
      expect(marked(diff(plan(), plan({ components: [db, web, worker] })))).toEqual([]);
      expect(marked(diff(plan({ components: [db, web, worker] }), plan()))).toEqual([]);
      expect(marked(diff(null, plan()))).toEqual([]);
      expect(diff(null, plan()).components.every((c) => c.newImageOnData === false)).toBe(true);
    });

    it("marks a component that mounts a volume in the new plan only, or in the old plan only", () => {
      // the other plan holds the same component with no mount and another image: the data is on one side
      const mountedLater = diff(stateless([dbWithoutData, web]), plan({ components: [newDb, web] }));
      expect(marked(mountedLater)).toEqual(["db"]);
      const mountedBefore = diff(plan(), stateless([{ ...dbWithoutData, image: OTHER_IMAGE }, web]));
      expect(marked(mountedBefore)).toEqual(["db"]);
    });

    it("marks the way back as it marks the way forward: the earlier image on newer data", () => {
      const forward = diff(plan(), plan({ components: [newDb, web] }));
      const back = diff(plan({ components: [newDb, web] }), plan());
      expect(marked(forward)).toEqual(["db"]);
      expect(marked(back)).toEqual(["db"]);
    });

    it("always comes with the data warning the customer must confirm", () => {
      const cases = [
        diff(plan(), plan({ components: [newDb, web] })),
        diff(plan({ components: [newDb, web] }), plan()),
        diff(stateless([dbWithoutData, web]), plan({ components: [newDb, web] })),
        diff(plan(), stateless([{ ...dbWithoutData, image: OTHER_IMAGE }, web])),
      ];
      for (const result of cases) {
        expect(marked(result)).toEqual(["db"]);
        expect(result.dataRisk).toBe(true);
      }
    });

    it("carries no image name, tag, digest or Docker id in the answer", () => {
      const json = JSON.stringify(diff(plan(), plan({ components: [newDb, web] })));
      expect(json).toContain('"newImageOnData":true');
      expect(json).not.toContain("sha256");
      expect(json).not.toContain("registry.test");
      expect(json).not.toContain("acme/web");
      expect(json).not.toMatch(/[0-9a-f]{64}/);
    });
  });

  it("two calls give identical JSON", () => {
    const from = plan();
    const to = plan({ components: [{ ...db, image: OTHER_IMAGE }, web], ingress: [{ componentKey: "web", port: 9000 }] });
    expect(JSON.stringify(diff(from, to))).toBe(JSON.stringify(diff(from, to)));
  });
});
