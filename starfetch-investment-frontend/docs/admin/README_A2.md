# STARFETCH ADMIN — PHASE A2 — FRONTEND INTEGRATION

Admin governance integration for the Starfetch admin portal: staff and permission
management, the approval center, and audit logs and security monitoring.

**Contract `1.1.1-a2-ir` · baseline `6f35256` · 30 operations · 15 require step-up**

---

## Start here

| If you want to… | Read |
|---|---|
| Know what was wrong and what changed | **`A2_INTEGRATION_NOTES.md`** |
| Apply it on Windows | **`A2_WINDOWS_SETUP.md`** |
| Check an error code or header | **`A2_CONTRACT_NOTES.md`** |
| See the proof | **`A2_EVIDENCE_INDEX.md`** |
| Apply the patch | `A2_APPLY_CHECKLIST.md` |

---

## Verify it in four commands

```powershell
npm ci
npx tsc --noEmit                 # expect: no output, exit 0
node tests\a2\run-all.mjs        # expect: ALL SUITES PASSED
npx next build                   # expect: Compiled successfully
```

---

## What this is

Three admin surfaces, integrated into the existing page structures rather than
bolted underneath them:

- **Staff & Permissions** — directory, records, roles, sessions, invitations,
  suspension, offboarding, and the three recovery routes.
- **Approval Center** — the decision queue, maker-checker enforcement, stale-version
  handling, and cancellation.
- **Audit Logs & Security Monitoring** — append-only event review, kept separate
  from personal security settings because they answer different questions for
  different people.

Every action is gated on backend-declared capabilities. Permission is never inferred
from a role name. The backend is the authorization boundary; the UI's job is to avoid
offering actions that will be refused, and to render a refusal honestly when one
arrives.

---

## Evidence, stated honestly

| Claim | Support |
|---|---|
| 56 UI states render correctly | Browser run, 32 desktop + 24 mobile, 0 failed |
| Every request is signed correctly | 338 upstream requests, 338 verified against the real canonical string, 0 rejected |
| Writes actually happen | 31 POSTs observed in the upstream log, each tied to a captured state |
| Client rules are correct | 36 executable checks (21 validation + 15 error classification) |

**This was tested against a synthetic backend with invented data.** It does not
establish anything about David's real authorization rules, real credential
invalidation, or database behaviour, and nothing in this package should be read as
claiming it does. The first real integration run is where a contract mismatch will
show up.

---

## Package layout

```
01  README.md
02  STARFETCH_ADMIN_PHASE_A2_FRONTEND_INTEGRATION.patch   cumulative, vs 6f35256
03  A2_CONTRACT_NOTES.md
04  A2_WINDOWS_SETUP.md
05  A2_INTEGRATION_NOTES.md
06  A2_EVIDENCE_INDEX.md
07  lib/admin-api/            validators, client, errors, contracts, signing
08  .env.example              template — placeholders only, no secrets
09  components/admin/a2/      the three live surfaces
10  app/admin/{staff,approvals,audit-logs}/page.tsx
11  app/api/admin-gateway/[...segments]/route.ts
12  lib/admin/navigation.ts
13  tests/a2/                 behavioural suites
14  scripts/admin-a2-*.ts     contract / pipeline / preservation checks
15  screenshots/ + upstream-final.jsonl
```

No `node_modules`, no build output, no private key, no secret, no `env.sh`, no
hardcoded certificate path, and no file that is not either part of the change or
evidence that it works.

---

## Out of scope, deliberately

Not done here, and not claimed: backend changes, schema or migrations, the
integration environment itself, Windows backend compatibility, the database
authorization review, production trusted-IP provisioning, cutover, production
emergency-recovery infrastructure, credential delivery, and final security
approval. Those belong to David's side and to the combined verification step.

Also not done by design: the portal does not apply an offline recovery-authority
signature. Emergency recovery submitted through the UI creates a PENDING request
behind a cool-off and says so on screen — "Nothing is restored by this request
alone." A portal that could complete an emergency recovery on its own would defeat
the reason the route is restricted.
