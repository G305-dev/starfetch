/**
 * TRUSTED CLIENT-IP POLICY — the one place that decides what "the client's IP" means.
 *
 * WHY THIS FILE EXISTS
 *
 * Every signed BFF/backend request carries `x-sf-admin-client-ip`, and the backend
 * validates it (`isIP(...) !== 0`, length <= 45) and binds MFA challenges to it.
 * Before this module there were TWO independent readers of the raw headers —
 * `lib/admin-api/bff.ts` (the browser-facing auth/BFF pipeline) and
 * `lib/admin-api/server.ts` (server-side session verification in RSC/GSSP code) —
 * each doing `x-real-ip ?? x-forwarded-for` and taking the first comma-separated
 * entry. That is not a policy, it is a coincidence that happens to be safe on one
 * hosting platform. Two readers can drift, and a single-header convention is not a
 * trust boundary:
 *
 *   - On a host that does NOT overwrite `x-forwarded-for`, an unauthenticated
 *     caller sends `X-Forwarded-For: <anything>` and chooses the IP that gets
 *     signed and that their MFA challenge is bound to.
 *   - Behind a CDN in front of the platform, the leftmost entry is the *CDN's*
 *     client (or an attacker-supplied value the CDN appended to), not ours.
 *   - A missing header must never silently become loopback, and must never become
 *     "whatever `request.ip` says" without establishing who wrote it.
 *
 * So the decision is made once, here, from an EXPLICIT, PER-DEPLOYMENT TRUST
 * BOUNDARY that must be configured before the deployment can serve admin traffic:
 *
 *   ADMIN_CLIENT_IP_TRUST = vercel | forwarded-single | trusted-proxy | none
 *
 * Every mode either identifies a header the platform is documented to control, or
 * refuses to guess. The default — and the only behaviour when the variable is
 * unset, empty or unrecognised — is `none`: NO header is trusted, no client IP can
 * be established, and every signed upstream request fails closed with
 * `client-ip-unavailable` BEFORE the request is signed. A deployment that forgets
 * to configure this breaks loudly at the first admin request instead of quietly
 * trusting an attacker-controlled header.
 *
 * WHAT IS *NOT* A TRUST SIGNAL
 *
 * `NODE_ENV === "production"` does not mean "deployed". A self-hosted
 * `next start` on any VPS runs with `NODE_ENV=production` and no proxy in front of
 * it, which is exactly the deployment where `x-forwarded-for` is client-supplied.
 * Presence of `VERCEL`/`VERCEL_ENV` does not mean "not local" either — `vercel dev`
 * sets them. Neither is used to *grant* trust; `VERCEL` is only used to answer the
 * separate question "does this process run inside the platform runtime", and even
 * then only as one of several conditions (see `trustedProxyVerdict`).
 *
 * PLATFORM DOCUMENTATION (verify these before changing the policy)
 *
 *   - https://vercel.com/docs/headers/request-headers
 *       `x-forwarded-for`: "The public IP address of the client that made the
 *       request. If you are trying to use Vercel behind a proxy, we currently
 *       overwrite the X-Forwarded-For header and do not forward external IPs. This
 *       restriction is in place to prevent IP spoofing."
 *       `x-vercel-forwarded-for`: "identical to the x-forwarded-for header.
 *       However, x-forwarded-for could be overwritten if you're using a proxy on
 *       top of Vercel."
 *       `x-real-ip`: "identical to the x-forwarded-for header."
 *       Custom `X-Forwarded-For` IP (trusted proxy) is an Enterprise feature.
 *   - https://vercel.com/docs/routing/rewrites
 *       Vercel forwards `x-real-ip`, `x-forwarded-for`, `x-forwarded-host` and
 *       `x-forwarded-proto` to an external origin, and recommends that an origin
 *       behind its own load balancer trust those headers only for requests that
 *       come from Vercel (e.g. a shared secret header + timing-safe comparison).
 *   - https://vercel.com/docs/functions/functions-api-reference/vercel-functions-package
 *       `ipAddress(request)` from `@vercel/functions` is the supported accessor for
 *       the same platform-set value.
 *
 * Read precisely, those pages support this much and no more:
 *
 *   1. On Vercel, `x-forwarded-for` is overwritten by the platform, so an external
 *      client cannot choose its value BY SENDING THAT HEADER.
 *   2. `x-vercel-forwarded-for` is the same value but is the header to prefer,
 *      because a proxy placed on top of Vercel can rewrite the generic name.
 *   3. If you put your OWN proxy/CDN in front (Cloudflare, CloudFront, nginx, an
 *      on-prem gateway), the value that reaches the function is whatever THAT hop
 *      wrote. Vercel does not tell you which of the two topologies you are in, and
 *      nothing in a request distinguishes them except the trusted-proxy
 *      configuration. That is why `vercel` mode rejects a multi-hop
 *      `x-forwarded-for`: on the documented overwrite path there is exactly one
 *      entry, so a comma means somebody in front of Vercel rewrote or appended,
 *      and the value is no longer the platform's.
 *
 * HARD LIMITATION, stated so nobody relies on the opposite
 *
 * If this deployment sits behind an external proxy/CDN that IS configured to append
 * to `x-forwarded-for`, no header-based policy can recover the true client IP
 * unless that proxy is also configured to write a dedicated header (or to strip and
 * rewrite `x-forwarded-for`) and you use `trusted-proxy` mode with the proxy's own
 * observable signal. The platform does not provide that signal today. Until it
 * does, this module fails closed rather than accepting a chain it cannot verify.
 *
 * INVARIANTS THAT MUST NOT BE WEAKENED
 *
 *   - `resolveClientIp` returns EITHER a validated single IP OR null. Never a
 *     partially-parsed value, never a list, never loopback as a fallback.
 *   - A conflicting multi-header request (two platform headers that disagree) is a
 *     refusal, not a preference. Choosing one would mean an attacker who can set
 *     the header he controls wins whenever the platform's is absent.
 *   - Refusal happens in `buildAdminRequest` BEFORE `signRequest`, so no signature,
 *     nonce or timestamp is ever minted for a request with an unestablished origin.
 *   - Nothing here reads `NODE_ENV` to grant trust, and nothing anywhere in the
 *     admin surface trusts a header merely because it exists.
 */
