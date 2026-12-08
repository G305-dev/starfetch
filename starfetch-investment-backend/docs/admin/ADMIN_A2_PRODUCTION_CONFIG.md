# Admin A2: Production Configuration and Environment Matrix

All values live in the platform secret store (Vercel project environment for the backend, the operator's protected
`cli.env` for the CLI). **Never** commit values, never reuse a secret across variables, never reuse investor/KYC/corporate
secrets (the backend refuses: `ADMIN_API_MISCONFIGURED` lists the offending variable names only). Generate admin secrets
with `node scripts/generate-admin-secrets.mjs v1`.

Legend: **B** = backend runtime, **C** = operator CLI, **M** = migration job. "Approval" = who must approve the value
before it is set in production.

## 1. Database connections

| Variable | Where | Value | Approval |
|---|---|---|---|
| `DATABASE_URL` (migration job) | M | `neondb_owner` URL, `sslmode=require`. Used **only** for `prisma migrate deploy` and the privilege SQL | DBA |
| `DATABASE_URL` (backend) | B | `starfetch_app` URL (SQL-created role, §ADMIN_A2_DB_PRIVILEGES_RUNBOOK 1.1), `sslmode=require`, pooled endpoint | DBA |
| `DATABASE_URL` (CLI) | C | `starfetch_admin_cli` URL, direct (non-pooled) endpoint, `sslmode=require` | DBA |
| auditor URL | monitoring job only (§3.1) | `starfetch_admin_auditor` URL. Runs `admin_authz.reconcile()`, `verify_ledger()`, `ledger_entries()` and exports to the independent audit destination. **Never** configured in the backend or CLI | DBA |
| custody role `starfetch_authz` | none (NOLOGIN) | No password, no URL. Owns schema `admin_authz` (evidence keys + ledger). Created with SQL by the DBA (`ADMIN_A2_AUTHZ_PRIVILEGES.sql` header) | DBA |

The owner URL (`neondb_owner`) is a migration/break-glass credential. It must never be set in the Vercel backend
environment or in `cli.env`: whoever holds it can disable guard triggers (A2-FAS residual risk R1, detected by
reconciliation, see `ADMIN_A2_AUTHZ_BOUNDARY.md`).

## 2. Admin API (Phase A1, unchanged)

| Variable | Where | Format / rule | Default | Approval |
|---|---|---|---|---|
| `ADMIN_API_ENABLED` | B C | `approved-v1` to enable; anything else = disabled (every `/api/v1/admin/*` → generic 404) | `disabled` | David |
| `ADMIN_API_RELEASE_APPROVED` | B C | `true` (both flags needed) | `false` | David |
| `ADMIN_BFF_HMAC_KEYS_JSON` | B | `{"<kid>":"<base64url ≥32 bytes>"}`, 1–2 keys (rotation); must equal the admin frontend server's keyring | — | Platform |
| `ADMIN_MFA_ENCRYPTION_KEYS_JSON` | B C | `{"current":"<kid>","keys":{"<kid>":"<base64 32 bytes>"}}` (`ADMIN_A1_MFA_KEY_ROTATION_RUNBOOK.md`) | — | Platform |
| `ADMIN_RECOVERY_CODE_HMAC_SECRET` | B C | base64/base64url ≥32 bytes | — | Platform |
| `ADMIN_CSRF_HMAC_SECRET` | B | base64/base64url ≥32 bytes | — | Platform |
| `ADMIN_RATE_LIMIT_HMAC_SECRET` | B | base64/base64url ≥32 bytes | — | Platform |
| `ADMIN_RATE_LIMIT_REDIS_REST_URL` | B | `https://…` Upstash REST URL, no credentials/query/fragment. May be the **approved shared Upstash database** (same URL as the corporate/market-data limiters); isolation is by key namespace `sf:admin:v1:rl:` and a dedicated ACL token — see §2.1 | — | Platform |
| `ADMIN_RATE_LIMIT_REDIS_REST_TOKEN` | B | The backend checks **only the length (≥20 chars)**. It does **not** compare this value with `CORPORATE_O2_RATE_LIMIT_REDIS_REST_TOKEN`: a reused corporate token is accepted at start-up (pinned by `admin-config.spec.ts`). Operational policy (recommended, not enforced by the application): on the shared database use the REST token of a dedicated admin ACL user (§2.1), never the database's Standard token and never the corporate token | — | Platform |
| `ADMIN_STAFF_EMAIL_POLICY` | B C | must be exactly `any-domain-invitation-only` (D-18); missing = misconfigured | — | David |

### 2.1 Redis: shared Upstash database, separate admin namespace (approved topology)

Production uses **one shared Upstash Redis database** for the admin, corporate-onboarding and market-data limiters/caches.
Separation is by key namespace and credential, not by database:

