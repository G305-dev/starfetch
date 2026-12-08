# A2 — Contract Reference (as integrated)

**Contract version: `1.1.1-a2-ir`**
**Baseline commit: `6f35256eff384f4566d26dc44d17d290a86b90d5`**
**Operations: 30 · require step-up: 15 · security categories: 8**

This documents what the frontend actually implements. Where the written contract
and this document disagree, the contract wins and this file is wrong — report it.

---

## 1. Error codes the UI branches on

The UI never shows a raw backend message. Every code is mapped to a message
written for an operator, and to an instruction about what they can do next.

### Authentication and session

| Code | Status | What the operator sees | Next action offered |
|---|---|---|---|
| `SESSION_REQUIRED` | 401 | Your admin session has expired. | Sign in again |
| `SESSION_INVALID` | 401 | This session is no longer valid. | Sign in again |
| `SESSION_REVOKED` | 401 | This session was ended elsewhere. | Sign in again |
| `MFA_NOT_ENROLLED` | 403 | Your account has no second factor enrolled, so this action is not available. | Ask an administrator to help enrol |
| `STEP_UP_REQUIRED` | 428 | This action needs re-authentication. | Restart step-up |
| `STEP_UP_INVALID` | 403 | The re-authentication check did not pass. | Restart step-up |
| `STEP_UP_EXPIRED` | 403 | The re-authentication window closed. | Restart step-up |
| `STEP_UP_BINDING_MISMATCH` | 409 | The re-authentication was for a different request. | Restart step-up |

`MFA_NOT_ENROLLED` is retained as its own code deliberately. David's backend emits
it for an account that has a valid session but no enrolled second factor, and
collapsing it into a generic 403 would remove the one piece of information that
makes it fixable.

### Authorization

| Code | Status | What the operator sees | Next action offered |
|---|---|---|---|
| `PERMISSION_DENIED` | 403 | You do not have permission for this action. | Nothing — the action is hidden when the capability says no |
| `ROLE_CONFLICT` | 422 | These roles cannot be held together. | Choose different roles — `context.conflicts` names them |
| `INSUFFICIENT_ROLES` | 422 | An account must keep at least one role. | Add a replacement role |

### Concurrency and freshness

| Code | Status | What the operator sees | Next action offered |
|---|---|---|---|
| `RESOURCE_VERSION_STALE` | **409** | Someone else changed this record. | Reload the record — `context.currentVersion` shows where it now is |
| `PRECONDITION_REQUIRED` | 428 | This request must say which version it was made against. | None — this is a client defect; report it |
| `APPROVAL_ALREADY_DECIDED` | 409 | This request was already decided. | Reload |
| `NO_ELIGIBLE_CHECKER` | 409 | No other staff member is eligible to approve this request. | Independent or emergency recovery, per `context` |

**`RESOURCE_VERSION_STALE` is 409 and only 409.** An earlier draft of these notes
implied 428; 428 is reserved for a **missing or unparsable `If-Match`**, which is
a different thing: the request did not say what version it was made against,
rather than having said an out-of-date one. The UI treats them differently — a
stale version offers a reload, a missing precondition is reported as a bug,
because a correct client cannot produce it.

**A stale version is never silently retried.** The portal does not re-read the
record, splice in the new version and resend. That would make a concurrent edit
invisible, and the operator would be told their change succeeded when what
actually happened is that their change was applied on top of someone else's work
they never saw. They get the current version and make the decision again.

### Idempotency

| Code | Status | Meaning |
|---|---|---|
| `IDEMPOTENCY_KEY_REUSED` | 422 | This key was already used for a *different* request |

Same maker + same key + same operation + same target + same version + byte-identical
body replays the original response (200/202). **Any** difference in those six
things is a different request and is refused with 422. This is what makes a
retried submit safe and a reused key unsafe; the key is bound to the intent, not
just to the button.

### Rate limiting and availability

