// A leaf module, like spec.ts: it imports nothing, so the spec, the module facts and the check can all read it.

/**
 * The caps of a site template. `parameters`, `environment` and the others bound the stored spec; `declaredParameters` and
 * `parameterLabel` are what the check lets an administrator write (the label is also the spec's bound).
 * The console names these in its sentences, so they live here and never as a copy in the check.
 */
export const SITE_TEMPLATE_LIMITS = {
  parameters: 32,
  options: 32,
  environment: 64,
  volumes: 8,
  expose: 8,
  php: 6,
  declaredParameters: 16,
  parameterLabel: 80,
} as const;

/** The most CPU a service may ask for, in thousandths of a core: the server's ceiling, which a template's limits stay under. */
export const MAX_SERVICE_CPU_MILLI = 64_000;
/** The most memory a service may ask for: the server's ceiling. */
export const MAX_SERVICE_MEMORY_BYTES = 64n * 1024n ** 3n;
