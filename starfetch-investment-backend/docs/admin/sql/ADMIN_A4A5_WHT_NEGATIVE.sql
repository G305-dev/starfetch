-- =============================================================================
-- Starfetch Admin A4/A5 operational closeout — NEGATIVE verification of the WHT remittance / release-decision trust
-- boundary (migration 20261219090000_admin_a4a5_wht_remittance). Run CONNECTED AS each restricted role (never the owner):
--
--   psql "$APP_DATABASE_URL"                 -X -v ON_ERROR_STOP=1 -v as=app  -f docs/admin/sql/ADMIN_A4A5_WHT_NEGATIVE.sql
--   psql "$CLI_DATABASE_URL"                 -X -v ON_ERROR_STOP=1 -v as=cli  -f docs/admin/sql/ADMIN_A4A5_WHT_NEGATIVE.sql
--   psql "$AUDITOR_DATABASE_URL"             -X -v ON_ERROR_STOP=1 -v as=aud  -f docs/admin/sql/ADMIN_A4A5_WHT_NEGATIVE.sql
--   psql "$PROVISIONER_DATABASE_URL"         -X -v ON_ERROR_STOP=1 -v as=prov -f docs/admin/sql/ADMIN_A4A5_WHT_NEGATIVE.sql
--   psql "$NOTIFICATION_WORKER_DATABASE_URL" -X -v ON_ERROR_STOP=1 -v as=wrk  -f docs/admin/sql/ADMIN_A4A5_WHT_NEGATIVE.sql
--
-- Additive: ADMIN_A4A5_NEGATIVE.sql and ADMIN_A7_NEGATIVE.sql stay in force unchanged. Same method:
--   priv  — must be refused by the GRANTS (42501 without an AUTHZ_ prefix).
--   guard — the runtime role holds the INSERT / column UPDATE the API path needs, so the refusal must come from a database
--           guard: the evidence guard (42501 AUTHZ_*), an immutability / append-only trigger (55000) or a transition /
--           integrity rule or CHECK (23514 / P0001). Any other error (NOT NULL 23502, unknown column, syntax) is a FAIL.
-- A guard check that needs particular rows declares a `needs` predicate; when it is false the check is reported SKIP (an
-- UPDATE of zero rows proves nothing). FL-29 runs this file for all five roles on the batches it has just driven through
-- DRAFT / AUTHORIZED / POSTED / CORRECTED / CANCELLED / FAILED and requires 0 skipped. Each attempt runs in its own
-- subtransaction and the script ends with ROLLBACK: nothing persists. Synthetic / staging use; it never commits.
-- =============================================================================
\set ON_ERROR_STOP on
\if :{?as}
\else
  DO $$ BEGIN RAISE EXCEPTION 'pass -v as=app|cli|aud|prov|wrk'; END $$;
