# A2 — Apply Checklist and Evidence Index

Everything in this package, what it proves, and how to check it yourself.

---

## 1. Get it running

```powershell
# Windows PowerShell
npm ci
npx tsc --noEmit
node tests\a2\run-all.mjs
npx next build
```

```bash
# macOS / Linux
npm ci && npx tsc --noEmit && node tests/a2/run-all.mjs && npx next build
```

Windows-specific detail — certificates, SANs, long paths, execution policy — is in
`A2_WINDOWS_SETUP.md`. Read that one before fighting a `__Host-` cookie.

---

## 2. What was verified, and how

### Automated, runs on your machine

| Check | Command | Result |
|---|---|---|
| TypeScript, whole project | `npx tsc --noEmit` | exit 0, no diagnostics |
| Production build | `npx next build` | `Compiled successfully` |
| Body validation rules | `node tests/a2/validate.behavior.mjs` | **21/21** |
| Error classification rules | `node tests/a2/errors.behavior.mjs` | **15/15** |

These are executions, not inspections. Each imports the compiled module and asserts
what it does with a real input. There is no source-grep in any test.

**Their honest scope:** they exercise the client's rules. They do not verify backend
authorization, credential invalidation, or database behaviour, and nothing here
should be read as claiming they do.

### Integration run — browser against the synthetic backend

| Result | Count |
|---|---|
| Screenshot states captured | **56 / 56**, 0 failed (32 desktop + 24 mobile) |
| Upstream requests | **338**, every one HMAC-verified |
| Signature rejections | **0** |
| Write requests (POST) | **31** |
| Distinguishable screenshots | 56 distinct (no duplicate-content frames) |

The synthetic backend verifies every signature against the real canonical string
from `lib/admin-api/signing.ts` and rejects any request that does not match — so a
green run means 338 correctly signed requests, not 338 requests that happened to be
sent.

**Write paths proven by an observed request**, not by a success message:

| Path | Requests |
|---|---|
| Step-up grant | 10 |
| Step-up verify | 10 |
| Recovery review (review + 409 + emergency) | 3 |
| Suspend | 2 |
| Approve | 1 |
| Reject | 1 |
| Cancel approval | 1 |
| Independent recovery authorization | 1 |
| Grant role | 1 |
| Invite staff | 1 |

A write state only passed when its request appeared in the upstream log. Any state
that rendered a success banner without a matching request was treated as a failure —
that rule is what caught the emergency-recovery path reporting "Done" when nothing
had been sent.

### What this evidence does *not* establish

- It runs against a **synthetic backend** with invented data, not the real service.
- It does not exercise David's actual authorization rules, real credential
  invalidation, or any database behaviour.
- The screenshots show the UI behaving correctly against a fixture that follows the
  contract. If the real backend deviates from the contract, this run would not
  reveal it.

---

## 3. Package contents

| # | File | What it is |
|---|---|---|
| 01 | `README.md` | This file |
| 02 | `STARFETCH_ADMIN_PHASE_A2_FRONTEND_INTEGRATION.patch` | Cumulative patch vs `6f35256` |
| 03 | `A2_CONTRACT_NOTES.md` | Error codes, header matrix, canonical form |
| 04 | `A2_WINDOWS_SETUP.md` | PowerShell, certs, SANs, `.env` |
| 05 | `A2_INTEGRATION_NOTES.md` | What changed in round 2 and why |
| 06 | `A2_EVIDENCE_INDEX.md` | Screenshot-by-screenshot index |
| 07 | `lib/admin-api/` | Validators, client, errors, contracts, signing |
| 08 | `.env.example` | Template, placeholders only |
| 09 | `components/admin/a2/` | The three live surfaces |
| 10 | `app/admin/{staff,approvals,audit-logs}/page.tsx` | Page integration |
| 11 | `app/api/admin-gateway/[...segments]/route.ts` | The BFF route |
| 12 | `lib/admin/navigation.ts` | Nav entries flipped to live |
| 13 | `tests/a2/` | The two behavioural suites |
| 14 | `scripts/admin-a2-*.ts` | Contract, pipeline and preservation checks |
| 15 | `screenshots/` + `upstream-final.jsonl` | The captured evidence |

Every file is either source that belongs to the change or evidence that the change
works. No `node_modules`, no build output, no private key, no secret, no hardcoded
certificate path, no `env.sh`.

---

## 4. Applying the patch

The patch is against `6f35256`. Check before applying:

```powershell
git apply --check --verbose .\STARFETCH_ADMIN_PHASE_A2_FRONTEND_INTEGRATION.patch
```

Silence means clean. **Do not use `--force`** — a failed context means the tree is
not at the baseline, and forcing produces a tree that compiles in places and is
wrong in others.

Expected result: **31 files, +11,559 / −126.**

---

## 5. Where to look first

1. **`A2_INTEGRATION_NOTES.md`** — the round-2 corrections and the defects they
   closed. If you read one file, read this one; it says what was wrong before.
2. **`app/admin/staff/page.tsx`** — the smallest of the three surfaces, and the
   clearest example of the integration pattern.
3. **`lib/admin-api/a2-client.ts`** — the error pipeline. The round-2 defect that
   broke every failure message lived here.
4. **`docs/admin/A2_EVIDENCE_INDEX.md`** — if you would rather start from the
   screenshots.
