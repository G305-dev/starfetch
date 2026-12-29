-- ═══════════════════════════════════════════════════════════════════════════════════════════════════════════════
-- Phase A4/A5 — key-custody verifier guards for products, investments, maturities, transactions, settlements,
-- ledger journals, reservations, ledger currencies, bank statements and reconciliation items.
--
-- WHAT IT DOES
--   The A4/A5 migration installs FAIL-CLOSED placeholder triggers (`zz_authz_evidence_guard` →
--   public.admin_a4a5_authz_guard_pending) on every A4/A5 table with authzEvidence: until this script runs, NO role can
--   write those tables. This script replaces the placeholders with SECURITY DEFINER guards owned by the key-custody
--   role (schema admin_authz, unreachable for the runtime / CLI / auditor roles). Each guard:
--     1. verifies the row's verifier evidence (HMAC over the exact claim bytes, fresh, single-use, bound to the table,
--        operation and row id, every claimed column equal to the row) via admin_authz.accept_evidence (A2-FAS);
--     2. APPROVED writes: requires a LIVE approval — status APPROVED, executedAt set, executionResult still NULL (i.e.
--        being executed in this very transaction), the exact action, target type, target id and (where it applies)
--        target version — and that the row records THAT approval id; updates may change only the columns the
--        approved action owns;
--     3. STAGING writes (product draft, draft patch, investment / transaction draft, statement import + its
--        reconciliation items): requires a non-revoked, MFA-verified session of the named staff member, an ACTIVE
--        staff account without a pending recovery review, and an ACTIVE role assignment. The specific permission key
--        (products.draft, investments.prepare, transactions.prepare, finance.statement-import) is checked by the
--        verifier (the backend) before it mints the evidence: the custody role deliberately has no read access to
--        staff_role_definitions (A2 custody is not broadened). Staging writes move no money and publish nothing.
--   ledger_entries and bank_statement_lines carry no evidence column: the migration's integrity triggers accept them
--   only in the database transaction that inserted their (guarded) journal / statement (postingTxid / importTxid), and
--   the commit checks bind them to the SEALED digests of that journal / statement ("entriesDigest" / "linesDigest",
--   CC-14 rev. / CC-18). For LEDGER_ADJUSTMENT the journal guard also requires the sealed entries digest to equal the
--   canonical digest of the approved request's journalLines: other balanced lines cannot be substituted.
--   admin_authz.reconcile() additionally runs the independent financial reconciliation (CC-19, section 1m).
--   Operational closeout (migration 20261219090000, optional here: every m30 step below is skipped while the m30 tables
--   do not exist): wht_remittance_batches is guarded like the other A5 state machines (DRAFT staging by a live staff
--   session; every transition by the live APPROVED request of its own action); WHT journals are posted only by the live
--   WHT_REMITTANCE_SETTLE / WHT_REMITTANCE_CORRECTION request of their batch; reconcile() adds the WHT liability checks
--   (section 1m2). wht_remittance_allocations carries no evidence (bound to the guarded batch insert transaction, like
--   ledger_entries); a4a5_release_decisions is owner-written and runtime-read-only (no guard needed: no runtime write).
--   ledger_positions are written only by the integrity triggers (pg_trigger_depth guard + CHECKs).
--
-- SCOPE (same as A2/A3): a leaked runtime DB credential alone cannot create or change any of these rows; a
-- compromise of the backend process (which holds the evidence key) is not prevented, but every write it makes is
-- recorded in the append-only evidence ledger (detection + forensics), and admin_authz.reconcile() reports rows whose
-- evidence is missing from the ledger.
--
-- HOW TO RUN (owner role, never the runtime role; after ADMIN_A2_AUTHZ_PRIVILEGES.sql and ADMIN_A3_AUTHZ_GUARDS.sql):
--   psql "$OWNER_URL" -X -v ON_ERROR_STOP=1 -v authz_role=starfetch_authz -v app_role=starfetch_app \
--        -v cli_role=starfetch_admin_cli -v auditor_role=starfetch_admin_auditor -f ADMIN_A4A5_AUTHZ_GUARDS.sql
--   Idempotent (CREATE OR REPLACE / DROP TRIGGER IF EXISTS). Verify with ADMIN_A2_AUTHZ_PRIVILEGES_VERIFY.sql.
--   Rollback of this script alone = re-run the migration's placeholder statements (writes refused again: fail closed).
-- ═══════════════════════════════════════════════════════════════════════════════════════════════════════════════
\set ON_ERROR_STOP on
SELECT set_config('starfetch.authz_role', :'authz_role', false),
       set_config('starfetch.app_role', :'app_role', false),
       set_config('starfetch.cli_role', :'cli_role', false),
       set_config('starfetch.auditor_role', :'auditor_role', false) \gset sf_discard_
SELECT format('SET LOCAL ROLE %I', :'authz_role') AS sf_set_custody \gset

BEGIN;

-- 0. [owner] Preflight.
DO $$
DECLARE
  z text := current_setting('starfetch.authz_role');
  me text := current_user;
  bad text;
BEGIN
  IF current_user <> session_user THEN
    RAISE EXCEPTION 'A4A5_AUTHZ_GUARDS_REFUSED: connect as the owner role itself (no SET ROLE)';
  END IF;
  IF me IN (current_setting('starfetch.app_role'), current_setting('starfetch.cli_role'), current_setting('starfetch.auditor_role'), z) THEN
    RAISE EXCEPTION 'A4A5_AUTHZ_GUARDS_REFUSED: run as the owner role, not as %', me;
  END IF;
  IF to_regnamespace('admin_authz') IS NULL OR (SELECT pg_get_userbyid(nspowner) FROM pg_namespace WHERE nspname = 'admin_authz') <> z THEN
    RAISE EXCEPTION 'A4A5_AUTHZ_GUARDS_REFUSED: schema admin_authz must be owned by % (run ADMIN_A2_AUTHZ_PRIVILEGES.sql first)', z;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_proc WHERE pronamespace = 'admin_authz'::regnamespace AND proname = 'guard_investment_accounts') THEN
    RAISE EXCEPTION 'A4A5_AUTHZ_GUARDS_REFUSED: install the A3 guards first (ADMIN_A3_AUTHZ_GUARDS.sql)';
  END IF;
  IF NOT pg_has_role(me, z, 'SET') THEN
    RAISE EXCEPTION 'A4A5_AUTHZ_GUARDS_REFUSED: % cannot SET ROLE % (platform administrator: GRANT % TO % WITH INHERIT FALSE, SET TRUE)', me, z, z, me;
  END IF;
  SELECT string_agg(t, ', ') INTO bad FROM unnest(ARRAY['products', 'product_term_versions', 'investments', 'investment_maturities',
                                                       'financial_transactions', 'financial_settlements', 'ledger_journals', 'ledger_entries',
                                                       'ledger_reservations', 'ledger_currencies', 'bank_statements', 'bank_statement_lines',
                                                       'reconciliation_items', 'investment_redemptions', 'investment_rollovers',
                                                       'investment_interest_periods', 'money_flow_verifications']) t
   WHERE to_regclass(format('public.%I', t)) IS NULL
      OR NOT pg_has_role(me, (SELECT relowner FROM pg_class WHERE oid = format('public.%I', t)::regclass), 'USAGE');
  IF bad IS NOT NULL THEN RAISE EXCEPTION 'A4A5_AUTHZ_GUARDS_REFUSED: missing (apply the A4/A5 migrations 25 + 26 + 27) or not owned by %: %', me, bad; END IF;
END
$$;

-- 1. [custody] Helper functions and guards (SECURITY DEFINER, pinned search_path, owned by the custody role).
:sf_set_custody;

-- A live approval being executed in this transaction (APPROVED, executedAt set, executionResult not yet written).
CREATE OR REPLACE FUNCTION "admin_authz"."a4a5_live_approval"(p_id TEXT, p_actions TEXT[], p_target_type TEXT, p_target_id TEXT, p_target_version INT)
RETURNS TABLE ("action" TEXT, "checkerStaffId" TEXT)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT r."action"::text, r."checkerStaffId"::text FROM public."admin_approval_requests" r
   WHERE p_id IS NOT NULL AND r."id"::text = lower(p_id) AND r."status" = 'APPROVED' AND r."executedAt" IS NOT NULL AND r."executionResult" IS NULL
     AND r."action" = ANY (p_actions) AND r."targetType" = p_target_type AND r."targetId" = p_target_id
     AND (p_target_version IS NULL OR r."targetVersion" = p_target_version)
$$;

-- The staging-write actor: a non-revoked MFA-verified session of an ACTIVE staff member holding an ACTIVE role assignment.
-- (Idle / absolute expiry and the permission key are enforced by the verifier; see the header.)
CREATE OR REPLACE FUNCTION "admin_authz"."a4a5_live_staff"(p_session TEXT, p_staff TEXT) RETURNS BOOLEAN
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT p_session IS NOT NULL AND p_staff IS NOT NULL AND EXISTS (
    SELECT 1 FROM public."staff_sessions" s JOIN public."staff_accounts" a ON a."id" = s."staffAccountId"
     WHERE s."id"::text = lower(p_session) AND s."staffAccountId"::text = lower(p_staff)
       AND s."revokedAt" IS NULL AND s."mfaVerifiedAt" IS NOT NULL
       AND a."status"::text = 'ACTIVE' AND a."recoveryReviewRequiredAt" IS NULL
       AND EXISTS (SELECT 1 FROM public."staff_role_assignments" g WHERE g."staffAccountId" = a."id" AND g."status" = 'ACTIVE'))
$$;

CREATE OR REPLACE FUNCTION "admin_authz"."a4a5_refuse"(p_msg TEXT) RETURNS VOID
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  RAISE EXCEPTION 'AUTHZ_BOUNDARY: %', p_msg USING ERRCODE = '42501';
END;
$$;

-- 1a. products
CREATE OR REPLACE FUNCTION "admin_authz"."guard_products"() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  claim JSONB;
  appr TEXT;
  act TEXT;
  allowed TEXT[];
  cols TEXT[] := ARRAY['productReference', 'name', 'solutionCode', 'status', 'publishedTermVersionId', 'createdByStaffId',
                       'lastChangeApprovalId', 'publishedAt', 'deactivatedAt', 'version'];
BEGIN
  IF TG_OP = 'INSERT' THEN
    claim := "admin_authz"."accept_evidence"(TG_TABLE_NAME, 'I', NEW."id"::text, to_jsonb(NEW), cols, ARRAY['publishedAt', 'deactivatedAt'], ARRAY[]::TEXT[], NEW."authzEvidence");
    IF NOT "admin_authz"."a4a5_live_staff"(claim -> 'x' ->> 'session', NEW."createdByStaffId"::text) THEN
      PERFORM "admin_authz"."a4a5_refuse"('a product draft is created only by a signed-in, active staff member');
    END IF;
    RETURN NEW;
  END IF;
  IF NEW."authzEvidence" IS NOT DISTINCT FROM OLD."authzEvidence" THEN
    RAISE EXCEPTION 'AUTHZ_EVIDENCE_REQUIRED: changing product % needs fresh verifier evidence', OLD."id" USING ERRCODE = '42501';
  END IF;
  claim := "admin_authz"."accept_evidence"(TG_TABLE_NAME, 'U', NEW."id"::text, to_jsonb(NEW), cols, ARRAY['publishedAt', 'deactivatedAt'], ARRAY[]::TEXT[], NEW."authzEvidence");
  IF claim -> 'x' ? 'session' THEN
    -- Draft edit (PATCH /products/{id}/draft): name + version only, DRAFT → DRAFT.
    IF OLD."status" <> 'DRAFT' OR NEW."status" <> 'DRAFT' OR NOT "admin_authz"."a4a5_live_staff"(claim -> 'x' ->> 'session', claim -> 'x' ->> 'actor')
       OR (to_jsonb(NEW) - ARRAY['name', 'version', 'updatedAt', 'authzEvidence']) IS DISTINCT FROM (to_jsonb(OLD) - ARRAY['name', 'version', 'updatedAt', 'authzEvidence']) THEN
      PERFORM "admin_authz"."a4a5_refuse"('a product draft is edited only while DRAFT, by a signed-in active staff member, name only');
    END IF;
    RETURN NEW;
  END IF;
  appr := claim -> 'x' ->> 'approval';
  SELECT l."action" INTO act FROM "admin_authz"."a4a5_live_approval"(appr, ARRAY['PRODUCT_APPROVE', 'PRODUCT_PUBLISH', 'PRODUCT_DEACTIVATE', 'PRODUCT_TERMS_CHANGE'],
                                                                     'product', NEW."id"::text, OLD."version") l;
  IF act IS NULL OR NEW."lastChangeApprovalId"::text IS DISTINCT FROM lower(appr) THEN
    PERFORM "admin_authz"."a4a5_refuse"(format('product %s changes only by an approved request for this product and version', OLD."id"));
  END IF;
  allowed := CASE act
    WHEN 'PRODUCT_APPROVE' THEN ARRAY['status']
    WHEN 'PRODUCT_PUBLISH' THEN ARRAY['status', 'publishedTermVersionId', 'publishedAt']
    WHEN 'PRODUCT_DEACTIVATE' THEN ARRAY['status', 'deactivatedAt']
    ELSE ARRAY[]::TEXT[] END || ARRAY['lastChangeApprovalId', 'version', 'updatedAt', 'authzEvidence'];
  IF (to_jsonb(NEW) - allowed) IS DISTINCT FROM (to_jsonb(OLD) - allowed)
     OR (act = 'PRODUCT_APPROVE' AND NEW."status" <> 'APPROVED')
     OR (act = 'PRODUCT_PUBLISH' AND NEW."status" <> 'PUBLISHED')
     OR (act = 'PRODUCT_DEACTIVATE' AND NEW."status" <> 'DEACTIVATED') THEN
    PERFORM "admin_authz"."a4a5_refuse"(format('the change to product %s does not match the approved %s request', OLD."id", act));
  END IF;
  RETURN NEW;