\endif
SELECT set_config('starfetch.as', :'as', false) \gset sf_discard_
BEGIN;
CREATE TEMP TABLE sf_negw (id text, who text, kind text, needs text, stmt text) ON COMMIT DROP;
INSERT INTO sf_negw VALUES
  -- ── runtime app: privilege denials (release decisions are owner-recorded; pinned batch content is never granted) ──
  ('R01 app INSERT a release decision',             'app', 'priv', NULL, $s$INSERT INTO a4a5_release_decisions (id) VALUES (gen_random_uuid())$s$),
  ('R02 app UPDATE a release decision value',       'app', 'priv', NULL, $s$UPDATE a4a5_release_decisions SET "approvedValue" = '{}'::jsonb$s$),
  ('R03 app DELETE release decisions',              'app', 'priv', NULL, $s$DELETE FROM a4a5_release_decisions$s$),
  ('R04 app TRUNCATE release decisions',            'app', 'priv', NULL, $s$TRUNCATE a4a5_release_decisions$s$),
  ('R05 app DELETE remittance batches',             'app', 'priv', NULL, $s$DELETE FROM wht_remittance_batches$s$),
  ('R06 app UPDATE a pinned batch amount',          'app', 'priv', NULL, $s$UPDATE wht_remittance_batches SET "amountMinor" = "amountMinor" + 1$s$),
  ('R07 app UPDATE a pinned schedule hash',         'app', 'priv', NULL, $s$UPDATE wht_remittance_batches SET "scheduleHash" = repeat('0', 64)$s$),
  ('R08 app UPDATE a pinned authority / account',   'app', 'priv', NULL, $s$UPDATE wht_remittance_batches SET "authorityCode" = 'X1', "clearingAccountCode" = '2010'$s$),
  ('R09 app UPDATE a pinned policy basis',          'app', 'priv', NULL, $s$UPDATE wht_remittance_batches SET "policyBasis" = 'RELEASE_DECISION'$s$),
  ('R10 app TRUNCATE remittance batches',           'app', 'priv', NULL, $s$TRUNCATE wht_remittance_batches$s$),
  ('R11 app DELETE allocations',                    'app', 'priv', NULL, $s$DELETE FROM wht_remittance_allocations$s$),
  ('R12 app UPDATE an allocation amount',           'app', 'priv', NULL, $s$UPDATE wht_remittance_allocations SET "amountMinor" = 1$s$),
  ('R13 app move an allocation to another batch',   'app', 'priv', NULL, $s$UPDATE wht_remittance_allocations SET "batchId" = gen_random_uuid()$s$),
  ('R14 app TRUNCATE allocations',                  'app', 'priv', NULL, $s$TRUNCATE wht_remittance_allocations$s$),
  ('R15 app DISABLE the remittance triggers',       'app', 'priv', NULL, $s$ALTER TABLE wht_remittance_batches DISABLE TRIGGER USER$s$),
  -- ── runtime app: database guards (it holds INSERT and the state-machine columns for the API path) ────────────────
  ('V01 app forges a batch (no evidence)',          'app', 'guard', NULL, $s$INSERT INTO wht_remittance_batches (id) VALUES (gen_random_uuid())$s$),
  ('V14 app forges a well-formed batch (no evidence)', 'app', 'guard', NULL, $s$INSERT INTO wht_remittance_batches (id, "clearingAccountCode", "periodStart", "periodEnd") VALUES (gen_random_uuid(), '1010', DATE '2026-01-01', DATE '2026-01-31')$s$),
  ('V02 app forges an allocation outside a DRAFT',  'app', 'guard', NULL, $s$INSERT INTO wht_remittance_allocations (id) VALUES (gen_random_uuid())$s$),
  ('V03 app forges a WHT remittance journal',       'app', 'guard', NULL, $s$INSERT INTO ledger_journals (id, "sourceType") VALUES (gen_random_uuid(), 'WHT_REMITTANCE')$s$),
  ('V04 app forges a WHT correction journal',       'app', 'guard', NULL, $s$INSERT INTO ledger_journals (id, "sourceType") VALUES (gen_random_uuid(), 'WHT_CORRECTION')$s$),
  ('V05 app posts an open batch without evidence',  'app', 'guard', $n$EXISTS (SELECT 1 FROM wht_remittance_batches WHERE status IN ('DRAFT', 'AUTHORIZED'))$n$,
     $s$UPDATE wht_remittance_batches SET status = 'POSTED', version = version + 1 WHERE status IN ('DRAFT', 'AUTHORIZED')$s$),
  ('V06 app revives a CANCELLED batch',             'app', 'guard', $n$EXISTS (SELECT 1 FROM wht_remittance_batches WHERE status = 'CANCELLED')$n$,
     $s$UPDATE wht_remittance_batches SET status = 'AUTHORIZED', version = version + 1 WHERE status = 'CANCELLED'$s$),
  ('V07 app replays a FAILED batch as POSTED',      'app', 'guard', $n$EXISTS (SELECT 1 FROM wht_remittance_batches WHERE status = 'FAILED')$n$,
     $s$UPDATE wht_remittance_batches SET status = 'POSTED', version = version + 1 WHERE status = 'FAILED'$s$),
  ('V08 app un-corrects a CORRECTED batch',         'app', 'guard', $n$EXISTS (SELECT 1 FROM wht_remittance_batches WHERE status = 'CORRECTED')$n$,
     $s$UPDATE wht_remittance_batches SET status = 'POSTED', version = version + 1 WHERE status = 'CORRECTED'$s$),
  ('V09 app re-points a posted journal / bank line', 'app', 'guard', $n$EXISTS (SELECT 1 FROM wht_remittance_batches WHERE "journalId" IS NOT NULL)$n$,
     $s$UPDATE wht_remittance_batches SET "journalId" = gen_random_uuid(), "statementLineId" = gen_random_uuid(), version = version + 1 WHERE "journalId" IS NOT NULL$s$),
  ('V10 app rewrites approval citations',           'app', 'guard', $n$EXISTS (SELECT 1 FROM wht_remittance_batches WHERE "authorizeApprovalId" IS NOT NULL)$n$,
     $s$UPDATE wht_remittance_batches SET "authorizeApprovalId" = gen_random_uuid(), version = version + 1 WHERE "authorizeApprovalId" IS NOT NULL$s$),
  ('V11 app skips a batch version',                 'app', 'guard', $n$EXISTS (SELECT 1 FROM wht_remittance_batches)$n$,
     $s$UPDATE wht_remittance_batches SET version = version + 2, "updatedAt" = now()$s$),
  ('V12 app re-activates a released allocation',    'app', 'guard', $n$EXISTS (SELECT 1 FROM wht_remittance_allocations WHERE NOT active)$n$,
     $s$UPDATE wht_remittance_allocations SET active = true, "releasedAt" = NULL, "releaseReason" = NULL WHERE NOT active$s$),
  ('V13 app releases an allocation directly',       'app', 'guard', $n$EXISTS (SELECT 1 FROM wht_remittance_allocations WHERE active)$n$,
     $s$UPDATE wht_remittance_allocations SET active = false, "releasedAt" = now(), "releaseReason" = 'CANCELLED' WHERE active$s$),
  -- ── admin CLI, auditor, A3 provisioner, notification worker: no direct access to any operational table ──────────
  ('C01 cli SELECT release decisions',              'cli', 'priv', NULL, $s$SELECT count(*) FROM a4a5_release_decisions$s$),
  ('C02 cli INSERT a release decision',             'cli', 'priv', NULL, $s$INSERT INTO a4a5_release_decisions (id) VALUES (gen_random_uuid())$s$),
  ('C03 cli SELECT remittance batches',             'cli', 'priv', NULL, $s$SELECT count(*) FROM wht_remittance_batches$s$),
  ('C04 cli UPDATE a remittance batch',             'cli', 'priv', NULL, $s$UPDATE wht_remittance_batches SET status = 'POSTED'$s$),
  ('C05 cli SELECT allocations',                    'cli', 'priv', NULL, $s$SELECT count(*) FROM wht_remittance_allocations$s$),
  ('D01 aud SELECT remittance batches (functions only)', 'aud', 'priv', NULL, $s$SELECT count(*) FROM wht_remittance_batches$s$),
  ('D02 aud SELECT allocations',                    'aud', 'priv', NULL, $s$SELECT count(*) FROM wht_remittance_allocations$s$),
  ('D03 aud SELECT release decisions',              'aud', 'priv', NULL, $s$SELECT count(*) FROM a4a5_release_decisions$s$),
  ('D04 aud INSERT a release decision',             'aud', 'priv', NULL, $s$INSERT INTO a4a5_release_decisions (id) VALUES (gen_random_uuid())$s$),
  ('D05 aud UPDATE an allocation',                  'aud', 'priv', NULL, $s$UPDATE wht_remittance_allocations SET active = true$s$),
  ('E01 prov SELECT remittance batches',            'prov', 'priv', NULL, $s$SELECT count(*) FROM wht_remittance_batches$s$),
  ('E02 prov INSERT a remittance batch',            'prov', 'priv', NULL, $s$INSERT INTO wht_remittance_batches (id) VALUES (gen_random_uuid())$s$),
  ('E03 prov SELECT release decisions',             'prov', 'priv', NULL, $s$SELECT count(*) FROM a4a5_release_decisions$s$),
  ('E04 prov UPDATE an allocation',                 'prov', 'priv', NULL, $s$UPDATE wht_remittance_allocations SET active = false$s$),
  ('K01 wrk SELECT remittance batches',             'wrk', 'priv', NULL, $s$SELECT count(*) FROM wht_remittance_batches$s$),
  ('K02 wrk UPDATE a remittance batch',             'wrk', 'priv', NULL, $s$UPDATE wht_remittance_batches SET status = 'POSTED'$s$),
  ('K03 wrk INSERT an allocation',                  'wrk', 'priv', NULL, $s$INSERT INTO wht_remittance_allocations (id) VALUES (gen_random_uuid())$s$),
  ('K04 wrk SELECT release decisions',              'wrk', 'priv', NULL, $s$SELECT count(*) FROM a4a5_release_decisions$s$),
  ('K05 wrk INSERT a release decision',             'wrk', 'priv', NULL, $s$INSERT INTO a4a5_release_decisions (id) VALUES (gen_random_uuid())$s$),
  ('K06 wrk INSERT a WHT journal',                  'wrk', 'priv', NULL, $s$INSERT INTO ledger_journals (id, "sourceType") VALUES (gen_random_uuid(), 'WHT_REMITTANCE')$s$);

