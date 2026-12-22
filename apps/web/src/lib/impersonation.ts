import type { ImpersonationDto } from "@hosting-panel/contracts";

export const VISIT_COOKIE = "hp_visit";

export function visitPrefix(visit?: Pick<ImpersonationDto, "id">): string {
  return visit ? `/as/${visit.id}` : "";
}