import { isIP } from "node:net";

/** The only lifecycle activity kinds the backend understands. */
export type ClientIpTrustMode = "vercel" | "forwarded-single" | "trusted-proxy" | "none";

export type ClientIpVerdict =
  | { ok: true; ip: string; source: ClientIpSource; mode: ClientIpTrustMode }
  | { ok: false; reason: ClientIpRefusalReason; mode: ClientIpTrustMode; detail?: string };

export type ClientIpSource =
  | "x-vercel-forwarded-for"
  | "x-forwarded-for"
  | "x-real-ip"
  | "trusted-proxy-header";

export type ClientIpRefusalReason =
  /** No trust mode configured, or the configured value is not recognised. */
  | "trust-boundary-unconfigured"
  /** The header the mode relies on was absent. */
  | "client-ip-header-missing"
  /** The header was present but not a single well-formed IP address. */
  | "client-ip-header-malformed"
  /** Two headers that both claim to be platform-written carry different values. */
  | "client-ip-header-conflict"
  /** A chain longer than the configured topology allows. */
  | "client-ip-header-chain"
  /** `trusted-proxy` mode is not usable in this process (missing/absent configuration). */
  | "trusted-proxy-unavailable";

/** Environment names, in one place so tests and docs cannot drift apart. */
export const CLIENT_IP_ENV = {
  mode: "ADMIN_CLIENT_IP_TRUST",
  /** Header the trusted external proxy sets, only meaningful in `trusted-proxy` mode. */
  proxyHeader: "ADMIN_CLIENT_IP_PROXY_HEADER",
  /** Value that header must carry. Compared timing-safely. Never logged. */
  proxySecret: "ADMIN_CLIENT_IP_PROXY_SECRET",
} as const;

/** Header names, lower-case (WHATWG headers are case-insensitive). */
const H = {
  vercelForwardedFor: "x-vercel-forwarded-for",
  forwardedFor: "x-forwarded-for",
  realIp: "x-real-ip",
} as const;

/**
 * The minimum shape of a header bag. `Headers`, `NextRequest.headers` and a plain
 * record all satisfy it, so the same policy serves the route handlers, the BFF
 * pipeline and the RSC session path without a second copy.
 */
export type HeaderReader = { get(name: string): string | null };

export function headerReader(init: Headers | Record<string, string | undefined>): HeaderReader {
  if (typeof (init as Headers).get === "function") return init as Headers;
  const lower: Record<string, string> = {};
  for (const [k, v] of Object.entries(init)) if (typeof v === "string") lower[k.toLowerCase()] = v;
  return { get: (name) => lower[name.toLowerCase()] ?? null };
}

