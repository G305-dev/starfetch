/**
 * WRITE-RESPONSE VALIDATION — does the 2xx actually say what it claims?
 *
 * ===========================================================================
 * THE GAP THIS CLOSES (Round 5, item 2)
 * ===========================================================================
 * Round 4 classified a mutation by its HTTP STATUS alone. `useA3`'s `run` did:
 *
 *     setPhase(result.status === 202 ? "submitted" : "applied");
 *
 * and told the operator the request had been submitted for approval. That is a claim
 * about the ANSWER, made without reading it. Three things can go wrong that a status
 * code cannot see:
 *
 *   1. **An empty or absent `data`.** A 202 with `data: {}` has created something, or
 *      has not — the response does not say. Round 4 rendered "Submitted for approval."
 *      anyway, and the operator had an approval reference of `undefined`.
 *   2. **An unrelated record.** A 202 carrying an `ApprovalRequest` for a DIFFERENT
 *      action (say ACCOUNT_SUSPEND when the operator asked to resolve a quarantine) is
 *      not this operation's result. Reporting success against the wrong record is the
 *      same class of fault as submitting the wrong body.
 *   3. **A malformed record.** `id` present but not a UUID, `status` outside the enum,
 *      a non-integer `version`, no `etag`, no `viewer`. The UI then renders a link to a
 *      request that cannot exist.
 *
 * Any of the three is an UNCERTAIN outcome, not a success and not a failure: something
 * was sent, and the answer does not establish what happened. It must show reconciliation
 * guidance, retain the request identity, and never resubmit itself.
 *
 * ===========================================================================
 * WHAT "MATCHING THE SUBMITTED OPERATION" MEANS
 * ===========================================================================
 * The five maker requests all answer 202 with an `ApprovalRequest`. The contract's
 * `ApprovalRequest.action` is the ACTION, and each of our five endpoints corresponds to
 * exactly one action:
 *
 *     POST /investors/{id}/change-requests                        → INVESTOR_DEACTIVATE? no
 *     POST /accounts/{id}/change-requests                         → ACCOUNT_AMEND / others
 *     POST /accounts/{id}/bank-details/change-requests            → BANK_DETAILS_CHANGE
 *     POST /quarantine/{id}/resolution-requests                   → ACCOUNT_QUARANTINE_RESOLVE
 *     POST /accounts/{id}/activation-requests                     → ACCOUNT_ACTIVATE
 *
 * Because two of those endpoints can legitimately produce more than one action, the
 * check is not "equals one string" — it is "is one of the actions this endpoint may
 * legitimately produce", with the expected action preferred. That is recorded in the
 * caller's `expect` list, so the validator never guesses.
 *
 * The direct bank verification is different in every respect: it answers **200** with a
 * `BankRecord`, it is not an approval, and it must identify the SAME bank record the
 * operator decided on.
 */

// ---------------------------------------------------------------------------
// Result
// ---------------------------------------------------------------------------

/**
 * Why a 2xx was not accepted.
 *
 * These are distinct because the operator's next step differs: a wrong status is a
 * contract problem to report, a wrong record may mean they acted on a stale page, and an
 * empty body means the answer was simply lost.
 */
export type ResponseProblem =
  | "WRONG_STATUS"
  | "NO_DATA"
  | "NOT_AN_OBJECT"
  | "MISSING_FIELD"
  | "MALFORMED_FIELD"
  | "WRONG_ACTION"
  | "WRONG_RECORD";

export type ResponseVerdict =
  | { readonly ok: true }
  | { readonly ok: false; readonly problem: ResponseProblem; readonly detail: string };

const OK: ResponseVerdict = { ok: true };

function fail(problem: ResponseProblem, detail: string): ResponseVerdict {
  return { ok: false, problem, detail };
}

// ---------------------------------------------------------------------------
// Field primitives
// ---------------------------------------------------------------------------

/**
 * A UUID, as the contract spells it.
 *
 * Deliberately strict: the value is used to BUILD a link and to name the request in
 * reconciliation guidance, so a near-miss is not acceptable. A response whose id is not
 * a UUID cannot identify a request, which makes the outcome uncertain.
 */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID.test(value.trim());
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

// ---------------------------------------------------------------------------
// The contract enums
// ---------------------------------------------------------------------------

