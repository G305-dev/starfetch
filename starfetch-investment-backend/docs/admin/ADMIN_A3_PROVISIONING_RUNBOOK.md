# Admin A3: Ongoing Account Provisioning (Reconciliation Job) Runbook

Status: **written and rehearsed on synthetic loopback databases only. Not executed against staging or production.**
Decision A3-C3. Applies once the initial backfill (`ADMIN_A3_BACKFILL_RUNBOOK.md`) has completed.

## 1. What the job does

Investors who register after the one-off backfill have no investment account yet. Without this job they would stay
`NO_ACCOUNT` indefinitely. The job runs the **same engine** as the backfill in `RECONCILIATION` mode:

| Property | Guarantee | Where it is enforced |
|---|---|---|
| Eligibility | INDIVIDUAL investors (`primaryAccountType` INDIVIDUAL), joint accounts with members, corporate accounts with an application. **UNCLASSIFIED investors are not eligible** (no account; their portfolios are quarantined as `PORTFOLIO_OWNER_UNCLASSIFIED`). | engine + DB trigger (eligible owner) |
| One account per owner | At most one account per owner, created as `PENDING_ACTIVATION` v1. A rerun creates nothing new. | unique index + trigger + advisory lock |
| Stable reference | `SFI-`/`SFJ-`/`SFC-` + 10 characters, assigned once, never reused or changed. | immutable column trigger |
| No auto-activation | The job never activates, suspends or changes an account. Activation stays a maker-checker request after KYC approval and a VERIFIED bank record. | provisioning role has no UPDATE on accounts; status trigger |
| No guessed links | A portfolio is linked only when exactly one eligible owner account matches. Anything else is quarantined (`PORTFOLIO_OWNER_AMBIGUOUS`, `_MISSING`, `_NOT_INVESTOR`, `_UNCLASSIFIED`, `_UNRESOLVED`, `CORPORATE_PORTFOLIO_AMBIGUOUS`, `CORPORATE_PORTFOLIO_WITHOUT_ACCOUNT`, `JOINT_ACCOUNT_WITHOUT_MEMBERS`, `CORPORATE_ACCOUNT_WITHOUT_APPLICATION`). One open finding per subject. Totals are frozen per currency. | engine + quarantine triggers |
| Late portfolios | A portfolio created after its owner's account is linked to that account by the next run (if unambiguous). | engine |
| Serialization | Runs (and an approved CREATE_ACCOUNT quarantine resolution) take the same advisory lock. A concurrent run waits up to 10 s, then fails without changes and is retried next cycle. | `pg_advisory_xact_lock` |
| Atomicity | One READ COMMITTED transaction with in-transaction self-verification (financial totals per currency unchanged, coverage complete). Any failure rolls back everything. | engine |
| Evidence | Every row written carries verifier evidence bound to the run, sealed by the operator key; the A2 evidence monitor (`admin_authz.reconcile()`) covers the A3 tables. | custody guards |
| Audit | `INVESTMENT_ACCOUNT_RECONCILIATION_COMPLETED` (operator label, run reference, counts) in the admin audit chain. | engine |

Reconciliation is refused (`RECONCILIATION_REQUIRES_BACKFILL`, exit 2) until a BACKFILL run has completed.

## 2. Identity and credentials

* **Database role:** `starfetch_account_provisioner`, created by the platform team **with SQL** (not the Neon console,
  which would add `neon_superuser` membership):
  ```sql
  CREATE ROLE starfetch_account_provisioner LOGIN PASSWORD '<from the secret store>'
    NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT;
  ```
  Grants: `docs/admin/sql/ADMIN_A3_PROVISIONER_PRIVILEGES.sql` (owner, after every migration). It refuses to run if the
  role has dangerous attributes, memberships or owned objects. The role can read only the eligibility columns, insert
  accounts/findings/runs, complete its own run, set the two portfolio link columns and append audit events. It cannot
  update or delete accounts, bank records, approvals, staff data, holdings or transactions, and has nothing on `admin_authz`.
* **Not the runtime and not the owner.** The runtime (`starfetch_app`) and the admin CLI role are refused with exit 2
  `BACKFILL_REQUIRES_OWNER`. The owner credential never sits in the scheduler.
* **Operator identity:** `--operator "<service label>"` (e.g. `"A3 provisioning job (platform)"`) and
  `--approval-ref <run reference>` (e.g. `REC-<ISO timestamp>`). Both are recorded in the run row and the audit event.
  The standing change approval for the job (CAB reference) is recorded in the scheduler definition.
* **Secrets in the job environment:** `DATABASE_URL` (provisioner), the admin runtime variables required by the CLI
  (`ADMIN_API_ENABLED`, `ADMIN_API_RELEASE_APPROVED`, …, as for the A2 CLI) and the authz evidence key
  (`ADMIN_AUTHZ_EVIDENCE_KEY_ID`/`ADMIN_AUTHZ_EVIDENCE_KEY`), all from the secret store. **Residual:** the job holds
  the evidence key, like the A2 operator CLI; a stolen job secret could create PENDING_ACTIVATION accounts and findings
  (never activate, never move money). The monitor and audit chain would show them.

