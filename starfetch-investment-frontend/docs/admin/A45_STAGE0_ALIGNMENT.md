# A4/A5 Stage 0 frontend review — 0.2.0-a4a5-stage0
The prior A4/A5 implementation is continued, not replaced. This revision uses the original Stage 0 JSON/YAML, decision and action matrix documents, and 45 synthetic examples in `fixtures/contracts/a45-stage0/`. The older `A45_CONTRACT_DELTA.md` and `STARFETCH_A4_A5_SHARED_CONTRACT.md` describe the historical proposal, not the current contract. Where they disagree, Stage 0 controls.

## Changes CC-01–CC-08
- CC-01: investment states DRAFT → FUNDING_PENDING → FUNDED → BOOKED → MATURED; approval status remains on the shared A2 request, reservations use existing posted cash, term versions are pinned. Redemption/rollover remain unavailable.
- CC-02: transaction states DRAFT → AWAITING_SETTLEMENT → POSTED or FAILED; reversal links a separate journal; only DEPOSIT/WITHDRAWAL prepare; no payment initiation.
- CC-03: DEPOSIT/WITHDRAWAL only; booking and maturity settlement are journals, never investment-related transaction drafts.
- CC-04: maturity settlement journal ID, actual return and calculation policy; investor cash credit is not payout.
- CC-05: ACTION_BLOCKED with blocker codes, STATEMENT_ALREADY_IMPORTED with statementId, INDEPENDENT_ACTOR_REQUIRED, including checker restriction in A2.
- CC-06: product/term status, immediate creation of a new immutable APPROVED term version via independent terms-change approval, distinct publish decision.
- CC-07: use Stage 0 fields rather than deriving or guessing financial/account data.
- CC-08: 300 line / 64 KiB limit including JSON envelope. Stage 0 statement fields lineNo/valueDate/direction/amountMinor/reference remain bounded; direct import uses no step-up.

Additional alignment: conditioned manual settlement evidence and failure/reversal reasons; action-specific permissions and step-up bindings; versioned NGN ledger adjustment (codes 1010/2990), balanced journals and immutable entries; A2 independent checker and maker cancellation controls.

## Run contract checks (Linux or Windows)
From the frontend directory on the reviewed branch:
```
npm ci
npm run test:admin-a45
npm run test:admin
npm run test:admin-a2
npm run test:admin-a2:behavior
npm run test:admin-a3:all
npm run typecheck
npm run build
npm audit
```
The Stage 0 tests include original-document operation comparison, independent fixture replay through the actual BFF with an intercepted upstream transport, exact request/response checks, and adapted negative tests for the current contract. They simulate a proxy and backend; they do not establish real integration or actual backend enforcement. The previous proposal-era stateful browser files in tests/a45/local.cjs and journeys.cjs are historical and are not executed by the current scripts. Run the current read-only browser harness with `npm run test:admin-a45:browser` if OpenSSL and Playwright Chromium are installed; it binds loopback 3542/3543/4030, uses temporary synthetic credentials, replay-only backend, pinned local TLS and proxy header overwrite. It does not perform live writes. The standalone script accepts CHROMIUM_PATH and A45_SHOTS (optional).

## Release posture
All gates default OFF. Only isolated synthetic development with the synthetic host admin.a45.test and loopback backend can issue A4/A5 writes. Both A2 and A3 flags must be explicitly enabled. A4 and A5 gates remain separate; reserve/post actions require A5. The real integration environment and exact backend branch/commit are not yet available. Backend owns permissions, grant use/expiry, actor independence, version conflicts, atomic posting, policy mode, customer eligibility and session custody. No production change or new backend file.

## Required backend clarifications
1. In original `updateProductDraft.200.json`, request name is “Synthetic 182-day Fixed Note (rev)” while returned name is unchanged; resource version is 2, all four step-up bindings remain version 1. The frontend must refuse this receipt. A separately amended synthetic test variant updates the name and all binding versions and passes; the official file is untouched.
2. Provide the exact direct-create/import capability and collection-level availableActions response shapes, plus feature flags, for synthetic owner-scoped A3 selection. Stage 0 documents the feature field but the 26-operation OpenAPI does not define the shared capabilities endpoint. Unknown or missing authority stays disabled; no capability is manufactured in production.
3. Provide backend acceptance results, real branch SHA, isolated origin and test data when available; integration credentials via a separate secure channel. Confirm proposed action permission keys and unapproved policies remain blocked outside approved synthetic mode.

Production business policy, JOINT activation, redemption/rollover, live banking, and legacy migration/opening balances remain out of scope. A4/A5 never computes commercial returns, sends money, overwrites posted entries, or changes investor portal projections.
