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

export async function getSession(activity: "navigation" | "passive" = "navigation"): Promise<A1StaffSession | null> {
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

    const result = await callAdmin({
      operation: "session",
      credentialValue: cookieValue,
      activity:
        requestHeaders.has("next-router-prefetch") ||
        requestHeaders.has("next-router-segment-prefetch") ||
        /prefetch|prerender/i.test(
          (requestHeaders.get("purpose") ?? "") + " " +
          (requestHeaders.get("sec-purpose") ?? "")
        )
          ? "passive"
          : activity,
      clientIpHeader:
        requestHeaders.get("x-real-ip") ??
        requestHeaders.get("x-forwarded-for"),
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