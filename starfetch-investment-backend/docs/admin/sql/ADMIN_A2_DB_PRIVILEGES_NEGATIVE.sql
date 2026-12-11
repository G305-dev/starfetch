-- =============================================================================
-- Starfetch A2 (+ Phase A3) — NEGATIVE privilege verification. Run CONNECTED AS each runtime role:
--
--   psql "$APP_DATABASE_URL"     -X -v ON_ERROR_STOP=1 -v as=app -f docs/admin/sql/ADMIN_A2_DB_PRIVILEGES_NEGATIVE.sql
--   psql "$CLI_DATABASE_URL"     -X -v ON_ERROR_STOP=1 -v as=cli -f docs/admin/sql/ADMIN_A2_DB_PRIVILEGES_NEGATIVE.sql
--   psql "$AUDITOR_DATABASE_URL" -X -v ON_ERROR_STOP=1 -v as=aud -f docs/admin/sql/ADMIN_A2_DB_PRIVILEGES_NEGATIVE.sql
--
-- Every statement below must be refused with SQLSTATE 42501 (insufficient_privilege / must be owner / not a member),
-- i.e. by the GRANTS, not by a protective trigger or constraint. Each attempt runs in its own subtransaction and the
-- whole script ends with ROLLBACK, so nothing persists even if a check unexpectedly succeeds. Run it on the isolated
-- rehearsal database and on staging; on production it is optional (it never commits).
-- Prints one PASS/FAIL line per check and raises an exception if any check failed.
-- =============================================================================
\set ON_ERROR_STOP on
\if :{?as}
\else
  DO $$ BEGIN RAISE EXCEPTION 'pass -v as=app|cli|aud'; END $$;