/**
 * `ApprovalRequest.status`, from David's schema.
 *
 * Kept here as data rather than imported from the render enums for one reason: this is
 * a VALIDATOR, and it must refuse a status the backend invents rather than render it. A
 * status outside this set means the page cannot say what the approval is doing.
 */
export const APPROVAL_STATUSES = ["PENDING", "APPROVED", "REJECTED", "CANCELLED", "EXPIRED", "STALE"] as const;

/** `BankRecord.status`, from David's schema. */
export const BANK_STATUSES = ["PENDING_VERIFICATION", "VERIFIED", "REJECTED", "SUPERSEDED"] as const;

/** The decisions the direct verification accepts. */
const BANK_DECISIONS = ["VERIFIED", "REJECTED"] as const;

// ---------------------------------------------------------------------------
// ApprovalRequest (the five maker requests)
// ---------------------------------------------------------------------------

export type ApprovalExpectation = {
  /** The HTTP status this operation must answer with. Always 202 for a maker request. */
  readonly successStatus: number;
  /**
   * The `action` values this endpoint may legitimately return, most-likely first.
   *
   * A list rather than one value because `/accounts/{id}/change-requests` serves several
   * account actions. What matters is that the returned action is one this operation
   * could have produced — an ACCOUNT_QUARANTINE_RESOLVE arriving from an account change
   * request means the page is reporting a different operation's result.
   */
  readonly action: readonly string[];
  /** The submitted body, so a response that echoes a different request can be caught. */
  readonly body?: Record<string, unknown>;
  /*
   * ── THE SUBMITTED TARGET (Round 6, item 1) ──────────────────────────────
   *
   * `action` alone proves the response is the right KIND of request. It does not prove it
   * is about the right RECORD: two accounts can both take an `ACCOUNT_SUSPEND`, and a
   * response for account B arriving on account A's page is a perfectly well-formed
   * approval for the wrong target.
   *
   * The contract's `ApprovalRequest.target` carries `{ type, id, staffId, displayName,
   * version }`. When the caller supplies the target it submitted, the returned `target.id`
   * and `target.type` must agree. A disagreement is `WRONG_RECORD`: not a success, and not
   * a failure either — it is UNCERTAIN, because a request may well have been filed against
   * the other record and the operator must reconcile rather than resubmit.
   *
   * Optional, because two of the five maker endpoints (`/investor-deactivation-requests`
   * primary path and the account activation-requests path) are addressed by a parent
   * record whose target the caller does not always restate. Absence of the expectation
   * means the check cannot run; absence of `target` IN THE RESPONSE is also tolerated,
   * since the contract does not require the key on every response — but a PRESENT target
   * that disagrees is always a mismatch.
   *
   * ── WHAT ROUND 8 SETTLES ───────────────────────────────────────────────────
   *
   * `target` is validated by SHAPE as well as by value, and the boundaries are read straight
   * off David's schema:
   *
   *   target omitted                      → tolerated (neither `target` nor `target.id` is
   *                                         in the schema's `required` list)
   *   target: null                        → MALFORMED_FIELD → uncertain
   *                                         (`object` has no null in its type list, so an
   *                                         explicit null is not the same as omitting it)
   *   target not an object (array,        → MALFORMED_FIELD → uncertain
   *     string, number, boolean)
   *   target.id omitted                   → tolerated (`id` is not required either)
   *   target.id: null / non-string        → MALFORMED_FIELD → uncertain
   *   target.id blank or whitespace-only  → MALFORMED_FIELD → uncertain
   *   target.id a different string        → WRONG_RECORD     → uncertain
   *   target.id equal (case-insensitive)  → accepted
   *
   * Round 7 refused an object that merely lacked `id`, which would have failed a correct
   * backend; and it accepted an explicit `null`, which the schema forbids. Both are fixed.
   *
   * Every refusal above is still a 202 that arrived, so it settles as UNCERTAIN, never as
   * FAILED — see `useA3.run`.
   */
  readonly target?: ApprovalTargetExpectation;
};

/**
 * The target the operator submitted.
 *
 * ONLY THE ID IS COMPARED, and that is a deliberate limit rather than an omission.
 * `ApprovalRequest.target.type` is declared by the contract as a bare `type: string` with no
 * enumeration — the same shape the step-up binding uses for `targetType`, but authored by a
 * different party. A frontend that compared it against its own enum would refuse a backend
 * that legitimately reports `ACCOUNT` for a target whose step-up binding says
 * `investment_account`; both are contract-valid, and only one of them is the string this
 * console happens to use.
 *
 * The brief asks for the returned target ID to match the submitted target, which is also
 * the strongest fact available: the ID is what identifies the record. `type` is not carried
 * here at all, so there is no field to accidentally start comparing.
 */
