import { Inject, Injectable, Optional } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../../infrastructure/database/prisma.service';
import { AdminConfigService } from '../config/admin-config.service';
import { ADMIN_CLOCK, AdminClock, systemClock } from '../core/admin-clock';
import { ALL_PERMISSION_KEYS, NON_GRANTABLE_PERMISSION_KEYS, STAFF_ROLE_KEYS } from './permission-catalogue';

type Tx = Prisma.TransactionClient | PrismaService;

export interface ResolvedPermissions {
  roles: string[];
  permissions: string[];
}

const KNOWN = new Set(ALL_PERMISSION_KEYS);
const NON_GRANTABLE = new Set<string>(NON_GRANTABLE_PERMISSION_KEYS);
const SUPER_ADMIN_FULL_AUTHORITY_PERMISSIONS = [...ALL_PERMISSION_KEYS].filter((key) => !NON_GRANTABLE.has(key)).sort();
const ROLES = new Set<string>(STAFF_ROLE_KEYS);

/**
 * Permission resolution per request, no caching (A1 item 13).
 *
 * Hardening (H-08, R-01): effective permissions = union over the staff
 * member's ACTIVE role assignments of the newest APPROVED and EFFECTIVE
 * definition of each role — status APPROVED, linked to an approval record
 * (the DB policy trigger guarantees the record is for the same role) and
 * `effectiveAt <= now`. There is NO fallback: an UNAPPROVED_BASELINE
 * definition confers nothing, and a role without an approved, effective
 * definition contributes nothing (deny by default). Unknown and
 * non-grantable keys are stripped defensively even though the DB rejects
 * them. A staff member who is not ACTIVE resolves to nothing.
 */
@Injectable()
export class PermissionResolver {
  constructor(
    private readonly prisma: PrismaService,
    @Optional() @Inject(ADMIN_CLOCK) private readonly clock: AdminClock = systemClock,
    @Optional() @Inject(AdminConfigService) private readonly config?: AdminConfigService,
  ) {}

  async resolve(staffId: string, tx: Tx = this.prisma): Promise<ResolvedPermissions> {
    const staff = await tx.staffAccount.findUnique({ where: { id: staffId }, select: { status: true } });
    if (!staff || staff.status !== 'ACTIVE') return { roles: [], permissions: [] };

    const assignments = await tx.staffRoleAssignment.findMany({
      where: { staffAccountId: staffId, status: 'ACTIVE' },
      select: { roleKey: true },
    });
    const roles = [...new Set(assignments.map((a) => a.roleKey).filter((r) => ROLES.has(r)))].sort();
    if (roles.length === 0) return { roles: [], permissions: [] };

    // Permanent built-in authority: when the explicit deployment/compliance release gate is on, an ACTIVE account with
    // an ACTIVE SUPER_ADMIN assignment receives every grantable catalogued permission (never the global, non-grantable
    // approvals.approve / approvals.reject keys). This is not a role-definition grant,
    // does not expire, and never flows to non-Super-Admin roles. The feature gate is OFF by default; existing A1–A9
    // module/policy/external-integration gates remain authoritative.
    if (this.config?.superAdminFullAuthorityEnabled && roles.includes('SUPER_ADMIN')) {
      return { roles, permissions: [...SUPER_ADMIN_FULL_AUTHORITY_PERMISSIONS] };
    }

    const now = this.clock.now();
    const definitions = await tx.staffRoleDefinition.findMany({
      where: { roleKey: { in: roles }, status: 'APPROVED', approvalId: { not: null }, effectiveAt: { lte: now } },
      orderBy: [{ roleKey: 'asc' }, { version: 'desc' }],
    });
    const permissions = new Set<string>();
    for (const role of roles) {
      // Re-checked here as well as in the query (defence in depth).
      const pick = definitions.find(
        (d) => d.roleKey === role && d.status === 'APPROVED' && d.approvalId !== null && d.effectiveAt !== null && d.effectiveAt <= now,
      );
      if (!pick) continue;
      for (const p of pick.permissions) if (KNOWN.has(p) && !NON_GRANTABLE.has(p)) permissions.add(p);
    }
    return { roles, permissions: [...permissions].sort() };
  }

  static isGrantable(key: string): boolean {
    return KNOWN.has(key) && !NON_GRANTABLE.has(key);
  }
}
