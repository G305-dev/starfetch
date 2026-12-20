# Admin A4 + A5 — A3 → A4/A5 upgrade rehearsal (0.5.1: A3 → migration 25 → migration 26 → migration 27 → migration 28)

> **Later rehearsal (19 December 2026): m28 → m29 → m30.** The operational closeout adds migration 30. It was rehearsed from a
> populated m28 database: `REHEARSAL_OK`, data and ledger totals preserved, VERIFY 105 tables / 41 guards, reconcile 0, flags-off
> rollback probes before and after candidate data, all negative SQL passing. Results and procedure are in
> `ADMIN_A4_A5_OPS_RUNBOOKS.md` §1 and §6. The 0.5.1 rehearsal below is kept unchanged as history.

Result: **`REHEARSAL_OK`**, run on Linux on 2026-12-15 (17:11:25Z start) for 0.5.1, after the last code change. Earlier runs: 15:26:34Z for 0.5.0 (25 → 26 → 27), 13:25Z for 0.4.0 (25 → 26), 2026-12-14 (25 only).
- Environment: Node 24.23.0, PostgreSQL 17, owner `starfetch_test_role` (`super=f createrole=f bypassrls=f`).
- Database: a synthetic database `starfetch_rehearsal`, dropped at the end.
- Script: `evidence/scripts/upgrade-rehearsal.sh` (sandbox-only bash).
- Full log: `evidence/logs/upgrade-rehearsal-051.out`. Every number below is quoted from that log.