END;
$$;

-- 1b. product_term_versions
CREATE OR REPLACE FUNCTION "admin_authz"."guard_product_term_versions"() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  claim JSONB;
  appr TEXT;
  chk TEXT;
  act TEXT;
  cols TEXT[] := ARRAY['productId', 'version', 'status', 'currency', 'minAmountMinor', 'maxAmountMinor', 'tenorDays', 'annualRateBps',
                       'calculationPolicyCode', 'eligibility', 'effectiveFrom', 'termsReference', 'approvedAt', 'approvedByStaffId',
                       'approvalRequestId', 'createdByStaffId', 'interestPaymentFrequency', 'earlyRedemptionAllowed',
                       'earlyRedemptionPenaltyBps', 'partialRedemptionAllowed', 'minRedemptionMinor', 'minRemainingPrincipalMinor',
                       'rolloverOptions', 'withholdingTaxPolicyCode'];
BEGIN
  IF TG_OP = 'UPDATE' AND NEW."authzEvidence" IS NOT DISTINCT FROM OLD."authzEvidence" THEN
    RAISE EXCEPTION 'AUTHZ_EVIDENCE_REQUIRED: changing term version % needs fresh verifier evidence', OLD."id" USING ERRCODE = '42501';
  END IF;
  claim := "admin_authz"."accept_evidence"(TG_TABLE_NAME, CASE TG_OP WHEN 'INSERT' THEN 'I' ELSE 'U' END, NEW."id"::text, to_jsonb(NEW),
                                           cols, ARRAY['approvedAt'], ARRAY[]::TEXT[], NEW."authzEvidence");
  IF NEW."status" = 'DRAFT' THEN
    IF NOT "admin_authz"."a4a5_live_staff"(claim -> 'x' ->> 'session', CASE TG_OP WHEN 'INSERT' THEN NEW."createdByStaffId"::text ELSE claim -> 'x' ->> 'actor' END) THEN
      PERFORM "admin_authz"."a4a5_refuse"('draft terms are written only by a signed-in, active staff member');
    END IF;
    -- Draft terms exist only as version 1 of a DRAFT product; an approved version never returns to DRAFT and the
    -- identity / approval columns of a draft never change.
    IF NEW."version" <> 1 OR NEW."approvalRequestId" IS NOT NULL OR NEW."approvedByStaffId" IS NOT NULL OR NEW."approvedAt" IS NOT NULL
       OR NOT EXISTS (SELECT 1 FROM public."products" p WHERE p."id" = NEW."productId" AND p."status" = 'DRAFT')
       OR (TG_OP = 'UPDATE' AND (OLD."status" <> 'DRAFT' OR NEW."productId" IS DISTINCT FROM OLD."productId"
                                 OR NEW."version" IS DISTINCT FROM OLD."version" OR NEW."createdByStaffId" IS DISTINCT FROM OLD."createdByStaffId")) THEN
      PERFORM "admin_authz"."a4a5_refuse"('draft terms are only version 1 of a DRAFT product and never replace approved terms');
    END IF;
    RETURN NEW;
  END IF;
  appr := claim -> 'x' ->> 'approval';
  SELECT l."action", l."checkerStaffId" INTO act, chk FROM "admin_authz"."a4a5_live_approval"(
    appr, CASE TG_OP WHEN 'INSERT' THEN ARRAY['PRODUCT_TERMS_CHANGE'] ELSE ARRAY['PRODUCT_APPROVE'] END, 'product', NEW."productId"::text, NULL) l;
  IF act IS NULL OR NEW."approvalRequestId"::text IS DISTINCT FROM lower(appr) OR NEW."approvedByStaffId"::text IS DISTINCT FROM chk THEN
    PERFORM "admin_authz"."a4a5_refuse"('term versions are approved only by an approved PRODUCT_APPROVE / PRODUCT_TERMS_CHANGE request of their product, by its checker');
  END IF;
  RETURN NEW;
END;
$$;

-- 1c. investments
CREATE OR REPLACE FUNCTION "admin_authz"."guard_investments"() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  claim JSONB;
  appr TEXT;
  act TEXT;
  allowed TEXT[];
  mat TEXT;
  cols TEXT[] := ARRAY['investmentReference', 'investmentAccountId', 'productId', 'productTermVersionId', 'requestedAmountMinor', 'currency',
                       'status', 'amountInvestedMinor', 'startDate', 'maturityDate', 'bookedAt', 'maturedAt', 'approvalRequestId',
                       'fundingApprovalId', 'bookingApprovalId', 'maturityApprovalId', 'releaseApprovalId', 'releasedAt', 'createdByStaffId', 'version',
                       'redeemedPrincipalMinor', 'closedApprovalId', 'closedAt', 'rolledOverFromInvestmentId'];
  tsc TEXT[] := ARRAY['bookedAt', 'maturedAt', 'releasedAt', 'closedAt'];
BEGIN
  IF TG_OP = 'INSERT' THEN
    claim := "admin_authz"."accept_evidence"(TG_TABLE_NAME, 'I', NEW."id"::text, to_jsonb(NEW), cols, tsc, ARRAY[]::TEXT[], NEW."authzEvidence");
    IF NEW."rolledOverFromInvestmentId" IS NOT NULL THEN
      -- 0.4.0: the NEW investment of a rollover is created BOOKED only by the approved INVESTMENT_ROLLOVER of its source.
      appr := claim -> 'x' ->> 'approval';
      SELECT l."action" INTO act FROM "admin_authz"."a4a5_live_approval"(appr, ARRAY['INVESTMENT_ROLLOVER'], 'investment', NEW."rolledOverFromInvestmentId"::text, NULL) l;
      IF act IS NULL OR NEW."bookingApprovalId"::text IS DISTINCT FROM lower(appr) THEN
        PERFORM "admin_authz"."a4a5_refuse"('a rolled-over investment is created only by the approved rollover of its source');
      END IF;
      RETURN NEW;
    END IF;
    IF NOT "admin_authz"."a4a5_live_staff"(claim -> 'x' ->> 'session', NEW."createdByStaffId"::text) THEN
      PERFORM "admin_authz"."a4a5_refuse"('an investment instruction is prepared only by a signed-in, active staff member');
    END IF;
    RETURN NEW;
  END IF;
  IF NEW."authzEvidence" IS NOT DISTINCT FROM OLD."authzEvidence" THEN
    RAISE EXCEPTION 'AUTHZ_EVIDENCE_REQUIRED: changing investment % needs fresh verifier evidence', OLD."id" USING ERRCODE = '42501';
  END IF;
  claim := "admin_authz"."accept_evidence"(TG_TABLE_NAME, 'U', NEW."id"::text, to_jsonb(NEW), cols, tsc, ARRAY[]::TEXT[], NEW."authzEvidence");
  appr := claim -> 'x' ->> 'approval';
  mat := claim -> 'x' ->> 'maturity';
  IF mat IS NOT NULL THEN
    SELECT l."action" INTO act FROM "admin_authz"."a4a5_live_approval"(appr, ARRAY['MATURITY_SETTLEMENT'], 'investment_maturity', lower(mat), NULL) l
     WHERE EXISTS (SELECT 1 FROM public."investment_maturities" m WHERE m."id"::text = lower(mat) AND m."investmentId" = NEW."id");
  ELSE
    SELECT l."action" INTO act FROM "admin_authz"."a4a5_live_approval"(
      appr, ARRAY['INVESTMENT_APPROVE', 'INVESTMENT_FUNDING_VERIFY', 'INVESTMENT_FUNDING_RELEASE', 'INVESTMENT_BOOK', 'INVESTMENT_REDEMPTION', 'INVESTMENT_ROLLOVER'],
      'investment', NEW."id"::text, OLD."version") l;
  END IF;
  IF act IS NULL THEN
    PERFORM "admin_authz"."a4a5_refuse"(format('investment %s changes only by an approved request for this investment and version', OLD."id"));
  END IF;
  allowed := CASE act
    WHEN 'INVESTMENT_APPROVE' THEN ARRAY['status', 'approvalRequestId']
    WHEN 'INVESTMENT_FUNDING_VERIFY' THEN ARRAY['status', 'fundingApprovalId']
    WHEN 'INVESTMENT_FUNDING_RELEASE' THEN ARRAY['status', 'releaseApprovalId', 'releasedAt']
    WHEN 'INVESTMENT_BOOK' THEN ARRAY['status', 'bookingApprovalId', 'amountInvestedMinor', 'startDate', 'maturityDate', 'bookedAt']
    WHEN 'INVESTMENT_REDEMPTION' THEN ARRAY['status', 'redeemedPrincipalMinor', 'closedApprovalId', 'closedAt']
    WHEN 'INVESTMENT_ROLLOVER' THEN ARRAY['status', 'closedApprovalId', 'closedAt']
    ELSE ARRAY['status', 'maturityApprovalId', 'maturedAt'] END || ARRAY['version', 'updatedAt', 'authzEvidence'];
  IF (to_jsonb(NEW) - allowed) IS DISTINCT FROM (to_jsonb(OLD) - allowed)
     OR (act = 'INVESTMENT_APPROVE' AND NEW."approvalRequestId"::text IS DISTINCT FROM lower(appr))
     OR (act = 'INVESTMENT_FUNDING_VERIFY' AND NEW."fundingApprovalId"::text IS DISTINCT FROM lower(appr))
     OR (act = 'INVESTMENT_FUNDING_RELEASE' AND NEW."releaseApprovalId"::text IS DISTINCT FROM lower(appr))
     OR (act = 'INVESTMENT_BOOK' AND NEW."bookingApprovalId"::text IS DISTINCT FROM lower(appr))
     OR (act = 'MATURITY_SETTLEMENT' AND NEW."maturityApprovalId"::text IS DISTINCT FROM lower(appr))
     OR (act IN ('INVESTMENT_REDEMPTION', 'INVESTMENT_ROLLOVER') AND NEW."closedApprovalId" IS NOT NULL AND NEW."closedApprovalId"::text IS DISTINCT FROM lower(appr))
     OR (act = 'INVESTMENT_ROLLOVER' AND NEW."closedApprovalId" IS NULL) THEN
    PERFORM "admin_authz"."a4a5_refuse"(format('the change to investment %s does not match the approved %s request', OLD."id", act));
  END IF;
  RETURN NEW;
END;
$$;

-- 1d. investment_maturities
CREATE OR REPLACE FUNCTION "admin_authz"."guard_investment_maturities"() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  claim JSONB;
  appr TEXT;
  act TEXT;
  cols TEXT[] := ARRAY['investmentId', 'investmentAccountId', 'currency', 'dueDate', 'principalMinor', 'expectedReturnMinor', 'calculationPolicyCode',
                       'status', 'actualReturnMinor', 'settlementJournalId', 'settledAt', 'settlementApprovalId', 'scheduleApprovalId', 'version',
                       'taxableReturnMinor', 'taxWithheldMinor', 'whtPolicyCode', 'whtRateBps', 'periodicInterestPaidMinor', 'periodicTaxPaidMinor'];