| Consumer | Key namespace (code constant) | REST token variable |
|---|---|---|
| Admin API limiter | `sf:admin:v1:rl:` (`ADMIN_RL_PREFIX`, `admin-rate-limiter.service.ts`) | `ADMIN_RATE_LIMIT_REDIS_REST_TOKEN` |
| Corporate O2 limiter | `sf:corporate:o2:rate:v1:` | `CORPORATE_O2_RATE_LIMIT_REDIS_REST_TOKEN` |
| Market data cache | `sf:market-data:v1:` | `MARKET_DATA_REDIS_REST_TOKEN` |

Admin keys contain only HMAC-derived identifiers (no raw email/IP). The namespaces cannot collide.

**What is and is not enforced.** The namespace separation is enforced by code (fixed key prefixes). Credential
separation is **not** enforced by the application: `admin-config.service.ts` only requires the admin REST token to be
at least 20 characters and does not reject a value equal to `CORPORATE_O2_RATE_LIMIT_REDIS_REST_TOKEN` (or to the
database's Standard token). Using the same full-privilege token for every consumer would work, but any one compromised
consumer could then read or delete the others' keys. The **recommended** (not enforced) practice is therefore a dedicated
admin ACL token. Whether it is in place must be checked by the platform owner during the release checklist (the
`ACL GETUSER` output below), not assumed from application start-up. On the shared database create an Upstash ACL user
restricted to the admin namespace and the three commands the limiter's single `EVAL` script uses (run once by the
platform owner in the Upstash console CLI; never paste tokens into tickets or chat):

```
ACL GENTOKEN starfetch-admin-rl
ACL SETUSER starfetch-admin-rl on >"<token returned above>" resetkeys ~sf:admin:v1:rl:* -@all +eval +incr +pttl +pexpire
ACL GETUSER starfetch-admin-rl
```

Set `ADMIN_RATE_LIMIT_REDIS_REST_URL` = the shared database REST URL and `ADMIN_RATE_LIMIT_REDIS_REST_TOKEN` = that ACL
user's token (ACL GENTOKEN output; `ACL RESTTOKEN starfetch-admin-rl <password>` re-issues one). Verify in **staging
first** that an admin login is rate-limited normally and that the token cannot read a key outside `sf:admin:v1:rl:`
(e.g. `GET sf:market-data:v1:snapshot` must return a NOPERM error). If the ACL user cannot be created, the fallback is a
separate Upstash database for admin (the earlier A1 recommendation). The admin limiter fails closed (`503`) on any Redis
error; it has no in-memory fallback. Rotate by creating a new ACL token, deploying it, then revoking the old one with
`ACL SETUSER starfetch-admin-rl resetpass >"<new token>"`.

## 3. Staff governance and recovery (Phase A2, new)

| Variable | Where | Format / rule | Default | Approval |
|---|---|---|---|---|
| `ADMIN_STAFF_GOVERNANCE_ENABLED` | B | `approved-v1` enables the Approval Center / governance API (30 operations, incl. the A2-IR independent recovery authorization, which needs no other flag). Otherwise every A2 route → `503 FEATURE_UNAVAILABLE {feature: STAFF_GOVERNANCE}` after authentication | off | **David** |
| `ADMIN_INVITATION_URL_BASE` | C | `https://<admin host>/admin/invitation` exactly (no query/fragment/credentials). `http://localhost` only when `NODE_ENV≠production`. Needed for `--link-file`; `--token-file` works without it | — | Platform |
| `ADMIN_EMERGENCY_RECOVERY_ENABLED` | B C | `approved-v1` enables emergency recovery; anything else = disabled | off | **David (ER-4)** |
| `ADMIN_RECOVERY_AUTHORITY_KEYS_JSON` | B C | `[{"keyId":"ra-2026-chair","holder":"Board Chair","publicKeySpki":"<base64 DER SPKI Ed25519>"}]`, 1–5 keys, unique key ids (3–64 `[A-Za-z0-9._-]`) and holders. **Public keys only** | — | **David (ER-1)** |
| `ADMIN_EMERGENCY_RECOVERY_COOLOFF_SECONDS` | B C | integer 3600–432000; empty = 86400 | 86400 | **David (ER-2)** |

An invalid emergency configuration keeps the path closed and logs `ADMIN_EMERGENCY_RECOVERY_MISCONFIGURED` with variable
names only; it never disables the rest of the admin API.

**Fixed policies (code constants, not configurable):** approval TTL 72 h; emergency request TTL 7 days; authority
statement validity 1–72 h; `reason` 8–2000 chars; credential reissue ≤3; step-up required for every governance mutation.

### 3.1 Authorization evidence boundary (A2-FAS, new)

| Variable | Where | Format / rule | Default | Approval |
|---|---|---|---|---|
| `ADMIN_AUTHZ_EVIDENCE_KEY_ID` | B C | key id `[A-Za-z0-9._-]{1,64}`, e.g. `authz-v1` (generator: `authz-<version>`). Must be an **ACTIVE** kid in `admin_authz.evidence_keys` | — | Platform + DBA |
| `ADMIN_AUTHZ_EVIDENCE_KEY` | B C | base64url (or base64), **≥32 bytes**; distinct from every other admin and investor/KYC/corporate secret (the backend refuses reuse: `ADMIN_API_MISCONFIGURED`). Same value in the backend and in `cli.env` | — | Platform + DBA |

