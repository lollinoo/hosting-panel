import { z } from "zod";
import { appStackRegistryLoginHostProblem } from "./images.js";
import { APP_STACK_DIGEST_PATTERN } from "./limits.js";

/**
 * Registry logins (ADR-0036 §8.12). One login per registry host, chosen by the host of an image name alone: a template,
 * a plan, a revision or a customer never names one. The token is write-only: it goes in once, is stored encrypted and
 * travels only inside the signed request that pulls or looks up one image of that host. No schema here has a field
 * that returns it, and no issue a schema raises repeats a value it was given.
 */
export const REGISTRY_LOGIN_ID_PATTERN = /^rlg_[a-f0-9]{32}$/;
export const REGISTRY_LOGIN_USERNAME_MAX_LENGTH = 256;
export const REGISTRY_LOGIN_TOKEN_MAX_LENGTH = 4096;

export const RegistryLoginIdSchema = z.string().regex(REGISTRY_LOGIN_ID_PATTERN);

// eslint-disable-next-line no-control-regex
const CONTROL_CHARACTER = /[\u0000-\u001f\u007f-\u009f]/;
const IsoDateTimeSchema = z.string().datetime({ offset: true });

const hostIsValid = (host: string): boolean => appStackRegistryLoginHostProblem(host) === null;
const hasNoControlCharacter = (value: string): boolean => !CONTROL_CHARACTER.test(value);

const UsernameFieldSchema = z
  .string()
  .min(1)
  .max(REGISTRY_LOGIN_USERNAME_MAX_LENGTH)
  .refine(hasNoControlCharacter, { error: "registry_login_control_character" });
const TokenFieldSchema = z
  .string()
  .min(1)
  .max(REGISTRY_LOGIN_TOKEN_MAX_LENGTH)
  .refine(hasNoControlCharacter, { error: "registry_login_control_character" });
const HostFieldSchema = z.string().refine(hostIsValid, { error: "registry_login_host_invalid" });

/** What the executor receives with one pull or one lookup: the login of the host of that image, nothing else. The
 *  executor refuses a host that is not the image's own before any call to the Engine. */
export const AppStackRegistryAuthSchema = z
  .object({ host: HostFieldSchema, username: UsernameFieldSchema, token: TokenFieldSchema })
  .strict();
export type AppStackRegistryAuth = z.infer<typeof AppStackRegistryAuthSchema>;

/** Administrator view: the host and the username are visible, the token only as a flag. */
export const RegistryLoginDtoSchema = z
  .object({
    id: RegistryLoginIdSchema,
    host: HostFieldSchema,
    username: z.string().min(1),
    tokenSet: z.literal(true),
    /** Published template versions (the default version of an enabled, not archived template) whose images name this host. */
    publishedTemplateVersions: z.number().int().nonnegative(),
    updatedAt: IsoDateTimeSchema,
  })
  .strict();
export type RegistryLoginDto = z.infer<typeof RegistryLoginDtoSchema>;

export const RegistryLoginsDtoSchema = z.object({ logins: z.array(RegistryLoginDtoSchema) }).strict();
export type RegistryLoginsDto = z.infer<typeof RegistryLoginsDtoSchema>;

const InputUsernameSchema = z
  .string()
  .trim()
  .min(1)
  .max(REGISTRY_LOGIN_USERNAME_MAX_LENGTH)
  .refine(hasNoControlCharacter, { error: "registry_login_control_character" });
const InputTokenSchema = z
  .string()
  .trim()
  .min(1)
  .max(REGISTRY_LOGIN_TOKEN_MAX_LENGTH)
  .refine(hasNoControlCharacter, { error: "registry_login_control_character" });

/** Add a login. The host is the one an image name gives (`docker.io` for Docker Hub). */
export const RegistryLoginCreateInputSchema = z
  .object({
    host: z.string().trim().toLowerCase().refine(hostIsValid, { error: "registry_login_host_invalid" }),
    username: InputUsernameSchema,
    token: InputTokenSchema,
  })
  .strict();
export type RegistryLoginCreateInput = z.infer<typeof RegistryLoginCreateInputSchema>;

/** Replace a login's username and token; the host is the login's identity and never changes. */
export const RegistryLoginReplaceInputSchema = z.object({ username: InputUsernameSchema, token: InputTokenSchema }).strict();
export type RegistryLoginReplaceInput = z.infer<typeof RegistryLoginReplaceInputSchema>;

/** Test a login with one image the administrator names; its host must be the login's. */
export const RegistryLoginTestInputSchema = z.object({ image: z.string().trim().min(1).max(255) }).strict();
export type RegistryLoginTestInput = z.infer<typeof RegistryLoginTestInputSchema>;

/** The registry gave a digest for the image with this login, or it did not (a refused login and an unknown image look alike). */
export const RegistryLoginTestResultDtoSchema = z
  .object({ ok: z.boolean(), digest: z.string().regex(APP_STACK_DIGEST_PATTERN).nullable() })
  .strict()
  .refine((result) => result.ok === (result.digest !== null), { error: "registry_login_test_result_inconsistent" });
export type RegistryLoginTestResultDto = z.infer<typeof RegistryLoginTestResultDtoSchema>;

/** What a removal answers: the login that went and how many published template versions still name its host. */
export const RegistryLoginRemovedDtoSchema = z
  .object({ id: RegistryLoginIdSchema, host: HostFieldSchema, publishedTemplateVersions: z.number().int().nonnegative() })
  .strict();
export type RegistryLoginRemovedDto = z.infer<typeof RegistryLoginRemovedDtoSchema>;