BEGIN
  IF TG_OP = 'UPDATE' AND NEW."authzEvidence" IS NOT DISTINCT FROM OLD."authzEvidence" THEN
    RAISE EXCEPTION 'AUTHZ_EVIDENCE_REQUIRED: changing maturity % needs fresh verifier evidence', OLD."id" USING ERRCODE = '42501';
  END IF;
  claim := "admin_authz"."accept_evidence"(TG_TABLE_NAME, CASE TG_OP WHEN 'INSERT' THEN 'I' ELSE 'U' END, NEW."id"::text, to_jsonb(NEW),
                                           cols, ARRAY['settledAt'], ARRAY[]::TEXT[], NEW."authzEvidence");
  appr := claim -> 'x' ->> 'approval';
  IF TG_OP = 'INSERT' THEN
    SELECT l."action" INTO act FROM "admin_authz"."a4a5_live_approval"(appr, ARRAY['INVESTMENT_BOOK'], 'investment', NEW."investmentId"::text, NULL) l;
    IF act IS NULL THEN
      -- 0.4.0: the schedule of a rolled-over investment, by the approved rollover of its source.
      SELECT l."action" INTO act FROM "admin_authz"."a4a5_live_approval"(appr, ARRAY['INVESTMENT_ROLLOVER'], 'investment',
        (SELECT i."rolledOverFromInvestmentId"::text FROM public."investments" i WHERE i."id" = NEW."investmentId"), NULL) l;
    END IF;
    IF act IS NULL OR NEW."scheduleApprovalId"::text IS DISTINCT FROM lower(appr) THEN
      PERFORM "admin_authz"."a4a5_refuse"('a maturity is scheduled only by the approved booking or rollover of its investment');
    END IF;
    RETURN NEW;
  END IF;
  SELECT l."action" INTO act FROM "admin_authz"."a4a5_live_approval"(appr, ARRAY['MATURITY_SETTLEMENT'], 'investment_maturity', NEW."id"::text, OLD."version") l;
  IF act IS NULL THEN
    -- 0.4.0: a redemption (partial: reschedule; full: close) or a rollover of its investment.
    SELECT l."action" INTO act FROM "admin_authz"."a4a5_live_approval"(appr, ARRAY['INVESTMENT_REDEMPTION', 'INVESTMENT_ROLLOVER'], 'investment', NEW."investmentId"::text, NULL) l;
  END IF;
  IF act IS NULL OR (NEW."status" <> 'SCHEDULED' AND NEW."settlementApprovalId"::text IS DISTINCT FROM lower(appr))
     OR (NEW."status" = 'SCHEDULED' AND act <> 'INVESTMENT_REDEMPTION') THEN
    PERFORM "admin_authz"."a4a5_refuse"(format('maturity %s changes only by an approved settlement, redemption or rollover of its investment', OLD."id"));
  END IF;
  RETURN NEW;
END;
$$;

-- 1e. financial_transactions
CREATE OR REPLACE FUNCTION "admin_authz"."guard_financial_transactions"() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  claim JSONB;
  appr TEXT;
  act TEXT;
  allowed TEXT[];
  cols TEXT[] := ARRAY['transactionReference', 'investmentAccountId', 'type', 'status', 'amountMinor', 'currency', 'note', 'approvalRequestId',
                       'payoutBankRecordId', 'payoutBankRecordVersion', 'settlementApprovalId', 'occurredAt', 'journalId', 'reversalApprovalId',
                       'reversalJournalId', 'reversedAt', 'createdByStaffId', 'version'];
  tsc TEXT[] := ARRAY['occurredAt', 'reversedAt'];
BEGIN
  IF TG_OP = 'INSERT' THEN
    claim := "admin_authz"."accept_evidence"(TG_TABLE_NAME, 'I', NEW."id"::text, to_jsonb(NEW), cols, tsc, ARRAY[]::TEXT[], NEW."authzEvidence");
    IF NOT "admin_authz"."a4a5_live_staff"(claim -> 'x' ->> 'session', NEW."createdByStaffId"::text) THEN
      PERFORM "admin_authz"."a4a5_refuse"('a transaction draft is prepared only by a signed-in, active staff member');
    END IF;
    RETURN NEW;
  END IF;
  IF NEW."authzEvidence" IS NOT DISTINCT FROM OLD."authzEvidence" THEN
    RAISE EXCEPTION 'AUTHZ_EVIDENCE_REQUIRED: changing transaction % needs fresh verifier evidence', OLD."id" USING ERRCODE = '42501';
  END IF;
  claim := "admin_authz"."accept_evidence"(TG_TABLE_NAME, 'U', NEW."id"::text, to_jsonb(NEW), cols, tsc, ARRAY[]::TEXT[], NEW."authzEvidence");
  appr := claim -> 'x' ->> 'approval';
  SELECT l."action" INTO act FROM "admin_authz"."a4a5_live_approval"(
    appr, ARRAY['TRANSACTION_APPROVE', 'TRANSACTION_SETTLE', 'TRANSACTION_REVERSE'], 'financial_transaction', NEW."id"::text, OLD."version") l;
  IF act IS NULL THEN
    PERFORM "admin_authz"."a4a5_refuse"(format('transaction %s changes only by an approved request for this transaction and version', OLD."id"));
  END IF;
  allowed := CASE act
    WHEN 'TRANSACTION_APPROVE' THEN ARRAY['status', 'approvalRequestId', 'payoutBankRecordId', 'payoutBankRecordVersion']
    WHEN 'TRANSACTION_SETTLE' THEN ARRAY['status', 'settlementApprovalId', 'occurredAt', 'journalId']
    ELSE ARRAY['status', 'reversalApprovalId', 'reversalJournalId', 'reversedAt'] END || ARRAY['version', 'updatedAt', 'authzEvidence'];
  IF (to_jsonb(NEW) - allowed) IS DISTINCT FROM (to_jsonb(OLD) - allowed)
     OR (act = 'TRANSACTION_APPROVE' AND NEW."approvalRequestId"::text IS DISTINCT FROM lower(appr))
     OR (act = 'TRANSACTION_SETTLE' AND NEW."settlementApprovalId"::text IS DISTINCT FROM lower(appr))
     OR (act = 'TRANSACTION_REVERSE' AND NEW."reversalApprovalId"::text IS DISTINCT FROM lower(appr)) THEN
    PERFORM "admin_authz"."a4a5_refuse"(format('the change to transaction %s does not match the approved %s request', OLD."id", act));
  END IF;
  RETURN NEW;
END;
$$;

-- 1f. financial_settlements (insert-only): the settlement verifier is the checker of the approved TRANSACTION_SETTLE.
CREATE OR REPLACE FUNCTION "admin_authz"."guard_financial_settlements"() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  claim JSONB;
  appr TEXT;
  act TEXT;
  chk TEXT;
BEGIN
  claim := "admin_authz"."accept_evidence"(TG_TABLE_NAME, 'I', NEW."id"::text, to_jsonb(NEW),
    ARRAY['transactionId', 'outcome', 'method', 'referenceDigest', 'referenceMasked', 'valueDate', 'amountMinor', 'currency', 'evidenceReference',
          'failureCode', 'statementLineId', 'referenceKeyId', 'bankRecordId', 'bankRecordVersion', 'counterpartyAttested', 'verifiedByStaffId',
          'approvalRequestId'], ARRAY[]::TEXT[], ARRAY[]::TEXT[], NEW."authzEvidence");
  appr := claim -> 'x' ->> 'approval';
  SELECT l."action", l."checkerStaffId" INTO act, chk FROM "admin_authz"."a4a5_live_approval"(appr, ARRAY['TRANSACTION_SETTLE'], 'financial_transaction', NEW."transactionId"::text, NULL) l;
  IF act IS NULL OR NEW."approvalRequestId"::text IS DISTINCT FROM lower(appr) OR NEW."verifiedByStaffId"::text IS DISTINCT FROM chk THEN
    PERFORM "admin_authz"."a4a5_refuse"('settlement evidence is recorded only by the checker of an approved TRANSACTION_SETTLE of that transaction');
  END IF;
  RETURN NEW;
END;
$$;

-- 1g. ledger_journals (insert-only): each source type is posted only by its own approved action.
CREATE OR REPLACE FUNCTION "admin_authz"."guard_ledger_journals"() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  claim JSONB;
  appr TEXT;
  act TEXT;
BEGIN
  claim := "admin_authz"."accept_evidence"(TG_TABLE_NAME, 'I', NEW."id"::text, to_jsonb(NEW),
    ARRAY['journalReference', 'currency', 'sourceType', 'sourceId', 'postingTemplate', 'approvalRequestId', 'reversalOfJournalId', 'entriesDigest'],
    ARRAY[]::TEXT[], ARRAY[]::TEXT[], NEW."authzEvidence");
  appr := claim -> 'x' ->> 'approval';
  IF NEW."approvalRequestId"::text IS DISTINCT FROM lower(appr) THEN
    PERFORM "admin_authz"."a4a5_refuse"('a journal records the approval that posts it');
  END IF;
  SELECT l."action" INTO act FROM "admin_authz"."a4a5_live_approval"(appr,
    CASE NEW."sourceType" WHEN 'FINANCIAL_TRANSACTION' THEN ARRAY['TRANSACTION_SETTLE'] WHEN 'INVESTMENT_BOOKING' THEN ARRAY['INVESTMENT_BOOK']
                          WHEN 'MATURITY_SETTLEMENT' THEN ARRAY['MATURITY_SETTLEMENT'] WHEN 'REVERSAL' THEN ARRAY['TRANSACTION_REVERSE']
                          WHEN 'INVESTMENT_REDEMPTION' THEN ARRAY['INVESTMENT_REDEMPTION'] WHEN 'INVESTMENT_ROLLOVER' THEN ARRAY['INVESTMENT_ROLLOVER']
                          WHEN 'INTEREST_PAYMENT' THEN ARRAY['INTEREST_PAYMENT_SETTLEMENT'] WHEN 'ADJUSTMENT' THEN ARRAY['LEDGER_ADJUSTMENT']
                          WHEN 'WHT_REMITTANCE' THEN ARRAY['WHT_REMITTANCE_SETTLE'] WHEN 'WHT_CORRECTION' THEN ARRAY['WHT_REMITTANCE_CORRECTION']
                          ELSE ARRAY[]::TEXT[] END,
    CASE NEW."sourceType" WHEN 'FINANCIAL_TRANSACTION' THEN 'financial_transaction' WHEN 'INVESTMENT_BOOKING' THEN 'investment'
                          WHEN 'MATURITY_SETTLEMENT' THEN 'investment_maturity' WHEN 'REVERSAL' THEN 'financial_transaction'
                          WHEN 'INVESTMENT_REDEMPTION' THEN 'investment' WHEN 'INVESTMENT_ROLLOVER' THEN 'investment'
                          WHEN 'INTEREST_PAYMENT' THEN 'investment_interest_period' WHEN 'ADJUSTMENT' THEN 'ledger_currency'
                          WHEN 'WHT_REMITTANCE' THEN 'wht_remittance_batch' WHEN 'WHT_CORRECTION' THEN 'wht_remittance_batch'
                          ELSE 'unknown' END,
    CASE NEW."sourceType" WHEN 'ADJUSTMENT' THEN NEW."currency"::text
                          WHEN 'INVESTMENT_REDEMPTION' THEN (SELECT r."investmentId"::text FROM public."investment_redemptions" r WHERE r."id" = NEW."sourceId")
                          WHEN 'INVESTMENT_ROLLOVER' THEN (SELECT r."sourceInvestmentId"::text FROM public."investment_rollovers" r WHERE r."id" = NEW."sourceId")
                          ELSE NEW."sourceId"::text END, NULL) l;
  IF act IS NULL OR (NEW."sourceType" = 'ADJUSTMENT' AND NEW."sourceId"::text IS DISTINCT FROM lower(appr)) THEN
    PERFORM "admin_authz"."a4a5_refuse"(format('a %s journal is posted only by its approved request', NEW."sourceType"));
  END IF;
  -- The exact approved adjustment lines (canonical digest of the approved payload = the sealed entries digest).
  IF NEW."sourceType" = 'ADJUSTMENT' AND NEW."entriesDigest" IS DISTINCT FROM (
       SELECT encode(sha256(convert_to(coalesce(string_agg(concat_ws('|', l.n, l.v ->> 'ledgerAccountCode', l.v ->> 'direction', l.v ->> 'amountMinor', '', ''),
                     E'\n' ORDER BY l.n), ''), 'UTF8')), 'hex')
         FROM public."admin_approval_requests" q,
              jsonb_array_elements(CASE WHEN jsonb_typeof(q."payload" -> 'journalLines') = 'array' THEN q."payload" -> 'journalLines' ELSE '[]'::jsonb END)
                WITH ORDINALITY AS l(v, n)
        WHERE q."id"::text = lower(appr)) THEN
    PERFORM "admin_authz"."a4a5_refuse"('an adjustment journal posts exactly the lines of its approved request');
  END IF;
  RETURN NEW;
END;
$$;

-- 1g2. investment_redemptions (insert-only, 0.4.0): recorded by the checker of the approved INVESTMENT_REDEMPTION of
--      that investment at that version, with exactly the principal / net amount / quote the checker approved.
CREATE OR REPLACE FUNCTION "admin_authz"."guard_investment_redemptions"() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  claim JSONB;
  appr TEXT;
  act TEXT;
  chk TEXT;