Required whenever the admin API is enabled: a missing or short key makes the admin API `misconfigured` (fail closed).
The same secret is installed **once** in PostgreSQL by the DBA, as the custody role, with
`ADMIN_A2_AUTHZ_KEY_INSTALL.sql` (it prompts for the key so it never appears in shell history). The database refuses
every widening write to the nine protected tables that does not carry evidence MACed with an ACTIVE key.

Rotation (no downtime): install the new kid (`ACTIVE`) → deploy backend + CLI with the new id/key → retire the old kid
(`-v retire=1`). Keys are never deleted or reused (the ledger keeps verifying old entries). A suspected key leak is an
incident: `ADMIN_A2_AUTHZ_INCIDENT_RUNBOOK.md`.

Monitoring job (auditor credential, outside the backend; see `ADMIN_A2_AUTHZ_MONITORING.md`): every 15 minutes export
`ledger_entries(<last seq>, 10000)` to the independent audit destination, run `reconcile()` and `verify_ledger()`; any
returned row is a P1 alert.

## 4. CLI `cli.env` (operator, protected file)

`DATABASE_URL` (CLI role), `ADMIN_API_ENABLED`, `ADMIN_API_RELEASE_APPROVED`, `ADMIN_MFA_ENCRYPTION_KEYS_JSON`,
`ADMIN_RECOVERY_CODE_HMAC_SECRET`, `ADMIN_STAFF_EMAIL_POLICY`, `ADMIN_INVITATION_URL_BASE`, `ADMIN_AUTHZ_EVIDENCE_KEY_ID`,
`ADMIN_AUTHZ_EVIDENCE_KEY` (A2-FAS: the CLI seals its bootstrap / role-approval / emergency writes), and for emergency recovery
`ADMIN_EMERGENCY_RECOVERY_ENABLED`, `ADMIN_RECOVERY_AUTHORITY_KEYS_JSON`, `ADMIN_EMERGENCY_RECOVERY_COOLOFF_SECONDS`
(must equal the backend values). `NODE_ENV=production`.

## 5. Environment profiles

| Variable | Local dev | CI | Staging | Production (A2 deploy day) | Production (after approvals) |
|---|---|---|---|---|---|
| `ADMIN_API_ENABLED` / `_RELEASE_APPROVED` | as needed | test values | `approved-v1`/`true` | unchanged from A1 | unchanged |
| `ADMIN_STAFF_GOVERNANCE_ENABLED` | `approved-v1` | set by tests | `approved-v1` | **unset** | `approved-v1` (David) |
| `ADMIN_EMERGENCY_RECOVERY_ENABLED` | unset | set by tests | test keys only | **unset** | per ER-4 |
| `ADMIN_RECOVERY_AUTHORITY_KEYS_JSON` | — | synthetic | staging-only keys (never production keys) | unset | ER-1 public keys |
| `ADMIN_EMERGENCY_RECOVERY_COOLOFF_SECONDS` | 3600 | 3600 | 3600 | — | ER-2 |
| `ADMIN_INVITATION_URL_BASE` | `http://localhost:3000/admin/invitation` | — | staging host | prod admin host | prod admin host |

## 6. Node and dependencies

- Node **24** LTS for build and runtime (verified, see `FINAL_REPORT.md`); `npm ci` from the committed lockfile.
- CI gate: `.github/workflows/backend-security.yml` runs `npm run security:audit` (`scripts/security/check-prod-audit.mjs`):
  fails on **any** production advisory that is not allowlisted, on an allowlisted advisory above its approved severity,
  on an expired allowlist entry, and when the audit cannot run (fail closed). Current allowlist: GHSA-36xv-jgw5-4q75
  (`@nestjs/core` / `@nestjs/platform-express` SSE, moderate; the 2 remaining moderate findings), review by
  2027-03-31; the app has no `@Sse` route (guarded by `src/common/security/dependency-security.spec.ts`). The workflow
  also runs typecheck, the file-type check and the security/filter contract tests on Node 24.
- The gate's own logic is tested by `npm run security:audit:selftest` (`node --test scripts/security/audit-gate-lib.test.mjs`):
  JSON validation, allowlist matching by advisory id, severity ceiling, `reviewBy` expiry and fail-closed behaviour when
  the audit output is missing or malformed. Allowlist entries live in the gate script with a reason, an approved maximum
  severity and a `reviewBy` date; adding one needs a security review (David). Never disable the gate or widen an entry
  to make CI pass.
- Overrides (keep): multer 2.5.0, body-parser 1.20.9, express 4.22.3, qs 6.16.2, file-type 21.3.4, lodash 4.18.1,
  cross-spawn 7.1.2. No `npm audit fix --force`; no NestJS major in A2.
