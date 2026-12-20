import { APPROVAL_ACTIONS } from '../governance/governance.constants';

/** The A2 governance actions the read-only report evaluates (maker / checker permission as enforced by the A2 engine). */
export const A2_ROLE_ACTIONS_FOR_REPORT = (['ROLE_DEFINITION_CHANGE', 'STAFF_INVITE', 'STAFF_ROLE_GRANT'] as const).map((action) => ({
  action,
  maker: APPROVAL_ACTIONS[action].maker,
  checker: APPROVAL_ACTIONS[action].checker,
}));
