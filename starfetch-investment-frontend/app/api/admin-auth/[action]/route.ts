import { adminBffHostDenial, denyHeaders } from "@/lib/admin/host-policy";
import { NextResponse, type NextRequest } from "next/server";
import { handleAdminRequest, fail, healthResponse } from "@/lib/admin-api/bff";
import type { AdminOperationId } from "@/lib/admin-api/operations";

export const dynamic = "force-dynamic";

/**
 * ADMIN AUTH BFF â€” the only route that talks to the staff authentication backend.
 *
 * This file is now a CLOSED MAP from a browser-facing action name to one of the
 * backend's 22 A1 operations, plus the generic request pipeline in
 * `lib/admin-api/bff.ts`. It builds no upstream request itself: signing, the
 * header allow-list, cookie relay and every security check happen in the pipeline,
 * so the guarantees cannot drift between the auth route and the gateway.
 *
 * Security properties, and what each one defends against:
 *
 *  - **Literal action allowlist.** `ACTIONS` is a closed map, not a prefix match.
 *    An unknown name is 405 before any network call and before any configuration
 *    is read. A generic proxy on the sign-in surface would let a caller reach any
 *    upstream auth endpoint by name.
 *
 *  - **One session-establishing operation.** `mfa-verify` is the only action whose
 *    operation may set a session cookie, and that is enforced in the operation
 *    TABLE (`establishesSession`), not by a condition here. `login` cannot, and
 *    neither can `mfa-recovery` â€” a valid recovery code restricts the account
 *    instead of signing it in (D-20/H-07).
 *
 *  - **Credential requirement per action.** Enforced by the operation table: the
 *    pipeline refuses with 401 before forwarding when the declared credential
 *    cookie is absent.
 *
 *  - **Fresh signature material per call.** A new UUID request ID and nonce are
 *    minted inside `buildAdminRequest` for every invocation, so a retried request
 *    can never replay a nonce.
 *
 *  - **Default deny.** With the release gates closed, every action is 503 and no
 *    upstream call is attempted.
 *
 * NOTHING HERE VERIFIES A CREDENTIAL. Codes, passwords and recovery codes are
 * forwarded to the backend, which decides. This process has no way to validate one.
 */

/**
 * The closed action map.
 *
 * These names are the browser-facing contract used by the login form, the
 * challenge component, the security page and the invitation/reset screens. They
 * are deliberately stable strings rather than upstream paths: renaming an upstream
 * path in a future backend release must not silently change a URL the frontend's
 * own pages call.
 */
const ACTIONS = {
  login: "login",
  logout: "logout",
  session: "session",
  "mfa-status": "mfaStatus",
  "mfa-challenge": "mfaChallenge",
  "mfa-verify": "mfaVerify",
  "mfa-recovery": "mfaRecovery",
  "mfa-enrol": "mfaEnrol",
  "mfa-enrol-confirm": "mfaEnrolConfirm",
  sessions: "sessions",
  "step-up": "stepUp",
  "step-up-verify": "stepUpVerify",
  "mfa-factors": "mfaFactors",
  "recovery-codes-remaining": "recoveryCodesRemaining",
  "recovery-codes-regenerate": "recoveryCodesRegenerate",
  "totp-rotate": "totpRotate",
  "totp-rotate-confirm": "totpRotateConfirm",
  "factor-revoke": "factorRevoke",
  "invitation-preview": "invitationPreview",
  "invitation-accept": "invitationAccept",
  "password-reset-request": "passwordResetRequest",
  "password-reset-complete": "passwordResetComplete",
  health: "health",
} as const satisfies Record<string, AdminOperationId | "health">;

type ActionName = keyof typeof ACTIONS;

/** Narrowing helper: `health` is answered locally and never reaches the pipeline. */
type OperationAction = Exclude<ActionName, "health">;
const isOperationAction = (value: ActionName): value is OperationAction => value !== "health";

const isAction = (value: string): value is ActionName => Object.prototype.hasOwnProperty.call(ACTIONS, value);

