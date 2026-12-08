/**
 * A2 PIPELINE AND BEHAVIOUR — the parts of the integration that are logic, not markup.
 *
 * The UI cannot be unit-tested without a browser, but almost every guarantee the
 * brief asks for is actually a rule in a function: which header an operation must
 * carry, what happens to a header it must NOT carry, whether a cancelled step-up can
 * still submit, whether a duplicate click produces one request or two, and whether a
 * stale version is retried. Those are tested here directly.
 *
 *  §1 HEADER GATING: the pipeline's required-header set per operation, and the
 *     negative side — a `cancel` request that ARRIVES with an Idempotency-Key must
 *     not forward it, and an invitation that arrives with an If-Match must not
 *     forward that either.
 *  §2 IDEMPOTENCY LIFECYCLE: one key per intent, the same key for an exact retry,
 *     a fresh key for a new intent, and the shape the contract requires.
 *  §3 STEP-UP CANCELLATION: the submit path is reachable only with a token, so a
 *     cancelled dialog cannot produce a request.
 *  §4 VERSION HANDLING: a stale version produces a refetch instruction and never an
 *     automatic retry with the new version.
 *  §5 BODY INTEGRITY: the bytes hashed for the step-up are the bytes forwarded.
 *  §6 RELEASE-GATE AND CREDENTIAL ORDER: the pipeline refuses before signing.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { A2_OPERATIONS, getA2Operation, requiredHeaders } from "../lib/admin-api/operations-a2";
import { validIdempotencyKey, validIfMatch } from "../lib/admin-api/a2-headers";
import { A2_BODY_FIELDS, serializeA2Body, validateFields } from "../lib/admin-api/a2-body";
import { classifyA2Error, networkErrorView, requiresRefetch, isStepUpFailure } from "../lib/admin-api/a2-errors";
import { claimIntent } from "../lib/admin-api/a2-intent-adapter";
import { IDLE, type IntentState, type MutationIntent } from "../lib/admin-api/a2-idempotency";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

const SRC = (path: string) => readFileSync(join(process.cwd(), path), "utf8");

// ═══════════════════════════════════════ §1 HEADER GATING
{
  // The pipeline reads the table; this asserts the exact sets it will produce.
  const sets = A2_OPERATIONS.map((op) => [op.id, requiredHeaders(op).join(",")] as const);
  const byId = new Map(sets);

  assert(byId.get("approvalCancel") === "csrf,ifMatch", `cancel must require exactly csrf+If-Match, got ${byId.get("approvalCancel")}`);
  assert(byId.get("staffInvite") === "csrf,idempotency,stepUp", `invitations must require csrf+idempotency+stepUp, got ${byId.get("staffInvite")}`);
  assert(byId.get("staffRecoveryAuthorize") === "csrf,idempotency,ifMatch,stepUp", "recovery-authorization must require all four");
  assert(byId.get("governanceStepUp") === "csrf", `step-up initiation must require CSRF only, got ${byId.get("governanceStepUp")}`);
  assert(byId.get("approvalApprove") === "csrf,idempotency,ifMatch,stepUp", "approve must require all four");

  // A `cancel` header set that arrives WITH an idempotency key is not forwarded.
  // Proven at the source level: the pipeline only passes `idempotencyKey` when the
  // column says `required`, and it initialises it to null otherwise.
  const bff = SRC("lib/admin-api/a2-bff.ts");
  assert(
    /if \(op\.idempotency === "required"\) \{[\s\S]{0,400}?idempotencyKey = raw;/.test(bff),
    "The pipeline must attach an Idempotency-Key only where the table requires one",
  );
  assert(/let idempotencyKey: string \| null = null;/.test(bff), "The pipeline must default the idempotency key to null, so an `omit` operation forwards none");
  assert(/let ifMatch: string \| null = null;/.test(bff), "The pipeline must default If-Match to null, so an `omit` operation forwards none");
  assert(/if \(op\.ifMatch === "required"\)/.test(bff), "If-Match must be gated on the table column");
  assert(/if \(op\.stepUp\) \{/.test(bff), "Step-up must be gated on the table column");
  assert(/if \(op\.csrf\) \{/.test(bff), "CSRF must be gated on the table column");

  // The browser header is never forwarded wholesale: the signer builds its own.
  assert(/requestHeaders: request\.headers/.test(bff), "The client-IP trust boundary must receive the raw headers");
  const upstream = SRC("lib/admin-api/upstream.ts");
  assert(/headers: built\.request\.headers/.test(upstream), "The upstream request must use the SIGNER's headers, not the browser's");

  // No A2 body is ever logged.
  for (const path of ["lib/admin-api/a2-bff.ts", "lib/admin-api/a2-body.ts", "lib/admin-api/a2-client.ts"]) {
    const source = SRC(path);
    assert(!/console\.(log|info|debug|warn|error)/.test(source), `${path} must not log — bodies contain justification text and staff records`);
  }

  console.log("  §1 PASS — header gating is per-operation; cancel forwards no idempotency key; the browser's headers are never the upstream's");
}

// ═══════════════════════════════════════ §2 IDEMPOTENCY LIFECYCLE
{
  // The shape the contract requires.
  assert(validIdempotencyKey("A".repeat(16)) !== null, "A 16-character key must be accepted");
  // A browser-generated key must be in the window. The client produces 43
  // base64url characters from 32 random bytes — assert that arithmetic here
  // rather than trusting it.
  const client = SRC("lib/admin-api/a2-client.ts");
  assert(/new Uint8Array\(32\)/.test(client), "The key must be derived from 32 random bytes");
  assert(/replace\(\/\\\+\/g, "-"\)/.test(client), "The key must be base64url: '+' becomes '-'");
  assert(/replace\(\/\\\/\/g, "_"\)/.test(client), "The key must be base64url: '/' becomes '_'");
  const keyLength = Math.ceil((32 * 8) / 6);
  assert(keyLength === 43 && keyLength >= 16 && keyLength <= 64, `A 32-byte base64url key is ${keyLength} characters, inside 16–64`);

  /*
   * One key per intent, reused for an exact retry.
   *
   * THIS WAS A SOURCE REGEX and it broke the moment Round 4 moved the decision out of
   * the hook and into the pure `claimIntent`/`beginIntent` functions — the behaviour was
   * intact and the pattern no longer matched. A source pattern tests the shape of the
   * code, not what it does, so it fails for refactors and passes for real bugs. It is
   * replaced with the behaviour it was trying to describe.
   */
  {
    let minted = 0;
    const mint = () => {
      minted += 1;
      return `key-${minted}-AAAAAAAAAAAAAAAAAAAAAA`;
    };
    const intent: MutationIntent = {
      operation: "governance.request.STAFF_SUSPEND",
      targetId: "11111111-1111-4111-8111-111111111111",
      targetVersion: 6,
      bodyText: JSON.stringify({ reason: "Pipeline check: one key per intent." }),
    };
    const idle: IntentState = IDLE;

    // 1. idle → a key is minted, once.
    const first = claimIntent(idle, intent, mint);
    assert(first.ok === true, "An idle intent must be claimable");
    assert((minted as number) === 1, `Claiming an idle intent must mint exactly one key (minted ${minted})`);
    const firstKey = first.ok === true ? first.key : "";

    // 2. WHILE IN FLIGHT the same intent is refused — a double submit must not send
    //    twice, and must not mint a second key either.
    const inFlight = claimIntent(first.state, intent, mint);
    assert(inFlight.ok === false && inFlight.reason.includes("already being sent"),
      "A second claim while the first is in flight must be refused");
    assert((minted as number) === 1, `A refused claim must not mint a second key (minted ${minted})`);

    // 3. UNCERTAIN + the SAME intent → the ORIGINAL key is reused and nothing is minted.
    //    This is the exact-retry path that makes a lost response safe to reconcile.
    const uncertain: IntentState = { phase: "uncertain", key: firstKey, intent, attempts: 1 };
    const retried = claimIntent(uncertain, intent, mint);
    assert(retried.ok === true, "An exact retry of an uncertain intent must be allowed");
    assert(retried.ok === true && retried.key === firstKey, "An exact retry must reuse the ORIGINAL key");
    assert((minted as number) === 1, `An exact retry must not mint a key (minted ${minted})`);

    // 4. UNCERTAIN + a DIFFERENT RECORD → allowed, and mints exactly one new key. The
    //    operator is looking at another record and must not be trapped by the old one.
    const otherTarget: MutationIntent = { ...intent, targetId: "22222222-2222-4222-8222-222222222222" };
    const other = claimIntent(uncertain, otherTarget, mint);
    assert(other.ok === true, "A different target must be claimable while one is unresolved");
    assert((minted as number) === 2, `A new target must mint exactly one new key (minted ${minted})`);
    assert(other.ok === true && other.key !== firstKey, "A new target must not reuse the previous key");

    // 5. UNCERTAIN + the SAME record at a MOVED VERSION → HELD. A record that changed
    //    underneath an unresolved intent must be refetched, never silently re-keyed.
    const movedVersion: MutationIntent = { ...intent, targetVersion: 7 };
    const held = claimIntent(uncertain, movedVersion, mint);
    assert(held.ok === false, "A moved version under an unresolved intent must be refused");
    assert((minted as number) === 2, `A held claim must mint nothing (minted ${minted})`);

    // 6. And no refusal ever hands out a key.
    assert(held.ok === false && !("key" in held), "A refusal must not carry a key");
  }

  // Cancel carries no key at all: the client's send() only attaches what it is given.
  assert(/if \(options\.idempotencyKey\) headers\["Idempotency-Key"\] = options\.idempotencyKey;/.test(client),
    "send() must attach an Idempotency-Key only when the caller supplies one");
  const cancelCall = SRC("components/admin/a2/ApprovalCenterLive.tsx");
  const cancelBlock = cancelCall.slice(cancelCall.indexOf("const submitCancel"), cancelCall.indexOf("const pendingCount"));
  assert(!/idempotencyKey/.test(cancelBlock), "The cancel submit path must not send an Idempotency-Key");
  assert(/ifMatch: detail\.etag/.test(cancelBlock), "The cancel submit path must send the approval etag as If-Match");
  assert(/setCancelBusy\(true\)/.test(cancelBlock), "Cancel must disable its button while in flight — there is no replay to absorb a double submit");

  console.log(`  §2 PASS — keys are ${keyLength} characters, minted once per intent, reused only for an exact retry; cancel sends none and disables on submit`);
}

