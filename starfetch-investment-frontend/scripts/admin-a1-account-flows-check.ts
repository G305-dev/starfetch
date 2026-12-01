/**
 * PHASE A1 — ACCOUNT FLOWS: invitation, reset, and the token-leak boundary.
 *
 * These are the flows where a mistake is worst and the least visible: an
 * invitation token in a query string, a reset that does not need the second
 * factor, or a "we've emailed you" message when no mail is sent. None of those
 * produce an error at runtime. They produce a portal that looks correct.
 *
 * So this suite asserts the properties directly, on both the pure policy helpers
 * and the components that must use them:
 *
 *   1. A token is read from the FRAGMENT. A query string is refused, not parsed.
 *   2. A token is stripped from the URL immediately (`replaceState`).
 *   3. Acceptance returns "sign in to enrol" — never a session.
 *   4. Reset completion REQUIRES a six-digit code, and the request message never
 *      claims an email was sent.
 *   5. The invitation preview shows only fields the backend actually returns.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { readTokenFromFragment, stripTokenFromUrl, RESET_REQUEST_ACKNOWLEDGEMENT, INVITATION_EMAIL_NOTE } from "../lib/admin-api/policy";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

const root = process.cwd();
const read = (p: string) => readFileSync(join(root, p), "utf8");
const code = (source: string) =>
  source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/[^\n]*/g, "$1");

const TOKEN = "A".repeat(43);

// ── 1. A token is read from the fragment, and ONLY from the fragment ────────
{
  assert(readTokenFromFragment(`#invitation=${TOKEN}`, "invitation") === TOKEN, "a 43-character fragment token must be read");
  assert(readTokenFromFragment(`invitation=${TOKEN}`, "invitation") === TOKEN, "the leading # is optional");
  assert(
    readTokenFromFragment(`#other=1&invitation=${TOKEN}`, "invitation") === TOKEN,
    "the token must be found alongside other fragment parameters",
  );

  // THE LEAK CASES. A query-shaped input is the exact mistake this guards.
  assert(readTokenFromFragment(`?invitation=${TOKEN}`, "invitation") === null, "a QUERY string must be refused, not parsed");
  assert(readTokenFromFragment(`?reset=${TOKEN}`, "reset") === null, "a QUERY reset token must be refused");
  assert(readTokenFromFragment("", "invitation") === null, "an empty fragment yields no token");
  assert(readTokenFromFragment("#", "invitation") === null, "a bare # yields no token");
  assert(readTokenFromFragment(`#invitation=`, "invitation") === null, "an empty token value is refused");

  // The backend's DTO is `^[A-Za-z0-9_-]{43}$`. Anything else is not a token.
  assert(readTokenFromFragment(`#invitation=${"A".repeat(42)}`, "invitation") === null, "42 characters is too short");
  assert(readTokenFromFragment(`#invitation=${"A".repeat(44)}`, "invitation") === null, "44 characters is too long");
  assert(readTokenFromFragment(`#invitation=${"A".repeat(42)}+`, "invitation") === null, "a non-base64url character is refused");
  assert(
    readTokenFromFragment(`#invitation=${"A".repeat(42)}.`, "invitation") === null,
    "a dot is not in the base64url alphabet",
  );

  // The two token families must not be interchangeable.
  assert(readTokenFromFragment(`#invitation=${TOKEN}`, "reset") === null, "an invitation token is not a reset token");
}

// ── 2. The strip uses replaceState, so no history entry keeps the token ─────
{
  const calls: Array<{ method: string; url: string }> = [];
  const fakeWindow = {
    location: { hash: `#invitation=${TOKEN}&keep=1`, pathname: "/admin/invitation", search: "" },
    history: {
      replaceState: (_state: unknown, _title: string, url: string) => calls.push({ method: "replaceState", url }),
      pushState: (_state: unknown, _title: string, url: string) => calls.push({ method: "pushState", url }),
    },
  };
  const globals = globalThis as unknown as { window?: unknown };
  globals.window = fakeWindow;
  try {
    stripTokenFromUrl("invitation");
    stripTokenFromUrl("reset");
  } finally {
    delete globals.window;
  }

  assert(calls.length === 1, `only the fragment that holds a token is rewritten (got ${calls.length} rewrites)`);
  assert(calls[0].method === "replaceState", "the token must be removed with REPLACESTATE — pushState would keep it in history");
  assert(!calls[0].url.includes(TOKEN), "the rewritten URL must not contain the token");
  assert(calls[0].url.includes("keep=1"), "unrelated fragment parameters must be preserved");
}

