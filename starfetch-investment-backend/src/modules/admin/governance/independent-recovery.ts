/**
 * A2-IR — independent recovery authorization: who is eligible.
 *
 * One rule, used by the API (authorization and step-up start), the staff record (availableActions), the standard
 * recovery request (NO_ELIGIBLE_CHECKER context) and the emergency paths (which exist only while NOBODY is eligible).
 * The database applies the same rule again when the authorization is recorded (migration
 * 20261204120000_admin_a2_independent_recovery).
 *
 * Eligible = ACTIVE, not recovery-restricted, an ACTIVE authenticator, an ACTIVE SUPER_ADMIN role whose approved
 * effective definition grants BOTH staff.mfa.reset.request and staff.mfa.reset.approve. The resolver already returns
 * nothing for a non-ACTIVE account; restriction and authenticator are checked here.
 */
import { Prisma } from '@prisma/client';
import { PermissionResolver, ResolvedPermissions } from '../rbac/permission.resolver';
import { INDEPENDENT_RECOVERY } from './governance.constants';

type Tx = Prisma.TransactionClient;

/** Why a resolved staff member cannot authorize independently (null = eligible on role/permission grounds). */
export function independentAuthorizerGap(perms: ResolvedPermissions): 'NOT_SUPER_ADMIN' | 'MISSING_PERMISSION' | null {
  if (!perms.roles.includes(INDEPENDENT_RECOVERY.role)) return 'NOT_SUPER_ADMIN';
  if (!INDEPENDENT_RECOVERY.permissions.every((p) => perms.permissions.includes(p))) return 'MISSING_PERMISSION';
  return null;
}

/** Number of staff (other than `exclude`) who could independently authorize a recovery right now. */
export async function countIndependentRecoveryAuthorizers(tx: Tx, resolver: Pick<PermissionResolver, 'resolve'>, exclude: string[]): Promise<number> {
  const candidates = await tx.staffAccount.findMany({
    where: {
      id: { notIn: exclude },
      status: 'ACTIVE',
      recoveryReviewRequiredAt: null,
      mfaFactors: { some: { status: 'ACTIVE' } },
      roleAssignments: { some: { roleKey: INDEPENDENT_RECOVERY.role, status: 'ACTIVE' } },
    },
    select: { id: true },
  });
  let n = 0;
  for (const c of candidates) if (independentAuthorizerGap(await resolver.resolve(c.id, tx)) === null) n += 1;
  return n;
}