/**
 * Reads the trust mode. Unset/unknown is NOT an error that gets defaulted to
 * something convenient — it is `none`, which refuses every request. The distinction
 * between "unconfigured" and "configured to none" is reported so an operator can
 * tell a typo from a deliberate off switch.
 */
export function readClientIpTrustMode(env: NodeJS.ProcessEnv = process.env): {
  mode: ClientIpTrustMode;
  configured: boolean;
  raw: string | null;
} {
  const raw = env[CLIENT_IP_ENV.mode];
  const value = (raw ?? "").trim().toLowerCase();
  if (value === "vercel" || value === "forwarded-single" || value === "trusted-proxy" || value === "none") {
    return { mode: value, configured: true, raw: raw ?? null };
  }
  return { mode: "none", configured: false, raw: raw ?? null };
}

/**
 * Validates ONE candidate as a bare IP address (no port, no brackets, no hostname,
 * no zone index) using the SAME predicate the backend uses (`node:net.isIP`), so a
 * value accepted here cannot be rejected as `client-ip` by the guard, and a value
 * the guard would accept cannot sneak through here in a shape the backend's
 * `length > 45` check rejects.
 */
export function parseBareIp(candidate: string | null | undefined): string | null {
  if (typeof candidate !== "string") return null;
  const value = candidate.trim();
  if (value.length === 0 || value.length > 45) return null;
  // `node:net.isIP` accepts a zone index (`fe80::1%eth0`). A zone index identifies an
  // interface on the SENDING host and is meaningless to the backend, which stores the
  // value as an opaque identity — so it is refused rather than signed. Whitespace
  // inside the value is refused for the same reason: it cannot survive canonicalisation.
  if (value.includes("%") || /\s/.test(value)) return null;
  // `isIP` accepts neither `1.2.3.4:80` nor `[::1]` nor `fe80::1%eth0` as a bare
  // address, which is exactly the strictness wanted: those are not addresses, they
  // are address-like strings, and the backend would refuse them.
  if (isIP(value) === 0) return null;
  return value;
}

/**
 * Splits a forwarded chain. Empty entries are preserved as empty strings so
 * `"1.2.3.4,,"` is a malformed chain rather than a clean single hop.
 */
export function splitChain(raw: string): string[] {
  return raw.split(",").map((part) => part.trim());
}

/** Constant-time-ish comparison for the optional proxy secret. Never short-circuits. */
function sameSecret(given: string, expected: string): boolean {
  if (given.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < given.length; i += 1) diff |= given.charCodeAt(i) ^ expected.charCodeAt(i);
  return diff === 0;
}

/** Does this process appear to be a Vercel Function runtime? Grants no trust by itself. */
function inPlatformRuntime(env: NodeJS.ProcessEnv): boolean {
  // `VERCEL=1` is set in build and in the function runtime. It is NOT evidence that
  // a request arrived through the platform edge (a `next start` in a Vercel build
  // container has it too), which is why it is one condition of a conjunctive check
  // rather than a trust signal on its own.
  return env.VERCEL === "1" || env.VERCEL === "true";
}

/**
 * THE POLICY.
 *
 * `headers` is the whole request header bag; the mode decides which of it is
 * authoritative. Callers pass the raw value they used to pass (`clientIpHeader`)
 * only through `resolveClientIpFromRaw`, which is the single-header convenience
 * wrapper kept for the tests that assert legacy behaviour.
 */
