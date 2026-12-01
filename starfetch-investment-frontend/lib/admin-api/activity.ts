/**
 * NAVIGATION SIGNALS — deciding whether a session read may extend the idle window.
 *
 * THE DEFECT THIS FIXES
 *
 * The backend's idle rule is `navigation-only` for `GET /auth/session`: the idle
 * window slides only when the signed request says `activity === "navigation"`
 * (`admin-access.guards.ts`). So the client-side default is the security decision.
 *
 * Before this module, `getSession()` in `lib/admin-api/server.ts` defaulted to
 * `"navigation"`, and every caller took the default — `ProtectedPage`, the
 * investments/kyc/transactions/users pages and `SessionBoundSecurity` on the
 * security page. Every one of those is a render. A server render happens for a page
 * load, but it ALSO happens for a client-side route transition, for Next.js
 * revalidation, and for any future code path that calls `readSession()` without
 * thinking about it — and `readSession()` in the browser client defaulted to
 * `"passive"`, i.e. the two ends disagreed about what an unclassified read means.
 *
 * The rule now is: **passive is the default everywhere; navigation must be earned.**
 * An unclassified read cannot extend idle. Neither can a prefetch, a prerender, a
 * poll or a duplicate render — those are indistinguishable from an idle tab, and a
 * browser that is merely *open* must not keep a staff session alive.
 *
 * WHAT COUNTS AS A GENUINE NAVIGATION, AND WHY
 *
 * Only the `activity` argument passed by a page that has established that the
 * current request IS a top-level document navigation:
 *
 *   `getSession("navigation", { navigation: observed })`
 *
 * where `observed` comes from the request's own headers via `navigationSignal`
 * below. A request is treated as a navigation only when ALL of these hold:
 *
 *   1. It is NOT a prefetch/prerender: no `next-router-prefetch`,
 *      `next-router-segment-prefetch`, or `Purpose`/`Sec-Purpose` naming
 *      prefetch/prerender.
 *   2. It is a document navigation by fetch metadata: `Sec-Fetch-Mode: navigate`.
 *      POSITIVELY — an absent header is treated as passive, never assumed.
 *   3. It is NOT a client-side route transition or RSC refetch: no `RSC: 1`, no
 *      `Next-Router-State-Tree`, and the `Accept` header does not ask for
 *      `text/x-component` (that is the Next.js App Router's flight payload).
 *   4. Its destination is a document or a frame — never a fetch/XHR (`empty`).
 *   5. It is not a request the browser marked as cache-serving or speculative
 *      (`Sec-Purpose: prefetch`, `Purpose: prefetch`, `X-Purpose: preview`).
 *
 * TRUST LIMITS — stated plainly, because these headers are a heuristic and the
 * security of the idle window does not depend on them being unforgeable:
 *
 *   - `Sec-Fetch-*` and `Purpose` are set by the browser and are NOT covered by any
 *     platform guarantee. Our own client could forge `Sec-Fetch-Mode: navigate`.
 *     This is why navigation is NOT the dangerous direction to forge *upward* by an
 *     attacker who does not hold the session cookie: a request without the
 *     `__Host-sf_admin_session` cookie is refused at the credential step, and an
 *     attacker WITH the cookie has already won that argument.
 *   - What the signal actually defends against is not an attacker but our own code:
 *     an over-eager poll, a prefetch storm, an RSC refresh loop, or a second tab
 *     pinging a health endpoint every 30 seconds. Those are the realistic ways a
 *     session outlives its operator, and they are all distinguishable here.
 *   - The direction of failure is fixed: an unrecognised or ambiguous signal is
 *     `passive`. There is no header a caller can add to turn a read into a
 *     navigation; `getSession` only accepts a navigation when the CALLER declares
 *     navigation AND the observed signal corroborates it. A missing signal from a
 *     caller that declared navigation yields passive, not navigation.
 *   - There is no shared, cross-user cache involved at all: `callAdmin` sends
 *     `cache: "no-store"`, the route is `dynamic = "force-dynamic"`, and the session
 *     read is never memoised across requests. This module only decides the activity
 *     value; it cannot and does not introduce caching.
 */

