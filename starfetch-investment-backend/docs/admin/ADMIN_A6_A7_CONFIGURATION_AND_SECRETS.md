# Admin A6 / A7 — configuration, secrets and database privileges

Status: **FINAL CLOSEOUT CANDIDATE, NOT PRODUCTION READY.** Passing synthetic tests approves nothing. Every flag below is **off** by default. No real secret belongs in any file. Generate credentials locally
and share them through the existing secure channel.

## 1. Flags (exact value `approved-v1` = on; anything else, including unset, = off)

| Variable | Process | Effect | Depends on |
|---|---|---|---|
| (A6) none new | API | A6 reads ride on the existing A4/A5 gates: trial balance + account balances need `ADMIN_FINANCIAL_LEDGER_ENABLED`; obligations need `ADMIN_PRODUCTS_INVESTMENTS_ENABLED` | A2 + A3 + the respective A4/A5 flag |
| `ADMIN_NOTIFICATIONS_ENABLED` | API | Templates, manual notifications, deliveries, settings, channel status, staff inbox | `ADMIN_STAFF_GOVERNANCE_ENABLED` |
| `ADMIN_CAMPAIGNS_ENABLED` | API | Campaign draft / approve / publish (publish stays blocked by D-37) | `ADMIN_NOTIFICATIONS_ENABLED` |
| `NOTIFICATION_EVENTS_ENABLED` | API | Outbox events from committed domain evidence. Nothing captured before enablement is backfilled | — |
| `INVESTOR_INBOX_ENABLED` | API | `GET /api/v1/me/notifications`, `/unread-count`, `POST /:messageId/read`. Off = the routes answer the generic 404 | — |
| `NOTIFICATION_EMAIL_ENABLED` | API + worker | E-mail channel. Off = in-app only | `SMTP_HOST` set |
| `NOTIFICATION_DISPATCH_ENABLED` | worker only | The bounded dispatcher. Without it nothing leaves the outbox except in-app rows already written | worker DB URL + role |
| `MARKETING_DELIVERY_ENABLED` | API + worker | Requested marketing gate. **Has no effect while D-37 is unresolved** (`D37_CONSENT_STANDARD_APPROVED = false`) | code release |

Enabling one flag never enables another, and none of them enables money movement.

## 2. SMTP (existing variables, reused by the narrow A7 adapter)

`SMTP_HOST`, `SMTP_PORT` (default 1025), `SMTP_SECURE` (`true`/`false`), `SMTP_USER`, `SMTP_PASS`, `SMTP_FROM`.

- The Message-ID domain comes from `SMTP_FROM`, never from the relay host.
- `GET /admin/notifications/channels` never returns the host, user or password.
- A1 security / recovery mail, joint invitation mail and KYC mail are unchanged and are not routed through A7.

## 3. Notification worker (CLI `notifications-dispatch`)

| Variable | Purpose |
|---|---|
| `NOTIFICATION_WORKER_DATABASE_URL` | Connection of the dedicated role. The worker never uses `DATABASE_URL` |
| `NOTIFICATION_WORKER_ROLE` | Expected role (default `starfetch_notification_worker`). The worker refuses to run as any other role, a superuser, or a role holding forbidden writes |

Bounds: batch 1–50, time budget 5–280 s, max batches 1–200. Exit code 2 = refused (flag off, wrong role, missing URL).

Scheduler: the GitHub Actions workflow `.github/workflows/admin-a7-notification-dispatch.yml` may be active while dispatch is gated off. Running dispatch needs all
of the following:

- the repository variable `A7_NOTIFICATION_DISPATCH_SCHEDULE_ENABLED=true` (or a manual run approved by the protected environment `admin-a7-notification-worker-production`);
- `NOTIFICATION_DISPATCH_ENABLED=approved-v1` as an environment variable;
- the checkout ref pinned to the reviewed merge commit and the compiled CLI verified before credentials are used.

There is no HTTP sweeper endpoint, so no worker secret is exposed through the browser gateways. GitHub's scheduler is best-effort;
timing is never promised.

## 4. Database roles and privileges

