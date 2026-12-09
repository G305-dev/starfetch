-- =============================================================================
-- Starfetch A2-FAS — NEGATIVE verification of the authorization-evidence boundary. Run CONNECTED AS each role:
--
--   psql "$APP_DATABASE_URL"     -X -v ON_ERROR_STOP=1 -v as=app -f docs/admin/sql/ADMIN_A2_AUTHZ_NEGATIVE.sql
--   psql "$CLI_DATABASE_URL"     -X -v ON_ERROR_STOP=1 -v as=cli -f docs/admin/sql/ADMIN_A2_AUTHZ_NEGATIVE.sql
--   psql "$AUDITOR_DATABASE_URL" -X -v ON_ERROR_STOP=1 -v as=aud -f docs/admin/sql/ADMIN_A2_AUTHZ_NEGATIVE.sql
--
-- Two kinds of refusal, both SQLSTATE 42501:
--   grant     — refused by PostgreSQL privileges (the message is NOT an AUTHZ_* boundary message);
--   boundary  — refused by the evidence guards (the message starts with AUTHZ_), i.e. the role HAS the table grant
--               but cannot produce verifier evidence.
-- Each attempt runs in its own subtransaction; the script ends with ROLLBACK. Nothing persists.
-- =============================================================================
\set ON_ERROR_STOP on
\if :{?as}
\else
  DO $$ BEGIN RAISE EXCEPTION 'pass -v as=app|cli|aud'; END $$;
