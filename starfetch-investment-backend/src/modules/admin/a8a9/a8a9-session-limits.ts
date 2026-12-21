/**
 * Phase A9 — the session-limits port read by StaffSessionService (dependency-free on purpose: no import cycle with the
 * auth module). Bound to A8A9SettingsStore in AdminModule; absent → the code floors.
 */
export const A8A9_SESSION_LIMITS = Symbol('A8A9_SESSION_LIMITS');

/** Session limits in seconds: min(code floor, approved security setting). Never longer than the floor. */
export interface SessionLimits {
  idleSeconds: number;
  absoluteSeconds: number;
}

export interface SessionLimitsProvider {
  limits(): Promise<SessionLimits>;
}

/** Approved security settings reach live sessions within this cache window (next sign-in or idle slide). */
export const SESSION_LIMITS_CACHE_MS = 30_000;