BEGIN
  claim := "admin_authz"."accept_evidence"(TG_TABLE_NAME, 'I', NEW."id"::text, to_jsonb(NEW),
    ARRAY['redemptionReference', 'investmentId', 'investmentAccountId', 'maturityId', 'currency', 'type', 'valueDate', 'daysElapsed', 'annualRateBps',
          'calculationPolicyCode', 'principalMinor', 'outstandingBeforeMinor', 'outstandingAfterMinor', 'accruedInterestMinor', 'penaltyBps', 'penaltyMinor',
          'whtPolicyCode', 'whtRateBps', 'taxableInterestMinor', 'taxWithheldMinor', 'netPayableMinor', 'quoteHash', 'investmentVersion', 'maturityVersion',
          'approvalRequestId', 'requestedByStaffId', 'approvedByStaffId'], ARRAY[]::TEXT[], ARRAY[]::TEXT[], NEW."authzEvidence");
  appr := claim -> 'x' ->> 'approval';
  SELECT l."action", l."checkerStaffId" INTO act, chk FROM "admin_authz"."a4a5_live_approval"(appr, ARRAY['INVESTMENT_REDEMPTION'], 'investment', NEW."investmentId"::text, NEW."investmentVersion") l;
  IF act IS NULL OR NEW."approvalRequestId"::text IS DISTINCT FROM lower(appr) OR NEW."approvedByStaffId"::text IS DISTINCT FROM chk
     OR NOT EXISTS (SELECT 1 FROM public."admin_approval_requests" q WHERE q."id"::text = lower(appr) AND q."makerStaffId" = NEW."requestedByStaffId"
                      AND q."payload" ->> 'quoteHash' = NEW."quoteHash" AND q."payload" ->> 'principalMinor' = NEW."principalMinor"::text
                      AND q."payload" ->> 'netPayableMinor' = NEW."netPayableMinor"::text) THEN
    PERFORM "admin_authz"."a4a5_refuse"('a redemption is recorded only by the checker of the approved INVESTMENT_REDEMPTION, at the approved quote');
  END IF;
  RETURN NEW;
END;
$$;

-- 1g3. investment_rollovers (insert-only, 0.4.0): recorded by the checker (consent verifier) of the approved INVESTMENT_ROLLOVER,
--      with exactly the option, target term version, consent evidence and quote the checker approved.
CREATE OR REPLACE FUNCTION "admin_authz"."guard_investment_rollovers"() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  claim JSONB;
  appr TEXT;
  act TEXT;
  chk TEXT;
BEGIN
  claim := "admin_authz"."accept_evidence"(TG_TABLE_NAME, 'I', NEW."id"::text, to_jsonb(NEW),
    ARRAY['sourceInvestmentId', 'sourceInvestmentVersion', 'sourceMaturityId', 'newInvestmentId', 'targetTermVersionId', 'investmentAccountId', 'currency',
          'option', 'valueDate', 'sourcePrincipalMinor', 'grossInterestMinor', 'whtPolicyCode', 'whtRateBps', 'taxableInterestMinor', 'taxWithheldMinor',
          'newPrincipalMinor', 'cashCreditMinor', 'consentMethod', 'consentReference', 'consentedAt', 'consentTermsHash', 'consentCapturedByStaffId',
          'consentVerifiedByStaffId', 'quoteHash', 'approvalRequestId', 'calculationPolicyCode', 'rolloverPrincipalMinor', 'periodicInterestPaidMinor',
          'periodicTaxPaidMinor'], ARRAY['consentedAt'], ARRAY[]::TEXT[], NEW."authzEvidence");
  appr := claim -> 'x' ->> 'approval';
  SELECT l."action", l."checkerStaffId" INTO act, chk FROM "admin_authz"."a4a5_live_approval"(appr, ARRAY['INVESTMENT_ROLLOVER'], 'investment', NEW."sourceInvestmentId"::text, NEW."sourceInvestmentVersion") l;
  IF act IS NULL OR NEW."approvalRequestId"::text IS DISTINCT FROM lower(appr) OR NEW."consentVerifiedByStaffId"::text IS DISTINCT FROM chk
     OR NOT EXISTS (SELECT 1 FROM public."admin_approval_requests" q WHERE q."id"::text = lower(appr) AND q."makerStaffId" = NEW."consentCapturedByStaffId"
                      AND q."payload" ->> 'quoteHash' = NEW."quoteHash" AND q."payload" ->> 'option' = NEW."option"
                      AND q."payload" ->> 'targetTermVersionId' = NEW."targetTermVersionId"::text
                      AND q."payload" -> 'consent' ->> 'method' = NEW."consentMethod" AND q."payload" -> 'consent' ->> 'reference' = NEW."consentReference"
                      AND q."payload" -> 'consent' ->> 'termsContentHash' = NEW."consentTermsHash"
                      AND (q."payload" -> 'consent' ->> 'consentedAt')::timestamptz = NEW."consentedAt"
                      -- 0.5.0: the custom amount is exactly the approved one (absent for the two standard options).
                      AND (q."payload" ->> 'rolloverPrincipalMinor') IS NOT DISTINCT FROM NEW."rolloverPrincipalMinor"::text) THEN
    PERFORM "admin_authz"."a4a5_refuse"('a rollover is recorded only by the checker of the approved INVESTMENT_ROLLOVER, with the approved consent and quote');
  END IF;
  RETURN NEW;
END;
$$;

-- 1g4. investment_interest_periods (0.5.0): scheduled by the approved booking (or rollover) of the investment; settled once
--      only by the checker-executed INTEREST_PAYMENT_SETTLEMENT of THAT period at THAT version (three-person flow).
CREATE OR REPLACE FUNCTION "admin_authz"."guard_investment_interest_periods"() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  claim JSONB;
  appr TEXT;
  act TEXT;
  cols TEXT[] := ARRAY['investmentId', 'investmentAccountId', 'currency', 'sequence', 'periodStart', 'periodEnd', 'calculationPolicyCode', 'status',
                       'principalMinor', 'cumulativeGrossMinor', 'priorGrossMinor', 'grossInterestMinor', 'whtPolicyCode', 'whtRateBps',
                       'cumulativeTaxMinor', 'priorTaxMinor', 'taxWithheldMinor', 'settlementJournalId', 'settlementApprovalId', 'settledAt',
                       'scheduleApprovalId', 'version'];
BEGIN
  IF TG_OP = 'UPDATE' AND NEW."authzEvidence" IS NOT DISTINCT FROM OLD."authzEvidence" THEN
    RAISE EXCEPTION 'AUTHZ_EVIDENCE_REQUIRED: changing interest period % needs fresh verifier evidence', OLD."id" USING ERRCODE = '42501';
  END IF;
  claim := "admin_authz"."accept_evidence"(TG_TABLE_NAME, CASE TG_OP WHEN 'INSERT' THEN 'I' ELSE 'U' END, NEW."id"::text, to_jsonb(NEW),
                                           cols, ARRAY['settledAt'], ARRAY[]::TEXT[], NEW."authzEvidence");
  appr := claim -> 'x' ->> 'approval';
  IF TG_OP = 'INSERT' THEN
    SELECT l."action" INTO act FROM "admin_authz"."a4a5_live_approval"(appr, ARRAY['INVESTMENT_BOOK'], 'investment', NEW."investmentId"::text, NULL) l;
    IF act IS NULL THEN
      SELECT l."action" INTO act FROM "admin_authz"."a4a5_live_approval"(appr, ARRAY['INVESTMENT_ROLLOVER'], 'investment',
        (SELECT i."rolledOverFromInvestmentId"::text FROM public."investments" i WHERE i."id" = NEW."investmentId"), NULL) l;
    END IF;
    IF act IS NULL OR NEW."scheduleApprovalId"::text IS DISTINCT FROM lower(appr) THEN
      PERFORM "admin_authz"."a4a5_refuse"('an interest period is scheduled only by the approved booking or rollover of its investment');
    END IF;
    RETURN NEW;
  END IF;
  SELECT l."action" INTO act FROM "admin_authz"."a4a5_live_approval"(appr, ARRAY['INTEREST_PAYMENT_SETTLEMENT'], 'investment_interest_period', NEW."id"::text, OLD."version") l;
  IF act IS NULL OR NEW."settlementApprovalId"::text IS DISTINCT FROM lower(appr) THEN
    PERFORM "admin_authz"."a4a5_refuse"(format('interest period %s settles only by its approved INTEREST_PAYMENT_SETTLEMENT', OLD."id"));
  END IF;
  RETURN NEW;
END;
$$;

-- 1g5. money_flow_verifications (insert-only): the verifier has a signed-in, MFA-verified, ACTIVE staff session and
--      the request's exact, consumed step-up grant. STANDARD requests retain a distinct verifier; the signed single-actor
--      mode permits only the same ACTIVE, unrestricted Super Admin maker/verifier.
CREATE OR REPLACE FUNCTION "admin_authz"."guard_money_flow_verifications"() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  claim JSONB;
  req RECORD;
BEGIN
  claim := "admin_authz"."accept_evidence"(TG_TABLE_NAME, 'I', NEW."id"::text, to_jsonb(NEW),
    ARRAY['approvalRequestId', 'action', 'requestVersion', 'requestPayloadHash', 'makerStaffId', 'verifierStaffId', 'verifierSessionId', 'reason', 'verifiedAt'],
    ARRAY['verifiedAt'], ARRAY[]::TEXT[], NEW."authzEvidence");
  SELECT r."authorizationMode", r."makerStaffId" INTO req
    FROM public."admin_approval_requests" r WHERE r."id" = NEW."approvalRequestId";
  IF req."makerStaffId" IS NULL
     OR req."makerStaffId" IS DISTINCT FROM NEW."makerStaffId"
     OR NOT "admin_authz"."a4a5_live_staff"(claim -> 'x' ->> 'session', NEW."verifierStaffId"::text)
     OR lower(claim -> 'x' ->> 'session') IS DISTINCT FROM NEW."verifierSessionId"::text
     OR (req."authorizationMode" = 'SUPER_ADMIN_SINGLE_ACTOR_V1' AND
         (NEW."verifierStaffId" IS DISTINCT FROM req."makerStaffId"
          OR NOT public."admin_is_super_admin_single_actor_request"(NEW."approvalRequestId", NEW."verifierStaffId")))
     OR (req."authorizationMode" <> 'SUPER_ADMIN_SINGLE_ACTOR_V1' AND NEW."verifierStaffId" = NEW."makerStaffId") THEN
    PERFORM "admin_authz"."a4a5_refuse"('a money-flow verification requires its signed-in verifier, own live MFA session, and either the independent standard role or the approved single-actor Super Admin policy');
  END IF;
  RETURN NEW;
END;
$$;

-- 1g6. wht_remittance_batches (m30): DRAFT staging by a live staff session (the preparer, in their own session); every
--      transition only under the live APPROVED request of its own action for this batch at this version, recording that
--      request's id in its own column (the migration's integrity trigger already limits each transition to its columns).
CREATE OR REPLACE FUNCTION "admin_authz"."guard_wht_remittance_batches"() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  claim JSONB;
  appr TEXT;
  act TEXT;
  want TEXT;
  rec TEXT;
  approval RECORD;
  cols TEXT[] := ARRAY['batchReference', 'currency', 'authorityCode', 'periodStart', 'periodEnd', 'amountMinor', 'allocationCount', 'scheduleHash',
                       'whtPolicyCode', 'policyBasis', 'releaseDecisionId', 'clearingAccountCode', 'status', 'version', 'preparedByStaffId',
                       'preparedSessionId', 'authorizeApprovalId', 'settleApprovalId', 'failureCode', 'statementLineId', 'referenceKeyId',
                       'referenceDigest', 'valueDate', 'journalId', 'cancelApprovalId', 'cancelReasonCode', 'correctionApprovalId',
                       'correctionReasonCode', 'correctionJournalId'];
BEGIN
  IF TG_OP = 'UPDATE' AND NEW."authzEvidence" IS NOT DISTINCT FROM OLD."authzEvidence" THEN
    RAISE EXCEPTION 'AUTHZ_EVIDENCE_REQUIRED: changing WHT remittance batch % needs fresh verifier evidence', OLD."id" USING ERRCODE = '42501';
  END IF;
  claim := "admin_authz"."accept_evidence"(TG_TABLE_NAME, CASE TG_OP WHEN 'INSERT' THEN 'I' ELSE 'U' END, NEW."id"::text, to_jsonb(NEW),
                                           cols, ARRAY[]::TEXT[], ARRAY[]::TEXT[], NEW."authzEvidence");
  IF TG_OP = 'INSERT' THEN
    IF NEW."status" <> 'DRAFT' OR NOT "admin_authz"."a4a5_live_staff"(claim -> 'x' ->> 'session', NEW."preparedByStaffId"::text)
       OR lower(claim -> 'x' ->> 'session') IS DISTINCT FROM NEW."preparedSessionId"::text THEN
      PERFORM "admin_authz"."a4a5_refuse"('a WHT remittance batch is prepared only as a DRAFT by a signed-in, active staff member in their own session');
    END IF;
    RETURN NEW;
  END IF;
  appr := claim -> 'x' ->> 'approval';
  want := CASE NEW."status" WHEN 'AUTHORIZED' THEN 'WHT_REMITTANCE_AUTHORIZE' WHEN 'CANCELLED' THEN 'WHT_REMITTANCE_CANCEL'
                            WHEN 'CORRECTED' THEN 'WHT_REMITTANCE_CORRECTION' WHEN 'POSTED' THEN 'WHT_REMITTANCE_SETTLE' WHEN 'FAILED' THEN 'WHT_REMITTANCE_SETTLE' END;
  rec := CASE NEW."status" WHEN 'AUTHORIZED' THEN NEW."authorizeApprovalId"::text WHEN 'CANCELLED' THEN NEW."cancelApprovalId"::text
                           WHEN 'CORRECTED' THEN NEW."correctionApprovalId"::text ELSE NEW."settleApprovalId"::text END;
  SELECT l."action" INTO act FROM "admin_authz"."a4a5_live_approval"(appr, ARRAY[coalesce(want, '-')], 'wht_remittance_batch', NEW."id"::text, OLD."version") l;
  IF act IS NULL OR rec IS DISTINCT FROM lower(appr) THEN
    PERFORM "admin_authz"."a4a5_refuse"(format('WHT remittance batch %s changes only by the approved request of its own action for this batch and version', OLD."id"));
  END IF;
  SELECT * INTO approval FROM public."admin_approval_requests" r WHERE r."id"::text = lower(appr);
  IF approval."authorizationMode" = 'SUPER_ADMIN_SINGLE_ACTOR_V1'
     AND (approval."makerStaffId" IS DISTINCT FROM OLD."preparedByStaffId"
          OR approval."checkerStaffId" IS DISTINCT FROM OLD."preparedByStaffId"
          OR NOT public."admin_is_super_admin_single_actor_request"(approval."id", OLD."preparedByStaffId")) THEN
    PERFORM "admin_authz"."a4a5_refuse"('a WHT single-actor workflow binds preparation, request, verifier and approval to the same active Super Admin');
  END IF;
  RETURN NEW;
