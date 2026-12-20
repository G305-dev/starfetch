import { A2_ROLE_ACTIONS_FOR_REPORT } from './ops-report-actions';
import { A4A5_APPROVAL_ACTIONS, A4A5_POLICY_REGISTER, A4A5_THREE_PERSON_ACTIONS, MONEY_FLOW_VERIFY_PERMISSION } from '../a4a5/a4a5.constants';
import {
  A4A5_PROPOSED_PERMISSION_KEYS,
  ALL_PERMISSION_KEYS,
  NON_GRANTABLE_PERMISSION_KEYS,
  ROLE_BASELINE_V1,
  STAFF_ROLE_KEYS,
  SUPER_ADMIN_FORBIDDEN_PERMISSIONS,
} from '../rbac/permission-catalogue';
import { INCOMPATIBLE_ROLE_PAIRS } from '../governance/governance.constants';

/**
 * A4/A5 operational closeout — the static catalogue the read-only governance verification script
 * (scripts/ops/Verify-StarfetchGovernanceReadOnly.ps1) embeds, derived from the code so it cannot drift silently.
 * Code-baseline facts only (never production state): role keys, the v1 SUPER_ADMIN baseline, the Super Admin forbidden
 * list, grantable keys, the A2 governance maker/checker permissions and the A4/A5 money-flow action matrix.
 */
/** Direct (non approval-request) earlier actors referenced by `independentOf`. */
const DIRECT_ACTOR_PERMISSION: Readonly<Record<string, string>> = { STATEMENT_IMPORT: 'finance.statement-import' };

export function opsCatalogue() {
  const policies = A4A5_POLICY_REGISTER as Record<string, { status: string }>;
  const actions = A4A5_APPROVAL_ACTIONS as Record<string, { maker: string; checker: string; independentOf: readonly string[]; policies: readonly string[] }>;
  return {
    schema: 'starfetch-ops-catalogue/1',
    roleKeys: [...STAFF_ROLE_KEYS],
    superAdminBaselineV1: [...ROLE_BASELINE_V1.SUPER_ADMIN].sort(),
    superAdminForbidden: [...SUPER_ADMIN_FORBIDDEN_PERMISSIONS].sort(),
    nonGrantable: [...NON_GRANTABLE_PERMISSION_KEYS].sort(),
    grantable: ALL_PERMISSION_KEYS.filter((p) => !(NON_GRANTABLE_PERMISSION_KEYS as readonly string[]).includes(p)).sort(),
    proposedPolicyBlocked: [...A4A5_PROPOSED_PERMISSION_KEYS].sort(),
    incompatibleRolePairs: INCOMPATIBLE_ROLE_PAIRS.map(([a, b]) => [a, b]),
    governance: A2_ROLE_ACTIONS_FOR_REPORT,
    moneyFlowVerifyPermission: MONEY_FLOW_VERIFY_PERMISSION,
    threePersonActions: [...A4A5_THREE_PERSON_ACTIONS],
    moneyActions: Object.keys(actions)
      .sort()
      .map((name) => ({
        action: name,
        maker: actions[name].maker,
        checker: actions[name].checker,
        independentOf: [...actions[name].independentOf],
        // Earlier actors the checker must differ from, as permission slots: an approval action contributes its maker and
        // checker (who differ from each other); STATEMENT_IMPORT is the direct import by `finance.statement-import`.
        independentActorSlots: actions[name].independentOf.map((y) =>
          actions[y] ? { source: y, permissions: [actions[y].maker, actions[y].checker] } : { source: y, permissions: [DIRECT_ACTOR_PERMISSION[y]] },
        ),
        policiesNotApproved: actions[name].policies.filter((p) => policies[p]?.status !== 'APPROVED'),
      })),
  };
}
