# A2–A5: who acts, how many distinct people (0.4.0 vs 0.5.0)

DEC-2 #6 (initiator, verifier, approver) is recorded as a **design direction** (POL-27 PRINCIPLE_APPROVED). It does not grant any permission and does not confirm that eligible staff exist (POL-15 PENDING).

**Enforcement.** Distinctness is enforced by staff identity in the service **and** the database: never by role name, never through a shared account, and with no SUPER_ADMIN shortcut. The A2 rules (maker ≠ checker, step-up, stale binding) and the stricter A3 rules are unchanged.

| Phase | Action / flow | Money? | 0.4.0 distinct people | 0.5.0 distinct people | How the extra person is enforced |
|---|---|---|---|---|---|
| A2 | Staff invite, role grant/revoke, suspend, offboard, MFA reset, sessions revoke | No | 2 (maker, checker) | 2 | — (unchanged) |
| A2 | Role definition change | No | 2 | 2 | — |
| A2 | Emergency recovery (IR) | No | 2 + independent authorizer | unchanged | A2-IR (unchanged; no bypass) |
| A3 | Account activate / amend / suspend / close / quarantine resolve, investor deactivate | No | 2 | 2 | — |
| A3 | Bank details change (payout destination) | Indirect | 3 (maker, checker, independent bank verifier ≠ both) | 3 | A3 rule (unchanged) |
| A4 | Product approve / publish / deactivate / terms change | No | 2 | 2 | — |
| A4 | Investment approve; funding verify / release | Reserves only | 2 | 2 | — |
| A4 | **Investment book** | Yes | 3 (preparer, funding verifier, booker ≠ both) | 3 | Since 0.3.0 (`independentOf`) |
| A4 | **Early redemption** (full/partial) | Yes | 2 | **3** | `money_flow_verifications` + `INDEPENDENT_VERIFICATION_REQUIRED` |
| A4 | **Maturity settlement** | Yes | 2 | **3** | Same |
| A4 | **Rollover** (including custom amount) | Yes | 2 (consent capturer ≠ verifier) | **3** | Same; consent capturer ≠ verifier is kept |
| A4 | **Periodic interest settlement** (new) | Yes | — | **3** | Same |
| A5 | Deposit / withdrawal approve | Reserves only | 2 | 2 | — |
| A5 | **Deposit / withdrawal settle** | Yes | 3 (preparer, approver, settlement verifier ≠ both) | 3 | Since 0.3.0 |
| A5 | **Transaction reversal** | Yes | 2 | **3** | `money_flow_verifications` |
| A5 | **Ledger adjustment** | Yes | 2 | **3** | Same |
| A5 | Reconciliation match / resolve | No new money | 2 + importer independence | 2 + importer | Unchanged (creates no money) |
| A5 | Statement import | No | 1 (direct, own permission) | 1 | Import cannot verify its own lines (importer independence) |
| — | WHT remittance | Yes | not implemented | not implemented (design: 3) | POL-26 |
| — | Investor-to-investor transfers | Yes | not in scope (no such action exists) | — | — |

## The 0.5.0 three-person flow (redemption, rollover, maturity, interest period, reversal, adjustment)

1. **Initiator** (the action's maker permission) creates the request: 202, PENDING.
2. **Verifier** (`money-flows.verify`, PROPOSED; never SUPER_ADMIN) checks the figures and evidence, then calls `POST /money-flow-verifications` `{approvalRequestId, requestPayloadHash, reason}`.
   - Step-up binds `finance.money-flow.verify` / `admin_approval_request` / request id / request version / SHA-256 of the body.
   - The record is insert-only, with one per request, and the verifier ≠ maker.
3. **Approver** (the action's checker permission) approves in the A2 Approval Center.
   - Before a verification exists, APPROVE returns 403 `INDEPENDENT_ACTOR_REQUIRED` with `context.blockers: ["INDEPENDENT_VERIFICATION_REQUIRED"]` and the request stays PENDING.
   - An approver equal to the maker or the verifier gets 403 `INDEPENDENT_ACTOR_REQUIRED`.
   - On execution the database re-checks: verification present, verifier ∉ {maker, checker}, and request hash/version unchanged.

**Synthetic seed users.** The integration environment seeds distinct synthetic accounts: maker, checker, verifier, booker and a dedicated money-flow verifier. They have generated local credentials and are not real people.