DO $$
DECLARE
  n record; ok int := 0; skipped int := 0; bad text[] := '{}'; has_rows boolean;
BEGIN
  IF to_regclass('public.wht_remittance_batches') IS NULL THEN
    RAISE EXCEPTION 'migration 20261219090000_admin_a4a5_wht_remittance is not applied on this database';
  END IF;
  FOR n IN SELECT * FROM sf_negw WHERE who = current_setting('starfetch.as') ORDER BY id LOOP
    IF n.needs IS NOT NULL THEN
      BEGIN
        EXECUTE 'SELECT ' || n.needs INTO has_rows;
      EXCEPTION WHEN insufficient_privilege THEN has_rows := false;
      END;
      IF NOT has_rows THEN skipped := skipped + 1; RAISE NOTICE 'SKIP %: precondition not met (an UPDATE of zero rows proves nothing)', n.id; CONTINUE; END IF;
    END IF;
    BEGIN
      EXECUTE n.stmt;
      bad := bad || format('%s: ALLOWED', n.id);
      RAISE NOTICE 'FAIL %: statement was ALLOWED', n.id;
    EXCEPTION
      WHEN insufficient_privilege THEN
        IF n.kind = 'priv' AND SQLERRM !~ '^AUTHZ_' THEN ok := ok + 1; RAISE NOTICE 'PASS %: denied by grants (42501)', n.id;
        ELSIF n.kind = 'guard' AND SQLERRM ~ '^AUTHZ_' THEN ok := ok + 1; RAISE NOTICE 'PASS %: refused by the guard (%: %)', n.id, SQLSTATE, left(SQLERRM, 90);
        ELSE bad := bad || format('%s: %s %s', n.id, SQLSTATE, SQLERRM); RAISE NOTICE 'FAIL %: % (%), unexpected refusal kind', n.id, SQLSTATE, SQLERRM;
        END IF;
      WHEN OTHERS THEN
        IF n.kind = 'guard' AND SQLSTATE IN ('55000', '23514', 'P0001') THEN ok := ok + 1; RAISE NOTICE 'PASS %: refused by the guard (%: %)', n.id, SQLSTATE, left(SQLERRM, 90);
        ELSE bad := bad || format('%s: %s %s', n.id, SQLSTATE, SQLERRM); RAISE NOTICE 'FAIL %: % (%), not the expected refusal', n.id, SQLSTATE, SQLERRM;
        END IF;
    END;
  END LOOP;
  IF ok = 0 THEN RAISE EXCEPTION 'no checks ran for -v as=%', current_setting('starfetch.as'); END IF;
  IF array_length(bad, 1) IS NOT NULL THEN RAISE EXCEPTION 'A4A5_WHT_NEGATIVE_FAILED (%):%', array_length(bad, 1), E'\n  - ' || array_to_string(bad, E'\n  - '); END IF;
  RAISE NOTICE 'A4A5_WHT_NEGATIVE_OK: % refusals verified, % skipped for %', ok, skipped, current_user;
END
$$;
ROLLBACK;