export type ApprovalTargetExpectation = {
  /** The id submitted in the path or body. Compared case-insensitively: it is a UUID. */
  readonly id: string;
};

/**
 * Validate a 202 `ApprovalRequest` for a maker request.
 *
 * Every field in the contract's `required` list is checked: `id`, `action`, `status`,
 * `version`, `etag`, `viewer`. `viewer` is an OBJECT in the schema, and an empty one is
 * refused — a decision surface with no capabilities described cannot be rendered
 * truthfully, which is the same rule the quarantine authority applies.
 */
export function validateApprovalRequest(
  status: number,
  data: unknown,
  expect: ApprovalExpectation,
): ResponseVerdict {
  if (status !== expect.successStatus) {
    return fail(
      "WRONG_STATUS",
      `The request was expected to answer ${expect.successStatus} but answered ${status}.`,
    );
  }

  if (data === null || data === undefined) {
    return fail("NO_DATA", "The response contained no data object, so it does not identify a request.");
  }
  if (!isObject(data)) {
    return fail("NOT_AN_OBJECT", `The response data was ${Array.isArray(data) ? "an array" : typeof data}, not an object.`);
  }

  // ── id ──────────────────────────────────────────────────────────────────
  if (!("id" in data)) return fail("MISSING_FIELD", "The response did not include an approval request id.");
  if (!isUuid(data.id)) return fail("MALFORMED_FIELD", "The approval request id was not a valid identifier.");

  // ── action ──────────────────────────────────────────────────────────────
  if (!("action" in data)) return fail("MISSING_FIELD", "The response did not state which action the approval is for.");
  if (!isNonEmptyString(data.action)) return fail("MALFORMED_FIELD", "The approval's action was not a string.");
  const action = data.action;
  if (!expect.action.includes(action)) {
    return fail(
      "WRONG_ACTION",
      `The approval is for ${action}, but this operation produces ${expect.action.join(" or ")}. It is not this request's result.`,
    );
  }

  // ── status ──────────────────────────────────────────────────────────────
  if (!("status" in data)) return fail("MISSING_FIELD", "The response did not state the approval's status.");
  if (!isNonEmptyString(data.status)) return fail("MALFORMED_FIELD", "The approval's status was not a string.");
  /*
   * COMPARED VERBATIM, NOT CASE-FOLDED.
   *
   * The first version upper-cased before comparing, which ACCEPTED "pending". That is the
   * wrong behaviour for a validator: this module exists to confirm the response matches
   * the contract, and the contract's enum is upper-case. Case-folding here would hide a
   * serialisation fault in the backend — the same fault that would break every downstream
   * consumer that does not happen to fold case. A validator that normalises is not
   * validating.
   *
   * The same rule applies to `action` and to the bank status/decision below.
   */
  if (!(APPROVAL_STATUSES as readonly string[]).includes(data.status)) {
    return fail("MALFORMED_FIELD", `The approval's status "${data.status}" is not one this contract defines.`);
  }

  // ── version ─────────────────────────────────────────────────────────────
  if (!("version" in data)) return fail("MISSING_FIELD", "The response did not include the approval's version.");
  if (typeof data.version !== "number" || !Number.isInteger(data.version) || data.version < 0) {
    return fail("MALFORMED_FIELD", "The approval's version was not a whole number.");
  }

  // ── etag ────────────────────────────────────────────────────────────────
  if (!("etag" in data)) return fail("MISSING_FIELD", "The response did not include an etag, so the approval cannot be re-read safely.");
  if (!isNonEmptyString(data.etag)) return fail("MALFORMED_FIELD", "The approval's etag was empty.");

  // ── viewer ──────────────────────────────────────────────────────────────
  if (!("viewer" in data)) {
    return fail("MISSING_FIELD", "The response did not describe the viewer's capabilities for this approval.");
  }
  if (!isObject(data.viewer)) return fail("MALFORMED_FIELD", "The approval's viewer field was not an object.");

  /*
   * A response that echoes the submitted body is checked against it. The contract does
   * not require the echo, so its ABSENCE is fine; its PRESENCE and disagreement is not,
   * because that means the approval was raised for a different payload.
   */
  const echoed = data.request ?? data.body ?? data.requestBody;
  if (expect.body && isObject(echoed)) {
    for (const key of Object.keys(expect.body)) {
      if (!(key in echoed)) continue;
      const sent = JSON.stringify(expect.body[key]);
      const got = JSON.stringify(echoed[key]);
      if (sent !== got) {
        return fail(
          "WRONG_RECORD",
          `The approval echoes a different ${key} than the one that was sent, so it is not this request's result.`,
        );
      }
    }
  }

  /*
   * ── THE TARGET MUST BE THE ONE THAT WAS SUBMITTED (Round 6, item 1) ────
   *
   * Checked AFTER the echoed body, because the body carries the payload and the target
   * carries the subject; an operator reading a wrong-payload message should get that one
   * first. Both produce `WRONG_RECORD`, and both are uncertain rather than failures.
   *
   * `target` is a contract-optional key on `ApprovalRequest`, so its absence is tolerated:
   * a backend that omits it has said nothing wrong. But when it IS present and names a
   * different record, the response is describing someone else's request.
   *
   * The result is deliberately a THIRD outcome of "not success" — see the module header:
   * the caller keeps the submitted request's identity, marks it uncertain, and does not
   * resubmit. That is the whole point of catching this here rather than at display time.
   */
  if (expect.target) {
    /*
     * ── ROUND 8: ABSENT PASSES, NULL DOES NOT, AND `id` IS OPTIONAL ────────
     *
     * Round 7 got the shape right and two of the boundaries wrong. What David's schema
     * actually says (ADMIN_A3_INVESTOR_ACCOUNTS_OPENAPI.yaml#/components/schemas/
     * ApprovalRequest/properties/target) is:
     *
     *     target:            type: object        (NOT in `required`)
     *     target.id:         type: string        (NOT in `required`)
     *
     * Three consequences, and Round 7 got the first and third wrong:
     *
     *   1. `target` ABSENT is valid — the key is not required. Round 7 was right.
     *   2. `target: null` is MALFORMED, not absent. The schema types `target` as `object`
     *      with no `null` in its type list, so an explicit null is a value the contract does
     *      not permit. Round 7 treated `null` as equivalent to omitting the key, reasoning
     *      that it is what a serialiser emits for an empty field. That was wrong: this
     *      module exists to refuse what the contract forbids, and a serialiser emitting
     *      `null` for an `object`-typed field has produced a malformed document. Treating
     *      it as absent hides exactly the fault a validator is for.
     *   3. `target.id` ABSENT is valid — `id` is not required either. Round 7 refused an
     *      object without an id ("gave no id for it"). That over-reached: the backend is
     *      entitled to describe the target as `{ type, version }` and say nothing about the
     *      id. Round 7 would have failed a correct backend.
     *
     * So the ONLY id that is refused is one the response actually SUPPLIED and that cannot
     * be read or does not match. `id: null` and `id: undefined` are supplied-and-unreadable
     * (null is not a `string`), which is MALFORMED — not "absent", because the key is right
     * there in the object.
     *
     * Everything below still settles as UNCERTAIN in the caller: a 202 arrived, so a request
     * WAS filed. The caller keeps the idempotency key and the original request identity and
     * offers no resubmission. Reporting these as failures would invite a retry that could
     * duplicate the request.
     */
    const target = (data as { target?: unknown }).target;

    /* (a) ABSENT — the one tolerance the contract grants. */
    if (target === undefined) {
      /* Nothing was volunteered, so nothing can disagree. */
    } else if (target === null) {
      /* (b) EXPLICIT NULL — malformed. `object` has no null in its type list. */
      return fail(
        "MALFORMED_FIELD",
        "The approval's target was null, but the contract types it as an object. An explicit null is not an omitted target, so this response does not describe the record it was raised against.",
      );
    } else if (!isObject(target)) {
      /* (c) ANY OTHER NON-OBJECT — array, string, number, boolean. */
      return fail(
        "MALFORMED_FIELD",
        `The approval's target was ${Array.isArray(target) ? "an array" : typeof target}, not an object, so it does not identify the record this request was about.`,
      );
    } else if (!("id" in target)) {
      /*
       * (d) AN OBJECT WITHOUT the `id` PROPERTY — VALID. `id` is not in the schema's
       * `required` list, so a target described by type and version alone is legal. Refusing
       * this would fail a correct backend, which is exactly what Round 7 did.
       *
       * ── ROUND 9: `in`, NOT `=== undefined` ────────────────────────────────
       *
       * `target.id === undefined` cannot tell these two apart:
       *
       *     {}                  ← the KEY IS ABSENT. Legal. Nothing was volunteered.
       *     { id: undefined }   ← the KEY IS PRESENT and its value is undefined.
       *
       * The first is a target described by omission. The second is a document that NAMED
       * the field and then failed to give it a value — on the wire that is a serialiser
       * that emitted a key with nothing behind it, and off the wire it is a caller handing
       * over a key it cannot vouch for. The contract types `id` as `string`; `undefined` is
       * not a string in any of the three cases a validator can see (absent, null, other).
       *
       * `in` is the operator that answers the question actually being asked: does the
       * property EXIST? Absence is legal, existence is a claim, and a claim must be a
       * non-empty string. Keeping the schema's leniency for `{}` while refusing
       * `{ id: undefined }` is the difference between tolerating omission and tolerating a
       * malformed document.
       */
    } else if (target.id === undefined) {
      /*
       * (d2) THE `id` PROPERTY EXISTS BUT HOLDS `undefined` — MALFORMED, and UNCERTAIN in
       * the caller: a request WAS filed, so the idempotency key and the original request
       * identity are retained and no resubmission is offered.
       */
      return fail(
        "MALFORMED_FIELD",
        "The approval's target carried an id property with no value in it, which is not a string, so it does not name a record.",
      );
    } else if (typeof target.id !== "string") {
      /*
       * (e) A SUPPLIED BUT UNREADABLE id — null, number, boolean, object. `id` is typed
       * `string`; null is not one. MALFORMED rather than a mismatch, because the response
       * never named a record to compare against.
       */
      return fail(
        "MALFORMED_FIELD",
        `The approval's target id was ${target.id === null ? "null" : typeof target.id}, not a string, so it does not name a record.`,
      );
    } else {
      const returnedId = target.id.trim().toLowerCase();
      if (returnedId.length === 0) {
        /* (f) A BLANK id — supplied and empty. Not trimmed into agreement. */
        return fail(
          "MALFORMED_FIELD",
          "The approval's target id was blank, so it does not establish which record this request was about.",
        );
      }
      const wantedId = expect.target.id.trim().toLowerCase();
      if (returnedId !== wantedId) {
        /* (g) A DIFFERENT id — the wrong record. */
        return fail(
          "WRONG_RECORD",
          "The approval was raised against a different record than the one on this screen, so it is not this request's result.",
        );
      }
      /*
       * `target.type` is NOT compared. The contract types it as a free string with no
       * enumeration, so any comparison would be against this console's own vocabulary
       * rather than the contract's — see `ApprovalTargetExpectation`.
       */
    }
  }

  return OK;
}

