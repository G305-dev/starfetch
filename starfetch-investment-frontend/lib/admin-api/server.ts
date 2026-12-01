import { cookies, headers } from "next/headers";
import type { Permission } from "./contracts";
import { validateA1Session, type A1StaffSession } from "./session-a1";
import { ADMIN_COOKIES } from "./cookie-names";
import {
  callAdmin,
  readBackendBase,
  readReleaseGates,
  readSigningMaterial,
} from "./upstream";
import { adminBffHostDenial } from "@/lib/admin/host-policy";
import { effectiveActivity, navigationSignal } from "./activity";

export function liveConfig(): { base: string; cookie: string } | null {
  if (!readReleaseGates().ok) return null;
  if (!readSigningMaterial().ok) return null;

  const backend = readBackendBase();
  if (!backend.ok) return null;

  if (process.env.ADMIN_STAFF_SESSION_COOKIE !== ADMIN_COOKIES.session) {
    return null;
  }

  return {
    base: backend.base,
    cookie: ADMIN_COOKIES.session,
  };
}

/**
 * Operational APIs remain unavailable during Phase A1.
 * Never send unsigned requests to the admin backend.
 */
export async function upstream(
  _path: string,
  _options: {
    method?: "GET" | "POST" | "PATCH";
    body?: string;
    cookie?: string;
    requestId?: string;
    csrf?: string;
    idempotency?: string;
    match?: string;
    query?: string;
  } = {},
): Promise<Response> {
  throw new Error("ADMIN_OPERATION_NOT_APPROVED_FOR_A1");
}

/**
 * THE SESSION READ.
 *
 * `activity` is what the CALL SITE believes this render is. The default is
 * `"passive"` — an unclassified read never extends the idle window. That direction is
 * the whole point: this function is called from `ProtectedPage`, from five section
 * pages and from the security page, i.e. from server renders, and a server render is
 * *usually* a page load but is also what a client-side route transition, an RSC
 * refresh and any future polling code path produces. Defaulting those to `navigation`
 * made "the tab is still open" indistinguishable from "a staff member is working".
 *
 * A call site that wants the idle window to slide must say so (`"navigation"`) AND
 * the request itself must look like a document navigation (`navigationSignal` in
 * `lib/admin-api/activity.ts`). Either alone is not enough, and neither is under the
 * caller's control from the browser: there is no header that upgrades a poll.
 *
 * Two clients are deliberately kept apart, because they share nothing:
 *   - the cookie is read from THIS user's request (`cookies()`), never from a cache;
 *   - `callAdmin` sends `cache: "no-store"`, and every admin route is
 *     `force-dynamic`, so no response is reused across users or requests.
 */
export async function getSession(
  activity: "navigation" | "passive" = "passive",
): Promise<A1StaffSession | null> {
  const cfg = liveConfig();
  if (!cfg) return null;

  try {
    const requestHeaders = await headers();

    if (
      adminBffHostDenial(
        requestHeaders.get("host"),
        "/api/admin-auth/session",
      ) !== null
    ) return null;

    const cookieValue = (await cookies()).get(cfg.cookie)?.value;
    if (!cookieValue) return null;

    // Observation, then reconciliation. A prefetch, an RSC refresh or a poll is
    // passive no matter what the call site declared.
    const observed = navigationSignal(requestHeaders);
    const signedActivity = effectiveActivity(activity, observed.activity);

    const result = await callAdmin({
      operation: "session",
      credentialValue: cookieValue,
      activity: signedActivity,
      // Same trust policy as the BFF pipeline — one implementation, so a hardening
      // change cannot land in one path and be forgotten in the other.
      requestHeaders,
    });

    if (!result.ok) return null;

    const verdict = validateA1Session(result.json);
    return verdict.ok ? verdict.session : null;
  } catch {
    return null;
  }
}

export function can(
  session: { permissions: readonly string[] } | null,
  permission: Permission,
): boolean {
  return !!session && session.permissions.includes(permission);
}