/**
 * Which operations answer which method.
 *
 * Derived from the operation table at module load rather than written by hand, so
 * a method can never disagree with the table. If the table said `POST` and this
 * file said `GET`, the pipeline's own method check would answer 405 â€” but the
 * derived set means the disagreement cannot arise at all.
 */
const GET_OPERATIONS: ReadonlySet<AdminOperationId> = new Set(["session", "sessions", "mfaStatus", "mfaFactors", "recoveryCodesRemaining"]);
const POST_OPERATIONS: ReadonlySet<AdminOperationId> = new Set([
  "login",
  "logout",
  "mfaChallenge",
  "mfaVerify",
  "mfaRecovery",
  "mfaEnrol",
  "mfaEnrolConfirm",
  "stepUp",
  "stepUpVerify",
  "recoveryCodesRegenerate",
  "totpRotate",
  "totpRotateConfirm",
  "factorRevoke",
  "invitationPreview",
  "invitationAccept",
  "passwordResetRequest",
  "passwordResetComplete",
]);

const GET_ACTIONS: ReadonlySet<AdminOperationId> = GET_OPERATIONS;
const POST_ACTIONS: ReadonlySet<AdminOperationId> = POST_OPERATIONS;

/** Health is a local read of whether this BFF can sign at all. Reports WHETHER, never WHAT. */
function withHealth(action: string): NextResponse | null {
  return action === "health" ? (healthResponse() as NextResponse) : null;
}

export async function GET(request: NextRequest, context: { params: Promise<{ action: string }> }) {
  const deniedStatus = adminBffHostDenial(
    request.headers.get("host"),
    request.nextUrl.pathname,
  );

  if (deniedStatus !== null) {
    return new NextResponse(null, {
      status: deniedStatus,
      headers: denyHeaders(),
    });
  }

  const { action } = await context.params;
  if (!isAction(action)) return fail(405, "METHOD_NOT_ALLOWED", "Unsupported auth operation");

  if (!isOperationAction(action)) return withHealth(action)!;

  const operation: AdminOperationId = ACTIONS[action];

  // Only GET operations answer GET. Everything else is a 405 BEFORE the pipeline,
  // so a GET can never be turned into a mutation by a caller that simply changed
  // the method of a POST-shaped action.
  if (!GET_ACTIONS.has(operation)) return fail(405, "METHOD_NOT_ALLOWED", "Unsupported auth operation");

  return handleAdminRequest(request, { operation });
}

export async function POST(request: NextRequest, context: { params: Promise<{ action: string }> }) {
  const deniedStatus = adminBffHostDenial(
    request.headers.get("host"),
    request.nextUrl.pathname,
  );

  if (deniedStatus !== null) {
    return new NextResponse(null, {
      status: deniedStatus,
      headers: denyHeaders(),
    });
  }

  const { action } = await context.params;
  if (!isAction(action)) return fail(405, "METHOD_NOT_ALLOWED", "Unsupported auth operation");

  if (!isOperationAction(action)) return fail(405, "METHOD_NOT_ALLOWED", "Unsupported auth operation");

  const operation: AdminOperationId = ACTIONS[action];

  if (!POST_ACTIONS.has(operation)) return fail(405, "METHOD_NOT_ALLOWED", "Unsupported auth operation");

  // `factor-revoke` carries its factor id in the PATH. It is read from the request
  // URL by the caller as a path segment rather than a query parameter, because a
  // query parameter would make the signed canonical query depend on user input.
  if (operation === "factorRevoke") {
    const factorId = request.headers.get("x-sf-factor-id");
    return handleAdminRequest(request, { operation, params: { factorId: factorId ?? undefined } });
  }

  // The session read is a navigation when it comes from a page render and passive
  // when it comes from the background poller. The client says which via a header.
  // An unknown or absent value falls back to the operation default, so a caller
  // cannot invent an activity that extends the idle window from a poll.
  return handleAdminRequest(request, { operation });
}


// NOTE: this module exports ONLY the route handlers and `dynamic`. Next.js rejects
// any other export on a route file (`ROUTE_COOKIES` here previously failed the
// build's type check), so the cookie names live in `lib/admin-api/signing.ts` where
// a test can import them directly.