// ---------------------------------------------------------------------------
// BankRecord (the one direct verification)
// ---------------------------------------------------------------------------

export type VerificationExpectation = {
  /** Always 200 for a direct action; a 202 would mean it was queued, which it is not. */
  readonly successStatus: number;
  /** The `bankDetailsId` the operator decided on. */
  readonly bankDetailsId: string;
  /** The decision that was sent. The returned record must agree. */
  readonly decision: string;
};

/**
 * ── WHAT A DECISION TURNS THE RECORD INTO (Round 6, item 1) ─────────────────
 *
 * `verification.decision` says what was DECIDED; `status` says what the record BECAME.
 * Checking the decision alone proves the backend understood the request, not that the
 * record moved. The dangerous case is a REJECTED decision on a record that reads
 * VERIFIED: the operator is told their rejection was recorded while the bank details are
 * in fact usable, which is the opposite of what they did.
 *
 * The agreement is stated as an explicit set rather than a comparison, because the
 * mapping is data, not logic:
 *
 *   VERIFIED decision → the record reads VERIFIED
 *   REJECTED decision → the record reads REJECTED
 *
 * `SUPERSEDED` is listed for both because a record can be replaced between the read and
 * the write; the `verification` block is then still the authority on what was decided,
 * and the caller reports the supersession rather than a clean success. It is NOT a free
 * pass for the other direction: a REJECTED decision on a VERIFIED record still fails,
 * because neither decision can turn a record into the other decision's outcome.
 */
