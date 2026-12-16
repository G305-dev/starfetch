import { NextRequest, NextResponse } from 'next/server';
import { getSession, liveConfig, upstream } from '@/lib/admin-api/server';
import type { Permission } from '@/lib/admin-api/contracts';
import { matchProposedRoute } from '@/lib/admin/proposed-routes';
import { readCsrfHeader, adminBffHostDenial, denyHeaders } from '@/lib/admin/host-policy';
import { handleA2Request, matchA2Route } from '@/lib/admin-api/a2-bff';
import { handleA3Request, matchA3Route } from '@/lib/admin-api/a3-bff';
import { handleA45Request, matchA45Route } from '@/lib/admin-api/a45-bff';

export const dynamic = 'force-dynamic';
const headers = { 'Cache-Control': 'private, no-store, max-age=0', Pragma: 'no-cache', 'X-Content-Type-Options': 'nosniff' };
function fail(status: number, code: string, message: string) { return NextResponse.json({ error: { code, message } }, { status, headers }); }

type RouteDef = { method: 'GET' | 'POST' | 'PATCH'; pattern: RegExp; permission: Permission };


/**
 * Explicit route allowlist; not an arbitrary open reverse proxy. No posting/settling/approving financial records here.
 *
 * PHASE A2 ADDITIONS ARE ELSEWHERE, DELIBERATELY.
 *
 * This list is the ORIGINAL A1 business-surface allowlist (dashboard, investors,
 * KYC, investments, ...). The 30 A2 staff-governance operations are NOT added
 * here as `RouteDef` rows, because they need per-operation header requirements
 * (step-up, `If-Match`, idempotency — with `cancel` deliberately exempt from two
 * of them), validated query strings and hash-preserving bodies, and expressing
 * that in a method-pattern-permission triple would either lose the columns or
 * duplicate the table.
 *
 * Instead `matchA2Route` is consulted FIRST, against its own 30-entry closed
 * map, and only if it does not match does this list get a chance. Two disjoint
 * allow-lists, one gateway: neither can widen the other, and `upstream()` — which
 * throws for every caller — is still the only thing this file can reach for a
 * business path.
 */
const routes: RouteDef[] = [
  { method: 'GET', pattern: /^\/dashboard\/(summary|aum-series|allocation)$/, permission: 'admin.dashboard.read' },
  { method: 'GET', pattern: /^\/dashboard\/recent-registrations$/, permission: 'investors.read' },
  { method: 'GET', pattern: /^\/investors$/, permission: 'investors.read' },
  { method: 'GET', pattern: /^\/investors\/[a-f0-9-]{36}$/, permission: 'investors.read' },
  { method: 'GET', pattern: /^\/accounts\/search$/, permission: 'investors.read' },
  { method: 'GET', pattern: /^\/accounts\/[a-f0-9-]{36}\/eligibility$/, permission: 'investments.prepare' },
  { method: 'POST', pattern: /^\/investor-invitations$/, permission: 'investors.invite' },
  { method: 'POST', pattern: /^\/investors\/[a-f0-9-]{36}\/deactivation-requests$/, permission: 'investors.deactivate.request' },
  // KYC review routes remain PROPOSED, not approved: there is no staff KYC review
  // endpoint in the A2 contract. They are kept as documentation of the intended
  // surface and reach `CONTRACT_NOT_APPROVED`, never the backend.
  { method: 'GET', pattern: /^\/kyc-applications$/, permission: 'kyc.read' },
  { method: 'GET', pattern: /^\/kyc-applications\/[a-f0-9-]{36}(?:\/(documents|history))?$/, permission: 'kyc.read' },
  { method: 'POST', pattern: /^\/kyc-applications\/[a-f0-9-]{36}\/review-decisions$/, permission: 'kyc.review' },
  { method: 'GET', pattern: /^\/investment-solutions$/, permission: 'investments.read' },
  { method: 'GET', pattern: /^\/investments(?:\/[a-f0-9-]{36})?$/, permission: 'investments.read' },
  { method: 'POST', pattern: /^\/investment-requests$/, permission: 'investments.prepare' },
  { method: 'PATCH', pattern: /^\/investment-requests\/[a-f0-9-]{36}$/, permission: 'investments.prepare' },
  { method: 'GET', pattern: /^\/transactions(?:\/[a-f0-9-]{36})?$/, permission: 'transactions.read' },
  { method: 'POST', pattern: /^\/transaction-requests$/, permission: 'transactions.prepare' },
  /*
   * `GET /portfolios/by-solution` WAS HERE, AND IS DELETED, NOT REPLACED.
   *
   * It was the provisional Portfolios call and the backend has never served it: the
   * by-solution valuation aggregate belongs to the valuation/investments phase, so
   * the route answered 404 with `CONTRACT_NOT_APPROVED`-style ambiguity — was it
   * missing, or was the operator unapproved? A3 replaces it with
   * `GET /portfolios` and `GET /portfolios/{id}`, which are real.
   *
   * Deleting the row rather than leaving it dormant matters: a dormant row is a
   * route a future component can call and get a confusing 404 from. The A3 route
   * map above now owns every `/portfolios` path, and `/portfolios/by-solution` is a
   * 404 from the bottom of this function like any other unknown operation.
   */
  { method: 'GET', pattern: /^\/settings\/summary$/, permission: 'settings.read' },
];
function matchRoute(method: string, path: string): RouteDef | undefined { return routes.find(r => r.method === method && r.pattern.test(path)); }