export function resolveClientIpFromHeaders(
  headers: HeaderReader,
  env: NodeJS.ProcessEnv = process.env,
): ClientIpVerdict {
  const trust = readClientIpTrustMode(env);

  if (trust.mode === "none") {
    return {
      ok: false,
      mode: trust.mode,
      reason: trust.configured ? "client-ip-header-missing" : "trust-boundary-unconfigured",
      detail: trust.configured
        ? `${CLIENT_IP_ENV.mode}=none: no header is trusted, so no client IP can be established`
        : `${CLIENT_IP_ENV.mode} is unset or unrecognised: refusing to trust any client-supplied header`,
    };
  }

  if (trust.mode === "vercel") {
    // Not merely "prefer the Vercel header": the runtime check matters because this
    // code also runs under `next start` on a VPS and under `npm run dev`. In those
    // processes both header names are client-supplied, so `vercel` mode refuses.
    if (!inPlatformRuntime(env)) {
      return {
        ok: false,
        mode: trust.mode,
        reason: "trusted-proxy-unavailable",
        detail: "vercel trust mode requires the Vercel runtime; this process is not running in one",
      };
    }
    const platform = headers.get(H.vercelForwardedFor);
    const generic = headers.get(H.forwardedFor);
    const real = headers.get(H.realIp);

    // A conflict between the two platform-written names means something upstream of
    // the function rewrote one of them. Refuse rather than pick.
    if (platform !== null && generic !== null && platform.trim() !== generic.trim()) {
      return { ok: false, mode: trust.mode, reason: "client-ip-header-conflict" };
    }
    if (platform !== null && real !== null && platform.trim() !== real.trim()) {
      return { ok: false, mode: trust.mode, reason: "client-ip-header-conflict" };
    }

    const raw = platform ?? generic ?? real;
    if (raw === null) return { ok: false, mode: trust.mode, reason: "client-ip-header-missing" };

    const chain = splitChain(raw);
    // On the documented overwrite path the platform writes exactly one entry. A
    // comma means a proxy on top of Vercel appended or rewrote, and the leftmost
    // value is then that proxy's claim, not the platform's.
    if (chain.length !== 1 || chain[0] === "") {
      return { ok: false, mode: trust.mode, reason: "client-ip-header-chain" };
    }
    const ip = parseBareIp(chain[0]);
    if (!ip) return { ok: false, mode: trust.mode, reason: "client-ip-header-malformed" };

    const source: ClientIpSource = platform !== null ? "x-vercel-forwarded-for" : generic !== null ? "x-forwarded-for" : "x-real-ip";
    return { ok: true, ip, source, mode: trust.mode };
  }

  if (trust.mode === "forwarded-single") {
    // Deliberate, explicitly-enabled mode for a host whose own reverse proxy
    // OVERWRITES `x-forwarded-for` with exactly one value. It is opt-in precisely
    // because the code cannot verify that property; the operator asserts it, and a
    // chain of two or more entries is then a refusal (evidence the overwrite is not
    // happening, e.g. the proxy switched to append mode).
    const raw = headers.get(H.forwardedFor);
    if (raw === null) return { ok: false, mode: trust.mode, reason: "client-ip-header-missing" };
    const chain = splitChain(raw);
    if (chain.length !== 1 || chain[0] === "") {
      return { ok: false, mode: trust.mode, reason: "client-ip-header-chain" };
    }
    const ip = parseBareIp(chain[0]);
    if (!ip) return { ok: false, mode: trust.mode, reason: "client-ip-header-malformed" };
    return { ok: true, ip, source: "x-forwarded-for", mode: trust.mode };
  }

  // ── trusted-proxy ────────────────────────────────────────────────────────────
  // The ONLY mode that reads a header name the operator chose. Both the header name
  // and a shared secret are required: the header name alone proves nothing, because
  // an external client can send any header name it likes straight to the origin if
  // it can reach it. The secret is what establishes "this request came through the
  // proxy", and the proxy must be configured to strip inbound copies first.
  const headerName = (env[CLIENT_IP_ENV.proxyHeader] ?? "").trim().toLowerCase();
  const expectedSecret = env[CLIENT_IP_ENV.proxySecret] ?? "";
  if (!headerName || !expectedSecret) {
    return {
      ok: false,
      mode: trust.mode,
      reason: "trusted-proxy-unavailable",
      detail: `${CLIENT_IP_ENV.proxyHeader} and ${CLIENT_IP_ENV.proxySecret} are both required for trusted-proxy mode`,
    };
  }
  if (!/^x-[a-z0-9-]{1,60}$/.test(headerName)) {
    return {
      ok: false,
      mode: trust.mode,
      reason: "trusted-proxy-unavailable",
      detail: `${CLIENT_IP_ENV.proxyHeader} must be an x-* header name`,
    };
  }

  const presented = headers.get("x-sf-origin-verify");
  if (presented === null || !sameSecret(presented, expectedSecret)) {
    // No detail beyond the reason: an attacker probing this must not learn whether
    // the header was absent or wrong.
    return { ok: false, mode: trust.mode, reason: "trusted-proxy-unavailable" };
  }

  const value = headers.get(headerName) ?? headers.get(H.forwardedFor);
  if (value === null) return { ok: false, mode: trust.mode, reason: "client-ip-header-missing" };
  const chain = splitChain(value);
  if (chain.length !== 1 || chain[0] === "") {
    return { ok: false, mode: trust.mode, reason: "client-ip-header-chain" };
  }
  const ip = parseBareIp(chain[0]);
  if (!ip) return { ok: false, mode: trust.mode, reason: "client-ip-header-malformed" };
  return { ok: true, ip, source: "trusted-proxy-header", mode: trust.mode };
}

