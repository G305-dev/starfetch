# A3 CONTRACT DELTA — the discrepancies found between the provisional 1.0.0-a3 document and the references

Every entry below was found by reading the supplied OpenAPI document against the
controller, the constants file and the service, all of which are in the task pack. Each
one records **what the frontend does now**, so that when David's corrected document
arrives the diff is mechanical rather than archaeological.

Nothing here is guessed. Where the two sources disagree and the frontend cannot tell
which is authoritative, the frontend follows the document it was given and says so.

## ROUND 3 — status of every entry against `1.1.0-a3c`

The contract was corrected and reissued as **`1.1.0-a3c`**, which is now authoritative
and is installed verbatim at `fixtures/contracts/ADMIN_A3_INVESTOR_ACCOUNTS_OPENAPI.yaml`.
Nothing in the document has been edited to suit this frontend.

| Entry | Status after `1.1.0-a3c` |
|---|---|
| D1 (`blockers` are strings) | **CLOSED** — the document now says `type: string`; labels come from the document |
| D2 (open code set) | Open by design — 30 documented codes, unknown codes use the document's fallback and stay blocking |
| D3 (optional `If-Match`) | **REVERSED** — `If-Match` is now REQUIRED; Round 2 was wrong |
| D4–D9 | Confirmed; D6 and D7 gained `totalsCurrency` / `multiCurrency` fields |
| D10 (`actorKind` absent) | **DELETED — the field exists.** See the note where D10 used to be |
| D11 (four `/dashboard/*` endpoints) | Still open; reported to David |
| D12–D14 | Confirmed unchanged |
| D15.3 (A2 action→target pairing) | Still open; reported to David |
| D16–D19 | Confirmed unchanged |

Removed in Round 3 because David resolved them: the blocker `{code,message}`
object-shape claim, the "`If-Match` optional on bank adoption" claim, and the
`actorKind` gap. The gate now forbids the first two from reappearing and §8.5 forbids
the third.

---

## D1 — `blockers` is an array of plain STRINGS — CONFIRMED BY `1.1.0-a3c`

**Status: CLOSED.** Round 2 reported this as a document/service mismatch. David's
corrected document now types `blockers` as `type: string` everywhere, so the
document, the service and this frontend agree.

**What the frontend does:** `normalizeBlockers()` still accepts a string or a `{code}`
object, because a rolling deploy can briefly put an older payload in front of a newer
build. A string is the contract path; the object form is tolerated legacy, never
emitted.

**What changed in Round 3:** the LABELS are no longer ours. `1.1.0-a3c` publishes
`x-starfetch-blocker-labels` (30 codes) and `x-starfetch-blocker-fallback-label`, and
`BLOCKER_LABELS` is generated from that block verbatim. Gate §17.10 asserts
bidirectional parity — every documented code has our identical text, and we define no
code the document does not. An unknown code renders the contract's own fallback
("This action is not available right now.") and stays BLOCKING.

---

## D2 — the blocker codes are an open set, not a closed enum

**Document:** the `blockers` items are an enum of 30 values in `1.1.0-a3c` (26 in
`1.0.0-a3`).

**Frontend behaviour:** all 30 have the document's own label in `BLOCKER_LABELS`. An
**unknown** code is still shown, with the contract's fallback label, rather than being
dropped or coerced to a known one. §17.10 of the A3 gate asserts this in both
directions.

**Why it matters:** a backend that adds a 27th code must not produce a silently blank
reason list, because the operator would see a refusal with no explanation.

---

## D3 — `If-Match` on `bank-details change-requests` is REQUIRED — REVERSED in `1.1.0-a3c`

**Status: REVERSED. Round 2 had this wrong.**

Round 2 modelled this one operation with `ifMatch: "optional"` on the strength of
`1.0.0-a3`, which used `IfMatchOptional` and bound the current account version when the
header was absent.

`1.1.0-a3c` requires it: the header is mandatory and an absent one is `428
PRECONDITION_REQUIRED`. The optional-header state is gone from the operation table
entirely — there is no longer any operation with an optional `If-Match`, which gate §2
asserts (`exactly one operation may declare an optional If-Match, found 0` was the
failing assertion that proved the change took effect).

