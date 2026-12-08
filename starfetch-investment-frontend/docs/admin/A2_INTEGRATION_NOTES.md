# A2 — Round-2 Integration Notes

What was wrong after round 1, what was changed, and how each fix was proven.

Round 1 was rejected for one structural reason and several behavioural ones. This
document records both, because a fix that is not explained reads like a
disagreement in code review and gets reverted.

---

## 1. The structural correction

**Round 1 shipped "prepared screens" rendered *below* the live surface**, with a
heading reading `Original prepared screens (reference only)`.

That was rejected, and rightly. It produced two competing interfaces on one page:
operators had to guess which one was real, and the reference copy was static
wherever the live one was dynamic, so the two disagreed on screen. A page that
shows a wrong answer next to a right one is worse than a page that shows only the
right one.

**What replaced it:** one coherent interface per section. The functional components
are integrated directly into the existing page structures for **Staff & Permission
Management**, **Approval Center**, and **Audit Logs & Security Monitoring**. The
three `page.tsx` files now render only the live surface.

The original prepared components still exist in source, unreferenced. They are not
rendered, not imported, and not reachable. They are kept for diffing, not for use.

---

## 2. Defects found and fixed in round 2

### D-1 — Every failure said the same thing

`a2-client.ts` classified errors by reading a nested `error.context`. The BFF
(`a2-bff.ts`) classifies errors **before** they leave the server and sends the
resulting view, in which context fields are **flattened onto the top level**.

So the client classified an already-classified view, found no nested context, and
rebuilt the error from `code` alone — discarding everything the server had
correctly preserved.

Consequence, concretely: a 409 `NO_ELIGIBLE_CHECKER` left the server carrying
`emergencyRecovery: "AVAILABLE"` and arrived in the component as `undefined`. The
portal then told the operator emergency recovery was *not enabled* and closed the
only remaining route out of a dead end — on a deployment where it was enabled. The
operator's only option was to ask someone else to do it.

**Fix:** the client detects an already-classified view (by the presence of `kind`,
which only the classifier emits and a raw backend error never carries) and uses it
as-is. `Retry-After` is applied from the header. The correlation id is attached by
the BFF, since it lives in the upstream envelope rather than in `context` and so was
not surviving classification.

**Proven by:** the emergency-recovery state, which now reads `eligibleCheckers: 0`
and offers emergency recovery, and completes with a 202.

### D-2 — The BFF dropped `error.context` entirely

Before D-1 there was an earlier boundary defect: the route rebuilt upstream errors
from `code`, `message` and `requestId`, dropping `context` altogether. That made
several documented behaviours unrepresentable:

- `NO_ELIGIBLE_CHECKER` without `independentAuthorizers` / `emergencyRecovery`
- `RESOURCE_VERSION_STALE` without `currentVersion` — "reload" with no way to say
  from what
- `ROLE_CONFLICT` without `conflicts` — "these roles conflict" without saying which
  `428 PRECONDITION_REQUIRED` losing its meaning
- A `429` losing `Retry-After`, leaving the only rational move (retry immediately)
  to make things worse

**Fix:** a **named allow-list** of context keys, each type-checked and length-bounded,
is relayed. The BFF is a boundary, not a pipe — relaying arbitrary context would let
the backend push anything into the browser. `detail`/`debug`-style fields are exactly
what must not travel.

### D-3 — A missing step-up binding was a silent dead end

`MakerActionDialog` contained `if (!binding) return null;`. Pressing **Continue** on
an action whose payload lacked a `stepUp` binding made the dialog vanish — no
message, no request, no error. It looked like the operator had cancelled.

**Fix:** the dialog now renders and says the server did not supply the
re-authentication binding, that this is a backend contract gap and not something to
work around in the portal, and prints the record id, version and action so it can be
reported. A dead end is allowed to exist; a *silent* dead end is not.

### D-4 — A write could report success without sending anything

The emergency-recovery state captured only the pre-submit dialog and passed. A
success banner is not evidence of a write.

**Fix (harness rule):** every write state must observe its request in the upstream
log before it can pass. This rule then caught the case below, which had been
green for two runs.

### D-5 — Idempotency was keyed to the button, not the intent

An `Idempotency-Key` was generated per dialog and reused if the operator edited the
form and resubmitted. The second request differed in body but carried the same key,
which is a `422 IDEMPOTENCY_KEY_REUSED` — correct backend behaviour, pointless
round trip.

**Fix:** the key is generated from the intent (maker + operation + target + version +
body digest) and regenerated when any of those change. A genuine retry of the *same*
intent replays; a changed intent is a new request and gets a new key.

### D-6 — Stale responses could overwrite fresh ones

Two rapid tab switches could land their responses out of order, so an older
`staff` payload could render over a newer one.

**Fix:** every fetch carries a monotonically increasing sequence number and a
response is discarded if a later request for the same surface has already resolved.
No `AbortController`-only solution, because an aborted request can still have
resolved.

---

## 3. What the UI now does that it did not

- **Capability enforcement.** Every action is gated on `capabilities.actions`. A
  disabled control always says why — either the action's own reason or
  `missing permission`. Permission is never inferred from a role name.
- **Runtime validation.** Every backend response is validated before rendering. A
  response that does not match the contract produces a visible refusal naming the
  field, not a half-rendered panel.
- **Structured errors.** Every code maps to an operator-facing message and a next
  step. No raw backend text reaches the screen.
- **Reauthentication.** 15 operations require step-up; the dialog binds the
  authorisation to the **exact body bytes** that were hashed, and those same bytes
  are what is sent. Earlier, the body was re-serialised between hashing and sending,
  which produced a `422 VALIDATION_FAILED` from a body the operator never typed.
- **Recovery routing.** Independent authorisation, two-person approval, and emergency
  recovery are three distinct routes, chosen from backend-declared availability,
  fail-closed. The emergency route states plainly that the portal cannot apply the
  offline authority signature and that nothing is restored by the request alone.

---

## 4. Deliberate non-changes

- **No backend, schema or migration changes.** The frontend adapts to the contract.
- **No new runtime dependency.** Everything is built on what the project already had.
- **No full-portal redesign.** Sidebar, dashboard, brand palette and the 18 sections
  are untouched except for flipping three nav entries to live and removing stale
  "Soon" labels that were still on sections that had shipped.
- **Personal Security stays separate from org-wide security monitoring.** They are
  different audiences and different consequences.
- **The portal does not apply a recovery authority signature.** That is an operator
  CLI step by design; the UI says so instead of implying completion.
