# A2 — Evidence Index

**Run:** 56 states, 0 failed. 32 desktop (1440×900) + 24 mobile (390×844).
**Upstream:** 338 requests, 338 HMAC-verified, **0 rejected**. 31 writes.

Every screenshot is a real browser rendering a real page against the synthetic
backend. None is a mock-up. A write state passed only when its request appeared in
`upstream-final.jsonl` — a success banner with no request was treated as a failure,
and that rule is what caught the emergency-recovery path reporting "Done" while
sending nothing.

---

## Desktop — read-only and structural (A2-01 → A2-23)

| # | State | What it shows |
|---|---|---|
| 01 | Staff directory | Five records, capabilities-driven action set |
| 02 | Directory loading | Skeleton, no layout shift |
| 03 | Directory empty | Empty state with the filter that produced it |
| 04 | Staff record, active | Panels, permissions, sessions |
| 05 | Record with recovery banner | Sign-in blocked explained |
| 06 | Authorize recovery | Independent route, with the authority warning |
| 07 | Suspend + step-up | Bound operation, target, version, body digest |
| 08 | Grant role | Role picker, conflict explanation path |
| 09 | Invite staff | Form; fields unlabelled in the DOM (accessibility finding) |
| 10 | Roles tab | Role catalogue from the backend |
| 11 | Role definition edit | Permission set for a role |
| 12 | Approvals list | Queue with action names rendered with spaces |
| 13 | Self-approval blocked | Maker cannot be checker, said explicitly |
| 14 | Independent authorization | Single-authorizer route and its warning |
| 15 | Stale approval | 409 with `currentVersion`; reload offered, no silent retry |
| 16 | Emergency cool-off | Deadline shown, "cannot act yet" |
| 17 | Cancel, no step-up | Withdrawing your own request needs CSRF + `If-Match` only |
| 18 | Decision + step-up | Approve/reject with reason requirement |
| 19 | Audit summary | Security categories from the backend |
| 20 | Audit events | Append-only event list |
| 21 | Audit unavailable | Honest failure, no fabricated rows |
| 22 | Personal security preserved | Separate from org-wide monitoring |
| 23 | Sidebar, no nineteenth item | 18 sections, in order |

## Desktop — write states (A2-24 → A2-32)

Each of these followed a POST that appears in the upstream log.

| # | State | Request proven |
|---|---|---|
| 24 | Suspend submitted | `POST /staff/{id}/suspend` |
| 25 | Cancel submitted | `POST /approvals/{id}/cancel` |
| 26 | Approve submitted | `POST /approvals/{id}/approve` |
| 27 | Reject submitted | `POST /approvals/{id}/reject` |
| 28 | Independent recovery authorized | `POST /staff/{id}/recovery-authorization` — reports **who** authorized and that the account stays restricted until a new password is set |
| 29 | Invitation submitted | `POST /staff/invitations` — fragment-based link, never a token in the message |
| 30 | Role change submitted | `POST /staff/{id}/roles/grant` |
| 31 | Emergency: no eligible checker | 409, `eligibleCheckers: 0`, offers emergency recovery and states the cool-off rules in order |
| 32 | Emergency recovery submitted | `POST /staff/{id}/recovery-review` (202) — "Nothing is restored by this request alone" |

**A2-28 and A2-31 are the two states worth opening first.** A2-28 because it was
initially captured showing a *failure* message on a green run — the client was
correctly refusing to report a malformed backend response as success. A2-31 because
it was captured twice showing "emergency recovery is not enabled" on a deployment
where it was: the cause was the error-context pipeline, and the fix is D-1/D-2 in
`A2_INTEGRATION_NOTES.md`.

---

## Mobile — 24 states (390×844)

The mobile set covers the same surfaces at a phone width, and specifically:

- the navigation drawer opens, is trapped, and closes by button, Escape and overlay;
- tables become cards rather than horizontally scrolling;
- the step-up dialog fits without the submit button falling below the fold;
- long reason text wraps without pushing the confirm control off screen.

---

---

## Round 7 — mutation-safety hotfix (3 new states, captured 2026-11-17)

The 56 states above are Round 6 evidence and are **deliberately not regenerated**.
Only the three states this hotfix changes were captured again, under `evidence/round7/`.
Each shot asserts its claim in the DOM *before* the file is written, so a screenshot
that exists is a claim that held at capture time.

| # | File | What the picture actually shows |
|---|---|---|
| R7-01 | `R7-01-success-leaves-record-actionable.png` | After a **confirmed** mutation the record is scrolled into frame and every action is live — "Reissue invitation", "Revoke invitation", "Reinstate", "Offboard", "Revoke sessions", "Request MFA reset", "Grant role". The success path does not leave the record stuck behind its own reservation. |
| R7-02 | `R7-02-unresolved-request-still-blocks.png` | Outcome **stated as unknown** ("The admin service did not confirm what happened…", `UPSTREAM_UNREACHABLE`) while the record offers **zero** mutations. Both the mutation POST and the detail reload were dropped, so nothing could reconcile the outcome. Note what this shot does *not* show: the record's detail fields are absent, because the reload that would populate them failed. That absence is the honest display of an unknown outcome, not a rendering fault. |
| R7-03 | `R7-03-malformed-cancellation-uncertain.png` | An approval cancellation returned a **malformed** body. The queue above shows the backend did in fact move `b1c2d3e4…` to `CANCELLED`, yet the detail panel refuses to claim the request was updated — it shows the unresolved-outcome notice and offers no cancellation control. This is the state where a lie was most tempting and is the point of item 3. |

### What the captions must not be read as

- R7-02 proves **refusal**, not a populated record under an unresolved outcome. The
  richer case — record fully rendered and still refusing — is covered by the browser
  suite (`round7-mutation-safety.browser.cjs` §5), not by this picture.
- None of the three is evidence about the **real** backend. All 30 operations remain
  actual-backend unverified.

### Reproducing the three

```
R7_BASE=https://<host>:<proxy-port> \
R7_EVIDENCE_OUT=./evidence/round7 \
A2_STUB_PORT=4020 \
node tests/a2/round7-evidence.cjs
```

Requires the synthetic stub and the proxy from the harness, a build of the app, and
Playwright's chromium. It prints `3/3 captured` and exits 0; any failed assertion
aborts before writing that image.

---

## Reproducing (Round 6 set)

The evidence run needs a synthetic backend. It is not part of this package: it is
harness code, not application code, and shipping it would invite someone to think
the integration was tested against something real.

To confirm the states render as shown, run the app against David's integration
environment and step through A2-24 → A2-32. Those nine are the writes, and they are
where a contract mismatch will surface first.