**Why the correction is right, not just a contract change:** adopting bank details is
the step that replaces the account's bank record. Without a version precondition, a
maker who loaded the page before a concurrent suspend/reopen could adopt onto a stale
read and silently overwrite a decision someone else made. Requiring the header makes
that race fail loudly as `409 RESOURCE_VERSION_STALE`, which the UI turns into a
refetch rather than a retry.

**Frontend behaviour:** the client always sends the account version as a quoted entity
tag (`"<version>"`), unconditionally.

---

## D4 — `availableActions` on the investor detail is keyed `DEACTIVATE`, and the step-up map is keyed the same way

**Handoff:** `availableActions.DEACTIVATE` and `stepUp.DEACTIVATE`.

**Account detail:** `availableActions` is keyed `ACTIVATE`, `UPDATE`, `SUSPEND`,
`CLOSE`, `BANK_DETAILS_CHANGE` — while the **step-up** keys are the longer
`ACCOUNT_ACTIVATE`, `ACCOUNT_AMEND`, `ACCOUNT_SUSPEND`, `ACCOUNT_CLOSE`,
`BANK_DETAILS_CHANGE`.

**Frontend behaviour:** the two vocabularies are kept separate in
`a3-enums`/`a3-contracts` and never conflated. The account panel reads the action state
from `availableActions.UPDATE` but the binding from `stepUp.ACCOUNT_AMEND`. An earlier
draft used one map for both and produced a button with no step-up binding.

---

## D5 — `status` means different things per section

- **Quarantine** `status` is the quarantine record state (`OPEN` / `RESOLVED`).
- **Account** status is `accountStatus` (`PENDING_ACTIVATION`, `ACTIVE`, `RESTRICTED`,
  `SUSPENDED`, `CLOSED`).
- **Error** `context.status` is a context field, **not** the HTTP status.

**Frontend behaviour:** modelled as three distinct fields. `A2ErrorView` gained
`httpStatus` for the HTTP code, because an A3 draft compared `error.status` (which held
an account status) against `403` and could never be true.

---

## D6 — quarantine totals are FROZEN at backfill, not live

**Document:** `holdingsValueMinorSum` and `transactionsAmountMinorSum` on the quarantine
record.

**Service reference:** both are written once by the backfill run and never recomputed.

**Frontend behaviour:** both are labelled as frozen and the panel states that no live
valuation is implied.

**Round 3 correction:** "NGN minor units" was wrong. The two sums are in
`totalsCurrency`, which is an ISO code, `MIXED` or `NONE`. When it is `MIXED` or `NONE`
both scalars are `"0"` and the real figures live in `totalsByCurrency`. `MoneyTotals`
renders every currency separately for `MIXED` and "No amounts recorded" for `NONE`,
never a single combined figure.

---

## D7 — `portfolio.holdingsValueMinor` is NGN-ONLY

**Document:** `holdingsValueMinor` with `currency: 'NGN'`, plus `holdingsCurrencies[]`.

**Frontend behaviour:** no combined figure is computed across currencies, and the
NGN subtotal is labelled as such in both the list and the detail.

**Round 3 correction:** `1.1.0-a3c` adds `holdingsValueByCurrency[]` and an explicit
`multiCurrency` boolean, so the UI no longer has to infer "there is more" from
`holdingsCurrencies`. When `multiCurrency` is true every currency is listed with its
own figure and the NGN column is labelled "NGN only".

---

## D8 — `valuationStatus` is `BOOK_VALUE_AS_RECORDED` and there is no market value anywhere

**Frontend behaviour:** every amount is labelled "Book value (as recorded)". No
performance, return, growth or forecast figure is computed, and there are no charts.

---

## D9 — holdings are capped at 200, transactions are independently paged

**Frontend behaviour:** the cap is displayed (`A3_HOLDINGS_CAP = 200`), and when
`holdingsCount > 200` the page says the list is truncated and by how much. Transactions
page independently of the holdings list.

---

<!--
  D10 WAS HERE and has been DELETED, deliberately leaving the number unused rather
  than renumbering D11–D19. The item claimed the backend audit row had no
  `actorKind`. It does: `actorKind` (STAFF | SYSTEM | CLI | BFF) and a nullable
  `actorStaffId` are both present. Keeping a resolved gap in this document would
  invite a future reader to "fix" a problem that does not exist, and renumbering
  would break every cross-reference in the Round 2 report and the gate.

  The corrected behaviour is in `lib/admin-api/actor.ts` and gate §8.5, and is
  documented as requirement §6 of the Round 3 acceptance matrix.
