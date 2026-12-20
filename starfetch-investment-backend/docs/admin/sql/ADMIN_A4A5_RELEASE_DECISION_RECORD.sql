-- ═══════════════════════════════════════════════════════════════════════════════════════════════════════════════
-- ADMIN A4/A5 — RELEASE DECISION RECORD (owner-only TEMPLATE; contains NO real decision)
--
-- Records ONE named owner's decision for ONE register entry (decisionKey 'POL-NN') or the release itself ('RELEASE') in
-- public.a4a5_release_decisions — the single, immutable, versioned decision record (migration 30). The table is insert-only
-- (UPDATE / DELETE / TRUNCATE refused); a change is a NEW version that supersedes the previous one exactly.
--
-- Who runs it: the database OWNER role only (the runtime app, CLI, auditor, provisioner and worker roles cannot write the
-- table; ADMIN_A4A5_WHT_NEGATIVE.sql R01 / C02 / D04 / K05 proves it). Never run against production without the signed decision document in hand.
--
-- What it does NOT do: it does not activate anything. A recorded decision is used only when
--   (a) the register entry is APPROVED in code (A4A5_POLICY_REGISTER, a reviewed code change), AND
--   (b) the reviewed release pins exactly this effectiveVersion and approvedValueSha256 (A4A5_RELEASE_PINS), AND
--   (c) the database recomputes both hashes to the stored values on every read.
-- Pending, absent, stale (newer than the pin), mismatched (other version / value) or tampered decisions block
-- (RELEASE_POLICY_NOT_ACTIVE / _STALE / _MISMATCH / RELEASE_DECISION_INTEGRITY). Flags, headers and request bodies can
-- never declare an approval.
--
-- Usage (psql, owner connection):
--   psql "$OWNER_URL" -v ON_ERROR_STOP=1 \
--     -v decision_key='POL-26' -v approved_value_file='/path/to/approved-value.json' \
--     -v approver_name='<full name>' -v approver_role='<title / function>' -v decided_on='YYYY-MM-DD' \
--     -v scope='<exact scope approved>' -v evidence_reference='<document id / location>' -v evidence_sha256='<sha256 of the signed document>' \
--     -f docs/admin/sql/ADMIN_A4A5_RELEASE_DECISION_RECORD.sql          # dry run (rolled back)
--   ... -v commit_decision=1 -f docs/admin/sql/ADMIN_A4A5_RELEASE_DECISION_RECORD.sql   # records it
--   Then compute the pin offline with: node scripts/ops/release-value-hash.mjs /path/to/approved-value.json
--   (prints the same approvedValueSha256 the database stores) and put { effectiveVersion, approvedValueSha256 } into
--   A4A5_RELEASE_PINS in a reviewed code change.
--
-- Value shapes consumed by code (anything else is unusable = blocked):
--   POL-26 : {"authorityCodes": ["<AUTHORITY>"], "clearingAccountCode": "<4-digit ASSET, non-investor account confirmed by Finance>",
--             "whtPolicyCodes": ["<WHT policy code>"]}
--   POL-13 : {"cutoffDate": "YYYY-MM-DD", "positions": [{"currency": "NGN", "ledgerAccountCode": "2010", "balanceMinor": "<signed integer string>"}]}
--   others : the approved value as a JSON object (recorded for audit; activation still needs (a) and (b)).
-- ═══════════════════════════════════════════════════════════════════════════════════════════════════════════════
\set ON_ERROR_STOP on
\if :{?decision_key}
\else
  \echo 'decision_key is required (POL-NN or RELEASE). Nothing recorded.'
  \quit
\endif
\if :{?approved_value_file}
\else
  \echo 'approved_value_file is required. Nothing recorded.'
  \quit
\endif
\set approved_value `cat :'approved_value_file'`

BEGIN;
-- The previous version (if any) is superseded EXACTLY; the trigger re-checks sequence, date and computes both hashes.
WITH prev AS (
  SELECT "id", "effectiveVersion" FROM "a4a5_release_decisions" WHERE "decisionKey" = :'decision_key' ORDER BY "effectiveVersion" DESC LIMIT 1
)
INSERT INTO "a4a5_release_decisions" ("id", "decisionKey", "effectiveVersion", "supersedesDecisionId", "approvedValue", "approvedValueSha256",
                                      "approverName", "approverRole", "decidedOn", "scope", "evidenceReference", "evidenceSha256", "contentHash")
SELECT gen_random_uuid(), :'decision_key', COALESCE((SELECT "effectiveVersion" FROM prev), 0) + 1, (SELECT "id" FROM prev),
       (:'approved_value')::jsonb, repeat('0', 64),
       :'approver_name', :'approver_role', (:'decided_on')::date, :'scope', :'evidence_reference', lower(:'evidence_sha256'), repeat('0', 64)
RETURNING "id", "decisionKey", "effectiveVersion", "approvedValueSha256", "contentHash", "recordedBy", "recordedAt";
-- Dry run by default: the row is shown and rolled back. Add -v commit_decision=1 to record it.
\if :{?commit_decision}
COMMIT;
\echo 'Decision recorded.'
\else
ROLLBACK;
\echo 'DRY RUN: nothing recorded (add -v commit_decision=1 after reviewing the row above).'
\endif