## 3. Cadence and commands

Every **15 minutes** (suggested; any interval ≤ 60 min is acceptable), one job at a time (scheduler concurrency = 1):

```bash
set -euo pipefail
REF="REC-$(date -u +%Y%m%dT%H%M%SZ)"
node dist/admin-cli/main.js investment-accounts-reconcile --i-am-the-authorized-operator \
     --operator "A3 provisioning job (platform)" --approval-ref "$REF"
node dist/admin-cli/main.js investment-accounts-backfill-verify      # exit 3 = backlog / inconsistency
```

Daily (as the auditor role): `SELECT count(*) FROM admin_authz.reconcile();` must be 0 (existing A2 monitor), and
`verify-audit-chain` must print "intact".

## 4. Exit codes, retries and alerting

| Exit | Meaning | Retry | Alert |
|---|---|---|---|
| 0 | Committed (or nothing to do) / verify OK | — | — |
| 1 | Unexpected failure (DB unreachable, lock wait exceeded, concurrent write made self-verification fail). Nothing committed. | Next cycle (natural retry). Optionally 1 immediate retry after 60 s with jitter. | **Page** after 3 consecutive failures (≈ 45 min). |
| 2 | Refused: wrong credential (`BACKFILL_REQUIRES_OWNER`), `RECONCILIATION_REQUIRES_BACKFILL`, `BACKFILL_VERIFICATION_FAILED`, missing operator flag, admin runtime misconfigured. Nothing committed. | **No retry** (configuration problem). | **Page immediately.** |
| 3 | `investment-accounts-backfill-verify` found a backlog (eligible owners without account or finding) or an inconsistency. | Next cycle. | Warn on the first; **page** if it persists for 2 consecutive cycles after a successful reconcile. |

Also alert when: no successful run for 2 h (dead-man switch on the last `INVESTMENT_ACCOUNT_RECONCILIATION_COMPLETED`);
the number of OPEN quarantine findings grows (operations review queue); the A2 evidence monitor returns findings
(existing A2 incident runbook `ADMIN_A2_AUTHZ_INCIDENT_RUNBOOK.md`).

## 5. Reconciliation of findings (people, not the job)

Quarantine findings appear under `GET /account-quarantine` (`availableActions.RESOLVE`). Operations requests a
resolution (link to an existing account / create an account / no account), Compliance approves in the Approval Center.
The job never resolves findings and never re-links a quarantined portfolio. A resolved finding is not re-opened by
later runs; a new problem for the same subject produces a new finding only after the previous one is resolved.

## 6. Rollback

A reconciliation run is rolled back like a backfill run (`ADMIN_A3_BACKFILL_ROLLBACK.sql`, owner, `-v operator
-v approval_ref -v run_id`), **newest first** and **only while untouched by governance**. Otherwise forward-only
(decision A3-D5). Rolling back only removes what the run created; investor data, holdings and transactions are unchanged.

## 7. Evidence from the sandbox

| Test | What it proves |
|---|---|
| IA-22 (e2e, restricted roles) | owners who became eligible after the backfill (individual, joint, corporate) and late portfolios are provisioned by reconciliation; no auto-activation |
| IA-23 | concurrent runs and a failed run followed by a retry: exactly one PENDING_ACTIVATION account per owner |
| IA-24 | an unclassified investor gets nothing until classified, then an account from the next run; the quarantined portfolio is linked by an approved LINK_EXISTING_ACCOUNT through the column-scoped grant (`linkPortfolio()`) |
| IA-29 | a corporate account without an application is quarantined instead of failing the whole run (rehearsal finding) |
| `scripts/test-backfill-cli.sh` | the built CLI with the provisioning role: runtime/CLI roles refused (exit 2), dry run writes nothing, reconcile idempotent, verify exit 3 on backlog, rollback newest-first |
| `scripts/upgrade-rehearsal.sh` | A2 → A3 upgrade on a synthetic DB with the Neon-like non-superuser owner, late registration → verify 3 → reconcile → verify 0, per-currency totals unchanged, evidence monitor 0 findings |
| A1/A2 public auth and onboarding e2e suites | investor registration, login and onboarding unchanged |

## 8. Residual limits

* Provisioning is **periodic**: up to one cadence interval (15 min) between registration and account creation.
* The job holds the evidence key (see §2).
* A long-running run blocks the next one (lock); at current volumes a run takes seconds. Measure the dry run before
  increasing the data volume by orders of magnitude.
* Joint accounts get an account but cannot be activated (no joint bank source; `ADMIN_A3_JOINT_BANK_SOURCE_PROPOSAL.md`).
* Corporate accounts without an application, and portfolios of unclassified investors, wait in quarantine for a person.