END;
$$;

-- 1m2. WHT payable (2310) reconciliation (m30; empty while the m30 tables do not exist). PL/pgSQL so that the
--      function installs on a pre-m30 database (late binding); every query below runs only when m30 is present.
CREATE OR REPLACE FUNCTION "admin_authz"."a4a5_wht_findings"()
RETURNS TABLE ("tableName" TEXT, "rowId" TEXT, "finding" TEXT)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF to_regclass('public.wht_remittance_batches') IS NULL THEN
    RETURN;
  END IF;
  RETURN QUERY
  WITH liab AS (
    SELECT e."currency" AS c,
           sum(CASE e."direction" WHEN 'CREDIT' THEN e."amountMinor" ELSE -e."amountMinor" END) AS bal
      FROM public."ledger_entries" e WHERE e."ledgerAccountCode" = '2310' GROUP BY 1),
  alloc AS (
    SELECT a."batchId" AS b, count(*) AS n, sum(a."amountMinor") AS s,
           count(*) FILTER (WHERE a."active") AS act
      FROM public."wht_remittance_allocations" a GROUP BY 1)
  -- 2310 is a liability: a negative balance means more was remitted / debited than ever withheld.
  SELECT 'ledger_accounts'::text, '2310:' || l.c::text, 'WHT_LIABILITY_NEGATIVE'::text FROM liab l WHERE l.bal < 0
  UNION ALL
  SELECT 'wht_remittance_batches', b."id"::text, 'WHT_SCHEDULE_MISMATCH'
    FROM public."wht_remittance_batches" b LEFT JOIN alloc x ON x.b = b."id"
   WHERE coalesce(x.n, 0) <> b."allocationCount" OR coalesce(x.s, 0) <> b."amountMinor"
      OR public."wht_schedule_hash"(b."id") <> b."scheduleHash"
  UNION ALL
  -- Open batches hold every allocation; closed (CANCELLED / FAILED / CORRECTED) batches hold none.
  SELECT 'wht_remittance_batches', b."id"::text, 'WHT_ALLOCATION_STATE'
    FROM public."wht_remittance_batches" b JOIN alloc x ON x.b = b."id"
   WHERE (b."status" IN ('DRAFT', 'AUTHORIZED', 'POSTED') AND x.act <> x.n)
      OR (b."status" IN ('CANCELLED', 'FAILED', 'CORRECTED') AND x.act <> 0)
  UNION ALL
  SELECT 'wht_remittance_batches', b."id"::text, 'WHT_POSTING_MISSING'
    FROM public."wht_remittance_batches" b
   WHERE b."status" IN ('POSTED', 'CORRECTED')
     AND NOT EXISTS (SELECT 1 FROM public."ledger_journals" j WHERE j."id" = b."journalId" AND j."sourceType" = 'WHT_REMITTANCE' AND j."sourceId" = b."id")
  UNION ALL
  SELECT 'wht_remittance_batches', b."id"::text, 'WHT_CORRECTION_POSTING_MISSING'
    FROM public."wht_remittance_batches" b
   WHERE b."status" = 'CORRECTED'
     AND NOT EXISTS (SELECT 1 FROM public."ledger_journals" j WHERE j."id" = b."correctionJournalId" AND j."sourceType" = 'WHT_CORRECTION' AND j."sourceId" = b."id")
  UNION ALL
  -- A journal of a WHT source type always belongs to a batch.
  SELECT 'ledger_journals', j."id"::text, 'WHT_JOURNAL_ORPHAN'
    FROM public."ledger_journals" j
   WHERE (j."sourceType" = 'WHT_REMITTANCE' AND NOT EXISTS (SELECT 1 FROM public."wht_remittance_batches" b WHERE b."journalId" = j."id"))
      OR (j."sourceType" = 'WHT_CORRECTION' AND NOT EXISTS (SELECT 1 FROM public."wht_remittance_batches" b WHERE b."correctionJournalId" = j."id"))
  UNION ALL
  -- One bank movement evidences one thing: a remittance statement line / reference is never also a settlement or a match.
  SELECT 'wht_remittance_batches', b."id"::text, 'BANK_REFERENCE_REUSED'
    FROM public."wht_remittance_batches" b
   WHERE b."journalId" IS NOT NULL
     AND (EXISTS (SELECT 1 FROM public."financial_settlements" s WHERE s."outcome" = 'SETTLED'
                   AND (s."statementLineId" = b."statementLineId" OR (s."referenceKeyId" = b."referenceKeyId" AND s."referenceDigest" = b."referenceDigest")))
          OR EXISTS (SELECT 1 FROM public."reconciliation_items" r WHERE r."statementLineId" = b."statementLineId" AND r."status" = 'MATCHED'))
  UNION ALL
  -- An allocation always cites a posted 2310 CREDIT of exactly its amount.
  SELECT 'wht_remittance_allocations', a."id"::text, 'WHT_SOURCE_MISMATCH'
    FROM public."wht_remittance_allocations" a
   WHERE NOT EXISTS (SELECT 1 FROM public."ledger_entries" e WHERE e."journalId" = a."sourceJournalId" AND e."lineNo" = a."sourceLineNo"
                       AND e."ledgerAccountCode" = '2310' AND e."direction" = 'CREDIT' AND e."amountMinor" = a."amountMinor" AND e."currency" = a."currency")
  UNION ALL
  -- Release decisions are tamper-evident: the stored hashes must equal a recomputation.
  SELECT 'a4a5_release_decisions', d."id"::text, 'RELEASE_DECISION_TAMPERED'
    FROM public."a4a5_release_decisions" d
   WHERE d."approvedValueSha256" <> public."a4a5_release_value_sha256"(d."approvedValue") OR d."contentHash" <> public."a4a5_release_content_hash"(d);
END;
$$;

-- 1h. ledger_reservations
CREATE OR REPLACE FUNCTION "admin_authz"."guard_ledger_reservations"() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  claim JSONB;
  appr TEXT;
  act TEXT;
  cols TEXT[] := ARRAY['investmentAccountId', 'currency', 'amountMinor', 'status', 'sourceType', 'sourceId', 'approvalRequestId', 'closedAt', 'closeApprovalId'];
BEGIN
  IF TG_OP = 'UPDATE' AND NEW."authzEvidence" IS NOT DISTINCT FROM OLD."authzEvidence" THEN
    RAISE EXCEPTION 'AUTHZ_EVIDENCE_REQUIRED: changing reservation % needs fresh verifier evidence', OLD."id" USING ERRCODE = '42501';
  END IF;
  claim := "admin_authz"."accept_evidence"(TG_TABLE_NAME, CASE TG_OP WHEN 'INSERT' THEN 'I' ELSE 'U' END, NEW."id"::text, to_jsonb(NEW),
                                           cols, ARRAY['closedAt'], ARRAY[]::TEXT[], NEW."authzEvidence");
  appr := claim -> 'x' ->> 'approval';
  IF TG_OP = 'INSERT' THEN
    SELECT l."action" INTO act FROM "admin_authz"."a4a5_live_approval"(appr,
      CASE NEW."sourceType" WHEN 'INVESTMENT' THEN ARRAY['INVESTMENT_FUNDING_VERIFY'] ELSE ARRAY['TRANSACTION_APPROVE'] END,
      CASE NEW."sourceType" WHEN 'INVESTMENT' THEN 'investment' ELSE 'financial_transaction' END, NEW."sourceId"::text, NULL) l;
    IF act IS NULL OR NEW."approvalRequestId"::text IS DISTINCT FROM lower(appr) THEN
      PERFORM "admin_authz"."a4a5_refuse"('a reservation is created only by the approved funding verification / withdrawal approval of its source');
    END IF;
    RETURN NEW;
  END IF;
  SELECT l."action" INTO act FROM "admin_authz"."a4a5_live_approval"(appr,
    CASE NEW."sourceType" WHEN 'INVESTMENT' THEN ARRAY['INVESTMENT_BOOK', 'INVESTMENT_FUNDING_RELEASE'] ELSE ARRAY['TRANSACTION_SETTLE'] END,
    CASE NEW."sourceType" WHEN 'INVESTMENT' THEN 'investment' ELSE 'financial_transaction' END, NEW."sourceId"::text, NULL) l;
  IF act IS NULL OR NEW."closeApprovalId"::text IS DISTINCT FROM lower(appr)
     OR (to_jsonb(NEW) - ARRAY['status', 'closedAt', 'closeApprovalId', 'updatedAt', 'authzEvidence'])
        IS DISTINCT FROM (to_jsonb(OLD) - ARRAY['status', 'closedAt', 'closeApprovalId', 'updatedAt', 'authzEvidence']) THEN
    PERFORM "admin_authz"."a4a5_refuse"(format('reservation %s closes only under the approved booking, funding release or settlement of its source', OLD."id"));
  END IF;
  RETURN NEW;
END;
$$;

-- 1i. ledger_currencies (adjustment version only)
CREATE OR REPLACE FUNCTION "admin_authz"."guard_ledger_currencies"() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  claim JSONB;
  appr TEXT;
  act TEXT;
BEGIN
  IF NEW."authzEvidence" IS NOT DISTINCT FROM OLD."authzEvidence" THEN
    RAISE EXCEPTION 'AUTHZ_EVIDENCE_REQUIRED: changing ledger currency % needs fresh verifier evidence', OLD."code" USING ERRCODE = '42501';
  END IF;
  claim := "admin_authz"."accept_evidence"(TG_TABLE_NAME, 'U', NEW."code"::text, to_jsonb(NEW),
    ARRAY['adjustmentVersion', 'lastAdjustmentApprovalId'], ARRAY[]::TEXT[], ARRAY[]::TEXT[], NEW."authzEvidence");
  appr := claim -> 'x' ->> 'approval';
  SELECT l."action" INTO act FROM "admin_authz"."a4a5_live_approval"(appr, ARRAY['LEDGER_ADJUSTMENT'], 'ledger_currency', NEW."code"::text, OLD."adjustmentVersion") l;
  IF act IS NULL OR NEW."lastAdjustmentApprovalId"::text IS DISTINCT FROM lower(appr) THEN
    PERFORM "admin_authz"."a4a5_refuse"(format('ledger currency %s moves only by an approved LEDGER_ADJUSTMENT for this version', OLD."code"));
  END IF;
  RETURN NEW;
END;
$$;

-- 1j. bank_statements (insert-only staging import)
CREATE OR REPLACE FUNCTION "admin_authz"."guard_bank_statements"() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  claim JSONB;
BEGIN
  claim := "admin_authz"."accept_evidence"(TG_TABLE_NAME, 'I', NEW."id"::text, to_jsonb(NEW),
    ARRAY['statementReference', 'currency', 'sourceLabel', 'periodFrom', 'periodTo', 'fingerprint', 'referenceKeyId', 'linesDigest', 'lineCount',
          'duplicateLineCount', 'importedByStaffId'],
    ARRAY[]::TEXT[], ARRAY[]::TEXT[], NEW."authzEvidence");
  IF NOT "admin_authz"."a4a5_live_staff"(claim -> 'x' ->> 'session', NEW."importedByStaffId"::text) THEN
    PERFORM "admin_authz"."a4a5_refuse"('a bank statement is imported only by a signed-in, active staff member');
  END IF;
  RETURN NEW;
END;
$$;

