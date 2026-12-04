import type { AppStackFilesRequest, AppStackFilesResult } from "@hosting-panel/executor-contracts";
import { APP_STACK_FILES_ROOT } from "./app-stack-files-program.js";
import { makeDir, SimulatedSiteFiles, type SimSeedEntry } from "./simulator-files.js";
import type { SimulatorSiteType } from "./simulator-site-types.js";
import { WORDPRESS_SIMULATOR_SITE_TYPE } from "./simulator-wordpress-files.js";

/**
 * What the simulator holds of an application's volume (ADR-0045): the same confinement and limits as the site files'
 * simulation, over an empty tree that protects no path, in the folder the helper's program works in.
 */
const APP_VOLUME_SIMULATOR_TYPE: SimulatorSiteType = {
  def: {
    ...WORDPRESS_SIMULATOR_SITE_TYPE.def,
    files: { ...WORDPRESS_SIMULATOR_SITE_TYPE.def.files, mountPath: APP_STACK_FILES_ROOT },
  },
  protectedPaths: [],
  shellId: "",
  seed: () => makeDir(true),
  ops: [],
  createOps: null,
};

/** One tree for each (application, volume key); a volume that exists has one, empty until a test or an operation fills it. */
export class SimulatedAppStackFiles {
  private readonly files = new SimulatedSiteFiles(() => APP_VOLUME_SIMULATOR_TYPE);

  private static service(stackId: string, volumeKey: string): string {
    return `${stackId}:${volumeKey}`;
  }

  public async handle<R extends AppStackFilesRequest>(req: R): Promise<AppStackFilesResult<R["op"]>> {
    const { stackId, volumeKey } = req;
    const serviceInstanceId = SimulatedAppStackFiles.service(stackId, volumeKey);
    // A volume that exists has its tree: the first look makes it, like a Docker volume that is empty when it is made.
    this.files.create(serviceInstanceId, APP_VOLUME_SIMULATOR_TYPE);
    const { stackId: _stack, organizationId: _org, volumeKey: _key, ...core } = req;
    return (await this.files.handle({ ...core, serviceInstanceId } as never)) as AppStackFilesResult<R["op"]>;
  }

  /** Test hook: fills a volume's tree. */
  public seed(stackId: string, volumeKey: string, entries: SimSeedEntry[]): void {
    this.files.seed(SimulatedAppStackFiles.service(stackId, volumeKey), entries);
  }

  /** The volume is gone: so is its tree. */
  public drop(stackId: string, volumeKey: string): void {
    this.files.drop(SimulatedAppStackFiles.service(stackId, volumeKey));
  }
}