/**
 * Single-value wrapper kept for call sites that already have the chosen header
 * string (and for the strict test harness which is not a real `Headers` object).
 *
 * It evaluates the value under the SAME rules as the header-bag policy: one entry,
 * a bare IP, no fallback. It exists so a caller cannot accidentally reintroduce the
 * old `x-real-ip ?? x-forwarded-for` first-comma behaviour by hand.
 */
export function resolveClientIp(
  rawValue: string | null | undefined,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const trust = readClientIpTrustMode(env);
  if (trust.mode === "none") return null;
  if (trust.mode === "trusted-proxy") return null; // needs the header bag, see resolveClientIpFromHeaders
  const verdict = resolveRawUnderMode(rawValue, trust.mode, env);
  return verdict.ok ? verdict.ip : null;
}

/** Same as `resolveClientIp` but explains WHY it refused — used by the diagnostics route. */
export function resolveClientIpDetailed(
  rawValue: string | null | undefined,
  env: NodeJS.ProcessEnv = process.env,
): ClientIpVerdict {
  const trust = readClientIpTrustMode(env);
  if (trust.mode === "none") {
    return {
      ok: false,
      mode: "none",
      reason: trust.configured ? "client-ip-header-missing" : "trust-boundary-unconfigured",
    };
  }
  if (trust.mode === "trusted-proxy") {
    return {
      ok: false,
      mode: trust.mode,
      reason: "trusted-proxy-unavailable",
      detail: "trusted-proxy mode requires the full header bag and the origin secret; use resolveClientIpFromHeaders",
    };
  }
  return resolveRawUnderMode(rawValue, trust.mode, env);
}

function resolveRawUnderMode(
  rawValue: string | null | undefined,
  mode: Exclude<ClientIpTrustMode, "trusted-proxy">,
  env: NodeJS.ProcessEnv,
): ClientIpVerdict {
  // `vercel` mode's runtime conjunct applies here too: a raw value handed in by a
  // process that is not a Vercel Function is not platform-written, whatever header
  // name the caller read it from.
  if (mode === "vercel" && !inPlatformRuntime(env)) {
    return { ok: false, mode, reason: "trusted-proxy-unavailable" };
  }
  if (rawValue === null || rawValue === undefined) return { ok: false, mode, reason: "client-ip-header-missing" };
  const chain = splitChain(rawValue);
  if (chain.length !== 1 || chain[0] === "") return { ok: false, mode, reason: "client-ip-header-chain" };
  const ip = parseBareIp(chain[0]);
  if (!ip) return { ok: false, mode, reason: "client-ip-header-malformed" };
  return { ok: true, ip, source: "x-forwarded-for", mode };
}

/**
 * HEALTH VIEW for the settings screen and the diagnostics route: the mode, whether
 * it is configured, and whether the process could satisfy it — never a header
 * value, never the secret.
 */
export function describeClientIpPolicy(env: NodeJS.ProcessEnv = process.env): {
  mode: ClientIpTrustMode;
  configured: boolean;
  usable: boolean;
  reason: string | null;
} {
  const trust = readClientIpTrustMode(env);
  if (trust.mode === "none") {
    return {
      mode: trust.mode,
      configured: trust.configured,
      usable: false,
      reason: trust.configured
        ? `${CLIENT_IP_ENV.mode}=none: client IP is never established, so signed admin requests are refused`
        : `${CLIENT_IP_ENV.mode} is not set. Set it to the trust boundary this deployment actually runs behind.`,
    };
  }
  if (trust.mode === "vercel" && !inPlatformRuntime(env)) {
    return {
      mode: trust.mode,
      configured: true,
      usable: false,
      reason: `${CLIENT_IP_ENV.mode}=vercel but this process is not a Vercel Function runtime`,
    };
  }
  if (trust.mode === "trusted-proxy") {
    const headerName = (env[CLIENT_IP_ENV.proxyHeader] ?? "").trim();
    const secret = env[CLIENT_IP_ENV.proxySecret] ?? "";
    if (!headerName || !secret) {
      return {
        mode: trust.mode,
        configured: true,
        usable: false,
        reason: `${CLIENT_IP_ENV.proxyHeader} and ${CLIENT_IP_ENV.proxySecret} are required`,
      };
    }
  }
  return { mode: trust.mode, configured: true, usable: true, reason: null };
}