-->

## D11 — the dashboard endpoints are not in scope for A3 (A2 defect 6)

`/dashboard/summary`, `/dashboard/aum-series`, `/dashboard/allocation` and
`/dashboard/recent-registrations` are not part of the A3 contract. The dashboard now
reports those metrics as **not provided by this phase** instead of "Unable to load
records", while 401/403/429/500/network failures still present as failures.

**Backend gap to report:** these four endpoints need a later phase, or an explicit
`503 FEATURE_UNAVAILABLE` contract so the disabled state is contractual rather than
inferred.

---

## D12 — `LINK_EXISTING_ACCOUNT` needs an `accountId`; the other two resolutions must not send one

**Frontend behaviour:** `accountId` is sent only for `LINK_EXISTING_ACCOUNT`, and the
body validator **refuses** an `accountId` for `CREATE_ACCOUNT` or `NO_ACCOUNT` rather
than silently dropping it. A `LINK_EXISTING_ACCOUNT` without an `accountId` is refused
before it leaves the browser.

The UI performs **no local eligibility check** that could be mistaken for authority: it
submits and renders the backend's blockers. The single local check is that an
identifier is present and UUID-shaped, which is a request-shape fact.

---

## D13 — bank verification is the ONE direct action

Twelve of the thirteen operations create a `202` approval request. `POST
bank-details/{id}/verification` answers `200` and executes. Its step-up binding comes
from `record.verify.stepUp`, not from a fixed key, because it is per record.

The frontend treats a `200` as "applied" and a `202` as "submitted for approval", and
never reports a `202` as an executed change.

---

## D14 — `PENDING_MFA` vs "ACTIVE without MFA" (A2 defect 7)

The staff record has both, and the brief's required chain is INVITED → RECOVERY OPEN /
REVIEW REQUIRED → enrolment → ACTIVE. `lib/admin-api/a2-recovery.ts` derives one
operator-facing stage from the authoritative fields and treats `PENDING_MFA` and
"ACTIVE but `mfa.enrolled === false`" as the same stage (ENROLMENT) with the same next
step, while still showing the raw status. An unmodelled status returns
`UNKNOWN_CONTRACT_SHAPE` rather than being rounded to ACTIVE.

---

## D15 — THE STEP-UP VOCABULARY (Round 2, §2): the defect, the fix, and one contract gap

### D15.1 The defect

Round 1's shared step-up validator, `lib/admin-api/a2-body-shared.ts`, closed
`targetType` to the four A2 values:

```
["staff_account", "staff_role", "staff_directory", "admin_approval_request"]
```

and closed `operation` to `governance.request.<A2_ACTION>`, `governance.recovery.authorize`,
`governance.approve` and `governance.reject`.

**All eight A3 protected operations were therefore rejected before any A3 code ran.**
The A3 dialog compiled only because it coerced the value (`targetType: binding.targetType
as never`), which is precisely how a defect survives type checking. The A3 gate passed
because it tested the A3 tables *in isolation* and never asked the shared validator a
question — a table test cannot discover that the table is unreachable.

Verified by running the Round 1 logic against the eight contracted bindings:

| operation | targetType | Round 1 verdict |
|---|---|---|
| `governance.request.INVESTOR_DEACTIVATE` | `investor_user` | **rejected** — targetType is not recognised |
| `governance.request.ACCOUNT_ACTIVATE` | `investment_account` | **rejected** — same |
| `governance.request.ACCOUNT_AMEND` | `investment_account` | **rejected** — same |
| `governance.request.ACCOUNT_SUSPEND` | `investment_account` | **rejected** — same |
| `governance.request.ACCOUNT_CLOSE` | `investment_account` | **rejected** — same |
| `governance.request.BANK_DETAILS_CHANGE` | `investment_account` | **rejected** — same |
| `governance.request.ACCOUNT_QUARANTINE_RESOLVE` | `account_quarantine` | **rejected** — same |
| `accounts.bank-details.verify` | `bank_account_record` | **rejected** — operation must be a governance operation name |

8 of 8 rejected.