| | |
|---|---|
| Pinned A3 (what production runs; PR #87) | `ab5a55acba87e8fb1e21164ed062b4767b3a58e7`. Built from `git archive`; `dist/admin-cli/main.js` and its own Prisma client (no A4/A5 models) |
| Baseline of this change | `d27d609c09ce3943dabe4a7fddb1b10d90228422`. `git diff ab5a55a d27d609 -- src prisma` = **0 lines** |
| Candidate | the working tree = baseline + `A4_A5_CUMULATIVE_FROM_d27d609.patch` |

## Steps and results

| # | Step | Result |
|---|---|---|
| 0 | Owner attributes | non-superuser, no CREATEROLE, no BYPASSRLS |
| 1 | Pinned: 24 migrations, A2 privilege matrix, A2 custody, synthetic key, A3 guards, A3 provisioner, VERIFY | migrate rc 0, VERIFY rc 0/0 (`72 tables`). Baseline-table grants digest `2efc0383b52692bb4f933b2c34ce30bd` |
| 1 | Migration history | all 24 historical migrations **byte-identical** in the candidate; the candidate adds only `20261214090000_admin_a4a5_products_ledger`, `20261215090000_admin_a4a5_investment_policies`, `20261216090000_admin_a4a5_final_policy` and `20261217090000_admin_a4a5_schedule_binding` |
| 2 | Synthetic legacy data (4 portfolios, holdings, transactions in GBP / NGN / USD) | — |
| 2a | Pinned CLI with the runtime role | rc **2** (refused, expected) |
| 2b/c | Pinned CLI backfill + verify (provisioning role) | rc 0 / 0. 4 portfolios: 2 linked, 2 quarantined, 0 unaccounted |
| 2 | Totals BEFORE | holdings GBP n=1 sum=555; NGN n=3 sum=2740000; USD n=1 sum=12345; transactions NGN n=2 sum=2490000; USD n=1 sum=12345. A3 digest `455173f3bfd6eafadc8f148bdf885989` (synthetic rows carry run-time timestamps, so the digest differs per run; it must be equal BEFORE/AFTER within a run); `reconcile()` 0 findings |
| 3a | `prisma migrate deploy` with migrations 1–25 only (0.3.0 shape) | rc 0, applies `20261214090000_admin_a4a5_products_ledger`, sha256 `305dc25282028d153396d4703623a8a66ae174172b5558c186df900a36c731a2`. Runtime `SELECT investments` → refused (no grants yet) |
| 3b | `prisma migrate deploy` with migrations 1–26 only (0.4.0 shape) | rc 0, applies `20261215090000_admin_a4a5_investment_policies`, sha256 `48cc993d50587589d62c3a4529e76230476fb2c746176efa171713b13abb5d2c` |
| 3c | `prisma migrate deploy` with migrations 1–27 only (0.5.0 shape) | rc 0, applies `20261216090000_admin_a4a5_final_policy`, sha256 `95af8c77c0f4728f2da72cfb01f4426c5c2c772cba36a3ad431c1c78b9052b98`. Seeds: `money-flows.verify` exists (nonGrantable=false), in **0** role definitions; Super Admin deny-list size **30** |
| 3d | Candidate `prisma migrate deploy` | rc 0, 28 migrations found, applies `20261217090000_admin_a4a5_schedule_binding`, sha256 `d175998bf1e8dd1a9b7a3d654c26966736a95e0f7f4686e26389e9767c3f7b0a`. Triggers `investment_maturities_terms_binding`, `investments_terms_binding` present. `migrate status`: up to date |
| 3 | **Fail-closed window** (after migration, before grants) | grants on the 20 A4/A5 tables for runtime / CLI / auditor / provisioner / PUBLIC = **0**. Runtime `SELECT ledger_entries` → `permission denied` |
| 3 | Candidate SQL: A2 privileges, A2 custody, A3 guards, **A4/A5 guards**, A3 provisioner, VERIFY | every script rc 0. VERIFY rc 0/0, `92 tables`, 30 guards (A3 72). Baseline-table grants digest after = before (`2efc0383…`). Provisioner A4/A5 privileges = **0** (not broadened) |
| 4 | Totals AFTER | **identical** to BEFORE. A3 digest AFTER = `455173f3bfd6eafadc8f148bdf885989` (the script fails unless BEFORE == AFTER). A4/A5 financial rows (incl. redemptions, rollovers, interest periods, verifications): 0 (no backfill, no opening balances, POL-13) |
| 4 | **Pinned A3 CLI on the upgraded schema** | verify rc 0. Reconcile (idempotent) rc 0. Late registration → verify rc **3** (expected), then reconcile rc 0 → verify rc 0 |
| 4 | Candidate CLI verify | rc 0 |
| 5 | A3 provisioning watchdog query (auditor role) | rc 0, intact / clean / fresh = true / true / true |
| 5 | Authz monitor, pinned **and** candidate script (`ADMIN_AUDITOR_DATABASE_URL` = auditor) | rc 0, `"status":"CLEAN"` for both |
| 5 | `ADMIN_A4A5_NEGATIVE.sql` as app / cli / aud / prov | rc 0. 50 refusals (12 skipped: empty tables) / 8 / 8 / 7 |
| 5 | `admin_authz.reconcile()` after the upgrade (now also covering the A4/A5 tables) | 0 findings |
| — | Synthetic database dropped | `REHEARSAL_OK` |

## What this proves

- The four A4/A5 migrations are purely additive for A3 data, whether 25–28 are deployed together or one after the other (0.3.0 → 0.4.0 → 0.5.0 → 0.5.1 shape). Migration 28 changes no grant, table or permission (the baseline-table grants digest and the fail-closed count are unchanged). Legacy money totals and the A3 content digest are unchanged, and the grants on the 72 existing tables are unchanged.
- Between `migrate deploy` and the grant step, the new tables are unreachable for every non-owner role (fail closed).
- The **pinned A3 CLI keeps working on the upgraded schema**. This supports the application rollback in `ADMIN_A4_A5_RUNBOOKS.md` §3.
- The A3 provisioner, the A3 watchdog and the A2 authz monitor need no change.

## What it does not prove

- **It was not run against a copy of production data.** The data is synthetic.
- It was not run on Windows or on Neon. Neon-specific role and ownership behaviour must be checked during the real change window (runbook §1).
- The pinned A3 **HTTP runtime** was not started against the upgraded schema. Only the pinned CLI and the monitor ran. A3 code does not read the new tables, but see the rollback limits in runbook §3.

## How to re-run (sandbox only)

```bash
source scripts/env.sh   # sandbox env: loopback PostgreSQL 17, synthetic passwords
bash scripts/upgrade-rehearsal.sh /path/to/upgrade-rehearsal.out
```

The script needs:
- the pinned tree built at `/home/user/.cache/a45/pinned/starfetch-investment-backend`, via `git archive ab5a55a`, `npm ci` or hardlinked node_modules, `prisma generate` and `nest build`;
- the candidate built with `npx nest build`.

It creates and drops `starfetch_rehearsal` and refuses any non-loopback host.