// ═══════════════════════════════════════ §3 STEP-UP CANCELLATION
{
  const ui = SRC("components/admin/a2/A2UI.tsx");
  // The dialog has exactly one exit that carries a token.
  const onAuthorizedCalls = [...ui.matchAll(/onAuthorized\(\{ stepUpToken/g)].length;
  assert(onAuthorizedCalls === 1, `The step-up dialog must call onAuthorized exactly once (found ${onAuthorizedCalls})`);
  // Cancel calls onCancel and nothing else.
  const cancelButton = /onClick=\{onCancel\}>[\s\S]{0,80}?Cancel/.exec(ui);
  assert(cancelButton, "The dialog must render a Cancel button wired to onCancel");
  assert(/onCancel: \(\) => void;/.test(ui), "The dialog takes onCancel as its own callback");

  /*
   * Cancelling the step-up must NOT release a key whose outcome is unknown.
   *
   * The previous form of this check asserted the OPPOSITE — it required an
   * unconditional `idempotency.end()` on cancel, which is precisely the defect Round 5
   * §5 required corrected: closing a dialog could clear a held intent and let a
   * possibly-applied mutation be sent again. The assertion is inverted, and it now
   * checks the actual rule rather than a literal statement.
   */
  const staff = SRC("components/admin/a2/StaffPermissionsLive.tsx");
  assert(/function useDialogClose\(/.test(staff), "The staff screens must close dialogs through the shared helper");
  assert(
    /if \(idempotency\.held\) \{[\s\S]{0,300}?\} else \{\s*idempotency\.end\(\);\s*\}/.test(staff),
    "Closing a dialog must release the key ONLY when no outcome is unresolved",
  );
  // No unguarded release anywhere on the cancel/close path.
  const unguardedStaff = [...staff.matchAll(/onCancel=\{\(\) => (?!closeDialog)[^}]*idempotency\.end\(\)/g)];
  assert(unguardedStaff.length === 0,
    `Every staff cancel path must go through closeDialog, not call end() directly (found ${unguardedStaff.length})`);

  const approvals = SRC("components/admin/a2/ApprovalCenterLive.tsx");
  assert(/if \(!idempotency\.held\) idempotency\.end\(\);/.test(approvals),
    "The approval dialog must release the key only when it is not held");
  assert(!/onCancel=\{\(\) => \{ idempotency\.end\(\); onClose\(\); \}\}/.test(approvals),
    "The approval dialog must not clear uncertainty on close");

  // The token is never persisted.
  for (const path of ["lib/admin-api/a2-client.ts", "components/admin/a2/A2UI.tsx", "components/admin/a2/StaffPermissionsLive.tsx", "components/admin/a2/ApprovalCenterLive.tsx"]) {
    const source = SRC(path);
    // Strip comments first: the module's own prose explains that it does NOT use
    // storage, and a naive grep would fail on the explanation.
    const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
    assert(!/localStorage|sessionStorage/.test(code), `${path} must not touch browser storage — a step-up token must never be persisted`);
    assert(!/document\.cookie\s*=/.test(code), `${path} must not write a cookie`);
    assert(!/stepUpToken[\s\S]{0,40}(searchParams|location\.)/.test(code), `${path} must not put a token in a URL`);
  }

  console.log("  §3 PASS — one token-bearing exit; cancel submits nothing; no token touches storage, a cookie or a URL");
}

// ═══════════════════════════════════════ §4 VERSION HANDLING
{
  const stale = classifyA2Error(409, { error: { code: "RESOURCE_VERSION_STALE", context: { currentVersion: 7 } } });
  assert(stale.kind === "refetch", "A stale version must be classified as refetch");
  assert(requiresRefetch(stale), "A stale version must require a refetch");
  assert(stale.currentVersion === 7, "The current version must reach the UI");
  assert(!stale.retrySameIntent, "A stale version must NOT be retried with the same intent");

  const precondition = classifyA2Error(428, { error: { code: "PRECONDITION_REQUIRED" } });
  assert(precondition.kind === "refetch", "A missing If-Match must be a refetch, not a validation error");

  // 412 and 410 are NOT A2 responses — an unexpected one must fail safely, never retry.
  const unexpected412 = classifyA2Error(412, { error: { code: "PRECONDITION_FAILED" } });
  assert(unexpected412.kind === "unknown", "An unexpected 412 must not be treated as a known A2 outcome");
  const unexpected410 = classifyA2Error(410, { error: { code: "GONE" } });
  assert(unexpected410.kind === "unknown", "410 must not be mapped to APPROVAL_EXPIRED — A2 uses 409");

  // A stale approval is terminal for that request: create a new one.
  const expired = classifyA2Error(409, { error: { code: "APPROVAL_EXPIRED" } });
  assert(expired.kind === "terminal" && !expired.retrySameIntent, "APPROVAL_EXPIRED must not invite a retry");

  // The UI refetches rather than retrying.
  const staff = SRC("components/admin/a2/StaffPermissionsLive.tsx");
  assert(/if \(view\.kind === "refetch"\) refreshRecord\(\);/.test(staff), "A refetch-kind error must reload the record");
  assert(!/retry\(\)/.test(staff), "There must be no automatic retry of a mutation");

  // The network-error advice differs for the non-idempotent operation.
  const idem = networkErrorView(true);
  const nonIdem = networkErrorView(false);
  assert(idem.retrySameIntent === true, "An idempotent operation may be retried with the same key");
  assert(nonIdem.retrySameIntent === false, "A non-idempotent operation must not invite a retry");
  assert(/check whether the change was applied/.test(nonIdem.action ?? ""), "The non-idempotent advice must be to check before retrying");

  console.log("  §4 PASS — stale→refetch, 428→refetch, 412/410 unrecognised, expired→terminal, no automatic mutation retry, cancel advice differs");
}

// ═══════════════════════════════════════ §5 BODY INTEGRITY
{
  // The step-up is bound to the exact bytes; the BFF forwards the RECEIVED text.
  const body = SRC("lib/admin-api/a2-body.ts");
  assert(/return \{ ok: true, text, parsed: record \};/.test(body), "The body reader must return the ORIGINAL text, not a re-serialisation");
  assert(!/JSON\.stringify\(cleaned\)/.test(body), "The A2 body reader must not rebuild the body the way A1's re-serialiser does");

  const client = SRC("lib/admin-api/a2-client.ts");
  assert(/crypto\.subtle\.digest\("SHA-256"/.test(client), "The digest must be computed with Web Crypto SHA-256");
  assert(/body: options\.method === "POST" \? options\.bodyText \?\? "\{\}" : undefined/.test(client),
    "The client must send the SAME bodyText string it hashed");

  // A round trip: what the client serialises is what the validator accepts.
  const fields = {
    recoveryAuthorizationId: "c4d5e6f7-a8b9-4c1d-8e2f-3a4b5c6d7e8f",
    identityVerification: { method: "CALLBACK_REGISTERED_PHONE", reference: "CASE-2026-0142" },
    identityVerified: true,
    reason: "Verified identity by calling the registered number on file.",
  };
  const text = serializeA2Body("staffRecoveryAuthorize", fields);
  const parsed = JSON.parse(text) as Record<string, unknown>;
  assert(validateFields("staffRecoveryAuthorize", parsed) === null, "The serialised body must validate");
  // Re-serialising the parsed body gives byte-identical output: the digest is stable.
  assert(serializeA2Body("staffRecoveryAuthorize", parsed) === text, "Serialisation must be idempotent, or a retry would hash different bytes");

  // Every A2 operation's serialiser emits only allow-listed keys.
  for (const op of A2_OPERATIONS) {
    if (op.method === "GET") continue;
    const allowed = A2_BODY_FIELDS[op.id] ?? [];
    const sample = Object.fromEntries(allowed.map((key) => [key, "x"]));
    const emitted = JSON.parse(serializeA2Body(op.id, sample)) as Record<string, unknown>;
    for (const key of Object.keys(emitted)) {
      assert(allowed.includes(key), `${op.id} emitted a key outside its allow-list: ${key}`);
    }
  }

  console.log("  §5 PASS — the hashed bytes are the forwarded bytes, serialisation is idempotent, and no operation can emit an undeclared field");
}

// ═══════════════════════════════════════ §6 PIPELINE ORDER
{
  const bff = SRC("lib/admin-api/a2-bff.ts");
  // Release gate before the operation is resolved, and the client-IP check before
  // anything is signed.
  const gateIndex = bff.indexOf("readReleaseGates().ok");
  const opIndex = bff.indexOf("getA2Operation(input.operation)");
  const ipIndex = bff.indexOf("resolveClientIpFromHeaders");
  const signIndex = bff.indexOf("await callAdmin(");
  assert(gateIndex > -1 && opIndex > -1 && ipIndex > -1 && signIndex > -1, "The pipeline must contain all four stages");
  assert(gateIndex < opIndex, "The release gate must run BEFORE the operation is resolved");
  assert(ipIndex < signIndex, "The client-IP verdict must be established BEFORE anything is signed");
  assert(bff.indexOf("adminBffHostDenial") < gateIndex, "The host policy must run before the release gate");

  // Same-origin and CSRF before the credential.
  // Measured from the HANDLER, not from the import line at the top of the file.
  const handlerAt = bff.indexOf("export async function handleA2Request");
  assert(handlerAt > -1, "The pipeline handler must exist");
  const sameOriginAt = bff.indexOf("!sameOrigin(request)", handlerAt);
  const csrfAt = bff.indexOf("csrfVerdict(request)", handlerAt);
  const credentialAt = bff.indexOf("credentialCookieName(\"session\")", handlerAt);
  assert(sameOriginAt > handlerAt && csrfAt > handlerAt && credentialAt > handlerAt, "The handler must contain the origin, CSRF and credential checks");
  assert(sameOriginAt < credentialAt, "Same-origin must be checked before the credential");
  assert(csrfAt < credentialAt, "CSRF must be checked before the credential");

  // No cookie is relayed from any A2 response.
  assert(!/relaysCookies|response\.cookies\.set/.test(bff), "No A2 operation may relay a Set-Cookie — none establishes a session");

  // Every A2 operation is a session operation, which the pipeline hard-codes.
  assert(/credentialCookieName\("session"\)/.test(bff), "A2 operations must require the staff session cookie");

  console.log("  §6 PASS — host policy → release gate → operation → client IP → same-origin → CSRF → credential → body → headers → sign; no cookie relay");
}

console.log("\nA2 pipeline and behaviour: PASS");