// ── 3. The components actually use those helpers, in the right order ───────
{
  const invitation = code(read("components/admin/login/AdminInvitationAccept.tsx"));
  const reset = code(read("components/admin/login/AdminPasswordReset.tsx"));

  assert(invitation.includes("readTokenFromFragment"), "the invitation page must read the token through the shared helper");
  assert(invitation.includes("stripTokenFromUrl"), "the invitation page must strip the token from the URL");
  assert(
    !/window\.location\.search|useSearchParams\(\)/.test(invitation),
    "the invitation page must NEVER read the token from the query string",
  );

  // The strip must happen BEFORE the backend call, not after it.
  // Anchor on the CALL SITES, not the import lines: `indexOf` would otherwise
  // find the named import at the top of the file and compare the wrong offsets.
  const stripAt = invitation.indexOf('stripTokenFromUrl("invitation")');
  const previewAt = invitation.indexOf("await previewInvitation(");
  assert(stripAt > 0 && previewAt > 0 && stripAt < previewAt, "the token must be stripped BEFORE the preview request is sent");

  // Acceptance means sign in to enrol. It must not route into the portal.
  assert(invitation.includes("SIGN_IN_TO_ENROL") || invitation.includes("/admin/login"), "acceptance must send the invitee to sign in");
  assert(
    !/router\.(replace|push)\("\/admin\/(dashboard|security)/.test(invitation),
    "accepting an invitation must not route into a protected portal page",
  );

  // Nobody may be promised an invitation email.
  assert(!/check your (inbox|email)|we (have )?sent|email sent/i.test(invitation), "the invitation page must not promise an email");
  assert(invitation.includes("INVITATION_EMAIL_NOTE"), "the invitation page must state that email delivery is disabled");

  // Reset: same fragment rules, plus the second factor.
  assert(reset.includes("readTokenFromFragment") && reset.includes('"reset"'), "the reset page must read a reset token from the fragment");
  assert(!/window\.location\.search|useSearchParams\(\)/.test(reset), "the reset page must NEVER read the token from the query");
  assert(/\\d\{6\}/.test(reset) || /\/\^\\d\{6\}\$\/\.test\(code\)/.test(reset), "reset completion must require a six-digit code shape");
  assert(reset.includes("completePasswordReset"), "reset completion must call the real completion operation");
  assert(
    /completePasswordReset\(token, password, code\)/.test(reset),
    "the six-digit code must be SENT with the new password, not merely collected",
  );
  assert(!/check your (inbox|email)|we (have )?sent|email sent/i.test(reset), "the reset request must not promise an email");
  assert(reset.includes("RESET_REQUEST_ACKNOWLEDGEMENT"), "the reset request must use the generic acknowledgement");
}

// ── 4. The invitation preview shows only fields the backend sends ──────────
{
  const client = code(read("lib/admin-api/auth-client.ts"));
  const previewType = client.slice(client.indexOf("export type InvitationPreview"), client.indexOf("export function previewInvitation"));
  for (const field of ["maskedEmail", "displayName", "expiresAt"]) {
    assert(previewType.includes(field), `InvitationPreview must carry the backend's real field "${field}"`);
  }
  for (const invented of ["invitedByName", "emailMasked"]) {
    assert(!previewType.includes(invented), `InvitationPreview must NOT declare "${invented}" — the backend never sends it`);
  }
  const invitation = code(read("components/admin/login/AdminInvitationAccept.tsx"));
  assert(!invitation.includes("invitedByName"), "the invitation page must not render a field the backend does not send");
  assert(!invitation.includes("preview.email"), "the invitation page must not render a raw email the backend does not send");
}

// ── 5. The constants themselves say nothing untrue ────────────────────────
{
  assert(/Super Admin/.test(RESET_REQUEST_ACKNOWLEDGEMENT), "the reset acknowledgement must say a Super Admin completes the reset");
  assert(
    /not enabled|not yet|must be given/i.test(RESET_REQUEST_ACKNOWLEDGEMENT),
    "the reset acknowledgement must not imply a mail was delivered",
  );
  assert(!/check your (inbox|email)/i.test(RESET_REQUEST_ACKNOWLEDGEMENT), "the acknowledgement must not tell anyone to check their inbox");
  assert(
    /not enabled/i.test(INVITATION_EMAIL_NOTE) && /Super Admin/.test(INVITATION_EMAIL_NOTE),
    "the invitation note must say delivery is disabled and name who supplies the link",
  );
}

console.log(
  "PASS — A1 account flows: invitation and reset tokens are read from the URL FRAGMENT and never from the query, a query-shaped input is refused rather than parsed (closing the caller-error path that would have leaked a token into logs, history and referrers), tokens are 43 base64url characters and the two families are not interchangeable, the token is removed with replaceState BEFORE the first backend request so no history entry retains it while unrelated fragment parameters survive, accepting an invitation yields SIGN_IN_TO_ENROL rather than a session and cannot route into a protected page, reset completion transmits the six-digit authenticator code with the new password instead of merely collecting it, neither flow promises an email that the disabled A1 provider will not send, and the invitation preview declares only the three fields the backend actually returns so no invented field can render as blank data",
);
