/**
 * THE A2 ROUTE MAP — the 30-operation allow-list, as data, with no framework.
 *
 * Split out of `a2-bff.ts` for one concrete reason: the contract test must be able
 * to prove that all 30 operations are reachable through the closed map WITHOUT
 * importing `next/server` and the app's path aliases. A test that has to boot a
 * framework to check an allow-list is a test that will be skipped.
 *
 * There is still exactly ONE route map. `a2-bff.ts` imports it and consults
 * nothing else, so this is a move, not a second source of truth.
 */

import type { A2OperationId, A2PathParam } from "./operations-a2";

/**
 * Browser-facing action name → table row.
 *
 * A CLOSED MAP. This is the allow-list the brief requires: 30 entries, one per
 * contract operation, and nothing else. A segment path not in this map is a 404
 * before configuration is read. There is deliberately no prefix rule, no
 * `startsWith("/staff")` shortcut and no "forward unknown paths to the backend"
 * fallback — those are the three common shapes of an accidental open proxy.
 */
export const A2_ACTIONS: Record<string, A2OperationId> = {
  "governance/capabilities": "capabilities",
  "governance/step-up": "governanceStepUp",
  staff: "staffList",
  "staff/invitations": "staffInvite",
  roles: "roles",
  permissions: "permissions",
  approvals: "approvals",
  "security/events": "securityEvents",
  "security/summary": "securitySummary",
};

/**
 * Parameterised paths, matched segment by segment.
 *
 * Written as data with named placeholders so the matcher can hand back typed
 * values instead of a RegExp match array. The UUID and role-key shapes are
 * enforced by `a2OperationPath` after matching, so a path that matches this
 * pattern with a malformed identifier still fails before signing.
 */
const A2_PATTERNS: ReadonlyArray<{ segments: readonly string[]; operation: A2OperationId; param: A2PathParam }> = [
  { segments: ["staff", ":staffId"], operation: "staffDetail", param: "staffId" },
  { segments: ["staff", ":staffId", "sessions"], operation: "staffSessions", param: "staffId" },
  { segments: ["staff", ":staffId", "history"], operation: "staffHistory", param: "staffId" },
  { segments: ["staff", ":staffId", "effective-permissions"], operation: "staffEffectivePermissions", param: "staffId" },
  { segments: ["staff", ":staffId", "invitation", "reissue"], operation: "staffInvitationReissue", param: "staffId" },
  { segments: ["staff", ":staffId", "invitation", "revoke"], operation: "staffInvitationRevoke", param: "staffId" },
  { segments: ["staff", ":staffId", "suspend"], operation: "staffSuspend", param: "staffId" },
  { segments: ["staff", ":staffId", "reinstate"], operation: "staffReinstate", param: "staffId" },
  { segments: ["staff", ":staffId", "offboard"], operation: "staffOffboard", param: "staffId" },
  { segments: ["staff", ":staffId", "sessions", "revoke"], operation: "staffSessionsRevoke", param: "staffId" },
  { segments: ["staff", ":staffId", "mfa-reset"], operation: "staffMfaReset", param: "staffId" },
  { segments: ["staff", ":staffId", "recovery-review"], operation: "staffRecoveryReview", param: "staffId" },
  { segments: ["staff", ":staffId", "recovery-authorization"], operation: "staffRecoveryAuthorize", param: "staffId" },
  { segments: ["staff", ":staffId", "roles", "grant"], operation: "staffRoleGrant", param: "staffId" },
  { segments: ["staff", ":staffId", "roles", "revoke"], operation: "staffRoleRevoke", param: "staffId" },
  { segments: ["roles", ":roleKey"], operation: "role", param: "roleKey" },
  { segments: ["roles", ":roleKey", "definition-changes"], operation: "roleDefinitionChange", param: "roleKey" },
  { segments: ["approvals", ":approvalId"], operation: "approval", param: "approvalId" },
  { segments: ["approvals", ":approvalId", "approve"], operation: "approvalApprove", param: "approvalId" },
  { segments: ["approvals", ":approvalId", "reject"], operation: "approvalReject", param: "approvalId" },
  { segments: ["approvals", ":approvalId", "cancel"], operation: "approvalCancel", param: "approvalId" },
];

/** The static-path half of the same allow-list, so the tests can enumerate all 30. */
export const A2_STATIC_SEGMENTS: readonly (readonly string[])[] = [
  ["governance", "capabilities"],
  ["governance", "step-up"],
  ["staff"],
  ["staff", "invitations"],
  ["roles"],
  ["permissions"],
  ["approvals"],
  ["security", "events"],
  ["security", "summary"],
];

export type RouteMatch =
  | { ok: true; operation: A2OperationId; path: Partial<Record<A2PathParam, string>> }
  | { ok: false; reason: "unknown" | "malformed" };

/**
 * Matches a browser path to a table row.
 *
 * Segment characters are restricted before matching: letters, digits, `-` and
 * `_` only. That single rule removes path traversal, percent-encoding tricks and
 * query injection from the problem, because none of them can be expressed in a
 * matched segment.
 */
export function matchA2Route(segments: readonly string[]): RouteMatch {
  if (!segments.length) return { ok: false, reason: "unknown" };
  if (segments.some((s) => !/^[A-Za-z0-9_-]{1,80}$/.test(s))) return { ok: false, reason: "malformed" };

  const joined = segments.join("/");
  const staticId = A2_ACTIONS[joined];
  if (staticId) {
    // A static path must not carry a trailing segment that happens to match a
    // pattern; the pattern list is consulted only when no static entry matched.
    return { ok: true, operation: staticId, path: {} };
  }

  for (const pattern of A2_PATTERNS) {
    if (pattern.segments.length !== segments.length) continue;
    const values: Partial<Record<A2PathParam, string>> = {};
    let matched = true;
    for (let i = 0; i < pattern.segments.length; i += 1) {
      const expected = pattern.segments[i];
      if (expected.startsWith(":")) values[pattern.param] = segments[i];
      else if (expected !== segments[i]) { matched = false; break; }
    }
    if (matched) return { ok: true, operation: pattern.operation, path: values };
  }

  return { ok: false, reason: "unknown" };
}

/** Exported for the contract test: proves every table row is reachable by name. */
export function a2ReachableOperationIds(): A2OperationId[] {
  const ids = new Set<A2OperationId>(Object.values(A2_ACTIONS));
  for (const pattern of A2_PATTERNS) ids.add(pattern.operation);
  return [...ids];
}

/** Exported for the contract test: the static entries, for a 404 check on unknowns. */
export function a2StaticPaths(): string[] {
  return A2_STATIC_SEGMENTS.map((s) => "/" + s.join("/"));
}

