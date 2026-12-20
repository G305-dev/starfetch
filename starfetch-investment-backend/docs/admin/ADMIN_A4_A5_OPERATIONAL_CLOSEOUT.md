# A4/A5 operational closeout — governance, role-editor concurrency, supervised onboarding (18 December 2026)

Status: implemented and sandbox-tested on the combined candidate (main `5f8b0b11` + A6/A7 final patch +
`COMPAT_DELTA_V2_FL28.patch`, tree `6cfff954…`). **Not committed, not pushed, not deployed, not production ready.**
No migration: the 28 deployed migrations and the frozen m29 (`20261218090000_admin_a7_notifications`) are byte-identical.

## 1. Production situation (as reported, 18 December)

A4/A5 inspection works (read-only banners, writes disabled). Finance is denied because the live SUPER_ADMIN effective
definition (v2, 36 permissions — the bootstrap baseline) lacks `finance.read`. This is correct behaviour, not a defect.
Flags stay as they are; no money permission is granted to work around it.

Production evidence is collected only with `scripts/ops/Verify-StarfetchGovernanceReadOnly.ps1`
(see `ADMIN_OPS_GOVERNANCE_READONLY_VERIFICATION.md`). `STARFETCH-RUNTIME-PERMISSION-REVIEW.json` is not evidence.

## 2. Why two Super Admins cannot add `finance.read` (kept)

`ApprovalService.decide` checks, in order: SELF_APPROVAL → AFFECTED_PARTY → checker permission → ROLE_CO_BENEFICIARY
(a ROLE_DEFINITION_CHANGE that adds permissions cannot be approved by anyone who holds that role). `staff.permissions.approve`
exists only in the SUPER_ADMIN baseline, so in the production-like state **no one** can approve a SUPER_ADMIN expansion.
This is the intended segregation of duties and is preserved unchanged.

## 3. The fastest legitimate route (supervised onboarding)

Pre-conditions: two eligible Super Admins (ACTIVE, MFA, no recovery review) — the script reports this; a management
decision naming one **independent real person** (not a Super Admin, not a shared account) and approving a **reviewed
minimal** permission set for a non-Super-Admin governance role.

