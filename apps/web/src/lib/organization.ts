import { PLATFORM_OPS_ORG_ID, type MeDto, type MeMembershipDto } from "@hosting-panel/contracts";

/** The API has already filtered inactive memberships and restricted dedicated sessions. */
export function availableOrganizations(me: MeDto): MeMembershipDto[] {
  return (me.memberships ?? []).filter((m) =>
    (m.organizationStatus === "active" || m.organizationStatus === "suspended") && m.organizationId !== PLATFORM_OPS_ORG_ID,
  );
}

export function activeMembership(choices: MeMembershipDto[], organizationId?: string | null) {
  return organizationId === undefined && choices.length === 1
    ? choices[0]
    : choices.find((m) => m.organizationId === organizationId);
}