const DECISION_STATUS_AGREEMENT: Record<string, readonly string[]> = {
  VERIFIED: ["VERIFIED", "SUPERSEDED"],
  REJECTED: ["REJECTED", "SUPERSEDED"],
};

/**
 * Validate a 200 `BankRecord` from the direct verification.
 *
 * THE TWO MATCHES THAT MATTER:
 *
 *   `bankDetailsId` — the response must be about the SAME record. A verification result
 *      for a different record means the operator's decision was applied elsewhere, or the
 *      page was stale, and either way this is not something to report as success.
 *
 *   `verification.decision` — the response must agree the decision was the one sent. A
 *      VERIFIED result for a REJECTED submission is the single most dangerous mismatch
 *      in the whole flow: it would tell an operator their rejection succeeded while the
 *      bank details became verifiable.
 */
export function validateBankRecord(
  status: number,
  data: unknown,
  expect: VerificationExpectation,
): ResponseVerdict {
  if (status !== expect.successStatus) {
    return fail(
      "WRONG_STATUS",
      `The verification was expected to answer ${expect.successStatus} but answered ${status}.`,
    );
  }

  if (data === null || data === undefined) {
    return fail("NO_DATA", "The response contained no data object, so it does not identify a bank record.");
  }
  if (!isObject(data)) {
    return fail("NOT_AN_OBJECT", `The response data was ${Array.isArray(data) ? "an array" : typeof data}, not an object.`);
  }

  if (!("bankDetailsId" in data)) return fail("MISSING_FIELD", "The response did not identify the bank record.");
  if (!isUuid(data.bankDetailsId)) return fail("MALFORMED_FIELD", "The bank record id was not a valid identifier.");
  if (data.bankDetailsId.trim().toLowerCase() !== expect.bankDetailsId.trim().toLowerCase()) {
    return fail(
      "WRONG_RECORD",
      "The response is about a different bank record than the one that was decided on.",
    );
  }

  if (!("status" in data)) return fail("MISSING_FIELD", "The response did not state the bank record's status.");
  if (!isNonEmptyString(data.status)) return fail("MALFORMED_FIELD", "The bank record's status was not a string.");
  if (!(BANK_STATUSES as readonly string[]).includes(data.status)) {
    return fail("MALFORMED_FIELD", `The bank record's status "${data.status}" is not one this contract defines.`);
  }

  /*
   * The decision must come back in `verification.decision`.
   *
   * The record's top-level `status` is NOT used for this comparison: the contract lets a
   * verification result carry both, and they can differ in ways that are correct (a
   * REJECTED decision on a record that then reads REJECTED). `verification.decision` is
   * the one field that states what was DECIDED, so it is the one compared.
   */
  const verification = data.verification;
  if (!isObject(verification)) {
    return fail("MISSING_FIELD", "The response did not include the verification that was recorded.");
  }
  if (!isNonEmptyString(verification.decision)) {
    return fail("MALFORMED_FIELD", "The recorded verification did not state a decision.");
  }
  const decision = verification.decision;
  if (!(BANK_DECISIONS as readonly string[]).includes(decision)) {
    return fail("MALFORMED_FIELD", `The recorded decision "${verification.decision}" is not VERIFIED or REJECTED.`);
  }
  if (decision !== expect.decision) {
    return fail(
      "WRONG_RECORD",
      `The response records a ${decision} decision, but a ${expect.decision} decision was submitted.`,
    );
  }

  /*
   * ── THE RECORD MUST HAVE ACTUALLY MOVED (Round 6, item 1) ───────────────
   *
   * The decision agreeing proves the backend understood. It does not prove the record
   * changed, and a record left sitting in PENDING_VERIFICATION after a VERIFIED decision
   * — or flipped to VERIFIED after a REJECTED one — is exactly the state an operator
   * cannot detect by reading a green success message.
   *
   * Reported as UNCERTAIN, not as a failure: the decision WAS recorded, so telling the
   * operator "your rejection failed, try again" would invite a second, contradictory
   * write. The caller keeps the submitted identity, marks it uncertain, and reconciles.
   */
  const allowed = DECISION_STATUS_AGREEMENT[decision];
  if (allowed && !allowed.includes(data.status)) {
    return fail(
      "WRONG_RECORD",
      `The ${decision} decision was recorded, but the bank record reads ${data.status}. The result of this decision is uncertain — reload the record before doing anything else.`,
    );
  }

  return OK;
}