\endif
SELECT set_config('starfetch.as', :'as', false) \gset sf_discard_
BEGIN;
CREATE TEMP TABLE sf_neg (id text, who text, kind text, stmt text) ON COMMIT DROP;
INSERT INTO sf_neg VALUES
  -- key custody: the runtime roles cannot touch it at all -------------------------------------------------------
  ('Z01 app reads evidence keys', 'app', 'grant', $s$SELECT count(*) FROM admin_authz.evidence_keys$s$),
  ('Z02 app inserts an evidence key', 'app', 'grant', $s$INSERT INTO admin_authz.evidence_keys ("kid","secret") VALUES ('forged', decode(repeat('00',32),'hex'))$s$),
  ('Z03 app reads the ledger', 'app', 'grant', $s$SELECT count(*) FROM admin_authz.evidence_ledger$s$),
  ('Z04 app writes the ledger', 'app', 'grant', $s$INSERT INTO admin_authz.evidence_ledger ("seq") VALUES (1)$s$),
  ('Z05 app calls the verifier directly', 'app', 'grant', $s$SELECT admin_authz.accept_evidence('staff_sessions','I','x','{}'::jsonb,'{}','{}','{}','v1.k.e30.00')$s$),
  ('Z06 app calls the HMAC primitive', 'app', 'grant', $s$SELECT admin_authz.hmac_sha256('\x00'::bytea,'\x00'::bytea)$s$),
  ('Z07 app runs reconciliation', 'app', 'grant', $s$SELECT count(*) FROM admin_authz.reconcile()$s$),
  ('Z08 app assumes the custody role', 'app', 'grant', $s$SET LOCAL ROLE starfetch_authz$s$),
  ('Z09 app disables an evidence guard', 'app', 'grant', $s$ALTER TABLE staff_sessions DISABLE TRIGGER zz_authz_evidence_guard$s$),
  ('Z10 app replaces a guard function', 'app', 'grant', $s$CREATE OR REPLACE FUNCTION admin_authz.guard_staff_sessions() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RETURN NEW; END'$s$),
  -- boundary: the runtime role has the table grant but cannot fabricate evidence ---------------------------------
  ('B01 app forges a staff session (no evidence)', 'app', 'boundary', $s$INSERT INTO staff_sessions ("id") VALUES (gen_random_uuid())$s$),
  ('B02 app forges a staff session (fabricated evidence)', 'app', 'boundary', $s$INSERT INTO staff_sessions ("id","authzEvidence") VALUES (gen_random_uuid(), 'v1.authz-test-1.eyJ2IjoxfQ.' || repeat('0', 64))$s$),
  ('B03 app forges a step-up grant', 'app', 'boundary', $s$INSERT INTO staff_step_up_grants ("id") VALUES (gen_random_uuid())$s$),
  ('B04 app forges a staff-made approval request', 'app', 'boundary', $s$INSERT INTO admin_approval_requests ("id","makerKind","status","version") VALUES (gen_random_uuid(),'STAFF','PENDING',1)$s$),
  ('B05 app creates a staff account', 'app', 'boundary', $s$INSERT INTO staff_accounts ("id") VALUES (gen_random_uuid())$s$),
  ('B06 app inserts an ACTIVE authenticator', 'app', 'boundary', $s$INSERT INTO staff_mfa_factors ("id","status") VALUES (gen_random_uuid(),'ACTIVE')$s$),
  ('B07 app mints a password reset token', 'app', 'boundary', $s$INSERT INTO staff_password_resets ("id") VALUES (gen_random_uuid())$s$),
  ('B08 app opens a LOGIN challenge without a password check', 'app', 'boundary', $s$INSERT INTO staff_auth_challenges ("id","purpose") VALUES (gen_random_uuid(),'LOGIN')$s$),
  ('B09 app forges a role-definition approval', 'app', 'boundary', $s$INSERT INTO staff_role_approvals ("id","kind") VALUES (gen_random_uuid(),'BOOTSTRAP_SUPER_ADMIN_DEFINITION')$s$),
  -- admin CLI ---------------------------------------------------------------------------------------------------
  ('Z21 cli reads evidence keys', 'cli', 'grant', $s$SELECT count(*) FROM admin_authz.evidence_keys$s$),
  ('Z22 cli writes the ledger', 'cli', 'grant', $s$INSERT INTO admin_authz.evidence_ledger ("seq") VALUES (1)$s$),
  ('Z23 cli calls the verifier directly', 'cli', 'grant', $s$SELECT admin_authz.accept_evidence('staff_accounts','I','x','{}'::jsonb,'{}','{}','{}','v1.k.e30.00')$s$),
  ('B21 cli creates a staff account without evidence', 'cli', 'boundary', $s$INSERT INTO staff_accounts ("id") VALUES (gen_random_uuid())$s$),
  -- auditor -----------------------------------------------------------------------------------------------------
  ('Z31 auditor reads evidence keys', 'aud', 'grant', $s$SELECT count(*) FROM admin_authz.evidence_keys$s$),
  ('Z32 auditor reads ledger claims', 'aud', 'grant', $s$SELECT claim FROM admin_authz.evidence_ledger$s$),
  ('Z33 auditor calls the verifier directly', 'aud', 'grant', $s$SELECT admin_authz.accept_evidence('staff_accounts','I','x','{}'::jsonb,'{}','{}','{}','v1.k.e30.00')$s$),
  ('Z34 auditor calls the HMAC primitive', 'aud', 'grant', $s$SELECT admin_authz.hmac_sha256('\x00'::bytea,'\x00'::bytea)$s$),
  -- Phase A3 (only when the A3 migration is applied): the runtime HAS the INSERT grant but cannot produce evidence --
  ('B31 app creates an investment account (no evidence)', 'app', 'boundary', $s$INSERT INTO investment_accounts ("id","status","version") VALUES (gen_random_uuid(),'PENDING_ACTIVATION',1)$s$),
  ('B32 app creates an investment account (fabricated evidence)', 'app', 'boundary', $s$INSERT INTO investment_accounts ("id","status","version","authzEvidence") VALUES (gen_random_uuid(),'PENDING_ACTIVATION',1,'v1.authz-test-1.eyJ2IjoxfQ.' || repeat('0', 64))$s$),
  ('B33 app records bank details (no evidence)', 'app', 'boundary', $s$INSERT INTO bank_account_records ("id","status") VALUES (gen_random_uuid(),'PENDING_VERIFICATION')$s$),
  ('B34 app records bank details (fabricated evidence)', 'app', 'boundary', $s$INSERT INTO bank_account_records ("id","status","authzEvidence") VALUES (gen_random_uuid(),'PENDING_VERIFICATION','v1.authz-test-1.eyJ2IjoxfQ.' || repeat('0', 64))$s$),
  ('Z35 app disables an A3 evidence guard', 'app', 'grant', $s$ALTER TABLE investment_accounts DISABLE TRIGGER zz_authz_evidence_guard$s$);
-- Phase A3 checks apply only once the A3 migration exists (the script stays valid for an A2-only database).
DELETE FROM sf_neg WHERE id ~ '^(B3[1-4]|Z35) ' AND to_regclass('public.investment_accounts') IS NULL;

DO $$
DECLARE
  n record; ok int := 0; bad text[] := '{}';
BEGIN
  FOR n IN SELECT * FROM sf_neg WHERE who = current_setting('starfetch.as') ORDER BY id LOOP
    BEGIN
      EXECUTE n.stmt;
      bad := bad || format('%s: ALLOWED', n.id);
      RAISE NOTICE 'FAIL %: statement was ALLOWED', n.id;
    EXCEPTION
      WHEN insufficient_privilege THEN
        IF n.kind = 'boundary' AND SQLERRM LIKE 'AUTHZ\_%' THEN ok := ok + 1; RAISE NOTICE 'PASS %: boundary (%)', n.id, split_part(SQLERRM, ':', 1);
        ELSIF n.kind = 'grant' AND SQLERRM NOT LIKE 'AUTHZ\_%' THEN ok := ok + 1; RAISE NOTICE 'PASS %: denied by grants (42501)', n.id;
        ELSE bad := bad || format('%s: refused by the wrong layer: %s', n.id, SQLERRM); RAISE NOTICE 'FAIL %: wrong layer: %', n.id, SQLERRM;
        END IF;
      WHEN OTHERS THEN bad := bad || format('%s: %s %s', n.id, SQLSTATE, SQLERRM); RAISE NOTICE 'FAIL %: % (%)', n.id, SQLSTATE, SQLERRM;
    END;
  END LOOP;
  IF ok = 0 THEN RAISE EXCEPTION 'no checks ran for -v as=%', current_setting('starfetch.as'); END IF;
  IF array_length(bad, 1) IS NOT NULL THEN RAISE EXCEPTION 'AUTHZ_NEGATIVE_FAILED (%):%', array_length(bad, 1), E'\n  - ' || array_to_string(bad, E'\n  - '); END IF;
  RAISE NOTICE 'AUTHZ_NEGATIVE_OK: % refusals verified for %', ok, current_user;
END
$$;
ROLLBACK;