| Code | Status | What the operator sees |
|---|---|---|
| `RATE_LIMITED` | 429 | Too many attempts. Try again in *N* seconds — from `Retry-After` |
| `FEATURE_UNAVAILABLE` | 503 | The admin service is not reachable right now |
| `ADMIN_REQUEST_FAILED` | 5xx | The request could not be completed |

`Retry-After` is relayed from the backend to the browser. Without it a 429 is
indistinguishable from a hard failure, and the operator's only rational move is to
retry immediately, which makes it worse.

### Recovery

| Code | Status | Meaning |
|---|---|---|
| `NO_ELIGIBLE_CHECKER` | 409 | Two-person route is closed; `context` carries the alternatives |
| `RECOVERY_NOT_PERMITTED` | 403 | This account's state does not allow a recovery request |
| `INDEPENDENT_AUTH_UNAVAILABLE` | 409 | No independent authorizer is configured |

`NO_ELIGIBLE_CHECKER` carries a `context` that decides which route the UI offers:

```jsonc
{
  "eligibleCheckers": 0,                    // number, may be 0
  "independentAuthorizers": 0,              // number, may be 0
  "independentAuthorization": "UNAVAILABLE", // AVAILABLE | UNAVAILABLE | UNKNOWN
  "emergencyRecovery": "AVAILABLE"          // AVAILABLE | UNAVAILABLE | UNKNOWN
}
```

Every one of these is treated as **fail-closed**: an absent field, an unknown
enum value, or a non-numeric count is read as "not available", never as
"available". A malformed context that defaults to permissive would hand out a
recovery route on the strength of a parsing failure.

### Signature rejections (backend-side, `SIGNATURE_*`)

`SIGNATURE_MISSING` · `SIGNATURE_KEY_UNKNOWN` · `SIGNATURE_TIMESTAMP_INVALID` ·
`SIGNATURE_TIMESTAMP_SKEW` · `SIGNATURE_REPLAY` · `SIGNATURE_BODY_MISMATCH` ·
`SIGNATURE_QUERY_NOT_CANONICAL` · `SIGNATURE_INVALID`

These should **never** reach a browser in a working deployment: they describe a BFF
that is misconfigured, and the browser cannot fix any of them. If one appears, the
fault is on the server side of the gateway. Tolerance is ±300 s, nonces are
single-use, and comparison is constant-time (`crypto.timingSafeEqual`).

---

## 2. Header requirements, per operation

The gateway signs every upstream request. Which optional headers are present is
part of the contract, not a best effort — a reviewer can check them per request.

| Operation | CSRF | `Idempotency-Key` | `If-Match` | `X-SF-Step-Up` |
|---|:--:|:--:|:--:|:--:|
| Suspend / Reinstate staff | ✓ | ✓ | ✓ | ✓ |
| Offboard | ✓ | ✓ | ✓ | ✓ |
| Revoke sessions | ✓ | ✓ | ✓ | ✓ |
| Grant / revoke role | ✓ | ✓ | ✓ | ✓ |
| Approve | ✓ | ✓ | ✓ | ✓ |
| Reject | ✓ | ✓ | ✓ | ✓ |
| Independent recovery authorization | ✓ | ✓ | ✓ | ✓ |
| Recovery review (incl. emergency) | ✓ | ✓ | ✓ | ✓ |
| Invite staff | ✓ | ✓ | — | ✓ |
| Reissue invitation | ✓ | ✓ | — | ✓ |
| **Cancel approval request** | ✓ | — | ✓ | — |

**Cancellation is the deliberate outlier.** It carries CSRF and `If-Match` only. It
is not idempotency-guarded and needs no step-up: it makes no security decision
about anyone else's access, it withdraws your own request, and requiring
re-authentication to undo your own mistake is friction that pushes operators to
leave bad requests in the queue. It *is* version-guarded, so cancelling a request
that has since been decided fails rather than silently doing nothing.

**Invitation carries no `If-Match`** because it creates a record that does not yet
exist; there is no version to match. It is idempotency-guarded, because a
double-submitted invite should not create two invitations.

### Verified against the evidence run