export type ObservedActivity = "navigation" | "passive";

/** The minimum of a header bag this decision needs. */
export type NavigationHeaderReader = { get(name: string): string | null };

export type NavigationVerdict = {
  activity: ObservedActivity;
  /** Why — short machine-readable token, used by tests and by the audit log. */
  basis:
    | "prefetch-header"
    | "purpose-prefetch"
    | "rsc-request"
    | "router-state-header"
    | "flight-accept"
    | "fetch-mode-not-navigate"
    | "document-navigation";
};

const PREFETCH_HEADERS = [
  "next-router-prefetch",
  "next-router-segment-prefetch",
  "x-middleware-prefetch",
] as const;

function purposeSaysPrefetch(reader: NavigationHeaderReader): boolean {
  const purpose = `${reader.get("purpose") ?? ""} ${reader.get("sec-purpose") ?? ""}`.toLowerCase();
  const xPurpose = (reader.get("x-purpose") ?? "").toLowerCase();
  return /prefetch|prerender|preview|speculat/.test(purpose) || /preview|prefetch/.test(xPurpose);
}

/**
 * Classify a request. Anything not positively identified as a document navigation is
 * `passive`. This function never returns `navigation` for an ambiguous request.
 */
export function navigationSignal(reader: NavigationHeaderReader): NavigationVerdict {
  for (const name of PREFETCH_HEADERS) {
    const value = reader.get(name);
    // `next-router-prefetch: 0` is not a prefetch; any other presence is.
    if (value !== null && value !== "0") return { activity: "passive", basis: "prefetch-header" };
  }

  if (purposeSaysPrefetch(reader)) return { activity: "passive", basis: "purpose-prefetch" };

  // A React Server Component / flight request is the App Router fetching a payload
  // for a client-side transition or a refresh. It is not a document navigation and
  // it must not extend idle: a background tab with a stale router will mint these.
  const rsc = reader.get("rsc");
  if (rsc !== null && rsc !== "0") return { activity: "passive", basis: "rsc-request" };
  if (reader.get("next-router-state-tree") !== null) return { activity: "passive", basis: "router-state-header" };
  const accept = (reader.get("accept") ?? "").toLowerCase();
  if (accept.includes("text/x-component")) return { activity: "passive", basis: "flight-accept" };

  // Fetch metadata is the browser's own account of the request, and navigation now
  // requires it POSITIVELY. An absent `Sec-Fetch-*` header (curl, a bot, an embedded
  // WebView that strips it) is NOT evidence of a human at a browser, so it cannot
  // extend an idle window. Every browser that runs the admin portal today sends these
  // on a document load; if one ever does not, the cost is that its page loads stop
  // sliding the idle window — the safe direction — and the operator sees it in the
  // activity class of the signed request.
  const mode = reader.get("sec-fetch-mode");
  if (mode === null) return { activity: "passive", basis: "fetch-mode-not-navigate" };
  if (mode.toLowerCase() !== "navigate") {
    return { activity: "passive", basis: "fetch-mode-not-navigate" };
  }
  const dest = reader.get("sec-fetch-dest");
  // `empty` is a fetch/XHR/beacon — the App Router's RSC payload fetch uses
  // `mode: cors, dest: empty`. Only a document or a frame is a navigation.
  if (dest !== null && !["document", "iframe", "frame"].includes(dest.toLowerCase())) {
    return { activity: "passive", basis: "fetch-mode-not-navigate" };
  }

  return { activity: "navigation", basis: "document-navigation" };
}

/**
 * Whether a caller's declared activity survives the observed signal.
 *
 * `requested` is what the call site asked for; `observed` is what the request looks
 * like. Navigation requires BOTH. Passive requires neither — a caller can always ask
 * for a weaker activity, and a page render that turns out to be an RSC refresh is
 * downgraded even when the call site said `navigation`.
 */
export function effectiveActivity(
  requested: "navigation" | "passive" | "interactive" | undefined,
  observed: ObservedActivity,
): "navigation" | "passive" | "interactive" {
  if (requested === "interactive") return "interactive"; // state changes are their own class
  if (requested === "navigation" && observed === "navigation") return "navigation";
  return "passive";
}