async function processRequest(req: NextRequest, params: Promise<{ segments: string[] }>, method: 'GET' | 'POST' | 'PATCH') {
  const deniedStatus = adminBffHostDenial(req.headers.get("host"), req.nextUrl.pathname);
  if (deniedStatus !== null) {
    return new NextResponse(null, {
      status: deniedStatus,
      headers: denyHeaders(),
    });
  }

  const { segments } = await params;
  if (!segments?.length || segments.some(x => !x || !/^[-a-zA-Z0-9_]+$/.test(x))) return fail(404, 'RESOURCE_NOT_FOUND', 'Unknown operation');

  /**
   * ── PHASE A2 GOVERNANCE SURFACE ─────────────────────────────────────────
   * Checked BEFORE the business allowlist and BEFORE `liveConfig()`, because the
   * A2 pipeline owns its own (identical) release gate, signing check, client-IP
   * resolution, same-origin and CSRF checks in one place. Delegating here means
   * the 30 operations cannot accidentally inherit this file's older rules —
   * notably a blanket `Idempotency-Key` requirement on every non-GET, which is
   * exactly what the corrected cancellation contract forbids.
   */
  const a2 = matchA2Route(segments);
  if (a2.ok) {
    // A GET matched to a POST-only operation (or the reverse) is answered inside
    // the pipeline, where the table is authoritative.
    return handleA2Request(req as unknown as Parameters<typeof handleA2Request>[0], { operation: a2.operation, path: a2.path }, segments);
  }
  if (a2.reason === 'malformed') return fail(404, 'RESOURCE_NOT_FOUND', 'Unknown operation');

  /**
   * ── PHASE A3 INVESTOR & ACCOUNT SURFACE ─────────────────────────────────
   * A THIRD disjoint allow-list, consulted after A2 and before the A1 business
   * list, for exactly the reason A2 sits there: A3 owns its own header
   * requirements (including the contract's one OPTIONAL `If-Match`), its own query
   * vocabularies and its own body allow-lists, none of which the
   * method/pattern/permission triple below can express.
   *
   * All three lists are CLOSED. A path in none of them falls through to the 404 at
   * the bottom of this function, and `upstream()` — which throws for every caller —
   * remains the only thing this file can reach for a business path.
   */
  const a3 = matchA3Route(segments);
  if (a3.ok) {
    return handleA3Request(req as unknown as Parameters<typeof handleA3Request>[0], { operation: a3.operation, path: a3.path }, segments);
  }

  /**
   * ── PHASES A4 + A5 PRODUCT, INVESTMENT AND FINANCIAL SURFACE ─────────────
   * TWO MORE disjoint allow-lists, consulted after A3 and before the A1 business
   * list. They sit here for the reason A2 and A3 do: A4/A5 own their own header
   * requirements, query vocabularies and per-action body shapes, none of which the
   * method/pattern/permission triple below can express.
   *
   * They are checked BEFORE the A1 list because the A1 list is method+pattern based
   * and `/transactions` already exists there as a legacy business route. Putting A4/A5
   * after it would send an A5 read to the legacy handler, which has no allow-list for
   * A5's query parameters and no phase gate — the two things that make this surface
   * safe to expose. Ordering here is therefore load-bearing, exactly as it is for A3.
   *
   * The phase gate itself lives INSIDE the handler (step 3), so a path belonging to a
   * disabled phase answers 503 rather than 404: "exists but switched off" is the truth,
   * and "does not exist" is not.
   */
  const a45 = matchA45Route(segments, method);
  if (a45) {
    if (!a45.ok) return fail(404, 'RESOURCE_NOT_FOUND', 'Unknown Admin operation');
    return handleA45Request(
      req as unknown as Parameters<typeof handleA45Request>[0],
      { operation: a45.operation, path: a45.path, gate: a45.gate },
      segments,
    );
  }

  const path = '/' + segments.join('/'); const route = matchRoute(method, path);
  if (!route) {
    // A route that is proposed but not yet approved gets its own code, so David and
    // Emmanuel can tell 'not built yet' apart from 'typo in the path'.
    if (matchProposedRoute(method, path)) return fail(503, 'CONTRACT_NOT_APPROVED', 'This operation is proposed but not yet approved or implemented by the backend');
    return fail(404, 'RESOURCE_NOT_FOUND', 'Unknown or unapproved Admin operation');
  }
  const cfg = liveConfig(); if (!cfg) return fail(503, 'FEATURE_UNAVAILABLE', 'Admin API integration is disabled pending approval');
  const staff = await getSession("passive"); if (!staff) return fail(401, 'UNAUTHENTICATED', 'Staff sign-in required');
  const hasBasicPermission = staff.permissions.includes(route.permission);
  const accountSearchAllowed = path === '/accounts/search' && ['investments.prepare', 'transactions.prepare'].some(permission => staff.permissions.includes(permission));
  const eligibilityAction = req.nextUrl.searchParams.get('action');
  const eligibilityAllowed = path.endsWith('/eligibility') && ((eligibilityAction === 'CREATE_INVESTMENT' && staff.permissions.includes('investments.prepare')) || (eligibilityAction === 'CREATE_TRANSACTION' && staff.permissions.includes('transactions.prepare')));
  if (!hasBasicPermission && !accountSearchAllowed && !eligibilityAllowed) return fail(403, 'FORBIDDEN', 'Permission denied');
  if (path.endsWith('/eligibility') && !eligibilityAllowed) return fail(403, 'FORBIDDEN', 'Invalid or unauthorized eligibility operation');
  if (method !== 'GET') {
    if (req.headers.get('origin') !== req.nextUrl.origin || req.headers.get('sec-fetch-site') === 'cross-site') return fail(403, 'ORIGIN_REJECTED', 'Invalid origin');
    const csrf = req.cookies.get('__Host-sf_admin_csrf')?.value;
    if (!csrf || csrf !== readCsrfHeader(req.headers)) return fail(403, 'CSRF_REJECTED', 'Security token required');
    if (!/^[0-9a-f-]{36}$/i.test(req.headers.get('idempotency-key') ?? '')) return fail(422, 'IDEMPOTENCY_KEY_REQUIRED', 'Idempotency key required');
    if (method === 'PATCH' && !/^\d+$/.test(req.headers.get('if-match') ?? '')) return fail(409, 'VERSION_REQUIRED', 'Current record version required');
  }
  const cookieValue = req.cookies.get(cfg.cookie)?.value; if (!cookieValue) return fail(401, 'UNAUTHENTICATED', 'Staff session missing');
  let body: string | undefined;
  if (method !== 'GET') {
    const length = Number(req.headers.get('content-length') ?? 0); if (length > 16384) return fail(413, 'PAYLOAD_TOO_LARGE', 'Request too large');
    body = await req.text(); if (body.length > 16384) return fail(413, 'PAYLOAD_TOO_LARGE', 'Request too large');
    let parsed: unknown; try { parsed = JSON.parse(body); } catch { return fail(422, 'VALIDATION_ERROR', 'Invalid JSON body'); }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return fail(422, 'VALIDATION_ERROR', 'Expected a JSON object');
    // Guard against accidental/unauthorized financial-state writes from the UI.
    if (/(investment-requests|transaction-requests)/.test(path)) {
      const keys = Object.keys(parsed);
      const allowed = path.includes('investment-requests') ? ['accountId', 'solutionCode', 'amountMinor', 'currency', 'termMonths', 'notes'] : ['accountId', 'type', 'amountMinor', 'currency', 'externalReference', 'notes'];
      if (keys.some(k => !allowed.includes(k))) return fail(422, 'VALIDATION_ERROR', 'Unsupported financial field');
    }
  }
  const query = req.nextUrl.search;
  try {
    const response = await upstream(path, { method, body, query, cookie: `${cfg.cookie}=${encodeURIComponent(cookieValue)}`, requestId: crypto.randomUUID(), csrf: readCsrfHeader(req.headers) ?? undefined, idempotency: req.headers.get('idempotency-key') ?? undefined, match: req.headers.get('if-match') ?? undefined });
    if (response.status >= 300 && response.status < 400) return fail(502, 'INVALID_UPSTREAM_REDIRECT', 'Unexpected backend redirect');
    const text = await response.text(); if (text.length > 2000000) return fail(502, 'RESPONSE_TOO_LARGE', 'Unexpected response size');
    // Only JSON responses from the trusted backend. Never relay Set-Cookie from business APIs.
    const isJson = response.headers.get('content-type')?.includes('application/json');
    if (!isJson) return fail(502, 'INVALID_UPSTREAM_RESPONSE', 'Unexpected backend content type');
    let json: unknown; try { json = JSON.parse(text); } catch { return fail(502, 'INVALID_UPSTREAM_RESPONSE', 'Malformed backend response'); }
    if (!response.ok) {
      const payload = json && typeof json === 'object' ? json as Record<string, unknown> : {};
      const err = payload.error && typeof payload.error === 'object' ? payload.error as Record<string, unknown> : {};
      const code = typeof err.code === 'string' && /^[A-Z0-9_]{2,64}$/.test(err.code) ? err.code : 'HTTP_' + response.status;
      const message = typeof err.message === 'string' && err.message.length < 250 && !/password|token|secret|nin|bvn|tin/i.test(err.message) ? err.message : 'Backend operation failed';

      /**
       * `error.context` IS PART OF THE ERROR, NOT DECORATION.
       *
       * This route used to rebuild the error from `code`, `message` and `requestId`
       * alone. Every other field the contract puts in `context` was dropped at the
       * boundary, which made several documented behaviours impossible in the UI:
       *
       *   • 409 NO_ELIGIBLE_CHECKER lost `independentAuthorizers`,
       *     `independentAuthorization` and `emergencyRecovery`, so the portal could
       *     not tell the operator whether the independent route was available or
       *     whether emergency recovery was even configured — it fell back to
       *     "not enabled" and closed the only remaining path.
       *   • 409 RESOURCE_VERSION_STALE lost `currentVersion`, so a stale write could
       *     not show what the current version was.
       *   • 422 ROLE_CONFLICT lost `conflicts`, so the operator was told a conflict
       *     existed but not which roles collided.
       *   • 428 PRECONDITION_REQUIRED lost its meaning entirely.
       *
       * Only a NAMED SET of keys is relayed, each type-checked and length-limited.
       * The BFF is a boundary, not a pipe: relaying arbitrary context would let the
       * backend push anything into the browser, and `detail`/`debug` style fields are
       * exactly the kind of thing that must not be.
       */
      const SAFE_CONTEXT = [
        'currentVersion', 'status', 'conflicts', 'approvalRequestId', 'reason', 'staleReason',
        'feature', 'eligibleCheckers', 'independentAuthorizers', 'independentAuthorization',
        'emergencyRecovery', 'authorityNotBefore',
      ];
      const context: Record<string, unknown> = {};
      const rawContext = err.context && typeof err.context === 'object' ? err.context as Record<string, unknown> : {};
      for (const key of SAFE_CONTEXT) {
        const value = rawContext[key];
        if (value === undefined || value === null) continue;
        if (typeof value === 'number' && Number.isFinite(value)) context[key] = value;
        else if (typeof value === 'boolean') context[key] = value;
        else if (typeof value === 'string' && value.length <= 200) context[key] = value;
        else if (Array.isArray(value)) {
          const items = value.filter((v) => typeof v === 'string' && v.length <= 120).slice(0, 20);
          if (items.length) context[key] = items;
        }
      }

      // Retry-After is what makes a 429 actionable; dropping it turns "wait 30
      // seconds" into "something went wrong".
      const retryAfter = response.headers.get('retry-after');
      const relayed = new Headers(headers);
      if (retryAfter && /^\d{1,5}$/.test(retryAfter.trim())) relayed.set('Retry-After', retryAfter.trim());

      return NextResponse.json(
        {
          error: {
            code,
            message,
            requestId: typeof err.requestId === 'string' ? err.requestId : undefined,
            ...(Object.keys(context).length ? { context } : {}),
          },
        },
        { status: response.status, headers: relayed },
      );
    }
    return NextResponse.json(json, { status: response.status, headers });
  } catch (error) {
    /*
     * TWO COMPLETELY DIFFERENT FAILURES WERE REPORTED AS ONE.
     *
     * `FEATURE_UNAVAILABLE` means "the operator has not approved this integration;
     * nothing was attempted". A thrown request to an unreachable backend means "we
     * tried and we do not know what happened". For a GET the difference is cosmetic.
     * For a MUTATION it is the entire question: a 503 tells the portal the write
     * definitely did not happen, so it clears the idempotency key and offers a fresh
     * attempt — the exact duplicate the key exists to prevent.
     *
     * `UPSTREAM_UNREACHABLE` is 504 (a gateway timeout), which a2-errors classifies as
     * `retry-later` ⇒ uncertain, so the hold is applied and the operator is told the
     * outcome is unknown rather than that a feature is switched off.
     */
    /*
     * ── THE THROW THAT IS NOT AN OUTAGE (Round 8, item 4) ────────────────────
     *
     * `upstream()` in `lib/admin-api/server.ts` does not forward anything. It throws
     *
     *     ADMIN_OPERATION_NOT_APPROVED_FOR_A1
     *
     * because the A1 gateway only carries the SESSION read and the A2/A3 routers
     * (`a2-bff.ts`, `a3-bff.ts`) carry the business operations. Every business path that
     * reaches this catch-all is a path THIS PHASE DOES NOT SERVE — a definitive answer,
     * decided here, with nothing sent anywhere.
     *
     * The catch below used to map every throw to 504 UPSTREAM_UNREACHABLE, which says the
     * opposite: "we sent it and we do not know what happened." That has two consequences,
     * both wrong:
     *
     *   • The operator is shown "Unable to load records" with a Retry for a feature that is
     *     simply not built yet, so the screenshot of an unbuilt metric looks identical to a
     *     screenshot of a dead backend. On the dashboard, four panels rendered as an outage
     *     while three tiles on the same page rendered the correct "Not provided by this
     *     phase" — because the tiles had no `notProvidedByPhase` classification for a 504.
     *   • For a MUTATION it is a correctness bug, not a cosmetic one: a 504 classifies as
     *     `retry-later` ⇒ UNCERTAIN, so the intent is held and the operator is invited to
     *     retry, when the truth is that nothing was attempted and nothing will be.
     *
     * The distinction the A2 error module already draws is applied here: a named,
     * self-inflicted "this phase does not serve it" is 503 FEATURE_UNAVAILABLE — which the
     * portal renders as the unsupported-feature panel, with no number, no zero and no
     * Retry. A genuinely unreachable backend keeps 504 and keeps its uncertainty.
     */
    if (error instanceof Error && error.message === 'ADMIN_OPERATION_NOT_APPROVED_FOR_A1') {
      return fail(503, 'FEATURE_UNAVAILABLE', 'This operation is not part of the current admin phase.');
    }
    return fail(504, 'UPSTREAM_UNREACHABLE', 'The admin backend did not answer. The outcome of this request is unknown.');
  }
}
export async function GET(req: NextRequest, { params }: { params: Promise<{ segments: string[] }> }) { return processRequest(req, params, 'GET'); }
export async function POST(req: NextRequest, { params }: { params: Promise<{ segments: string[] }> }) { return processRequest(req, params, 'POST'); }
export async function PATCH(req: NextRequest, { params }: { params: Promise<{ segments: string[] }> }) { return processRequest(req, params, 'PATCH'); }