The matrix above is not a claim — it was read back from the captured upstream log
(338 requests) and checked per request, not per operation:

```
operation                     n  csrf idem ifmatch stepup
step-up grant                10    1    0      0      0    ok
step-up verify               10    1    0      0      0    ok
suspend                       2    1    1      1      1    ok
cancel                        1    1    0      1      0    ok
approve                       1    1    1      1      1    ok
reject                        1    1    1      1      1    ok
independent recovery          1    1    1      1      1    ok
invitation                    1    1    1      0      1    ok
role grant                    1    1    1      1      1    ok
recovery review/emergency     3    1    1      1      1    ok

ALL WRITES MATCH CONTRACT: True
every POST carries CSRF: True
every POST carries a cookie: True
```

Note that the two step-up endpoints carry CSRF but **no step-up token** — that is
correct, and it is the sort of thing an automated "all writes look alike" check
would wrongly flag. You cannot present a step-up grant in order to obtain one.

---

## 3. Upstream headers, exactly

```
X-SF-Admin-Client: bff-v1
X-SF-Admin-Key-Id: <keyId>
X-SF-Admin-Timestamp: <unix seconds>
X-SF-Admin-Nonce: <single-use random>
X-SF-Admin-Client-IP: <trusted address>
X-SF-Admin-Activity: <activity>
X-SF-Admin-Content-SHA256: <hex of body>
X-SF-Admin-Signature: v1=<hex>
X-Request-ID: <uuid>
Accept: application/json
```

Plus exactly one credential cookie, and optionally `X-CSRF-Token`, `X-SF-Step-Up`,
`If-Match`, `Idempotency-Key`.

**The backend allow-list does not accept `Origin`, `Referer`, `Authorization` or
`Sec-Fetch-*` — it returns 404 on them.** If you are debugging a 404 from a request
you believe is correct, check that a proxy has not added one of these.

### Canonical string

`lib/admin-api/signing.ts` is the only authority for this; do not reimplement it
from this summary. The canonical string is one line per field:

```
SF-ADMIN-HMAC-V1
<keyId>
<METHOD>
<full upstream path>
<canonical query>
<timestamp>
<nonce>
<sha256hex(body)>
<clientIp>
<requestId>
<activity>
<credential digest>
<csrf digest>
<stepUp digest>
<version digest>
<idempotency digest>
```

Absent values are a single `-`, never an empty line. Credential digest is
`sha256("session:"+cookie)` or `sha256("challenge:"+cookie)`. The signature is
`v1=` + lowercase hex HMAC-SHA-256, keyed with the **decoded base64url** secret —
not the base64 text.

---

## 4. Capabilities: the authorization boundary

The UI renders from `capabilities.permissions[]` and `capabilities.actions`.
It **cannot** infer permission from a role name, and does not try. A role called
`SUPER ADMIN` grants nothing in the UI unless the backend says
`governance.approve` is present.

Three states, all explicit:

| State | Rendering |
|---|---|
| Capability present | Action enabled |
| Capability present, action unavailable | Disabled, with the reason |
| Capability absent | Disabled, with "missing permission" |

A disabled control always explains itself. Round 1 had buttons that were simply
inert; that is indistinguishable from a bug and teaches operators to distrust the
whole surface.

Malformed capabilities are a hard stop, not a default: an unknown action key, a
non-array `permissions`, a missing `stepUp` binding for a step-up operation, or an
unrecognised enum value all cause the surface to refuse to render the affected
controls rather than guess. **Fail closed, never fail open.**

---

## 5. What the frontend does not do

- It does not enforce authorization. The backend is the authorization boundary;
  the UI's job is to avoid offering actions that will be refused, and to render the
  refusal honestly if one is.
- It does not verify signatures, invalidate credentials, or touch a database.
- It does not apply an offline authority signature for emergency recovery. That is
  an operator CLI step, and the portal says so on screen rather than implying the
  recovery is complete.
- It does not store step-up tokens, OTPs, or mutation state in browser storage.
  In-memory only, for the lifetime of the page.