| Step | Who | API | Control |
|---|---|---|---|
| 1 | Management | — (record) | Named person + reviewed set, e.g. `approvals.read`, `staff.read`, `staff.permissions.approve` for COMPLIANCE (the candidate the rehearsal uses; the final role/set is management's decision) |
| 2 | SA-A (maker) | `POST roles/COMPLIANCE/definition-changes` `{permissions: <reviewed set>, reason, expectedEffectiveVersion: null}`, If-Match = latest | Initial definition must be explicit: missing binding → 428 `INITIAL_DEFINITION`, empty list → 422 `EMPTY_INITIAL_DEFINITION`; never the UNAPPROVED_BASELINE (57 keys) or a draft default |
| 3 | SA-B (checker) | `POST approvals/{id}/approve` (step-up) | maker ≠ checker; SA-B does not hold COMPLIANCE → no co-beneficiary |
| 4 | SA-A / SA-B | `POST staff/invitations` `{roleKeys:[COMPLIANCE]}` → approve | independent approval; identity evidence in the reason / ticket |
| 5 | Operator | admin CLI credential delivery (two channels) | credentials never through the API |
| 6 | New person | accept invitation, password, MFA enrolment | own identity and authenticator |
| 7 | SA-A (maker) | `POST roles/SUPER_ADMIN/definition-changes` `{permissions: <effective 36> + finance.read, reason, expectedEffectiveVersion: 2}` | only `finance.read` added; forbidden SA keys impossible |
| 8 | New COMPLIANCE checker | approve (own step-up) | SA checkers are refused `ROLE_CO_BENEFICIARY`; effective immediately (v3) |
| 9 | Operator | re-run the read-only script | evidence: `superAdmin.hasFinanceRead = true`, `addedVersusBaselineV1 = ["finance.read"]` |

Every other read permission SUPER_ADMIN lacks is listed individually by the script (`SA-READ-PERMISSIONS-FOR-REVIEW`)
for separate review; none is proposed here. No financial write permission is involved at any step.

Demonstrated end-to-end with synthetic identities: `test/admin-a4a5-ops-governance.e2e-spec.ts` OPS-G1 (real PG,
restricted DB roles, HTTP + CLI credential issuance + MFA), and the read-only script run against that state.

## 4. Role-editor effective-snapshot concurrency

Facts in the combined tree: `GET roles/{roleKey}` `etag` = latest definition version (any status); the resolver uses
the newest APPROVED definition with `effectiveAt <= now`; A2 approval writes version latest+1 effective immediately;
the draft recorded `baseVersion` computed **outside** the request transaction.

Findings:
- The latest-version If-Match already serialises creation against any newer *definition row*. But the editor had no
  way to know which list was effective (the read exposed history, not the effective set), so a frontend that edited
  a list derived from an older effective version — or from a pending/latest draft — and refreshed only the etag could
  propose a list that silently drops a grant approved in the meantime. The checker would see a diff computed from an
  unlocked read.
- Effective time: all definitions written by the A2 executor are effective at approval time; `effectiveAt` in the
  future can only come from fixtures/back-office tooling. The binding below compares effective *versions* at the
  locked transaction time, so a future-dated definition becoming effective also invalidates stale edits.

Minimal additive fix (no migration):
1. Read: `effectiveVersion`, `effectivePermissions`, `readAt`.
2. Request creation (under the governance advisory lock, after the If-Match check): `added`/`removed`/`baseVersion`
   recomputed from the locked effective definition; `expectedEffectiveVersion` binding required for removals and initial
   definitions (428), mismatch → **409 `ROLE_EFFECTIVE_VERSION_STALE`**; both audited `STAFF_APPROVAL_REQUEST_DENIED`
   (details: action, targetVersion, roleVersion). Additions-only requests without the field stay accepted
   (`effectiveVersionBinding: NOT_REQUIRED`) — they cannot remove anything.
3. Execution (approve): if the effective version ≠ the request's `baseVersion`, the request closes **STALE**
   (`EFFECTIVE_VERSION_CHANGED`, 409) — defence in depth on top of the unchanged target-version STALE rule.
4. Unchanged: latest-version If-Match, maker step-up `governance.request.ROLE_DEFINITION_CHANGE` bound to the body hash
   (creation), checker step-up `governance.approve` bound to the request version (execution), one pending request per role.

Proof (OPS-C2): editor loads v2; a governed change adds `finance.read` (v3); the stale save is refused by If-Match (409),
then by the binding (409, audited) and by the missing binding (428, audited); a reload preserves `finance.read`; an
intentional removal with the fresh binding is accepted and shows `removed` explicitly. OPS-C4 proves the approve-time
STALE path. Contract: A2 OpenAPI **1.2.0-a2-ops**, Emmanuel handoff §6.4.

## 5. A6 / A7 interactions in the combined tree

- A6: unaffected. The A6 503 during A4/A5 inspection remains deliberate (no exposure reviewed/approved). The new role
  read fields are A2 only.
- A7: binding refusals happen inside the request transaction before the outbox call → no `APPROVAL_REQUESTED` event for
  refused requests. The approve-time STALE uses the existing `close()` path (audit `STAFF_APPROVAL_STALE`; no
  `APPROVAL_DECIDED` event — same as every STALE close today). Observation (unchanged, informational only):
  `APPROVAL_REQUESTED` for a SUPER_ADMIN expansion also reaches Super Admin inboxes; they see
  `viewer.blockedReason = ROLE_CO_BENEFICIARY`. A7 flags stay OFF; marketing stays 422 `MARKETING_DELIVERY_BLOCKED`
  (D-37 unresolved).

## 6. Release gates (actual, not general)

1. David's combined Windows acceptance of this exact tree (unit, restricted e2e, privilege VERIFY) — pending.
2. Read-only script run on Windows PowerShell 5.1 and against production with the admin-CLI credential; report reviewed — pending.
3. Real BFF/Nest integration test with Emmanuel's final corrected frontend patch (role editor sends
   `expectedEffectiveVersion`, starts from `effectivePermissions`) — pending his patch.
4. Management decision naming the independent governance checker and approving the minimal set — pending.
5. Deployment of the backend change before any frontend that relies on the new read fields — pending; no migration, so
   the order is backend first, then frontend.
6. Base prompt items (WHT reconciliation/remittance, opening-state reconciliation, balance/funding-release docs, scoped
   policy/owner evidence) — awaiting the base prompt upload; existing implementation preserved unchanged.
   **Update 19 December 2026:** implemented in the sandbox and tested; not deployed. See §7.

