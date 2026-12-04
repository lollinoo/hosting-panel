import { Inject, Injectable } from "@nestjs/common";
import { APP_STACK_DIGEST_PATTERN, type ComposeImportDto, type ImportComposeInput } from "@hosting-panel/contracts";
import type { DockerExecutorPort } from "@hosting-panel/executor-contracts";
import { importComposeToAppTemplate, listComposeImages } from "@hosting-panel/policy-engine";
import { RegistryLoginsService } from "../app-stacks/registry-logins.service.js";
import { isRegistryRefusal, registryLookupFailed, requireLookupExecutor } from "../app-stacks/registry-lookup.js";
import { CONTROL_PLANE_CONFIG_TOKEN, DOCKER_EXECUTOR_TOKEN, type ControlPlaneRuntimeConfig } from "../tokens.js";
import { AppTemplatesService } from "./app-templates.service.js";

/**
 * Reads a Docker Compose file into a draft HCP-STACK/v2 template (ADR-0036 §2.8). The importer is pure: this service only
 * gives it the digests of the images the file names without one, asked through `hp-docker-executor`, and then asks the
 * template validator for its verdict on the draft. Nothing is stored and nothing is audited: the administrator saves
 * the draft through the template routes, which validate again.
 */
@Injectable()
export class ComposeImportService {
  public constructor(
    @Inject(CONTROL_PLANE_CONFIG_TOKEN) private readonly config: ControlPlaneRuntimeConfig,
    @Inject(DOCKER_EXECUTOR_TOKEN) private readonly executor: DockerExecutorPort,
    @Inject(AppTemplatesService) private readonly templates: AppTemplatesService,
    @Inject(RegistryLoginsService) private readonly logins: RegistryLoginsService,
  ) {}

  public async importCompose(input: ImportComposeInput): Promise<ComposeImportDto> {
    const digests = await this.#resolve(listComposeImages(input.compose));
    const result = importComposeToAppTemplate({
      compose: input.compose,
      ...(input.name === undefined ? {} : { name: input.name }),
      ...(input.category === undefined ? {} : { category: input.category }),
      ...(input.parameters === undefined ? {} : { parameters: input.parameters }),
      digests,
    });
    if (!result.ok) return { source: null, report: result.report, validation: null };
    return { source: result.source, report: result.report, validation: this.templates.validate({ source: result.source }) };
  }

  /**
   * One read-only lookup per image, all at once (a file names at most as many images as a stack has services). Each
   * lookup carries the login of the registry host of its own image, when the installation holds one (ADR-0036 §8.12).
   * An image the registry does not know is left out, and the importer refuses it by name in its report; any other
   * failure, a login that cannot be read included, says nothing about the file, so it is the answer of the whole
   * request. What the executor said, and what the login holds, never reach the caller.
   */
  async #resolve(images: readonly string[]): Promise<Map<string, string>> {
    const digests = new Map<string, string>();
    if (images.length === 0) return digests;
    const executor = requireLookupExecutor(this.executor, this.config);
    const answers = await Promise.allSettled(
      images.map(async (image) => {
        const login = await this.logins.loginForImage(image);
        return executor.resolveAppStackImage(login === null ? { image } : { image, registryAuth: login });
      }),
    );
    answers.forEach((answer, index) => {
      const image = images[index];
      if (image === undefined) return;
      if (answer.status === "rejected") {
        if (isRegistryRefusal(answer.reason)) return;
        throw registryLookupFailed();
      }
      const { digest } = answer.value;
      if (answer.value.image === image && APP_STACK_DIGEST_PATTERN.test(digest)) digests.set(image, digest);
    });
    return digests;
  }
}
