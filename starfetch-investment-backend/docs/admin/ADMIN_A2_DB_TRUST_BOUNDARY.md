# Admin A2: Database Trust Boundary (MFA, step-up and second-person proofs)

> **A2-FAS update (superseding §3–§4):** the boundary characterized below has been closed for the runtime and CLI
> database credentials by migration `20261210120000_admin_a2_authz_evidence_boundary`. TB-02 and TB-03 are now refusal
> regressions. Architecture, guarantees and residual risks: `ADMIN_A2_AUTHZ_BOUNDARY.md`. The text below is kept as the
> A2-WS record of the problem.

Status: **finding confirmed, documented, not closed in A2.** No schema change. Evidence:
`test/admin-a2-db-trust-boundary.e2e-spec.ts` (TB-01…TB-03). It runs only under the restricted harness
(`ADMIN_TEST_APP_DATABASE_URL`) and is skipped otherwise.

## 1. Question and answer

**Question.** Can the restricted runtime role `starfetch_app` record approvals the database triggers accept without any
TOTP being verified? This covers an A2-IR independent recovery and an ordinary maker-checker approval.

**Answer: yes, for both.** The test used synthetic data on an isolated database. It connected directly **as
`starfetch_app`**, not as the owner (TB-01 asserts this). It showed two things:

- **TB-02 (independent recovery).** The role inserted a `staff_sessions` row for a Super Admin who never logged in, and
  a consumed `staff_step_up_grants` row bound to the exact operation, target, version and payload hash. It then inserted
  a PENDING `STAFF_RECOVERY_COMPLETE` request and moved it to `APPROVED / SINGLE_AUTHORIZER`. The guard trigger accepted
  all of it. The recovery-authorization guard then accepted that approval as proof for
  `RECOVERY_APPROVED_REENROLMENT_PENDING`. At no point did the Super Admin have an auth challenge, so no TOTP was checked.
- **TB-03 (ordinary maker-checker).** The role recorded `APPROVED / STAFF` with a `checkerStaffId` of a second Super
  Admin who had no session. The role-assignment origin guard then accepted that approval for a new **SUPER_ADMIN**
  assignment. The STAFF decision shape does not reference a session or a step-up grant at all.
- **What the database still refuses, even from the runtime role:**
  - maker = checker;
  - self-recovery;
  - inserting a decided row;
  - re-deciding a final request;
  - the wrong decision shapes;
  - non-Super-Admin or restricted authorizers;
  - expired or revoked session rows;
  - grants that are unconsumed or bound to another operation or body;
  - replaying a grant (unique index).

  IR-11 covers these.

## 2. Why this is a boundary, not a bug in the triggers

The triggers check that **records the application wrote** are consistent. They cannot check that a human proved
possession of an authenticator, for three reasons:

1. **The checker of the code writes the proof.** The TOTP check happens in the application process, which connects as
   `starfetch_app`. That role must INSERT/UPDATE `staff_sessions` and `staff_step_up_grants`, because that is how login
   and step-up work. Whoever holds the role's credentials can write the same rows the honest code writes.
2. **The secrets live outside the database.** TOTP secrets are encrypted with `ADMIN_MFA_ENCRYPTION_KEYS_JSON`, which
   only the application holds. The database cannot recompute a code.
3. **Ordering in time is not provenance.** A trigger can check timestamps and bindings. It cannot tell an honest row
   from a forged one with the same values.

So the database layer is a **consistency and shape barrier**. It limits what a buggy code path or a partial SQL
injection can produce. It is not an independent verifier of MFA or of a second person. No document should say that the
database "verifies MFA" or that "a direct write cannot bypass" the step-up requirement.

`docs/admin/ADMIN_A2_EMERGENCY_RECOVERY_RUNBOOK.md` §4 has been corrected to say this.

**What the controls protect against:**

| Threat | Protected? | Why |
|---|---|---|
| Bug or logic error in the API path | Yes | Triggers refuse inconsistent shapes |
| Attacker with only the **auditor** role | Yes | Read-only |
| Attacker with only the **CLI** role (`starfetch_admin_cli`) | Partly | Cannot record STAFF or SINGLE_AUTHORIZER decisions: it has no column grant for `checkerStaffId`, and no INSERT on `makerStaffId`/`makerSessionId` or on sessions/grants. It **can** record RECOVERY_AUTHORITY (emergency) decisions. Their Ed25519 signature is verified by the CLI code, not by the database, which checks only the hash format. Same boundary. This is one more reason emergency recovery stays disabled and the CLI credential stays offline |
| Attacker holding **`starfetch_app` credentials** (leaked `DATABASE_URL`, RCE in the backend, malicious deploy) | **No** | Can forge sessions, grants and checker decisions, as shown in TB-02 and TB-03 |
| Owner / migration role | No (by design) | Can disable triggers; it must stay out of runtime use |