## 7. Operational closeout (19 December 2026): where it is documented

The 18 December governance work above is preserved unchanged. The base-prompt items are implemented on top of it, behind the
existing flags and the new release-policy gate:
- WHT liability reconciliation and controlled remittance with compensating corrections;
- opening-state readiness (POL-13, read-only);
- the balance contract;
- the funding-release dependency;
- the release-decision record;
- migration 30;
- Windows runner compatibility with PR #93;
- A7 worker negative preconditions.

| Topic | Document |
|---|---|
| Migration 30, privileges, guards, Windows runner (pins profile), release / activation, rollback | `ADMIN_A4_A5_OPS_RUNBOOKS.md` |
| Contract change 0.5.1 → 0.7.0-a4a5-ops | `CONTRACT_CHANGE_LOG_0.5.1_TO_0.7.0-a4a5-ops.md`, `ADMIN_A4_A5_OPENAPI.json`, `fixtures/a4a5/`, `ADMIN_A4_A5_ACTION_MATRIX.md` |
| Negative SQL for the WHT / decision boundary | `sql/ADMIN_A4A5_WHT_NEGATIVE.sql` |
| Recording an owner decision (owner role, dry run by default) | `sql/ADMIN_A4A5_RELEASE_DECISION_RECORD.sql`, `scripts/ops/release-value-hash.mjs` |
| Emmanuel's consolidated handoff | `EMMANUEL_ADMIN_A4_A5_OPERATIONAL_HANDOFF.md`, also delivered outside the ZIP |
| Decision record, standalone OpenAPI / fixtures JSON | Delivered outside the ZIP |

No decision is recorded, no pin is set, no flag is changed and nothing is production ready.


## 8. Go / no-go (19 December 2026)

"GO" here means only that the item is ready for the next human step: review, Windows acceptance or an owner decision. Nothing is
production ready.

| # | Item | Decision | Basis / what is missing |
|---|---|---|---|
| 1 | Code review of the cumulative patch (main 5f8b0b11 → this tree) | **GO for review** | Final combined acceptance in the sandbox (STATUS); clean-apply equivalence on main and on the combined baseline |
| 2 | Migration 30 to a non-production database | **GO for a reviewed rehearsal** | m28 → m30 rehearsal `REHEARSAL_OK` (runbook §1). Still needs David's Windows / native PG run |
| 3 | Migration 30 to production | **NO-GO** | Not authorized in this change set. Also needs review, a backup, an owner sign-off and a maintenance window |
| 4 | Windows PS7 runner (`-Pins A4A5_OPS_PINS.json`) | **PENDING** | **Windows was NOT run.** Verified only with Linux pwsh 7.4.6 and native PG 17 (run #3 PASS) |
| 5 | Read-only inspection with `ADMIN_A4A5_READ_ONLY_ENABLED=approved-v1` | **Unchanged** | The 15-route allowlist is unchanged; the 8 new routes answer 503 (FL-27) |
| 6 | Any money action (funding, booking, redemption, rollover, maturity, interest, reversal, adjustment, WHT) in production | **NO-GO** | Release gate: no owner decision recorded or pinned; POL-13 opening position not recorded; distinct staff not granted |
| 7 | WHT remittance in production | **NO-GO** | Needs owner decisions POL-26 (authority, clearing account, policy codes), POL-16/17 (classification, period) and POL-09; Finance confirmation of the clearing account; three distinct staff; a verified bank debit |
| 8 | Opening balances | **NO-GO** | New business only; Finance must record a reconciled position (POL-13) and sign OS-5 / OS-6. No import or seeding exists |
| 9 | Frontend build-out against contract 0.7.0-a4a5-ops and fixtures | **GO** | Emmanuel's handoff; additive contract |
| 10 | Real Next BFF ↔ Nest integration test | **PENDING** | Emmanuel's patch (not a blocker for the backend review) |
| 11 | A6 finance reads in production | **NO-GO (503 kept)** | Needs a separately reviewed exposure |
| 12 | A7 notifications / D-37 marketing | **NO-GO** | Flags off; marketing blocked |
| 13 | Flag activation (future) | **Document only** | Runbook §5: delete `ADMIN_A4A5_READ_ONLY_ENABLED` (do not set it to false or empty); full flags only on `starfetch-api` and `starfetch`; the digest secret only on `starfetch-api`; policy mode unset; never `starfetch-admin` |
