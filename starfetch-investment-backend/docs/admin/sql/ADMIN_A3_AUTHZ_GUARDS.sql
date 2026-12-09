-- =============================================================================
-- Starfetch Phase A3 — key-custody evidence guards for the A3 tables.
--
-- Run ONCE after `prisma migrate deploy` has applied 20261213090000_admin_a3_investment_accounts and AFTER
-- ADMIN_A2_AUTHZ_PRIVILEGES.sql (the custody role must already own schema admin_authz). Connect as the OWNER role
-- (the migration role), which must be able to SET ROLE to the custody role (GRANT … WITH INHERIT FALSE, SET TRUE):
--
--   psql "$OWNER_DATABASE_URL" -X -v ON_ERROR_STOP=1 -v authz_role=starfetch_authz -v app_role=starfetch_app \
--        -v cli_role=starfetch_admin_cli -v auditor_role=starfetch_admin_auditor -f docs/admin/sql/ADMIN_A3_AUTHZ_GUARDS.sql
--
-- What it does (one transaction, idempotent):
--   1. As the custody role: creates/replaces the A3 guard functions in admin_authz (SECURITY DEFINER, pinned
--      search_path) and replaces admin_authz.reconcile() with the same signature covering the A3 tables too
--      (the auditor's EXECUTE grant is preserved by CREATE OR REPLACE).
--   2. As the owner: gives the custody role SELECT on the A3 tables, and REPLACES the fail-closed placeholder
--      triggers (admin_a3_authz_guard_pending) with the custody guards.
--   3. Removes the temporary USAGE/EXECUTE the owner needed to create those triggers.
--
-- Every protected write then needs verifier evidence (HMAC with the key in admin_authz.evidence_keys) bound to:
--   • an APPROVED approval request for exactly this target and version that has not executed yet (lifecycle,
--     amendment, bank change, deactivation, quarantine resolution), or
--   • an OPEN backfill run sealed by the operator (backfill inserts / links / quarantine findings), or
--   • the verifier's consumed step-up grant (bank-detail verification).
-- The runtime credential alone (no key) cannot do any of them. Restrictive writes (completing a backfill run) need none.
-- =============================================================================
\set ON_ERROR_STOP on
SELECT set_config('starfetch.authz_role', :'authz_role', false),
       set_config('starfetch.app_role', :'app_role', false),
       set_config('starfetch.cli_role', :'cli_role', false),
       set_config('starfetch.auditor_role', :'auditor_role', false) \gset sf_discard_
SELECT format('SET LOCAL ROLE %I', :'authz_role') AS sf_set_custody \gset
BEGIN;
DO $$
DECLARE
  z text := current_setting('starfetch.authz_role');
  me text := current_user;
  bad text;
BEGIN
  IF current_user <> session_user THEN
    RAISE EXCEPTION 'A3_AUTHZ_GUARDS_REFUSED: connect as the owner role itself (no SET ROLE)';
  END IF;
  IF me IN (current_setting('starfetch.app_role'), current_setting('starfetch.cli_role'), current_setting('starfetch.auditor_role'), z) THEN
    RAISE EXCEPTION 'A3_AUTHZ_GUARDS_REFUSED: run as the owner role, not as %', me;
  END IF;
  IF to_regnamespace('admin_authz') IS NULL OR (SELECT pg_get_userbyid(nspowner) FROM pg_namespace WHERE nspname = 'admin_authz') <> z THEN
    RAISE EXCEPTION 'A3_AUTHZ_GUARDS_REFUSED: schema admin_authz must be owned by % (run ADMIN_A2_AUTHZ_PRIVILEGES.sql first)', z;
  END IF;
  IF NOT pg_has_role(me, z, 'SET') THEN
    RAISE EXCEPTION 'A3_AUTHZ_GUARDS_REFUSED: % cannot SET ROLE % (platform administrator: GRANT % TO % WITH INHERIT FALSE, SET TRUE)', me, z, z, me;
  END IF;
  SELECT string_agg(t, ', ') INTO bad FROM unnest(ARRAY['investment_accounts', 'investment_account_backfill_runs', 'investment_account_quarantine',
                                                       'investor_deactivations', 'bank_account_records', 'portfolios']) t
   WHERE to_regclass(format('public.%I', t)) IS NULL
      OR NOT pg_has_role(me, (SELECT relowner FROM pg_class WHERE oid = format('public.%I', t)::regclass), 'USAGE');
  IF bad IS NOT NULL THEN RAISE EXCEPTION 'A3_AUTHZ_GUARDS_REFUSED: missing (apply the A3 migration) or not owned by %: %', me, bad; END IF;
END
$$;

-- ── 1. Custody: guard functions ─────────────────────────────────────────────────────────────────────────────────
:sf_set_custody;

-- An APPROVED request for this action/target, decided in this transaction and not yet executed (single use).
CREATE OR REPLACE FUNCTION "admin_authz"."a3_live_approval"(p_id TEXT, p_actions TEXT[], p_target_type TEXT, p_target_id TEXT, p_target_version INT)
RETURNS TEXT LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT r."action"::text FROM public."admin_approval_requests" r
   WHERE r."id"::text = p_id AND r."status" = 'APPROVED' AND r."executedAt" IS NOT NULL AND r."executionResult" IS NULL
     AND r."action" = ANY (p_actions) AND r."targetType" = p_target_type AND r."targetId" = p_target_id
     AND (p_target_version IS NULL OR r."targetVersion" = p_target_version)
$$;

CREATE OR REPLACE FUNCTION "admin_authz"."a3_open_run"(p_id TEXT) RETURNS BOOLEAN
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT EXISTS (SELECT 1 FROM public."investment_account_backfill_runs" b
                  WHERE b."id"::text = p_id AND b."completedAt" IS NULL AND b."authzEvidence" IS NOT NULL)
$$;

CREATE OR REPLACE FUNCTION "admin_authz"."guard_investment_account_backfill_runs"() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    PERFORM "admin_authz"."accept_evidence"(TG_TABLE_NAME, 'I', NEW."id"::text, to_jsonb(NEW),
      ARRAY['changeReference', 'operator', 'startedAt'], ARRAY['startedAt'], ARRAY[]::TEXT[], NEW."authzEvidence");
    RETURN NEW;
  END IF;
  -- Completion closes the run (restrictive): no new evidence, and the original evidence stays.
  IF NEW."authzEvidence" IS DISTINCT FROM OLD."authzEvidence" THEN
    RAISE EXCEPTION 'AUTHZ_BOUNDARY: backfill run evidence is immutable' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION "admin_authz"."guard_investment_accounts"() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  claim JSONB;
  appr TEXT;
  act TEXT;
  allowed TEXT[];
BEGIN
  IF TG_OP = 'INSERT' THEN
    claim := "admin_authz"."accept_evidence"(TG_TABLE_NAME, 'I', NEW."id"::text, to_jsonb(NEW),
      ARRAY['accountReference', 'ownerKind', 'ownerUserId', 'ownerJointAccountId', 'ownerCorporateAccountId', 'status', 'origin',
            'backfillRunId', 'creationApprovalId', 'version'], ARRAY[]::TEXT[], ARRAY[]::TEXT[], NEW."authzEvidence");
    IF NEW."origin" = 'BACKFILL' THEN
      IF NEW."backfillRunId"::text IS DISTINCT FROM claim -> 'x' ->> 'backfillRun' OR NOT "admin_authz"."a3_open_run"(NEW."backfillRunId"::text) THEN
        RAISE EXCEPTION 'AUTHZ_BOUNDARY: a backfilled investment account needs an open, sealed backfill run' USING ERRCODE = '42501';
      END IF;
    ELSIF NEW."creationApprovalId"::text IS DISTINCT FROM claim -> 'x' ->> 'approval'
       OR "admin_authz"."a3_live_approval"(claim -> 'x' ->> 'approval', ARRAY['ACCOUNT_QUARANTINE_RESOLVE'], 'account_quarantine', claim -> 'x' ->> 'quarantine', NULL) IS NULL THEN
      RAISE EXCEPTION 'AUTHZ_BOUNDARY: an investment account is created only by the backfill or an approved quarantine resolution' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW."authzEvidence" IS NOT DISTINCT FROM OLD."authzEvidence" THEN
    RAISE EXCEPTION 'AUTHZ_EVIDENCE_REQUIRED: changing investment account % needs fresh verifier evidence', OLD."id" USING ERRCODE = '42501';
  END IF;
  claim := "admin_authz"."accept_evidence"(TG_TABLE_NAME, 'U', NEW."id"::text, to_jsonb(NEW),
    ARRAY['status', 'version', 'displayName', 'kycClearedAt', 'activatedAt', 'activationApprovalId', 'suspendedAt', 'suspensionApprovalId',
          'closedAt', 'closureApprovalId', 'lastChangeApprovalId'],
    ARRAY['kycClearedAt', 'activatedAt', 'suspendedAt', 'closedAt'], ARRAY[]::TEXT[], NEW."authzEvidence");
  appr := claim -> 'x' ->> 'approval';
  act := "admin_authz"."a3_live_approval"(appr, ARRAY['ACCOUNT_ACTIVATE', 'ACCOUNT_SUSPEND', 'ACCOUNT_CLOSE', 'ACCOUNT_AMEND'],
                                          'investment_account', NEW."id"::text, OLD."version");
  IF act IS NULL THEN
    RAISE EXCEPTION 'AUTHZ_BOUNDARY: an investment account changes only by an approved request for this account and version' USING ERRCODE = '42501';
  END IF;
  allowed := CASE act
    WHEN 'ACCOUNT_ACTIVATE' THEN ARRAY['status', 'kycClearedAt', 'activatedAt', 'activationApprovalId']
    WHEN 'ACCOUNT_SUSPEND' THEN ARRAY['status', 'suspendedAt', 'suspensionApprovalId']
    WHEN 'ACCOUNT_CLOSE' THEN ARRAY['status', 'closedAt', 'closureApprovalId']
    ELSE ARRAY['displayName', 'lastChangeApprovalId'] END || ARRAY['version', 'updatedAt', 'authzEvidence'];
  IF (to_jsonb(NEW) - allowed) IS DISTINCT FROM (to_jsonb(OLD) - allowed)
     OR (act = 'ACCOUNT_ACTIVATE' AND (NEW."status" <> 'ACTIVE' OR NEW."activationApprovalId"::text IS DISTINCT FROM appr))
     OR (act = 'ACCOUNT_SUSPEND' AND (NEW."status" <> 'SUSPENDED' OR NEW."suspensionApprovalId"::text IS DISTINCT FROM appr))
     OR (act = 'ACCOUNT_CLOSE' AND (NEW."status" <> 'CLOSED' OR NEW."closureApprovalId"::text IS DISTINCT FROM appr))
     OR (act = 'ACCOUNT_AMEND' AND NEW."lastChangeApprovalId"::text IS DISTINCT FROM appr) THEN
    RAISE EXCEPTION 'AUTHZ_BOUNDARY: the change to % does not match the approved % request', OLD."id", act USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION "admin_authz"."guard_investor_deactivations"() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  claim JSONB;
BEGIN
  claim := "admin_authz"."accept_evidence"(TG_TABLE_NAME, 'I', NEW."id"::text, to_jsonb(NEW),
    ARRAY['userId', 'approvalId', 'reasonCode', 'deactivatedAt'], ARRAY['deactivatedAt'], ARRAY[]::TEXT[], NEW."authzEvidence");
  IF NEW."approvalId"::text IS DISTINCT FROM claim -> 'x' ->> 'approval'
     OR "admin_authz"."a3_live_approval"(NEW."approvalId"::text, ARRAY['INVESTOR_DEACTIVATE'], 'investor_user', NEW."userId"::text, NULL) IS NULL THEN
    RAISE EXCEPTION 'AUTHZ_BOUNDARY: an investor is deactivated only by an approved deactivation request for that investor' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION "admin_authz"."guard_bank_account_records"() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  claim JSONB;
BEGIN
  IF TG_OP = 'INSERT' THEN
    claim := "admin_authz"."accept_evidence"(TG_TABLE_NAME, 'I', NEW."id"::text, to_jsonb(NEW),
      ARRAY['investmentAccountId', 'source', 'sourceRecordId', 'sourceVersion', 'bankName', 'accountNumberLast4', 'status', 'changeApprovalId'],
      ARRAY[]::TEXT[], ARRAY[]::TEXT[], NEW."authzEvidence");
    IF NEW."changeApprovalId"::text IS DISTINCT FROM claim -> 'x' ->> 'approval'
       OR "admin_authz"."a3_live_approval"(NEW."changeApprovalId"::text, ARRAY['BANK_DETAILS_CHANGE'], 'investment_account', NEW."investmentAccountId"::text, NULL) IS NULL THEN
      RAISE EXCEPTION 'AUTHZ_BOUNDARY: bank details are recorded only by an approved bank-details change for that account' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW."authzEvidence" IS NOT DISTINCT FROM OLD."authzEvidence" THEN
    RAISE EXCEPTION 'AUTHZ_EVIDENCE_REQUIRED: changing bank account record % needs fresh verifier evidence', OLD."id" USING ERRCODE = '42501';
  END IF;
  -- The verification note is part of the decision and bound into the evidence like the method and reference.
  claim := "admin_authz"."accept_evidence"(TG_TABLE_NAME, 'U', NEW."id"::text, to_jsonb(NEW),
    ARRAY['status', 'version', 'verifiedAt', 'verifiedByStaffId', 'verificationMethod', 'verificationReference', 'verificationNote',
          'supersededAt', 'supersededByApprovalId'],
    ARRAY['verifiedAt', 'supersededAt'], ARRAY[]::TEXT[], NEW."authzEvidence");
  IF NEW."status" = 'SUPERSEDED' THEN
    IF NEW."supersededByApprovalId"::text IS DISTINCT FROM claim -> 'x' ->> 'approval'
       OR "admin_authz"."a3_live_approval"(NEW."supersededByApprovalId"::text, ARRAY['BANK_DETAILS_CHANGE'], 'investment_account', NEW."investmentAccountId"::text, NULL) IS NULL THEN
      RAISE EXCEPTION 'AUTHZ_BOUNDARY: bank details are superseded only by an approved bank-details change' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;
  -- VERIFIED / REJECTED: the verifier's own consumed step-up for exactly this record and version.
  IF NOT EXISTS (
       SELECT 1 FROM public."staff_step_up_grants" g
        WHERE g."id"::text = claim -> 'x' ->> 'verifierGrant' AND g."staffAccountId" = NEW."verifiedByStaffId"
          AND g."operation" = 'accounts.bank-details.verify' AND g."targetType" = 'bank_account_record'
          AND g."targetId" = NEW."id"::text AND g."targetVersion" = OLD."version" AND g."consumedAt" IS NOT NULL) THEN
    RAISE EXCEPTION 'AUTHZ_BOUNDARY: a bank-detail verification must be backed by the verifier''s consumed step-up grant' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION "admin_authz"."guard_investment_account_quarantine"() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  claim JSONB;
BEGIN
  IF TG_OP = 'INSERT' THEN
    -- The frozen findings (details, counts, per-currency totals; the NUMERIC sums as SHA-256 of their decimal text)
    -- are bound into the evidence: a finding cannot be recorded with totals other than those the run computed.
    claim := "admin_authz"."accept_evidence"(TG_TABLE_NAME, 'I', NEW."id"::text, to_jsonb(NEW),
      ARRAY['subjectKind', 'portfolioId', 'subjectUserId', 'subjectJointAccountId', 'subjectCorporateAccountId', 'reasonCode', 'runId', 'status',
            'details', 'holdingsCount', 'holdingsValueMinorSum', 'transactionsCount', 'transactionsAmountMinorSum', 'totalsCurrency', 'totalsByCurrency'],
      ARRAY[]::TEXT[], ARRAY['holdingsValueMinorSum', 'transactionsAmountMinorSum'], NEW."authzEvidence");
    IF NEW."runId"::text IS DISTINCT FROM claim -> 'x' ->> 'backfillRun' OR NOT "admin_authz"."a3_open_run"(NEW."runId"::text) THEN
      RAISE EXCEPTION 'AUTHZ_BOUNDARY: quarantine findings are recorded only by an open, sealed backfill run' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW."authzEvidence" IS NOT DISTINCT FROM OLD."authzEvidence" THEN
    RAISE EXCEPTION 'AUTHZ_EVIDENCE_REQUIRED: resolving quarantine record % needs fresh verifier evidence', OLD."id" USING ERRCODE = '42501';
  END IF;
  claim := "admin_authz"."accept_evidence"(TG_TABLE_NAME, 'U', NEW."id"::text, to_jsonb(NEW),
    ARRAY['status', 'resolution', 'resolvedAccountId', 'resolutionApprovalId', 'resolvedAt', 'version'], ARRAY['resolvedAt'], ARRAY[]::TEXT[], NEW."authzEvidence");
  IF NEW."resolutionApprovalId"::text IS DISTINCT FROM claim -> 'x' ->> 'approval'
     OR "admin_authz"."a3_live_approval"(NEW."resolutionApprovalId"::text, ARRAY['ACCOUNT_QUARANTINE_RESOLVE'], 'account_quarantine', NEW."id"::text, OLD."version") IS NULL THEN
    RAISE EXCEPTION 'AUTHZ_BOUNDARY: a quarantine record is resolved only by an approved resolution for that record and version' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION "admin_authz"."guard_portfolios"() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  claim JSONB;
BEGIN
  claim := "admin_authz"."accept_evidence"(TG_TABLE_NAME, CASE TG_OP WHEN 'INSERT' THEN 'I' ELSE 'U' END, NEW."id"::text, to_jsonb(NEW),
    ARRAY['investmentAccountId'], ARRAY[]::TEXT[], ARRAY[]::TEXT[], NEW."authzEvidence");
  IF claim -> 'x' ? 'backfillRun' THEN
    IF NOT "admin_authz"."a3_open_run"(claim -> 'x' ->> 'backfillRun') THEN
      RAISE EXCEPTION 'AUTHZ_BOUNDARY: a portfolio is linked by the backfill only within an open, sealed run' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;
  IF "admin_authz"."a3_live_approval"(claim -> 'x' ->> 'approval', ARRAY['ACCOUNT_QUARANTINE_RESOLVE'], 'account_quarantine', claim -> 'x' ->> 'quarantine', NULL) IS NULL
     OR NOT EXISTS (SELECT 1 FROM public."investment_account_quarantine" q
                     WHERE q."id"::text = claim -> 'x' ->> 'quarantine' AND q."portfolioId" = NEW."id") THEN
    RAISE EXCEPTION 'AUTHZ_BOUNDARY: a quarantined portfolio is linked only by an approved resolution of its quarantine record' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;

-- Reconciliation, same signature and grants as A2-FAS, now also covering the A3 tables.
CREATE OR REPLACE FUNCTION "admin_authz"."reconcile"()
RETURNS TABLE ("tableName" TEXT, "rowId" TEXT, "finding" TEXT)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  t TEXT;
  unsealed_ok TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['staff_sessions', 'staff_step_up_grants', 'admin_approval_requests', 'staff_role_assignments',
                           'staff_role_approvals', 'staff_accounts', 'staff_mfa_factors', 'staff_password_resets',
                           'staff_auth_challenges', 'investment_account_backfill_runs', 'investment_accounts',
                           'investment_account_quarantine', 'investor_deactivations', 'bank_account_records', 'portfolios'] LOOP
    unsealed_ok := CASE t
      WHEN 'staff_mfa_factors' THEN 'r."confirmedAt" IS NULL'
      WHEN 'staff_auth_challenges' THEN 'r."purpose" = ''STEP_UP'''
      WHEN 'portfolios' THEN 'r."investmentAccountId" IS NULL'
      ELSE 'false' END;
    RETURN QUERY EXECUTE format($q$
      SELECT %1$L::text, lower(r."id"::text),
             CASE WHEN r."authzEvidence" IS NULL THEN 'MISSING_EVIDENCE' ELSE 'EVIDENCE_NOT_IN_LEDGER' END
        FROM public.%1$I r
       WHERE (r."authzEvidence" IS NULL AND NOT (%2$s)
              AND NOT EXISTS (SELECT 1 FROM "admin_authz"."legacy_rows" l WHERE l."tableName" = %1$L AND l."rowId" = lower(r."id"::text)))
          OR (r."authzEvidence" IS NOT NULL AND NOT EXISTS (
                SELECT 1 FROM "admin_authz"."evidence_ledger" e
                 WHERE e."tableName" = %1$L AND e."rowId" = lower(r."id"::text) AND e."mac" = split_part(r."authzEvidence", '.', 4)))
    $q$, t, unsealed_ok);
  END LOOP;
END;
$$;

DO $$
DECLARE
  fn text;
BEGIN
  EXECUTE format('GRANT USAGE ON SCHEMA "admin_authz" TO %I', session_user);
  FOREACH fn IN ARRAY ARRAY['guard_investment_account_backfill_runs', 'guard_investment_accounts', 'guard_investor_deactivations',
                            'guard_bank_account_records', 'guard_investment_account_quarantine', 'guard_portfolios'] LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION "admin_authz".%I() FROM PUBLIC', fn);
    EXECUTE format('GRANT EXECUTE ON FUNCTION "admin_authz".%I() TO %I', fn, session_user);
  END LOOP;
  EXECUTE 'REVOKE ALL ON FUNCTION "admin_authz"."a3_live_approval"(TEXT, TEXT[], TEXT, TEXT, INT) FROM PUBLIC';
  EXECUTE 'REVOKE ALL ON FUNCTION "admin_authz"."a3_open_run"(TEXT) FROM PUBLIC';
END
$$;
RESET ROLE;

-- ── 2. Owner: custody read access, replace the fail-closed placeholders ─────────────────────────────────────────
DO $$
DECLARE
  z text := current_setting('starfetch.authz_role');
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['investment_accounts', 'investment_account_backfill_runs', 'investment_account_quarantine',
                           'investor_deactivations', 'bank_account_records', 'portfolios'] LOOP
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM %I', t, z);
    EXECUTE format('GRANT SELECT ON TABLE public.%I TO %I', t, z);
  END LOOP;
END
$$;
DROP TRIGGER IF EXISTS "zz_authz_evidence_guard" ON "investment_account_backfill_runs";
CREATE TRIGGER "zz_authz_evidence_guard" BEFORE INSERT OR UPDATE ON "investment_account_backfill_runs"
  FOR EACH ROW EXECUTE FUNCTION "admin_authz"."guard_investment_account_backfill_runs"();
DROP TRIGGER IF EXISTS "zz_authz_evidence_guard" ON "investment_accounts";
CREATE TRIGGER "zz_authz_evidence_guard" BEFORE INSERT OR UPDATE ON "investment_accounts"
  FOR EACH ROW EXECUTE FUNCTION "admin_authz"."guard_investment_accounts"();
DROP TRIGGER IF EXISTS "zz_authz_evidence_guard" ON "investor_deactivations";
CREATE TRIGGER "zz_authz_evidence_guard" BEFORE INSERT ON "investor_deactivations"
  FOR EACH ROW EXECUTE FUNCTION "admin_authz"."guard_investor_deactivations"();
DROP TRIGGER IF EXISTS "zz_authz_evidence_guard" ON "bank_account_records";
CREATE TRIGGER "zz_authz_evidence_guard" BEFORE INSERT OR UPDATE ON "bank_account_records"
  FOR EACH ROW EXECUTE FUNCTION "admin_authz"."guard_bank_account_records"();
DROP TRIGGER IF EXISTS "zz_authz_evidence_guard" ON "investment_account_quarantine";
CREATE TRIGGER "zz_authz_evidence_guard" BEFORE INSERT OR UPDATE ON "investment_account_quarantine"
  FOR EACH ROW EXECUTE FUNCTION "admin_authz"."guard_investment_account_quarantine"();
DROP TRIGGER IF EXISTS "zz_authz_evidence_guard" ON "portfolios";
CREATE TRIGGER "zz_authz_evidence_guard" BEFORE UPDATE OF "investmentAccountId", "authzEvidence" ON "portfolios"
  FOR EACH ROW WHEN (NEW."investmentAccountId" IS DISTINCT FROM OLD."investmentAccountId" OR NEW."authzEvidence" IS DISTINCT FROM OLD."authzEvidence")
  EXECUTE FUNCTION "admin_authz"."guard_portfolios"();
DROP TRIGGER IF EXISTS "zz_authz_evidence_guard_insert" ON "portfolios";
CREATE TRIGGER "zz_authz_evidence_guard_insert" BEFORE INSERT ON "portfolios"
  FOR EACH ROW WHEN (NEW."investmentAccountId" IS NOT NULL OR NEW."authzEvidence" IS NOT NULL)
  EXECUTE FUNCTION "admin_authz"."guard_portfolios"();

-- ── 3. Remove the owner's temporary access to admin_authz ───────────────────────────────────────────────────────
:sf_set_custody;
DO $$
DECLARE
  fn text;
BEGIN
  FOREACH fn IN ARRAY ARRAY['guard_investment_account_backfill_runs', 'guard_investment_accounts', 'guard_investor_deactivations',
                            'guard_bank_account_records', 'guard_investment_account_quarantine', 'guard_portfolios'] LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION "admin_authz".%I() FROM %I', fn, session_user);
  END LOOP;
  EXECUTE format('REVOKE ALL ON SCHEMA "admin_authz" FROM %I', session_user);
END
$$;
RESET ROLE;
COMMIT;

SELECT c.relname AS "table", t.tgname AS "trigger", p.oid::regprocedure AS guard
  FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_proc p ON p.oid = t.tgfoid
 WHERE t.tgname LIKE 'zz_authz_evidence_guard%' AND c.relname IN ('investment_accounts', 'investment_account_backfill_runs',
       'investment_account_quarantine', 'investor_deactivations', 'bank_account_records', 'portfolios')
 ORDER BY 1, 2;
