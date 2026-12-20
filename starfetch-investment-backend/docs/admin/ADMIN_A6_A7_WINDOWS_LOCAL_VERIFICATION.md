# Admin A6 / A7: local verification with PowerShell 7 (Windows) and the equivalent Linux path

> **Combined tree (PR #93 + A4/A5 operational closeout, 19 December 2026).** This page describes the original A6/A7 profile
> (`A6A7_PINS.json`, HEAD df5dd82, 29 migrations). Its behaviour is unchanged. To verify the cumulative change set on main
> 5f8b0b11, pass `-Pins starfetch-investment-backend\scripts\ops\A4A5_OPS_PINS.json`. That profile checks content identity
> (tree hash) instead of HEAD and expects 30 migrations; see `ADMIN_A4_A5_OPS_RUNBOOKS.md` §4.

> **Windows has NOT been run.** No step below has been executed on Windows by the authors of this change set. The scripts were
> executed **only on Linux** (Debian 13 sandbox, PowerShell 7.4.6 `pwsh`, PostgreSQL 17.x binaries, Node 24). That run is the
> "equivalent Linux path" (§5). Windows-only branches (`icacls`, `.exe` / `.cmd` resolution, `%LOCALAPPDATA%`, no Unix socket
> directory) have not executed. Report the first failing step with `logs\summary.txt` (§4).

Everything here is SYNTHETIC. No step contacts Neon, staging, production, SMTP or any network service other than a loopback
PostgreSQL 17 cluster that the script creates itself. No flag is enabled outside the test processes. No scheduler is started and no
mail is sent. **No Docker, no Caddy.**

## 1. Files (`starfetch-investment-backend/scripts/a6a7/`)

| File | Purpose |
|---|---|
| `a6a7-local.ps1` | The single implementation: `-Stage prepare / setup / verify / integration / artifact / stop / all` |
| `a6a7-prepare.ps1`, `a6a7-setup.ps1`, `a6a7-verify.ps1`, `a6a7-integration.ps1` | Thin wrappers (`-Stage <name>` plus the same parameters) |
| `A6A7.Common.ps1` | Helpers: native-call wrapper, psql through files, `pg_ctl` lifecycle, secrets, CRLF-normalised SHA-256, sanitizer |
| `A6A7_PINS.json` | Base commit, the exact A6/A7 change set (166 paths) and the SHA-256 of each changed file plus m29 (written by `docs/admin/tools/gen-a6a7-pins.py`) |

Parameters: `-Port` (default 55417; a unique loopback port, refused if it is in use), `-PgBin` (default
`C:\Program Files\PostgreSQL\17\bin`, or `/usr/lib/postgresql/17/bin` on Linux), `-WorkDir` (default `%LOCALAPPDATA%\starfetch-a6a7-local`;
refused if it is inside the repository), `-Reset` (recreate the test cluster), `-SkipNpmCi`, `-RequireContractTools`, `-KeepRunning`.

## 2. What each stage does

| Stage | Steps (any failure: exit code 1, `A6A7_LOCAL_FAILED` in the summary) |
|---|---|
| prepare | PowerShell ≥ 7.2, Node 24, PostgreSQL **17** binaries. `HEAD` must equal `df5dd82e…` (the patch is applied, **not committed**). The working tree must differ from the base by **exactly** the 166 pinned paths: an unexpected or missing path fails. Every changed file and m29 must match its pinned SHA-256 (CRLF normalised, so `core.autocrlf=true` checkouts pass). Then `npm ci`. |
| setup | `initdb` (scram-sha-256, generated superuser password passed through a temporary file that is deleted at once) into `<WorkDir>/pgdata`. `postgresql.conf` gets the port, `listen_addresses='127.0.0.1'`, UTC. `pg_ctl start` via **`Start-Process -PassThru`** with stdout/stderr to files, a bounded `WaitForExit`, an explicit exit-code check (a missing exit code is an error), the server log in `logs/postgres-server.log` and a `pg_isready` poll. Roles with the **production names** and generated passwords. `starfetch_test` plus the shadow DB, owned by a NOSUPERUSER owner. `prisma migrate deploy`, checking that 29 migrations are applied. The A2 privilege matrix, A2 custody, the synthetic evidence key (`authz-test-1`, the public test fixture), the A3, A4/A5 and A7 guards, the A7 worker and the A3 provisioner. Both VERIFY scripts plus the worker check. |
| verify | Static checks: `prisma validate` and `generate`, `typecheck`, full `tsc`, eslint on every changed `.ts` / `.mjs` file, the lint baseline (exactly 13 errors in 8 files, none in an A6/A7-changed file), `build`, the production audit gate and the monitor self-tests. Then the **full unit suite**, the **full restricted e2e** (runtime, CLI, auditor, provisioner and worker roles; the count of `permission denied` lines is reported) and the contract checks: OpenAPI regeneration must be byte-identical to the committed YAML and JSON, plus fixture semantics including the 19 malformed-fixture self-tests. The contract tools need Python 3 with `pyyaml`, `jsonschema` and `referencing`. Without them the step is reported SKIPPED, and is a failure with `-RequireContractTools`. Runtime contract parity also runs inside the unit suite. |
| integration | A fresh database, then FL-SEED (A4/A5) and NT-SEED (A7) synthetic data. A4/A5 negative SQL as app, cli, aud and prov; A7 negative SQL as wrk, app, cli, aud and prov, **on non-empty tables**. Evidence `reconcile()` must return 0 findings, the audit hash chain must be intact, the authz monitor must be CLEAN, and the A3 CLI backfill-verify runs with the provisioning role. |
| artifact | Copies every log with the generated passwords and keys and every URL password replaced by `<redacted>`, re-scans the copy for any leftover secret, then writes `a6a7-local-evidence-<UTC>.zip` and its `.sha256` in `<WorkDir>`. **The original logs are kept. Nothing is auto-deleted.** |
| stop | `pg_ctl stop -m fast` on **this test cluster's data directory only**. The data directory and logs are kept. |
| all | prepare, setup, verify, integration, then always the artifact, then stop (unless `-KeepRunning`). |

The script never touches any other PostgreSQL server: it refuses a port that is in use instead of reusing it.

Native commands never go through the PowerShell pipeline. `Invoke-Native` starts them with .NET `ProcessStartInfo`:
- `ArgumentList` gives correct quoting on Windows and Linux;
- stdout and stderr are copied byte-for-byte to log files by `CopyToAsync`;
- the wait is bounded, and on timeout the process tree is killed;
- the exit code is checked explicitly, and a missing (`$null`) exit code is an error.

`npm` and `npx` run as `node npm-cli.js` / `node npx-cli.js`, so Windows `.cmd` shims are never launched directly. SQL is always passed
through temporary files (`psql -f`), so quoting is the same on Windows and Linux.

## 3. Running it on Windows (NOT run)

```powershell
# PowerShell 7 (pwsh), from the repository root, on a checkout of df5dd82 with the A6/A7 patch applied (not committed):
pwsh -File starfetch-investment-backend\scripts\a6a7\a6a7-local.ps1 -Stage all -Port 55417 `
     -PgBin 'C:\Program Files\PostgreSQL\17\bin' -WorkDir "$env:LOCALAPPDATA\starfetch-a6a7-local"
# Re-run later: add -Reset (recreates ONLY <WorkDir>\pgdata). Single stages: a6a7-verify.ps1 -Port 55417 ...
```

Prerequisites: Git, Node 24, the PostgreSQL 17 binaries (the Windows service is not needed and is not touched) and optionally Python 3
with `pip install pyyaml jsonschema referencing`. Expected duration: 35–60 min, most of it the full e2e suite.

## 4. If something fails

`<WorkDir>\logs\summary.txt` names the failing step, and each step has its own log next to it (for example `static-05-eslint-changed.log`,
`e2e-restricted-full.log`, `integration-a7-negative-wrk.log`, `postgres-server.log`). Send the **sanitized** zip from the artifact stage,
not the raw logs. Known Windows-only risks, none of them exercised: `icacls` on a non-English system, the `npx.cmd` / `npm.cmd` resolution,
antivirus locking `pgdata`, and a `PgBin` path containing spaces (quoted for `pg_ctl`; the other commands use argument arrays).

## 5. Equivalent Linux path: executed

The same `a6a7-local.ps1` ran under `pwsh` 7.4.6 on Linux with `-Stage all -Reset -Port 55417`, against the final change set (the
pins in `A6A7_PINS.json` of this package). The exact per-step results are in the package's `STATUS_READ_FIRST.md` and
`evidence/logs/ps7-linux-final/summary.txt`; every log is there in sanitized form.

The Linux runs found three problems before the final run:

1. **Wildcard expansion by PowerShell on Linux.** `pwsh` on Linux/macOS expands an unquoted-looking wildcard argument for a
   native command itself, and its `**` is not recursive. The lint-baseline step therefore linted 23 files instead of 388. It now
   calls `npm run lint -- -f json -o …`, so the quoted globs in `package.json` reach eslint unchanged on every OS, and it fails if
   fewer than 300 files are reported. The eslint step for changed files passes explicit paths (37 of 37 linted).
2. **A pre-existing 1-in-256 flaky unit test, untouched by A6/A7.** `csrf.service.spec.ts` "rejects a tampered HMAC" replaces the
   last two hex digits of the HMAC with `ff`. When the HMAC already ends in `ff`, the "tampered" value is identical and the test
   fails. `src/modules/auth/` has no A6/A7 change. The script does not retry or mask it: a run that hits it fails and is re-run.
   Evidence of that run: `evidence/logs/ps7-linux-run1/`.
3. **Output blocking by the PowerShell pipeline.** The first implementation ran native commands as `& cmd *>> log`, which makes
   PowerShell read the child's output. On Linux, Node writes to pipes synchronously, so the full e2e suite stalled whenever pwsh
   fell behind. It took 729 s instead of about 475 s, and 7 tests failed only on timing (Prisma interactive transactions over 5 s,
   60 s test timeouts; no assertion failed). `Invoke-Native` now uses `ProcessStartInfo` with byte-level copies to files (see §2).
   Evidence: `evidence/logs/ps7-linux-run2/`. This is the PowerShell "stdout pipeline blocking" hazard; Windows pipes behave
   differently but are not immune, so the same implementation is used there.

Negative checks of the pinning, also executed: appending one byte to a pinned file gives `pinned SHA-256 mismatch: …FIXTURE_MATRIX.md`
(exit code 1), and an untracked stray file gives `working tree differs from the pinned A6/A7 change set: unexpected […/stray.txt]`
(exit code 1).

The bash scripts used for the Linux evidence in this package (`evidence/scripts/`: `db-setup.sh`, `priv-setup.sh`, `e2e-restricted.sh`,
`static.sh`, `upgrade-rehearsal-a67.sh`, `scratch-migrate.sh`) cover the same ground on the sandbox's system cluster. Those are
sandbox tools: they use fixed throwaway passwords and `sudo -u postgres`, and are not meant for a workstation.

## 6. Later: isolated real Nest / Next BFF integration (not done, documented only)

Out of scope for this package: no frontend or BFF integration has been run and none is claimed. When Emmanuel's admin frontend and BFF
exist, run the real round trip in isolation as follows:

1. Start from the database that `-Stage integration -KeepRunning` leaves behind, which contains the FL-SEED / NT-SEED data. Start the
   backend (`node dist/main.js`) on `127.0.0.1` only, with `NODE_ENV=development` and the generated env (A4/A5 pattern:
   `ADMIN_A4_A5_INTEGRATION_ENVIRONMENT.md`). Enable only the flags under test (`ADMIN_FINANCIAL_LEDGER_ENABLED`,
   `ADMIN_PRODUCTS_INVESTMENTS_ENABLED`, `ADMIN_NOTIFICATIONS_ENABLED`, …, each `approved-v1`). Keep `NOTIFICATION_EMAIL_ENABLED`,
   `MARKETING_DELIVERY_ENABLED` and `A7_NOTIFICATION_DISPATCH_SCHEDULE_ENABLED` **OFF** (no mail, no scheduler).
2. The Next.js BFF signs every admin call with a locally generated `ADMIN_BFF_HMAC_KEYS_JSON` key and forwards only the allowlisted
   routes in `EMMANUEL_ADMIN_A6_A7_FRONTEND_HANDOFF.md`.
3. **TLS / trusted proxy, only as far as needed:** browsers accept the `__Host-sf_admin_session` / `__Host-sf_admin_csrf` / `__Host-sf_admin_mfa` cookies only from a secure context, so terminate TLS
   locally with a dev CA (for example the A4/A5 Caddy template or `mkcert`) on loopback only. The backend still does **not** trust
   `X-Forwarded-*` from the browser: client context arrives only through the signed BFF headers. Do not add a trust-proxy setting,
   relax cookie flags, widen CORS or set `ADMIN_API_RELEASE_APPROVED` outside that local env file. The production controls stay unchanged.
4. Exercise staff login and MFA, the A6 reads, the A7 maker-checker flows (template version, settings, send request, campaign
   create / approve, where publish must answer 422 `MARKETING_DELIVERY_BLOCKED`) and the investor inbox. Then rerun the integration
   checks (negatives, `reconcile()`, chain, monitor).
5. Stop only that cluster (`-Stage stop`) and keep the logs.
