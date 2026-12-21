# A8/A9: Next BFF ↔ Nest joint test plan

**Status:** not yet run jointly. The backend side is verified and the harness is ready. This plan applies to a **sandbox or staging** pair only (never production).

**Contract:** `docs/admin/ADMIN_A8_A9_OPENAPI.json` (`0.8.1-a8a9`).
**Harness:** `scripts/a8a9/a8a9-bff-joint-harness.mjs`. It is plain Node ≥ 20 with no dependencies.

## 1. What has already been proven on the backend side

| Evidence | Where |
|---|---|
| Controllers ≡ contract (routes, methods, success statuses, guard order, permissions, feature gates) | `src/modules/admin/a8a9/admin-a8a9-openapi-parity.spec.ts` |
| Every A8/A9 response that the e2e suite sees matches the contract strictly; `no-store` on success and denial; every documented operation exercised | e2e AD-20 |
| The harness works end-to-end through a signing BFF stand-in (8 read probes plus CSV pass-through with digest check); its flags-off mode detects enabled routes | e2e AD-17 |
| The harness's envelope checker accepts all 24 published fixtures and detects a removed required key (negative control) | `node scripts/a8a9/a8a9-bff-joint-harness.mjs --self-test` → `A8A9_BFF_HARNESS_SELF_TEST_OK` |

What is **not** proven: the real Next BFF's proxying, cookie/CSRF handling, header pass-through and logging behaviour. That is what the joint run checks.

## 2. Preconditions

1. Use a sandbox/staging Nest with migration 31 applied. Run `priv-setup` / the VERIFY scripts, which must report 114 tables, 50 guards, `A8A9_EXPORT_WORKER_PRIVILEGES_OK`.
2. The BFF is configured with the staging HMAC key id/secret. It forwards `/api/v1/admin/**` with the A2 signing scheme, and it has `PROPOSED_ROUTES_ENABLED=true` for A8/A9 screens only in that environment.
3. Synthetic staff only:
   - one maker with the A8/A9 request keys and source keys;
   - one checker holding the `*.approve` keys;
   - one ACTIVE Super Admin (the settings checker).
4. For documents, bind a sandbox entitlement port and signer on Nest. The production bindings (DenyAll and not-configured) show an empty list and return 503 on view.

## 3. Run order

| # | Step | Command / action | Pass criterion |
|---|---|---|---|
| J1 | Self-test | `node scripts/a8a9/a8a9-bff-joint-harness.mjs --self-test` | `A8A9_BFF_HARNESS_SELF_TEST_OK` |
| J2 | Flags OFF | Nest with no A8/A9 flags. Sign in through the BFF UI and copy the session cookie and CSRF token from the browser devtools (do not paste them anywhere persistent). Run with `A8A9_MODE=off`. | `A8A9_BFF_JOINT_OK: 8 checks (mode off)`: every route 503, JSON envelope, `no-store` |
| J3 | Flags ON, reads | Set every flag to `approved-v1` except manual intake, then restart Nest. Run with `A8A9_MODE=on`. | `A8A9_BFF_JOINT_OK: 8 checks (mode on)` |
| J4 | Export via UI | In the BFF UI: request a `STAFF_DIRECTORY` export (step-up, Idempotency-Key, If-Match `"0"`), approve it as the checker, then run `admin-cli exports-run --once` against Nest. | Job `READY` in the UI |
| J5 | CSV pass-through | Rerun J3 with `A8A9_BFF_CSRF` and `A8A9_REPORT_EXPORT_ID=<id>`. This uses 1 of the 3 retrievals. | 9 checks OK; `digest verified`: the BFF passed the bytes through unchanged with `text/csv`, attachment, `no-store`, and both `X-SF-*` headers |
| J6 | Document view | Click "View" in the UI. | A new tab opens the signed URL. **Grep the BFF logs for the signed URL host/query: 0 hits.** |
| J7 | Download | Request a download, approve it, then redeem it. Redeem it a second time. | First redeem opens an attachment URL; the second returns 409 `GRANT_ALREADY_REDEEMED` |
| J8 | Support | Reply with `If-Match`/`Idempotency-Key`, double-submit the same reply, then reply with a stale etag. | 201; the same 201 replayed; 409 `RESOURCE_VERSION_STALE` |
| J9 | Manual intake | Set the manual intake flag too, then `POST /support/manual-intake` through the BFF. | 503 `D35_INTAKE_NOT_APPROVED` |
| J10 | Settings | Request a security change as the maker. Approving it as a non-Super-Admin checker must be refused; then approve as the Super Admin. Sign in again. | Refused with `SUPER_ADMIN_CHECKER_REQUIRED`; v1 shown; the new session uses the tightened idle timeout |
| J11 | Logs | Grep the BFF and Nest logs for cookie values, CSRF tokens, step-up tokens, signed URLs and CSV content. | 0 hits |

Record the following for each step: the date, the environment, the BFF commit, the Nest commit, the harness output (it never prints secrets), and pass/fail.

## 4. Harness reference

```bash
A8A9_BFF_BASE_URL=https://admin.staging.example \
A8A9_BFF_COOKIE='__Host-sf_admin_session=<value>' \
A8A9_BFF_CSRF='<value>' \
A8A9_MODE=on \
A8A9_REPORT_EXPORT_ID=<uuid> \
node scripts/a8a9/a8a9-bff-joint-harness.mjs
```

- `A8A9_BFF_API_PREFIX` (default `/api/v1`) is the BFF path in front of `/admin/...`.
- Host guard: only localhost or hosts containing `staging`, `sandbox` or `local` are accepted. Override with `A8A9_HARNESS_ALLOW_HOST=<regex>` only for a known test host.
- Exit codes: 0 means OK, 1 means failures (each one is listed), 2 means a configuration error or refused host.

## 5. Known BFF specifics (from the handoff)

1. The CSV retrieval endpoints return `text/csv`. Stream the body through without JSON parsing, re-encoding, disk buffering or logging. The digest check in J5 catches any change.
2. Signed document URLs (≤ 60 s) must never be logged or cached by the BFF.
3. Every A8/A9 response carries `Cache-Control: no-store`. The BFF must not override it.