-- 1k. reconciliation_items: created by the importer within the import transaction; closed only by approval.
CREATE OR REPLACE FUNCTION "admin_authz"."guard_reconciliation_items"() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  claim JSONB;
  appr TEXT;
  act TEXT;
  cols TEXT[] := ARRAY['statementLineId', 'status', 'candidateTransactionId', 'matchedTransactionId', 'mismatchReasonCode', 'resolutionCode',
                       'resolutionApprovalId', 'resolvedAt', 'version'];
BEGIN
  IF TG_OP = 'INSERT' THEN
    claim := "admin_authz"."accept_evidence"(TG_TABLE_NAME, 'I', NEW."id"::text, to_jsonb(NEW), cols, ARRAY['resolvedAt'], ARRAY[]::TEXT[], NEW."authzEvidence");
    IF NOT "admin_authz"."a4a5_live_staff"(claim -> 'x' ->> 'session', claim -> 'x' ->> 'actor') OR NOT EXISTS (
         SELECT 1 FROM public."bank_statement_lines" l JOIN public."bank_statements" s ON s."id" = l."statementId"
          WHERE l."id" = NEW."statementLineId" AND s."importedByStaffId"::text = lower(claim -> 'x' ->> 'actor')
            AND s."importTxid" = pg_current_xact_id()::text::bigint) THEN
      PERFORM "admin_authz"."a4a5_refuse"('reconciliation items are created only by the import of their statement, in the importing transaction');
    END IF;
    RETURN NEW;
  END IF;
  IF NEW."authzEvidence" IS NOT DISTINCT FROM OLD."authzEvidence" THEN
    RAISE EXCEPTION 'AUTHZ_EVIDENCE_REQUIRED: changing reconciliation item % needs fresh verifier evidence', OLD."id" USING ERRCODE = '42501';
  END IF;
  claim := "admin_authz"."accept_evidence"(TG_TABLE_NAME, 'U', NEW."id"::text, to_jsonb(NEW), cols, ARRAY['resolvedAt'], ARRAY[]::TEXT[], NEW."authzEvidence");
  appr := claim -> 'x' ->> 'approval';
  SELECT l."action" INTO act FROM "admin_authz"."a4a5_live_approval"(appr, ARRAY['RECONCILIATION_MATCH', 'RECONCILIATION_RESOLVE'], 'reconciliation_item', NEW."id"::text, OLD."version") l;
  IF act IS NULL OR NEW."resolutionApprovalId"::text IS DISTINCT FROM lower(appr)
     OR (act = 'RECONCILIATION_MATCH' AND NEW."status" <> 'MATCHED') OR (act = 'RECONCILIATION_RESOLVE' AND NEW."status" <> 'RESOLVED')
     OR (to_jsonb(NEW) - ARRAY['status', 'matchedTransactionId', 'resolutionCode', 'resolutionApprovalId', 'resolvedAt', 'version', 'updatedAt', 'authzEvidence'])
        IS DISTINCT FROM (to_jsonb(OLD) - ARRAY['status', 'matchedTransactionId', 'resolutionCode', 'resolutionApprovalId', 'resolvedAt', 'version', 'updatedAt', 'authzEvidence']) THEN
    PERFORM "admin_authz"."a4a5_refuse"(format('reconciliation item %s closes only by an approved match / resolution for this item and version', OLD."id"));
  END IF;
  RETURN NEW;
END;
$$;