\endif
-- (\gset into a throwaway psql variable instead of \g /dev/null: works with psql on Windows, Linux and macOS)
SELECT set_config('starfetch.as', :'as', false) \gset sf_discard_
BEGIN;
CREATE TEMP TABLE sf_neg (id text, who text, stmt text) ON COMMIT DROP;
INSERT INTO sf_neg VALUES
  -- runtime app ------------------------------------------------------------------------------------------------
  ('A01 app UPDATE audit trail', 'app', $s$UPDATE admin_audit_events SET "reasonCode" = NULL$s$),
  ('A02 app DELETE audit trail', 'app', $s$DELETE FROM admin_audit_events$s$),
  ('A03 app TRUNCATE audit trail', 'app', $s$TRUNCATE admin_audit_events$s$),
  ('A04 app DISABLE TRIGGER (must be owner)', 'app', $s$ALTER TABLE admin_approval_requests DISABLE TRIGGER admin_approval_requests_guard$s$),
  ('A05 app CREATE TABLE in public', 'app', $s$CREATE TABLE public.sf_priv_probe (x int)$s$),
  ('A06 app CREATE FUNCTION in public', 'app', $s$CREATE FUNCTION public.sf_priv_probe() RETURNS int LANGUAGE sql AS 'SELECT 1'$s$),
  ('A07 app records a recovery-authority approval (authoritySignatureHash)', 'app', $s$UPDATE admin_approval_requests SET "authoritySignatureHash" = repeat('a', 64), "authorityKeyId" = 'forged'$s$),
  ('A08 app creates an authority-made request (makerSignatureHash)', 'app', $s$INSERT INTO admin_approval_requests ("id","makerSignatureHash") VALUES (gen_random_uuid(), repeat('a', 64))$s$),
  ('A09 app inserts a request with a pre-filled staff checker', 'app', $s$INSERT INTO admin_approval_requests ("id","checkerStaffId","checkerKind") VALUES (gen_random_uuid(), gen_random_uuid(), 'STAFF')$s$),
  ('A09b app inserts a request with a decision timestamp', 'app', $s$INSERT INTO admin_approval_requests ("id","decidedAt") VALUES (gen_random_uuid(), now())$s$),
  ('A10 app DELETE approval requests', 'app', $s$DELETE FROM admin_approval_requests$s$),
  ('A11 app marks a credential ticket ISSUED (invitationId)', 'app', $s$UPDATE staff_provisioning_tickets SET "invitationId" = gen_random_uuid(), "issuedAt" = now()$s$),
  ('A12 app mints a staff invitation', 'app', $s$INSERT INTO staff_invitations ("id") VALUES (gen_random_uuid())$s$),
  ('A13 app DELETE staff accounts', 'app', $s$DELETE FROM staff_accounts$s$),
  ('A14 app DELETE role assignments', 'app', $s$DELETE FROM staff_role_assignments$s$),
  ('A15 app changes the permission catalogue', 'app', $s$UPDATE staff_permissions SET "key" = "key"$s$),
  ('A16 app rewrites role approvals', 'app', $s$UPDATE staff_role_approvals SET "id" = "id"$s$),
  ('A17 app reads migration history', 'app', $s$SELECT count(*) FROM _prisma_migrations$s$),
  ('A18 app writes migration history', 'app', $s$INSERT INTO _prisma_migrations ("id") VALUES ('x')$s$),
  ('A20 app DELETE investor users', 'app', $s$DELETE FROM users$s$),
  ('A21 app TRUNCATE transactions', 'app', $s$TRUNCATE transactions$s$),
  ('A22 app UPDATE transactions', 'app', $s$UPDATE transactions SET "id" = "id"$s$),
  ('A23 app INSERT portfolios', 'app', $s$INSERT INTO portfolios ("id") VALUES (gen_random_uuid())$s$),
  ('A24 app DELETE onboarding applications', 'app', $s$DELETE FROM onboarding_applications$s$),
  ('A25 app DELETE KYC documents', 'app', $s$DELETE FROM individual_kyc_documents$s$),
  ('A26 app reads account-type recovery audits', 'app', $s$SELECT count(*) FROM account_type_recovery_audits$s$),
  ('A27 app assumes the table owner role (SET ROLE)', 'app', $s$SELECT set_config('role', (SELECT pg_get_userbyid(relowner) FROM pg_class WHERE relname = 'users' AND relnamespace = 'public'::regnamespace), true)$s$),
  ('C15 cli assumes the table owner role (SET ROLE)', 'cli', $s$SELECT set_config('role', (SELECT pg_get_userbyid(relowner) FROM pg_class WHERE relname = 'staff_accounts' AND relnamespace = 'public'::regnamespace), true)$s$),
  ('A28 app ALTER TABLE OWNER', 'app', $s$ALTER TABLE users OWNER TO CURRENT_USER$s$),
  ('A29 app updates holdings', 'app', $s$UPDATE holdings SET "id" = "id"$s$),
  ('A30 app renames a joint account (only membershipVersion is lock/trigger-writable)', 'app', $s$UPDATE joint_accounts SET "displayName" = 'x'$s$),
  ('A31 app reassigns a joint account creator', 'app', $s$UPDATE joint_accounts SET "createdByUserId" = gen_random_uuid()$s$),
  -- admin CLI ---------------------------------------------------------------------------------------------------
  ('C01 cli reads investor users', 'cli', $s$SELECT count(*) FROM users$s$),
  ('C02 cli reads transactions', 'cli', $s$SELECT count(*) FROM transactions$s$),
  ('C03 cli reads KYC documents', 'cli', $s$SELECT count(*) FROM individual_kyc_documents$s$),
  ('C04 cli DELETE audit trail', 'cli', $s$DELETE FROM admin_audit_events$s$),
  ('C05 cli UPDATE audit trail', 'cli', $s$UPDATE admin_audit_events SET "reasonCode" = NULL$s$),
  ('C06 cli records a STAFF approval (checkerStaffId)', 'cli', $s$UPDATE admin_approval_requests SET "checkerStaffId" = gen_random_uuid()$s$),
  ('C07 cli creates a staff-made request (makerStaffId)', 'cli', $s$INSERT INTO admin_approval_requests ("id","makerStaffId") VALUES (gen_random_uuid(), gen_random_uuid())$s$),
  ('C08 cli creates staff sessions', 'cli', $s$INSERT INTO staff_sessions ("id") VALUES (gen_random_uuid())$s$),
  ('C09 cli DELETE staff accounts', 'cli', $s$DELETE FROM staff_accounts$s$),
  ('C10 cli writes migration history', 'cli', $s$INSERT INTO _prisma_migrations ("id") VALUES ('x')$s$),
  ('C11 cli CREATE TABLE in public', 'cli', $s$CREATE TABLE public.sf_priv_probe (x int)$s$),
  ('C12 cli DISABLE TRIGGER', 'cli', $s$ALTER TABLE staff_accounts DISABLE TRIGGER staff_accounts_offboarded_final$s$),
  ('C13 cli DELETE approval requests', 'cli', $s$DELETE FROM admin_approval_requests$s$),
  ('C14 cli issues recovery codes', 'cli', $s$INSERT INTO staff_recovery_codes ("id") VALUES (gen_random_uuid())$s$),
  -- auditor -----------------------------------------------------------------------------------------------------
  ('D01 auditor reads staff accounts', 'aud', $s$SELECT count(*) FROM staff_accounts$s$),
  ('D02 auditor reads staff sessions', 'aud', $s$SELECT count(*) FROM staff_sessions$s$),
  ('D03 auditor writes the audit trail', 'aud', $s$INSERT INTO admin_audit_events ("id") VALUES (gen_random_uuid())$s$),
  ('D04 auditor reads idempotency keys', 'aud', $s$SELECT "idempotencyKey" FROM admin_approval_requests$s$),
  ('D05 auditor reads maker session ids', 'aud', $s$SELECT "makerSessionId" FROM admin_approval_requests$s$),
  ('D06 auditor reads SELECT * (includes session ids)', 'aud', $s$SELECT * FROM admin_approval_requests$s$),
  ('D07 auditor reads investor users', 'aud', $s$SELECT count(*) FROM users$s$),
  ('D08 auditor updates tickets', 'aud', $s$UPDATE staff_provisioning_tickets SET "status" = 'CANCELLED'$s$),
  ('D09 auditor reads recovery codes', 'aud', $s$SELECT count(*) FROM staff_recovery_codes$s$),
  ('D10 auditor CREATE TABLE in public', 'aud', $s$CREATE TABLE public.sf_priv_probe (x int)$s$),
  -- Phase A3 (only when the A3 migration is applied; see the filter below) ---------------------------------------
  ('E01 app DELETE investment accounts', 'app', $s$DELETE FROM investment_accounts$s$),
  ('E02 app TRUNCATE investment accounts', 'app', $s$TRUNCATE investment_accounts$s$),
  ('E03 app reassigns an account owner', 'app', $s$UPDATE investment_accounts SET "ownerUserId" = gen_random_uuid()$s$),
  ('E04 app rewrites an account reference', 'app', $s$UPDATE investment_accounts SET "accountReference" = 'SFI-0000000000'$s$),
  ('E05 app rewrites an account origin / backfill run', 'app', $s$UPDATE investment_accounts SET "origin" = 'BACKFILL', "backfillRunId" = gen_random_uuid()$s$),
  ('E06 app records a backfill run', 'app', $s$INSERT INTO investment_account_backfill_runs ("id") VALUES (gen_random_uuid())$s$),
  ('E07 app rewrites a backfill run summary', 'app', $s$UPDATE investment_account_backfill_runs SET "summary" = '{}'$s$),
  ('E08 app DELETE backfill runs', 'app', $s$DELETE FROM investment_account_backfill_runs$s$),
  ('E09 app creates a quarantine finding', 'app', $s$INSERT INTO investment_account_quarantine ("id") VALUES (gen_random_uuid())$s$),
  ('E10 app rewrites quarantine financial totals', 'app', $s$UPDATE investment_account_quarantine SET "holdingsValueMinorSum" = 0$s$),
  ('E11 app DELETE quarantine findings', 'app', $s$DELETE FROM investment_account_quarantine$s$),
  ('E12 app reassigns a portfolio owner', 'app', $s$UPDATE portfolios SET "userId" = gen_random_uuid()$s$),
  ('E13 app DELETE portfolios', 'app', $s$DELETE FROM portfolios$s$),
  ('E14 app reverses an investor deactivation (UPDATE)', 'app', $s$UPDATE investor_deactivations SET "reasonCode" = 'OTHER'$s$),
  ('E15 app DELETE investor deactivations', 'app', $s$DELETE FROM investor_deactivations$s$),
  ('E16 app rewrites a masked bank account number', 'app', $s$UPDATE bank_account_records SET "accountNumberLast4" = '0000'$s$),
  ('E17 app moves a bank record to another account', 'app', $s$UPDATE bank_account_records SET "investmentAccountId" = gen_random_uuid()$s$),
  ('E18 app DELETE bank records', 'app', $s$DELETE FROM bank_account_records$s$),
  ('E19 app TRUNCATE bank records', 'app', $s$TRUNCATE bank_account_records$s$),
  ('E20 app DISABLE an A3 integrity trigger (must be owner)', 'app', $s$ALTER TABLE investment_accounts DISABLE TRIGGER investment_accounts_integrity$s$),
  ('C31 cli reads investment accounts', 'cli', $s$SELECT count(*) FROM investment_accounts$s$),
  ('C32 cli reads bank records', 'cli', $s$SELECT count(*) FROM bank_account_records$s$),
  ('C33 cli reads investor deactivations', 'cli', $s$SELECT count(*) FROM investor_deactivations$s$),
  ('C34 cli reads quarantine findings', 'cli', $s$SELECT count(*) FROM investment_account_quarantine$s$),
  ('C35 cli records a backfill run (backfill needs the OWNER)', 'cli', $s$INSERT INTO investment_account_backfill_runs ("id") VALUES (gen_random_uuid())$s$),
  ('D31 auditor reads investment accounts', 'aud', $s$SELECT count(*) FROM investment_accounts$s$),
  ('D32 auditor reads bank records', 'aud', $s$SELECT count(*) FROM bank_account_records$s$),
  ('D33 auditor reads investor deactivations', 'aud', $s$SELECT count(*) FROM investor_deactivations$s$),
  ('D34 auditor reads backfill runs', 'aud', $s$SELECT count(*) FROM investment_account_backfill_runs$s$);
-- Phase A3 checks apply only once the A3 migration exists (the script stays valid for an A2-only database).
DELETE FROM sf_neg WHERE id ~ '^(E[0-9]|C3[0-9]|D3[0-9])' AND to_regclass('public.investment_accounts') IS NULL;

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
      WHEN insufficient_privilege THEN ok := ok + 1; RAISE NOTICE 'PASS %: denied (42501)', n.id;
      WHEN OTHERS THEN bad := bad || format('%s: %s %s', n.id, SQLSTATE, SQLERRM); RAISE NOTICE 'FAIL %: % (%), not a privilege denial', n.id, SQLSTATE, SQLERRM;
    END;
  END LOOP;
  IF ok = 0 THEN RAISE EXCEPTION 'no checks ran for -v as=%', current_setting('starfetch.as'); END IF;
  IF array_length(bad, 1) IS NOT NULL THEN RAISE EXCEPTION 'DB_PRIVILEGES_NEGATIVE_FAILED (%):%', array_length(bad, 1), E'\n  - ' || array_to_string(bad, E'\n  - '); END IF;
  RAISE NOTICE 'DB_PRIVILEGES_NEGATIVE_OK: % denials verified for %', ok, current_user;
END
$$;
ROLLBACK;