### D15.2 The fix

`lib/admin-api/step-up-registry.ts` now owns the operation and target-type vocabularies
for A1, A2 and A3 alike, and `a2-body-shared.ts` delegates to it. Three properties
changed, and one deliberately did not:

1. **The set is closed and enumerable.** `GOVERNANCE_TARGET_TYPES` has exactly 8
   entries; there is no pattern that would admit a future name automatically.
2. **The PAIRING is enforced.** A legal operation and a legal target type are
   individually insufficient; the combination must be permitted. `accounts.bank-details.verify`
   bound to `investment_account` is refused, because a token minted to verify a bank
   record must not be spendable on an account.
3. **`as never` is gone**, because the binding types genuinely accept the A3 values.

What did **not** change: the A2 twelve's behaviour. See D15.3.

### D15.3 CONTRACT GAP — the A2 document fixes the vocabulary but not the pairing

`ADMIN_A2_GOVERNANCE_OPENAPI.yaml` (lines 2018–2026) enumerates the four A2 target
types on `POST /governance/step-up` and says nothing about which action may use which.
The document therefore constrains the two **halves** and says nothing about the **pair**.

The frontend therefore preserves A2's shipped behaviour: the twelve A2 maker actions may
pair with any of the four A2 target types. Inventing a pairing table would have looked
stricter while silently refusing requests the backend accepts — a regression dressed as
a hardening.

**The two A2 operations whose pairing IS specified are enforced:**

- `governance.approve` / `governance.reject` → `admin_approval_request`. The document is
  explicit at line 1408: *"Step-up operation `governance.approve` bound to the request id
  and version."*