-- 1m. Independent financial reconciliation (CC-19). Read-only; run by admin_authz.reconcile() (auditor / evidence monitor,
--     no new grant). Re-derives from the stored rows, not from the runtime's own derived values:
--       JOURNAL_UNBALANCED / JOURNAL_ENTRIES_DIGEST_MISMATCH  entries vs the sealed journal digest, balance, line numbering
--       JOURNAL_LINEAGE      the posting approval (APPROVED, action per source type, target) and the source row's link back
--       POSTING_MISSING      a posted / booked / settled business row without its journal or settlement evidence
--       POSITION_MISMATCH / POSITION_MISSING  positions vs entries (2010 / 2020) and ACTIVE reservations
--       RESERVATION_STATE / RESERVATION_MISSING  reservations vs the funded investment / approved withdrawal / closing approval
--       SETTLEMENT_LINEAGE   settlement evidence vs its approved TRANSACTION_SETTLE (checker = verifier) and the transaction
--       STATEMENT_INTEGRITY  line count, numbering, duplicate count, sealed content digest, reconciliation coverage
--       RECONCILIATION_LINEAGE  a MATCHED item whose transaction is not posted with the same reference
CREATE OR REPLACE FUNCTION "admin_authz"."a4a5_financial_findings"()
RETURNS TABLE ("tableName" TEXT, "rowId" TEXT, "finding" TEXT)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  WITH ent AS (
    SELECT e."journalId" AS jid, count(*) AS n, max(e."lineNo") AS mx,
           coalesce(sum(e."amountMinor") FILTER (WHERE e."direction" = 'DEBIT'), 0) AS d,
           coalesce(sum(e."amountMinor") FILTER (WHERE e."direction" = 'CREDIT'), 0) AS c,
           encode(sha256(convert_to(string_agg(concat_ws('|', e."lineNo", e."ledgerAccountCode", e."direction", e."amountMinor",
                  coalesce(e."investmentAccountId"::text, ''), coalesce(e."investmentId"::text, '')), E'\n' ORDER BY e."lineNo"), 'UTF8')), 'hex') AS dg
      FROM public."ledger_entries" e GROUP BY e."journalId"),
  pos AS (
    SELECT e."investmentAccountId" AS a, e."currency" AS c,
           sum(CASE WHEN e."ledgerAccountCode" = '2010' THEN CASE e."direction" WHEN 'CREDIT' THEN e."amountMinor" ELSE -e."amountMinor" END ELSE 0 END) AS cash,
           sum(CASE WHEN e."ledgerAccountCode" = '2020' THEN CASE e."direction" WHEN 'CREDIT' THEN e."amountMinor" ELSE -e."amountMinor" END ELSE 0 END) AS principal
      FROM public."ledger_entries" e WHERE e."investmentAccountId" IS NOT NULL GROUP BY 1, 2),
  res AS (SELECT r."investmentAccountId" AS a, r."currency" AS c, sum(r."amountMinor") AS reserved
            FROM public."ledger_reservations" r WHERE r."status" = 'ACTIVE' GROUP BY 1, 2),
  sl AS (
    SELECT l."statementId" AS sid, count(*) AS n, max(l."lineNo") AS mx, count(*) FILTER (WHERE l."duplicateOfLineId" IS NOT NULL) AS dup,
           count(*) FILTER (WHERE r."id" IS NULL) AS uncovered,
           encode(sha256(convert_to(string_agg(concat_ws('|', l."lineNo", to_char(l."valueDate", 'YYYY-MM-DD'), l."direction", l."amountMinor", l."currency",
                  l."referenceDigest", l."referenceKeyId", l."referenceMasked", l."lineFingerprint", coalesce(l."duplicateOfLineId"::text, ''),
                  l."initialMatchStatus"), E'\n' ORDER BY l."lineNo"), 'UTF8')), 'hex') AS dg
      FROM public."bank_statement_lines" l LEFT JOIN public."reconciliation_items" r ON r."statementLineId" = l."id" GROUP BY l."statementId")
  SELECT 'ledger_journals', j."id"::text, 'JOURNAL_UNBALANCED'
    FROM public."ledger_journals" j LEFT JOIN ent ON ent.jid = j."id"
   WHERE ent.jid IS NULL OR ent.n < 2 OR ent.d <> ent.c OR ent.mx <> ent.n
  UNION ALL
  SELECT 'ledger_journals', j."id"::text, 'JOURNAL_ENTRIES_DIGEST_MISMATCH'
    FROM public."ledger_journals" j JOIN ent ON ent.jid = j."id" WHERE ent.dg <> j."entriesDigest"
  UNION ALL
  SELECT 'ledger_journals', j."id"::text, 'JOURNAL_LINEAGE'
    FROM public."ledger_journals" j LEFT JOIN public."admin_approval_requests" q ON q."id" = j."approvalRequestId"
   WHERE q."id" IS NULL OR q."status" <> 'APPROVED' OR q."executedAt" IS NULL
      OR q."action" <> CASE j."sourceType" WHEN 'FINANCIAL_TRANSACTION' THEN 'TRANSACTION_SETTLE' WHEN 'INVESTMENT_BOOKING' THEN 'INVESTMENT_BOOK'
                        WHEN 'MATURITY_SETTLEMENT' THEN 'MATURITY_SETTLEMENT' WHEN 'REVERSAL' THEN 'TRANSACTION_REVERSE'
                        WHEN 'INVESTMENT_REDEMPTION' THEN 'INVESTMENT_REDEMPTION' WHEN 'INVESTMENT_ROLLOVER' THEN 'INVESTMENT_ROLLOVER'
                        WHEN 'INTEREST_PAYMENT' THEN 'INTEREST_PAYMENT_SETTLEMENT'
                        WHEN 'WHT_REMITTANCE' THEN 'WHT_REMITTANCE_SETTLE' WHEN 'WHT_CORRECTION' THEN 'WHT_REMITTANCE_CORRECTION' ELSE 'LEDGER_ADJUSTMENT' END
      OR q."targetId" IS DISTINCT FROM CASE j."sourceType" WHEN 'ADJUSTMENT' THEN j."currency"::text
                        WHEN 'INVESTMENT_REDEMPTION' THEN (SELECT r."investmentId"::text FROM public."investment_redemptions" r WHERE r."id" = j."sourceId")
                        WHEN 'INVESTMENT_ROLLOVER' THEN (SELECT r."sourceInvestmentId"::text FROM public."investment_rollovers" r WHERE r."id" = j."sourceId")
                        ELSE j."sourceId"::text END
      OR (j."sourceType" = 'INVESTMENT_REDEMPTION' AND NOT EXISTS (
            SELECT 1 FROM public."investment_redemptions" r JOIN public."investments" i ON i."id" = r."investmentId"
             WHERE r."id" = j."sourceId" AND r."approvalRequestId" = j."approvalRequestId" AND i."version" > r."investmentVersion"))
      OR (j."sourceType" = 'INVESTMENT_ROLLOVER' AND NOT EXISTS (
            SELECT 1 FROM public."investment_rollovers" r JOIN public."investments" i ON i."id" = r."sourceInvestmentId"
             WHERE r."id" = j."sourceId" AND r."approvalRequestId" = j."approvalRequestId" AND i."status" = 'ROLLED_OVER' AND i."closedApprovalId" = j."approvalRequestId"))
      OR (j."sourceType" = 'INTEREST_PAYMENT' AND NOT EXISTS (
            SELECT 1 FROM public."investment_interest_periods" p WHERE p."id" = j."sourceId" AND p."settlementJournalId" = j."id"
               AND p."settlementApprovalId" = j."approvalRequestId" AND p."status" = 'SETTLED'))
      OR (j."sourceType" = 'FINANCIAL_TRANSACTION' AND NOT EXISTS (
            SELECT 1 FROM public."financial_transactions" t WHERE t."id" = j."sourceId" AND t."journalId" = j."id"
               AND t."settlementApprovalId" = j."approvalRequestId" AND t."status" IN ('POSTED', 'REVERSED')))
      OR (j."sourceType" = 'REVERSAL' AND NOT EXISTS (
            SELECT 1 FROM public."financial_transactions" t WHERE t."id" = j."sourceId" AND t."reversalJournalId" = j."id"
               AND t."reversalApprovalId" = j."approvalRequestId" AND t."status" = 'REVERSED' AND t."journalId" = j."reversalOfJournalId"))
      OR (j."sourceType" = 'INVESTMENT_BOOKING' AND NOT EXISTS (
            SELECT 1 FROM public."investments" i WHERE i."id" = j."sourceId" AND i."bookingApprovalId" = j."approvalRequestId" AND i."status" IN ('BOOKED', 'MATURED', 'REDEEMED', 'ROLLED_OVER')))
      OR (j."sourceType" = 'MATURITY_SETTLEMENT' AND NOT EXISTS (
            SELECT 1 FROM public."investment_maturities" m WHERE m."id" = j."sourceId" AND m."settlementJournalId" = j."id"
               AND m."settlementApprovalId" = j."approvalRequestId" AND m."status" = 'SETTLED'))
      -- Operational closeout (migration 30): the remittance / correction journal is the one its batch records, posted by that approval.
      OR (j."sourceType" = 'WHT_REMITTANCE' AND NOT EXISTS (
            SELECT 1 FROM public."wht_remittance_batches" b WHERE b."id" = j."sourceId" AND b."journalId" = j."id"
               AND b."settleApprovalId" = j."approvalRequestId" AND b."status" IN ('POSTED', 'CORRECTED')))
      OR (j."sourceType" = 'WHT_CORRECTION' AND NOT EXISTS (
            SELECT 1 FROM public."wht_remittance_batches" b WHERE b."id" = j."sourceId" AND b."correctionJournalId" = j."id"
               AND b."correctionApprovalId" = j."approvalRequestId" AND b."status" = 'CORRECTED'))
      OR (j."sourceType" = 'ADJUSTMENT' AND (j."sourceId" <> j."approvalRequestId" OR j."entriesDigest" IS DISTINCT FROM (
            SELECT encode(sha256(convert_to(coalesce(string_agg(concat_ws('|', l.n, l.v ->> 'ledgerAccountCode', l.v ->> 'direction', l.v ->> 'amountMinor', '', ''),
                          E'\n' ORDER BY l.n), ''), 'UTF8')), 'hex')
              FROM jsonb_array_elements(CASE WHEN jsonb_typeof(q."payload" -> 'journalLines') = 'array' THEN q."payload" -> 'journalLines' ELSE '[]'::jsonb END)
                     WITH ORDINALITY AS l(v, n))))
  UNION ALL
  SELECT 'financial_transactions', t."id"::text, 'POSTING_MISSING'
    FROM public."financial_transactions" t
   WHERE (t."status" IN ('POSTED', 'REVERSED') AND (
            NOT EXISTS (SELECT 1 FROM public."ledger_journals" j WHERE j."id" = t."journalId" AND j."sourceType" = 'FINANCIAL_TRANSACTION' AND j."sourceId" = t."id")
         OR NOT EXISTS (SELECT 1 FROM public."financial_settlements" s WHERE s."transactionId" = t."id" AND s."outcome" = 'SETTLED'
                           AND s."approvalRequestId" = t."settlementApprovalId")))
      OR (t."status" = 'REVERSED' AND NOT EXISTS (SELECT 1 FROM public."ledger_journals" j WHERE j."id" = t."reversalJournalId" AND j."sourceType" = 'REVERSAL'))
      OR (t."status" = 'FAILED' AND NOT EXISTS (SELECT 1 FROM public."financial_settlements" s WHERE s."transactionId" = t."id" AND s."outcome" = 'FAILED'))
  UNION ALL
  SELECT 'investments', i."id"::text, 'POSTING_MISSING'
    FROM public."investments" i
   WHERE i."status" IN ('BOOKED', 'MATURED', 'REDEEMED', 'ROLLED_OVER') AND (
         (i."rolledOverFromInvestmentId" IS NULL AND NOT EXISTS (SELECT 1 FROM public."ledger_journals" j WHERE j."sourceType" = 'INVESTMENT_BOOKING' AND j."sourceId" = i."id" AND j."approvalRequestId" = i."bookingApprovalId"))
      OR (i."rolledOverFromInvestmentId" IS NOT NULL AND NOT EXISTS (
            SELECT 1 FROM public."investment_rollovers" r JOIN public."ledger_journals" j ON j."sourceType" = 'INVESTMENT_ROLLOVER' AND j."sourceId" = r."id"
             WHERE r."newInvestmentId" = i."id" AND r."sourceInvestmentId" = i."rolledOverFromInvestmentId" AND r."approvalRequestId" = i."bookingApprovalId"))
      OR NOT EXISTS (SELECT 1 FROM public."investment_maturities" m WHERE m."investmentId" = i."id")
      OR (i."redeemedPrincipalMinor" <> coalesce((SELECT sum(r."principalMinor") FROM public."investment_redemptions" r WHERE r."investmentId" = i."id"), 0))
      OR (i."status" = 'REDEEMED' AND NOT EXISTS (SELECT 1 FROM public."investment_redemptions" r WHERE r."investmentId" = i."id" AND r."type" = 'FULL'
                                                    AND r."approvalRequestId" = i."closedApprovalId"))
      OR (i."status" = 'ROLLED_OVER' AND NOT EXISTS (SELECT 1 FROM public."investment_rollovers" r WHERE r."sourceInvestmentId" = i."id"
                                                       AND r."approvalRequestId" = i."closedApprovalId"))
      OR (i."status" = 'MATURED' AND NOT EXISTS (SELECT 1 FROM public."investment_maturities" m WHERE m."investmentId" = i."id" AND m."status" = 'SETTLED'
                                                   AND m."settlementApprovalId" = i."maturityApprovalId")))
  UNION ALL
  SELECT 'investment_maturities', m."id"::text, 'POSTING_MISSING'
    FROM public."investment_maturities" m
   WHERE m."status" <> 'SCHEDULED' AND NOT EXISTS (SELECT 1 FROM public."ledger_journals" j WHERE j."id" = m."settlementJournalId"
                   AND j."sourceType" = CASE m."status" WHEN 'SETTLED' THEN 'MATURITY_SETTLEMENT' WHEN 'REDEEMED' THEN 'INVESTMENT_REDEMPTION' ELSE 'INVESTMENT_ROLLOVER' END
                   AND j."approvalRequestId" = m."settlementApprovalId")
  UNION ALL
  SELECT 'investment_redemptions', r."id"::text, 'POSTING_MISSING'
    FROM public."investment_redemptions" r
   WHERE NOT EXISTS (SELECT 1 FROM public."ledger_journals" j WHERE j."sourceType" = 'INVESTMENT_REDEMPTION' AND j."sourceId" = r."id" AND j."approvalRequestId" = r."approvalRequestId")
  UNION ALL
  SELECT 'investment_rollovers', r."id"::text, 'POSTING_MISSING'
    FROM public."investment_rollovers" r
   WHERE NOT EXISTS (SELECT 1 FROM public."ledger_journals" j WHERE j."sourceType" = 'INVESTMENT_ROLLOVER' AND j."sourceId" = r."id" AND j."approvalRequestId" = r."approvalRequestId")
  UNION ALL
  -- 0.5.0: a settled interest period has its INTEREST_PAYMENT journal; a closed maturity records exactly the periodic credits.
  SELECT 'investment_interest_periods', p."id"::text, 'POSTING_MISSING'
    FROM public."investment_interest_periods" p
   WHERE p."status" = 'SETTLED' AND NOT EXISTS (SELECT 1 FROM public."ledger_journals" j WHERE j."id" = p."settlementJournalId"
                   AND j."sourceType" = 'INTEREST_PAYMENT' AND j."sourceId" = p."id" AND j."approvalRequestId" = p."settlementApprovalId")
  UNION ALL
  SELECT 'investment_maturities', m."id"::text, 'PERIODIC_INTEREST_MISMATCH'
    FROM public."investment_maturities" m
   WHERE m."status" IN ('SETTLED', 'ROLLED_OVER')
     AND NOT EXISTS (SELECT 1 FROM (SELECT coalesce(sum(p."grossInterestMinor"), 0) g, coalesce(sum(p."taxWithheldMinor"), 0) t
                                      FROM public."investment_interest_periods" p WHERE p."investmentId" = m."investmentId" AND p."status" = 'SETTLED') x
                      WHERE x.g = m."periodicInterestPaidMinor" AND x.t = m."periodicTaxPaidMinor")
  UNION ALL
  SELECT 'ledger_positions', p."investmentAccountId"::text || '/' || p."currency", 'POSITION_MISMATCH'
    FROM public."ledger_positions" p LEFT JOIN pos ON pos.a = p."investmentAccountId" AND pos.c = p."currency"
    LEFT JOIN res ON res.a = p."investmentAccountId" AND res.c = p."currency"
   WHERE p."cashMinor" <> coalesce(pos.cash, 0) OR p."principalMinor" <> coalesce(pos.principal, 0) OR p."reservedMinor" <> coalesce(res.reserved, 0)
  UNION ALL
  SELECT 'ledger_positions', x.a::text || '/' || x.c, 'POSITION_MISSING'
    FROM (SELECT a, c FROM pos UNION SELECT a, c FROM res) x
   WHERE NOT EXISTS (SELECT 1 FROM public."ledger_positions" p WHERE p."investmentAccountId" = x.a AND p."currency" = x.c)
  UNION ALL
  SELECT 'ledger_reservations', r."id"::text, 'RESERVATION_STATE'
    FROM public."ledger_reservations" r
   WHERE (r."status" = 'ACTIVE' AND NOT (
            (r."sourceType" = 'INVESTMENT' AND EXISTS (SELECT 1 FROM public."investments" i WHERE i."id" = r."sourceId" AND i."status" = 'FUNDED'
                AND i."fundingApprovalId" = r."approvalRequestId" AND i."requestedAmountMinor" = r."amountMinor"))
         OR (r."sourceType" = 'WITHDRAWAL' AND EXISTS (SELECT 1 FROM public."financial_transactions" t WHERE t."id" = r."sourceId" AND t."status" = 'AWAITING_SETTLEMENT'
                AND t."approvalRequestId" = r."approvalRequestId" AND t."amountMinor" = r."amountMinor"))))
      OR (r."status" <> 'ACTIVE' AND NOT EXISTS (
            SELECT 1 FROM public."admin_approval_requests" q WHERE q."id" = r."closeApprovalId" AND q."status" = 'APPROVED' AND q."targetId" = r."sourceId"::text
               AND q."action" = CASE WHEN r."sourceType" = 'INVESTMENT' AND r."status" = 'CONSUMED' THEN 'INVESTMENT_BOOK'
                                     WHEN r."sourceType" = 'INVESTMENT' THEN 'INVESTMENT_FUNDING_RELEASE' ELSE 'TRANSACTION_SETTLE' END))
      OR NOT EXISTS (SELECT 1 FROM public."admin_approval_requests" q WHERE q."id" = r."approvalRequestId" AND q."status" = 'APPROVED' AND q."targetId" = r."sourceId"::text
                       AND q."action" = CASE r."sourceType" WHEN 'INVESTMENT' THEN 'INVESTMENT_FUNDING_VERIFY' ELSE 'TRANSACTION_APPROVE' END)
  UNION ALL
  SELECT 'investments', i."id"::text, 'RESERVATION_MISSING'
    FROM public."investments" i
   WHERE i."status" = 'FUNDED' AND NOT EXISTS (SELECT 1 FROM public."ledger_reservations" r WHERE r."sourceType" = 'INVESTMENT' AND r."sourceId" = i."id" AND r."status" = 'ACTIVE')
  UNION ALL
  SELECT 'financial_transactions', t."id"::text, 'RESERVATION_MISSING'
    FROM public."financial_transactions" t
   WHERE t."type" = 'WITHDRAWAL' AND t."status" = 'AWAITING_SETTLEMENT'
     AND NOT EXISTS (SELECT 1 FROM public."ledger_reservations" r WHERE r."sourceType" = 'WITHDRAWAL' AND r."sourceId" = t."id" AND r."status" = 'ACTIVE')
  UNION ALL
  SELECT 'financial_settlements', s."id"::text, 'SETTLEMENT_LINEAGE'
    FROM public."financial_settlements" s
   WHERE NOT EXISTS (SELECT 1 FROM public."admin_approval_requests" q WHERE q."id" = s."approvalRequestId" AND q."status" = 'APPROVED' AND q."action" = 'TRANSACTION_SETTLE'
                       AND q."targetId" = s."transactionId"::text AND q."checkerStaffId" = s."verifiedByStaffId")
      OR NOT EXISTS (SELECT 1 FROM public."financial_transactions" t WHERE t."id" = s."transactionId" AND t."settlementApprovalId" = s."approvalRequestId"
                       AND t."status" IN (CASE s."outcome" WHEN 'SETTLED' THEN 'POSTED' ELSE 'FAILED' END, CASE s."outcome" WHEN 'SETTLED' THEN 'REVERSED' ELSE 'FAILED' END))
  UNION ALL
  SELECT 'bank_statements', b."id"::text, 'STATEMENT_INTEGRITY'
    FROM public."bank_statements" b LEFT JOIN sl ON sl.sid = b."id"
   WHERE sl.sid IS NULL OR sl.n <> b."lineCount" OR sl.mx <> sl.n OR sl.dup <> b."duplicateLineCount" OR sl.uncovered > 0 OR sl.dg <> b."linesDigest"
  UNION ALL
  SELECT 'reconciliation_items', r."id"::text, 'RECONCILIATION_LINEAGE'
    FROM public."reconciliation_items" r
   WHERE r."status" = 'MATCHED' AND NOT EXISTS (
         SELECT 1 FROM public."bank_statement_lines" l JOIN public."financial_settlements" s ON s."transactionId" = r."matchedTransactionId" AND s."outcome" = 'SETTLED'
           JOIN public."financial_transactions" t ON t."id" = s."transactionId"
          WHERE l."id" = r."statementLineId" AND l."referenceDigest" = s."referenceDigest" AND l."referenceKeyId" = s."referenceKeyId"
            AND l."amountMinor" = t."amountMinor" AND t."status" IN ('POSTED', 'REVERSED'))
$$;

