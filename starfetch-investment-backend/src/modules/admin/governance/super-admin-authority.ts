/** Permanent Super Admin full-authority and single-actor authorization policy (SA-FULL-AUTHORITY-V1). */
export const SUPER_ADMIN_AUTHORIZATION_MODE = {
  STANDARD: 'STANDARD_MAKER_CHECKER_V1',
  SINGLE_ACTOR: 'SUPER_ADMIN_SINGLE_ACTOR_V1',
} as const;

export type SuperAdminAuthorizationMode = (typeof SUPER_ADMIN_AUTHORIZATION_MODE)[keyof typeof SUPER_ADMIN_AUTHORIZATION_MODE];

/** True only for the same actual active Super Admin whose request was explicitly placed in single-actor mode. */
export function isSuperAdminSingleActorRequest(
  request: { makerStaffId: string | null; authorizationMode: string },
  actorStaffId: string,
  activeRoles: readonly string[],
  policyEnabled: boolean,
): boolean {
  return policyEnabled &&
    request.authorizationMode === SUPER_ADMIN_AUTHORIZATION_MODE.SINGLE_ACTOR &&
    request.makerStaffId === actorStaffId &&
    activeRoles.includes('SUPER_ADMIN');
}