Run as the owner / provisioner, in this order, after `prisma migrate deploy`. This is the sequence the upgrade rehearsal
(step 7) and the local scripts (`scripts/a6a7/a6a7-local.ps1 -Stage setup`) executed. Variables:
`-v authz_role=starfetch_authz -v app_role=starfetch_app -v cli_role=starfetch_admin_cli -v auditor_role=starfetch_admin_auditor`.

1. `ADMIN_A2_DB_PRIVILEGES.sql` (classifies the 10 new A7 tables; it refuses unclassified relations);
2. `ADMIN_A2_AUTHZ_PRIVILEGES.sql` (unchanged, re-run);
3. `ADMIN_A3_AUTHZ_GUARDS.sql` and `ADMIN_A4A5_AUTHZ_GUARDS.sql` (unchanged, re-run; idempotent);
4. `ADMIN_A7_AUTHZ_GUARDS.sql` (10 custody triggers; also `-v worker_role=starfetch_notification_worker`). Until it runs, every A7
   table refuses writes with `AUTHZ_GUARD_NOT_INSTALLED` (fail closed, rehearsal step 5);
5. `ADMIN_A7_WORKER_PRIVILEGES.sql` (`-v worker_role=starfetch_notification_worker`; prints `A7_WORKER_PRIVILEGES_OK`);
6. `ADMIN_A3_PROVISIONER_PRIVILEGES.sql` (`-v provisioner_role=starfetch_account_provisioner`; unchanged, re-run);
7. `ADMIN_A2_DB_PRIVILEGES_VERIFY.sql` and `ADMIN_A2_AUTHZ_PRIVILEGES_VERIFY.sql` (must report `DB_PRIVILEGES_VERIFIED: 102 tables …`
   and `AUTHZ_PRIVILEGES_VERIFIED: … 40 guards …`).

Operator checks: `ADMIN_A4A5_NEGATIVE.sql` (`-v as=app|cli|aud|prov`) and `ADMIN_A7_NEGATIVE.sql` (`-v as=wrk|app|cli|aud|prov`), each
connected as that role. Deploy-window abort only: `ADMIN_A7_M29_ABORT.sql` (see the staged-migration document §3).

Worker role: `LOGIN NOSUPERUSER NOINHERIT NOCREATEDB NOCREATEROLE`.

PostgreSQL 16+ (including Neon) automatically grants a role creator with `CREATEROLE` an administrative-only membership from the bootstrap superuser (OID 10). The provisioning and K04 checks permit only that exact incoming grant to the current database owner (`ADMIN TRUE`, `SET FALSE`, `INHERIT FALSE`), or no incoming grant at all. All outbound memberships and any other incoming grant are refused. This is not an isolation boundary against the database owner: the owner can administer or regrant the role and is a trusted production operator. No runtime privilege or table grant is widened.

- **Can read:** templates, template versions, request versions, settings versions, consent events; plus column-limited reads of
  users (`id, email, emailVerifiedAt, role`), investment_accounts, joint_account_members, investor_deactivations (`userId`) and
  staff_accounts (`id, status`).
- **Can write:**
  - UPDATE on `notification_requests` (status / fan-out columns only);
  - INSERT on `notification_messages`;
  - INSERT plus a column-limited UPDATE on `notification_deliveries` and `notification_delivery_attempts`.
- **Has nothing on:** ledger, money, staff secrets, audit, `admin_authz`, approvals or template content. NT-08 proves the refusals
  at runtime.

The local test harness creates the worker role with its own throwaway password; never reuse a harness password anywhere else.

## 5. Secrets inventory (A6/A7 delta)

| Secret | Where | Notes |
|---|---|---|
| `NOTIFICATION_WORKER_DATABASE_URL` | Worker environment / protected GitHub environment only | New. Never in the API process, the BFF or the browser |
| `SMTP_USER` / `SMTP_PASS` | API + worker | Existing variables; only needed when `NOTIFICATION_EMAIL_ENABLED` is set |
| (none) | A6 | No new secret |

Local verification (`scripts/a6a7/`) generates every password and key at run time, keeps them in its work directory (outside the
repository, restricted to the current user) and redacts them from the evidence zip. The evidence key `authz-test-1` used by the tests
is a public synthetic fixture and must never be installed outside a test database.