-- 1l. Reconciliation report: A2 + A3 + A4/A5 protected tables (rows without evidence, or evidence missing from the ledger).
CREATE OR REPLACE FUNCTION "admin_authz"."reconcile"()
RETURNS TABLE ("tableName" TEXT, "rowId" TEXT, "finding" TEXT)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  t TEXT;
  unsealed_ok TEXT;
  idcol TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['staff_sessions', 'staff_step_up_grants', 'admin_approval_requests', 'staff_role_assignments',
                           'staff_role_approvals', 'staff_accounts', 'staff_mfa_factors', 'staff_password_resets',
                           'staff_auth_challenges', 'investment_account_backfill_runs', 'investment_accounts',
                           'investment_account_quarantine', 'investor_deactivations', 'bank_account_records', 'portfolios',
                           'products', 'product_term_versions', 'investments', 'investment_maturities', 'financial_transactions',
                           'financial_settlements', 'ledger_journals', 'ledger_reservations', 'ledger_currencies', 'bank_statements',
                           'reconciliation_items', 'investment_redemptions', 'investment_rollovers', 'investment_interest_periods',
                           'money_flow_verifications']
           || CASE WHEN to_regclass('public.wht_remittance_batches') IS NOT NULL THEN ARRAY['wht_remittance_batches'] ELSE ARRAY[]::TEXT[] END LOOP
    unsealed_ok := CASE t
      WHEN 'staff_mfa_factors' THEN 'r."confirmedAt" IS NULL'
      WHEN 'staff_auth_challenges' THEN 'r."purpose" = ''STEP_UP'''
      WHEN 'portfolios' THEN 'r."investmentAccountId" IS NULL'
      WHEN 'ledger_currencies' THEN 'r."adjustmentVersion" = 0'
      ELSE 'false' END;
    idcol := CASE t WHEN 'ledger_currencies' THEN 'code' ELSE 'id' END;
    RETURN QUERY EXECUTE format($q$
      SELECT %1$L::text, lower(r.%3$I::text),
             CASE WHEN r."authzEvidence" IS NULL THEN 'MISSING_EVIDENCE' ELSE 'EVIDENCE_NOT_IN_LEDGER' END
        FROM public.%1$I r
       WHERE (r."authzEvidence" IS NULL AND NOT (%2$s)
              AND NOT EXISTS (SELECT 1 FROM "admin_authz"."legacy_rows" l WHERE l."tableName" = %1$L AND l."rowId" = lower(r.%3$I::text)))
          OR (r."authzEvidence" IS NOT NULL AND NOT EXISTS (
                SELECT 1 FROM "admin_authz"."evidence_ledger" e
                 WHERE e."tableName" = %1$L AND e."rowId" = lower(r.%3$I::text) AND e."mac" = split_part(r."authzEvidence", '.', 4)))
    $q$, t, unsealed_ok, idcol);
  END LOOP;
  -- CC-19: independent financial reconciliation (journal integrity, lineage, positions, reservations, statements).
  RETURN QUERY SELECT f."tableName", f."rowId", f."finding" FROM "admin_authz"."a4a5_financial_findings"() f;
  -- m30: WHT payable liability, remittance schedules, bank reference reuse, release decision integrity.
  RETURN QUERY SELECT w."tableName", w."rowId", w."finding" FROM "admin_authz"."a4a5_wht_findings"() w;
END;
$$;

DO $$
DECLARE
  fn text;
BEGIN
  EXECUTE format('GRANT USAGE ON SCHEMA "admin_authz" TO %I', session_user);
  FOREACH fn IN ARRAY ARRAY['guard_products', 'guard_product_term_versions', 'guard_investments', 'guard_investment_maturities',
                            'guard_financial_transactions', 'guard_financial_settlements', 'guard_ledger_journals', 'guard_ledger_reservations',
                            'guard_ledger_currencies', 'guard_bank_statements', 'guard_reconciliation_items',
                            'guard_investment_redemptions', 'guard_investment_rollovers', 'guard_investment_interest_periods',
                            'guard_money_flow_verifications', 'guard_wht_remittance_batches'] LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION "admin_authz".%I() FROM PUBLIC', fn);
    EXECUTE format('GRANT EXECUTE ON FUNCTION "admin_authz".%I() TO %I', fn, session_user);
  END LOOP;
  EXECUTE 'REVOKE ALL ON FUNCTION "admin_authz"."a4a5_live_approval"(TEXT, TEXT[], TEXT, TEXT, INT) FROM PUBLIC';
  EXECUTE 'REVOKE ALL ON FUNCTION "admin_authz"."a4a5_live_staff"(TEXT, TEXT) FROM PUBLIC';
  EXECUTE 'REVOKE ALL ON FUNCTION "admin_authz"."a4a5_refuse"(TEXT) FROM PUBLIC';
  EXECUTE 'REVOKE ALL ON FUNCTION "admin_authz"."a4a5_financial_findings"() FROM PUBLIC';
  EXECUTE 'REVOKE ALL ON FUNCTION "admin_authz"."a4a5_wht_findings"() FROM PUBLIC';
END
$$;
RESET ROLE;

-- 2. [owner] The custody role reads the guarded A4/A5 tables (guards + reconciliation), bank_statement_lines (the
--    reconciliation-item guard's import-transaction binding) and ledger_entries / ledger_positions (independent financial
--    reconciliation, CC-19). Read-only; nothing else.
DO $$
DECLARE
  z text := current_setting('starfetch.authz_role');
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['products', 'product_term_versions', 'investments', 'investment_maturities', 'financial_transactions',
                           'financial_settlements', 'ledger_journals', 'ledger_reservations', 'ledger_currencies',
                           'bank_statements', 'bank_statement_lines', 'reconciliation_items', 'ledger_entries', 'ledger_positions',
                           'investment_redemptions', 'investment_rollovers', 'investment_interest_periods', 'money_flow_verifications'] LOOP
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM %I', t, z);
    EXECUTE format('GRANT SELECT ON TABLE public.%I TO %I', t, z);
  END LOOP;
  -- m30 (when present): the guarded batches, their allocations and the release decisions (reconciliation, read-only).
  IF to_regclass('public.wht_remittance_batches') IS NOT NULL THEN
    FOREACH t IN ARRAY ARRAY['wht_remittance_batches', 'wht_remittance_allocations', 'a4a5_release_decisions'] LOOP
      EXECUTE format('REVOKE ALL ON TABLE public.%I FROM %I', t, z);
      EXECUTE format('GRANT SELECT ON TABLE public.%I TO %I', t, z);
    END LOOP;
  END IF;
END
$$;

-- 3. [owner] Replace the fail-closed placeholders with the custody guards (same events; fired last: "zz_" sorts after
--    the integrity triggers, so the guard sees the final row, e.g. the computed contentHash / postingTxid / importTxid).
DROP TRIGGER IF EXISTS "zz_authz_evidence_guard" ON "products";
CREATE TRIGGER "zz_authz_evidence_guard" BEFORE INSERT OR UPDATE ON "products" FOR EACH ROW EXECUTE FUNCTION "admin_authz"."guard_products"();
DROP TRIGGER IF EXISTS "zz_authz_evidence_guard" ON "product_term_versions";
CREATE TRIGGER "zz_authz_evidence_guard" BEFORE INSERT OR UPDATE ON "product_term_versions" FOR EACH ROW EXECUTE FUNCTION "admin_authz"."guard_product_term_versions"();
DROP TRIGGER IF EXISTS "zz_authz_evidence_guard" ON "investments";
CREATE TRIGGER "zz_authz_evidence_guard" BEFORE INSERT OR UPDATE ON "investments" FOR EACH ROW EXECUTE FUNCTION "admin_authz"."guard_investments"();
DROP TRIGGER IF EXISTS "zz_authz_evidence_guard" ON "investment_maturities";
CREATE TRIGGER "zz_authz_evidence_guard" BEFORE INSERT OR UPDATE ON "investment_maturities" FOR EACH ROW EXECUTE FUNCTION "admin_authz"."guard_investment_maturities"();
DROP TRIGGER IF EXISTS "zz_authz_evidence_guard" ON "financial_transactions";
CREATE TRIGGER "zz_authz_evidence_guard" BEFORE INSERT OR UPDATE ON "financial_transactions" FOR EACH ROW EXECUTE FUNCTION "admin_authz"."guard_financial_transactions"();
DROP TRIGGER IF EXISTS "zz_authz_evidence_guard" ON "financial_settlements";
CREATE TRIGGER "zz_authz_evidence_guard" BEFORE INSERT ON "financial_settlements" FOR EACH ROW EXECUTE FUNCTION "admin_authz"."guard_financial_settlements"();
DROP TRIGGER IF EXISTS "zz_authz_evidence_guard" ON "ledger_journals";
CREATE TRIGGER "zz_authz_evidence_guard" BEFORE INSERT ON "ledger_journals" FOR EACH ROW EXECUTE FUNCTION "admin_authz"."guard_ledger_journals"();
DROP TRIGGER IF EXISTS "zz_authz_evidence_guard" ON "ledger_reservations";
CREATE TRIGGER "zz_authz_evidence_guard" BEFORE INSERT OR UPDATE ON "ledger_reservations" FOR EACH ROW EXECUTE FUNCTION "admin_authz"."guard_ledger_reservations"();
DROP TRIGGER IF EXISTS "zz_authz_evidence_guard" ON "ledger_currencies";
CREATE TRIGGER "zz_authz_evidence_guard" BEFORE UPDATE ON "ledger_currencies" FOR EACH ROW EXECUTE FUNCTION "admin_authz"."guard_ledger_currencies"();
DROP TRIGGER IF EXISTS "zz_authz_evidence_guard" ON "bank_statements";
CREATE TRIGGER "zz_authz_evidence_guard" BEFORE INSERT ON "bank_statements" FOR EACH ROW EXECUTE FUNCTION "admin_authz"."guard_bank_statements"();
DROP TRIGGER IF EXISTS "zz_authz_evidence_guard" ON "reconciliation_items";
CREATE TRIGGER "zz_authz_evidence_guard" BEFORE INSERT OR UPDATE ON "reconciliation_items" FOR EACH ROW EXECUTE FUNCTION "admin_authz"."guard_reconciliation_items"();
DROP TRIGGER IF EXISTS "zz_authz_evidence_guard" ON "investment_redemptions";
CREATE TRIGGER "zz_authz_evidence_guard" BEFORE INSERT ON "investment_redemptions" FOR EACH ROW EXECUTE FUNCTION "admin_authz"."guard_investment_redemptions"();
DROP TRIGGER IF EXISTS "zz_authz_evidence_guard" ON "investment_rollovers";
CREATE TRIGGER "zz_authz_evidence_guard" BEFORE INSERT ON "investment_rollovers" FOR EACH ROW EXECUTE FUNCTION "admin_authz"."guard_investment_rollovers"();
DROP TRIGGER IF EXISTS "zz_authz_evidence_guard" ON "investment_interest_periods";
CREATE TRIGGER "zz_authz_evidence_guard" BEFORE INSERT OR UPDATE ON "investment_interest_periods" FOR EACH ROW EXECUTE FUNCTION "admin_authz"."guard_investment_interest_periods"();
DROP TRIGGER IF EXISTS "zz_authz_evidence_guard" ON "money_flow_verifications";
CREATE TRIGGER "zz_authz_evidence_guard" BEFORE INSERT ON "money_flow_verifications" FOR EACH ROW EXECUTE FUNCTION "admin_authz"."guard_money_flow_verifications"();
DO $$
BEGIN
  IF to_regclass('public.wht_remittance_batches') IS NOT NULL THEN
    DROP TRIGGER IF EXISTS "zz_authz_evidence_guard" ON "wht_remittance_batches";
    CREATE TRIGGER "zz_authz_evidence_guard" BEFORE INSERT OR UPDATE ON "wht_remittance_batches" FOR EACH ROW EXECUTE FUNCTION "admin_authz"."guard_wht_remittance_batches"();
  END IF;
END
$$;

-- 4. [custody] Withdraw the owner's temporary rights in admin_authz.
:sf_set_custody;
DO $$
DECLARE
  fn text;
BEGIN
  FOREACH fn IN ARRAY ARRAY['guard_products', 'guard_product_term_versions', 'guard_investments', 'guard_investment_maturities',
                            'guard_financial_transactions', 'guard_financial_settlements', 'guard_ledger_journals', 'guard_ledger_reservations',
                            'guard_ledger_currencies', 'guard_bank_statements', 'guard_reconciliation_items',
                            'guard_investment_redemptions', 'guard_investment_rollovers', 'guard_investment_interest_periods',
                            'guard_money_flow_verifications', 'guard_wht_remittance_batches'] LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION "admin_authz".%I() FROM %I', fn, session_user);
  END LOOP;
  EXECUTE format('REVOKE ALL ON SCHEMA "admin_authz" FROM %I', session_user);
END
$$;
RESET ROLE;

COMMIT;

SELECT c.relname AS "table", p.proname AS guard, p.pronamespace::regnamespace AS schema
  FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_proc p ON p.oid = t.tgfoid
 WHERE t.tgname = 'zz_authz_evidence_guard' AND c.relname IN ('products', 'product_term_versions', 'investments', 'investment_maturities',
       'financial_transactions', 'financial_settlements', 'ledger_journals', 'ledger_reservations', 'ledger_currencies', 'bank_statements', 'reconciliation_items',
       'investment_redemptions', 'investment_rollovers', 'investment_interest_periods', 'money_flow_verifications', 'wht_remittance_batches')
 ORDER BY 1;