- `governance.recovery.authorize` → `staff_account` (line 2019: *"targetType
  staff_account, never your own id"*).

This correction caught a real latent bug in the Round 1 A2 suite: `admin-a2-contract-check.ts`
posted `targetType: "staff_account"` for **all eight** step-up bodies, including
`governance.approve` and `governance.reject`. The assertion required the validator to
accept a binding the document forbids. It now posts the contracted target per operation
and additionally asserts that an approval decision bound to a staff account is
**refused** — a new assertion the old suite could not make.

**Backend question to raise:** should the A2 document enumerate operation/target-type
pairings per action, as A3's does? Until it does, the frontend can only enforce what is
written.

### D15.4 Evidence

`test:admin-a3` §12 asks the **shared** validator — `validateFields("governanceStepUp", …)`,
the same function `readA2Body` calls to authorise a real request — rather than the
registry in isolation. It asserts:

- all 8 A3 bindings are **accepted** (the regression: re-closing the vocabulary to A2
  fails these eight by name);
- the 7 maker requests and the 1 direct action keep their exact contract spellings,
  including that `accounts.bank-details.verify` is *not* spelled `governance.request.*`;
- the A3 operation table and the registry cannot drift (checked field by field);
- all A1/A2 bindings that were accepted before are still accepted;
- 8 mismatched pairings, 6 unknown operations (each tried against all 8 target types),
  3 bad target types and 9 malformed field shapes are **refused**;
- every one of the 8 actions rejects every other action's binding
  (`verifyA3BindingMatchesContract`);
- the rules live in the shared module, and the A3 dialog no longer coerces.

---

## D16 — THE RESPONSE ENVELOPE IS MANDATORY, AND THE APP WAS RIGHT (Round 2, §10)

**This entry records a defect found by the Round 2 visual pass, and — importantly — that
the defect was NOT in the frontend.**

Every 2xx response in the frozen `1.0.0-a3` document is declared as:

```yaml
schema:
  type: object
  required:
  - data
  properties:
    data:
      $ref: '#/components/schemas/InvestorPage'
```

That is true of all seven reads, all five maker-request `202`s and the single
`verifyBankDetails` `200`. The shared client (`lib/admin-api/a2-client.ts`) enforces it:

```ts
if (!envelope || typeof envelope !== "object" || !("data" in envelope)) {
  throw new A2ApiError(502, { code: "INVALID_RESPONSE", … });
}
```

The Round 2 synthetic backend emitted the **bare** payload — `{items, page, pageSize,
total}` rather than `{data: {items, …}}` — because `handleA3` in `a3-stub.cjs` wrote
`JSON.stringify(payload)`. The result was that every A3 panel rendered
**"Unable to load records / The server returned an unexpected response"** while the
upstream call was returning `200` with correct data. Nothing was wrong with the request,
the signature, the session or the contract — only the local fixture.

**Decision: the fixture was corrected, not the check.** Loosening `send()` to accept a
bare page would have hidden a real backend contract violation and would have been exactly
the "weaken the assertion to get green" move the brief forbids. `a3-stub.cjs` now wraps
every A3 payload in `{ data: … }`, and `test:admin-a3` §18.1/§18.2 pin both halves: the
document requires `data`, and the client refuses a body without it.

**Backend note:** when A3 is implemented, every A3 handler must return the `data`
envelope. A handler that returns the page object directly will be rejected by this
frontend with `INVALID_RESPONSE`, by design.

## D17 — `AccountDetail` NAMES ITS STATUS `status`, AND `displayName` IS REQUIRED

The same pass exposed two fixture/contract mismatches in `a3AccountDetail()`:

| field | contract | synthetic fixture (before) | what the screen said |
|---|---|---|---|
| `status` | required | sent as `accountStatus` | **"Status: Not available"** |
| `displayName` | `type: string` | **absent** | **"Display name: undefined (derived)"** |

Both are now emitted correctly by the fixture. Independently of the fixture, the panel was
hardened: it no longer interpolates an absent `displayName` into a template string, so a
backend that omits it produces *"Not supplied by the backend"* rather than the literal
word `undefined`. `§18.4` asserts the guard structurally — it splits the `Display name`
row on its `!account.displayName` test and requires `(derived)` to be unreachable from the
absent branch, and still reachable from the present-but-not-custom branch.

**Backend note:** `displayName` is `required`-adjacent in practice but the document does
not list it in `required`, only as `type: string`. Either is acceptable to this frontend;
what it will not do is print `undefined`.

## D18 — `FeatureUnavailable` COMPLETES ITS TITLE, SO A TITLE IS A SUBJECT

`A3UI.tsx` renders `<p>{title} is not enabled</p>`. The Portfolios 503 call sites passed
`title="Portfolios are not enabled on this deployment"`, so the screen read:

> **Portfolios are not enabled on this deployment is not enabled**

That is a copy defect, not a logic defect — the state itself was correct and the section
stayed visible exactly as intended. Both call sites now pass `title="Portfolios"`, and the
screen reads **"Portfolios is not enabled"** with the backend's reason beneath it.

`§18.3` asserts that the component still appends `is not enabled`, that both call sites
pass a title, and that **no** title contains `not enabled` or `disabled` in any phrasing.

**This assertion was widened during the round.** The first version matched only the exact
string `"is not enabled"`, so re-introducing the bug as *"are not enabled"* passed. That
was caught by mutating the file and re-running the gate, and the check was widened to
`/\bnot\s+enabled\b/i` **and** `/\bdisabled\b/i`. The mutation is now detected.

## D19 — HOW THE VISUAL EVIDENCE WAS PRODUCED (and what it does not prove)

Round 1 shipped no screenshots. Round 2 does, and the method matters:

- Real production build (`next build` → `next start`, `NODE_ENV=production`), not a dev
  server and not a static export.
- Real admin hostname in the `Host` header, so `ADMIN_HOSTNAMES`, the request guard and
  the CSRF/origin checks all run exactly as in deployment.
- The real components, the real BFF pipeline and the real HMAC signing path. The synthetic
  backend verifies the signature on every request, so a shot only renders if the whole
  chain worked.
- Every state carries an `expect` phrase that MUST be on screen and a `reject` phrase that
  MUST NOT be, and the shot is only counted if both hold. A failed interaction is recorded
  as `ok: false` with the reason — never silently screenshotted.
- **Desktop (1440×900) and mobile (390×844)** for all 16 states — 32 images.

**What they do not prove:** the backend is synthetic. These images show that the
components render the contract's fields and states correctly given conformant responses.
They say nothing about what the real backend returns, and they are not evidence that Phase
A3 is deployed. The manifest records the transport substitution (a literal `Cookie` header
on a plain-http origin, because a `__Host-` cookie needs https and the packaged TLS proxy
wedges under keep-alive in this sandbox) so nobody mistakes the two for the same thing.