This is **not new in A2-IR**. The ordinary maker-checker approvals (A2) already trusted the runtime role in the same way.
A1's session and step-up model did too. A2-IR did not widen the boundary: it added a decision shape that the trigger
checks more strictly than the STAFF shape (session, grant, permissions and target state).

## 3. Why no "narrow fix" is delivered in A2

The ideas below were considered and rejected. Each moves the forgery one table further away without closing it.

- **SECURITY DEFINER "mint grant" or "consume grant" functions with direct INSERT/UPDATE revoked.** The runtime role
  still calls the function with claims it chooses ("this session verified TOTP"). That gives no proof.
- **Requiring a matching `staff_auth_challenges` row** with `consumedReason = VERIFIED`. The runtime role has INSERT on
  that table, so it can forge the challenge row too.
- **An HMAC over the grant.** The key would have to be in the application, which is the party we are trying not to
  trust. The database cannot verify the HMAC without the key.

Any of these would produce wording that overstates the protection. That is the outcome the review asked us to avoid.

## 4. Feasible options (for decision; none is implemented)

| # | Option | Closes TB-02/TB-03 against a leaked `starfetch_app`? | Cost / impact |
|---|---|---|---|
| O1 | **Separate auth service and DB role.** A small service owns password + TOTP verification and the MFA keys. It is the only holder of INSERT on `staff_sessions` / `staff_step_up_grants` / `staff_auth_challenges` (new role `starfetch_admin_auth`). `starfetch_app` gets SELECT plus narrow UPDATE (revocation, `lastActivityAt`) only. The checker decision must reference a grant that only the auth role could write | Yes, for anyone holding only `starfetch_app` credentials. No, for an attacker who controls the auth service | Medium–high. New deployable, new secret scope, privilege SQL changes, A1 auth code moves. Best long-term option |
| O2 | **In-database TOTP verification.** A SECURITY DEFINER function owned by a non-login role verifies the TOTP itself, using a key reachable only by that owner (e.g. pgsodium/Vault). It is the only path that can create sessions and grants | Yes, against the runtime role | High. Moves MFA crypto and keys into Postgres. Needs extensions on Neon. Changes A1 enrolment |
| O3 | **Signed decisions by the person** (WebAuthn/passkey assertion, or an Ed25519 key per approver like the recovery-authority path). The decision stores the signature over `{requestId, payloadHash, version}`. A verifier outside the runtime checks it (auditor job or auth service) | Detects or refuses forgeries if verification sits outside the runtime role | Medium. Needs passkeys or approver keys, and UI work. Fits the existing authority-signature design |
| O4 | **Detection only (cheapest, can ship first).** An independent reconciliation job (auditor role, read-only) alerts when an APPROVED request has no matching login/step-up audit sequence, or when a session has no LOGIN challenge. Admin audit events are forwarded to an external append-only sink (e.g. log drain or WORM bucket) that the runtime cannot rewrite | No (detects after the fact) | Low. No schema change. Alert routing to the security lead |
| O5 | **Operational hardening (do regardless).** Keep `starfetch_app` credentials only in the Vercel production secret store. Use separate credentials per environment. Rotate on any incident. Run Neon IP allow-listing where available. Monitor `pg_stat_activity` for connections from unexpected hosts | Reduces likelihood only | Low |

**Recommendation.** Ship O4 + O5 with the A2 release. Plan O1 (or O3 for approvals only) as the next phase. Until then,
treat `starfetch_app` credentials as equivalent to Super Admin approval power.

## 5. Policy preserved

The independent Super Admin recovery policy (A2-IR) is unchanged. One ACTIVE, unrestricted Super Admin with both
recovery permissions, a live non-recovery session and a fresh bound step-up may authorize another restricted Super Admin's
recovery. It is never recorded as a two-person approval. Emergency recovery stays disabled. No permission was broadened
and no migration was changed.
