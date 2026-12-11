/**
 * THE A3 ROUTE MAP — the 13-operation allow-list, as data, with no framework.
 *
 * Split out of the pipeline for the same reason `a2-routes.ts` is: the contract
 * test must be able to prove every operation is reachable through the closed map
 * WITHOUT importing `next/server` and the app's path aliases. There is still
 * exactly ONE route map, and `a3-bff.ts` consults nothing else.
 *
 * A CLOSED MAP. There is no prefix rule, no `startsWith("/accounts")` shortcut and
 * no "forward unknown paths to the backend" fallback — those are the three shapes
 * of an accidental open proxy.
 *
 * THE PARAMETER-SHAPE RULE, AND WHY IT IS IN THE MATCHER
 * -----------------------------------------------------
 * A parameterised segment must look like a UUID *before* the pattern is considered
 * to have matched. Without that rule, `GET /portfolios/by-solution` would match
 * `portfolios/{portfolioId}` with `portfolioId = "by-solution"` and fail later as a
 * 400 invalid-parameter — turning "this route does not exist" into "you sent
 * something malformed", which is a lie about whose fault it is.
 *
 * With the rule, `by-solution` matched nothing in A3, matches nothing in the legacy
 * business allow-list any more (that provisional route was removed with this
 * phase), and is answered with the same 404 as any other unknown path.
 */

import type { A3OperationId, A3PathParam } from "./operations-a3";

/** Browser-facing static paths → table row. */
export const A3_ACTIONS: Record<string, A3OperationId> = {
  investors: "investors",
  "account-quarantine": "quarantine",
  portfolios: "portfolios",
};

/**
 * Parameterised paths, matched segment by segment with named placeholders, so the
 * matcher can hand back typed values instead of a RegExp match array.
 */
const A3_PATTERNS: ReadonlyArray<{ segments: readonly string[]; operation: A3OperationId; param: A3PathParam }> = [
  { segments: ["investors", ":investorId"], operation: "investor", param: "investorId" },
  { segments: ["investors", ":investorId", "deactivation-requests"], operation: "investorDeactivate", param: "investorId" },
  { segments: ["accounts", ":accountId"], operation: "account", param: "accountId" },
  { segments: ["accounts", ":accountId", "activation-requests"], operation: "accountActivate", param: "accountId" },
  { segments: ["accounts", ":accountId", "change-requests"], operation: "accountChange", param: "accountId" },
  { segments: ["accounts", ":accountId", "bank-details"], operation: "bankDetails", param: "accountId" },
  { segments: ["accounts", ":accountId", "bank-details", "change-requests"], operation: "bankDetailsChange", param: "accountId" },
  { segments: ["bank-details", ":bankDetailsId", "verification"], operation: "bankDetailsVerify", param: "bankDetailsId" },
  { segments: ["account-quarantine", ":quarantineId", "resolution-requests"], operation: "quarantineResolve", param: "quarantineId" },
  { segments: ["portfolios", ":portfolioId"], operation: "portfolio", param: "portfolioId" },
];

/** The static half of the same allow-list, so the tests can enumerate all 13. */
export const A3_STATIC_SEGMENTS: readonly (readonly string[])[] = [
  ["investors"],
  ["account-quarantine"],
  ["portfolios"],
];

/**
 * The identifier shape every A3 path parameter must have.
 *
 * Deliberately the loose `[0-9a-f-]{36}` shape the backend's own validation and
 * the existing gateway routes use, rather than a strict RFC-4122 version check:
 * `a3OperationPath` applies the strict check, and a matcher that disagreed with it
 * would produce a 404 for a path the signer would have accepted (or the reverse).
 */
const PARAM_RE = /^[0-9a-f-]{36}$/i;

export type A3RouteMatch =
  | { ok: true; operation: A3OperationId; path: Partial<Record<A3PathParam, string>> }
  | { ok: false; reason: "unknown" | "malformed" };

/**
 * Matches a browser path to a table row.
 *
 * Segment characters are restricted before matching: letters, digits, `-` and `_`
 * only. That single rule removes path traversal, percent-encoding tricks and query
 * injection from the problem, because none of them can be expressed in a matched
 * segment.
 */
export function matchA3Route(segments: readonly string[]): A3RouteMatch {
  if (!segments.length) return { ok: false, reason: "unknown" };
  if (segments.some((s) => !/^[A-Za-z0-9_-]{1,80}$/.test(s))) return { ok: false, reason: "malformed" };

  const joined = segments.join("/");
  const staticId = A3_ACTIONS[joined];
  if (staticId) return { ok: true, operation: staticId, path: {} };

  for (const pattern of A3_PATTERNS) {
    if (pattern.segments.length !== segments.length) continue;
    const values: Partial<Record<A3PathParam, string>> = {};
    let matched = true;
    for (let i = 0; i < pattern.segments.length; i += 1) {
      const expected = pattern.segments[i];
      if (expected.startsWith(":")) {
        // A placeholder only matches a value of the right SHAPE — see the module
        // comment: this is what keeps `/portfolios/by-solution` a 404.
        if (!PARAM_RE.test(segments[i])) {
          matched = false;
          break;
        }
        values[pattern.param] = segments[i];
      } else if (expected !== segments[i]) {
        matched = false;
        break;
      }
    }
    if (matched) return { ok: true, operation: pattern.operation, path: values };
  }

  return { ok: false, reason: "unknown" };
}

/** Exported for the contract test: proves every table row is reachable by name. */
export function a3ReachableOperationIds(): A3OperationId[] {
  const ids = new Set<A3OperationId>(Object.values(A3_ACTIONS));
  for (const pattern of A3_PATTERNS) ids.add(pattern.operation);
  return [...ids];
}

/** Exported for the contract test: the static entries, for a 404 check on unknowns. */
export function a3StaticPaths(): string[] {
  return A3_STATIC_SEGMENTS.map((s) => "/" + s.join("/"));
}
