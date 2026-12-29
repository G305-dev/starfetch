-- =============================================================================
-- Starfetch — least-privilege grants for EVERY table in schema public
-- (Phase A2, decision A2-15; supersedes ADMIN_A1_DB_PRIVILEGES.sql, which covered admin tables only).
--
-- Run as the MIGRATION/OWNER role (Neon: neondb_owner) after every `prisma migrate deploy`:
--
--   psql "$OWNER_DATABASE_URL" -X -v ON_ERROR_STOP=1 \
--     -v app_role=starfetch_app -v cli_role=starfetch_admin_cli -v auditor_role=starfetch_admin_auditor \
--     -f docs/admin/sql/ADMIN_A2_DB_PRIVILEGES.sql
--
-- Then run ADMIN_A2_DB_PRIVILEGES_VERIFY.sql as the owner (exact positive matrix, effective privileges incl. inherited)
-- and ADMIN_A2_DB_PRIVILEGES_NEGATIVE.sql connected AS each runtime role (every forbidden write must fail 42501).
-- Runbook: docs/admin/ADMIN_A2_DB_PRIVILEGES_RUNBOOK.md.
--
-- Idempotent and transactional: everything is revoked from PUBLIC and the three roles, then exactly the matrix below
-- is granted. Nothing is ever granted WITH GRANT OPTION, no ALL, no TRUNCATE, no REFERENCES/TRIGGER, no CREATE on the
-- schema, no ownership, and nothing at all on _prisma_migrations.
--
-- The roles and their passwords are created by the platform team (WITH SQL — see below); no password ever appears in
-- this repository.
--
-- REFUSES TO RUN (no change is made) when:
--   * a role variable is missing/empty/duplicated, or a role does not exist;
--   * it is executed AS one of the three roles, or by a user that does not own the public tables;
--   * a runtime role is SUPERUSER, BYPASSRLS, CREATEROLE, CREATEDB or REPLICATION;
--   * a runtime role is a MEMBER OF ANY ROLE (directly or indirectly). This catches Neon's neon_superuser
--     (pg_read_all_data + pg_write_all_data + BYPASSRLS), pg_read_all_data, pg_write_all_data, pg_database_owner and
--     the owner role itself — any of which would silently override the per-table matrix.
--     NEON: roles created in the Console / API / `neon roles create` (without --access) are members of
--     neon_superuser. Create the three roles with SQL instead:
--        CREATE ROLE starfetch_app LOGIN PASSWORD '<secret store>' NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT;
--     (an existing Console-created role cannot be used: drop/recreate it with SQL, then rotate DATABASE_URL);
--   * a runtime role owns any object (table, function, type, schema) or the database;
--   * a table exists in public that this matrix does not classify (new migration → review the matrix first);
--   * admin_approval_requests / staff_provisioning_tickets have columns this matrix does not classify.
--
-- Grant matrix (S SELECT, I INSERT, U UPDATE, D DELETE; c = column-limited, see section 3):
--   Runtime app (starfetch_app): investor + staff/admin runtime. DELETE only where the code deletes:
--     draft ruleset definitions (4 tables, replaced while a version is DRAFT) and expired nonces (2 tables).
--   Admin CLI (starfetch_admin_cli): staff/admin tables only, NO investor table.
--   Auditor (starfetch_admin_auditor): read-only audit trail + approval requests (minus session/idempotency
--     columns) + provisioning tickets.
--   EXECUTE admin_audit_chain_first_break() (read-only, SECURITY INVOKER): app (security monitor), CLI, auditor.
--
-- Separation enforced by column-level grants on admin_approval_requests (with the table CHECK constraints):
--   * the app role cannot write makerAuthorityKeyId/makerSignatureHash/authorityKeyId/authoritySignatureHash, so it
--     can neither create an authority-made request nor record a recovery-authority approval (the CHECK
--     admin_approval_requests_decision requires those columns for checkerKind = RECOVERY_AUTHORITY);
--   * the CLI role cannot write makerStaffId/makerSessionId/checkerStaffId/checkerSessionId, so it can neither create
--     a staff-made request nor record a staff approval;
--   * on staff_provisioning_tickets the app may only open and cancel tickets; only the CLI may mark one ISSUED and
--     link an invitation. Only the CLI can create staff invitations (the app has no INSERT on staff_invitations).
-- Every structural rule (no self-approval, maker ≠ target, forward-only status, immutability, assignments need a
-- matching executed approval, cool-off, single-use signatures) is additionally enforced by triggers/CHECKs.
-- =============================================================================

\set ON_ERROR_STOP on

\if :{?app_role}
\else
  DO $$ BEGIN RAISE EXCEPTION 'DB_PRIVILEGES_REFUSED: -v app_role=<role> is required'; END $$;
\endif
\if :{?cli_role}
\else
  DO $$ BEGIN RAISE EXCEPTION 'DB_PRIVILEGES_REFUSED: -v cli_role=<role> is required'; END $$;
\endif
\if :{?auditor_role}
\else
  DO $$ BEGIN RAISE EXCEPTION 'DB_PRIVILEGES_REFUSED: -v auditor_role=<role> is required'; END $$;
\endif

SELECT set_config('starfetch.app_role', :'app_role', false),
       set_config('starfetch.cli_role', :'cli_role', false),
       -- (\gset into a throwaway psql variable instead of \g /dev/null: works with psql on Windows, Linux and macOS)
       set_config('starfetch.auditor_role', :'auditor_role', false) \gset sf_discard_

BEGIN;

-- The matrix (one row per table in public). NULL = nothing.
CREATE TEMP TABLE sf_priv_matrix (tbl text PRIMARY KEY, app text, cli text, aud text) ON COMMIT DROP;
INSERT INTO sf_priv_matrix (tbl, app, cli, aud) VALUES
  -- investor / onboarding (runtime app only)
  ('accepted_evidence_source_definitions',        'SELECT, INSERT, DELETE', NULL, NULL),
  ('account_type_recovery_audits',                NULL,                     NULL, NULL),
  ('application_ruleset_binding_events',          'SELECT, INSERT',         NULL, NULL),
  ('application_staff_review_events',             'SELECT, INSERT',         NULL, NULL),
  ('application_verification_requirements',       'SELECT, INSERT',         NULL, NULL),
  ('application_verification_snapshots',          'SELECT, INSERT',         NULL, NULL),
  ('application_verification_subject_snapshots',  'SELECT, INSERT',         NULL, NULL),
  ('auth_sessions',                               'SELECT, INSERT, UPDATE', NULL, NULL),
  ('conditional_document_requirement_definitions','SELECT, INSERT, DELETE', NULL, NULL),
  ('corporate_accounts',                          'SELECT, INSERT',         NULL, NULL),
  ('corporate_applicant_profiles',                'SELECT, INSERT',         NULL, NULL),
  ('corporate_application_submissions',           'SELECT, INSERT',         NULL, NULL),
  ('corporate_details_revisions',                 'SELECT, INSERT',         NULL, NULL),
  ('corporate_draft_creations',                   'SELECT, INSERT',         NULL, NULL),
  ('corporate_draft_idempotency_keys',            'SELECT, INSERT',         NULL, NULL),
  ('corporate_kyc_document_events',               'SELECT, INSERT',         NULL, NULL),
  ('corporate_kyc_documents',                     'SELECT, INSERT, UPDATE', NULL, NULL),
  ('corporate_onboarding_details',                'SELECT, INSERT, UPDATE', NULL, NULL),
  ('corporate_profile_revisions',                 'SELECT, INSERT',         NULL, NULL),
  ('corporate_profiles',                          'SELECT, INSERT, UPDATE', NULL, NULL),
  ('email_verification_challenges',               'SELECT, INSERT, UPDATE', NULL, NULL),
  ('holdings',                                    'SELECT',                 NULL, NULL),
  ('individual_kyc_document_review_events',       'SELECT, INSERT',         NULL, NULL),
  ('individual_kyc_documents',                    'SELECT, INSERT, UPDATE', NULL, NULL),
  ('individual_kyc_profile_events',               'SELECT, INSERT',         NULL, NULL),
  ('individual_kyc_profiles',                     'SELECT, INSERT, UPDATE', NULL, NULL),
  ('individual_kyc_worker_request_nonces',        'SELECT, INSERT, DELETE', NULL, NULL),
  ('investor_profiles',                           'SELECT, INSERT, UPDATE', NULL, NULL),
  ('joint_account_invitations',                   'SELECT, INSERT, UPDATE', NULL, NULL),
  ('joint_account_members',                       'SELECT, INSERT',         NULL, NULL),
  -- joint_accounts: UPDATE only on "membershipVersion". Needed because (1) the app takes SELECT … FOR UPDATE row locks
  -- (PostgreSQL requires UPDATE on at least one column for that) and (2) the bump_joint_account_membership_version
  -- trigger on joint_account_members runs with the caller's rights. Direct changes are still refused by the
  -- joint_account_membership_version_guard_trigger (55000 unless issued from the bump trigger).
  ('joint_accounts',                              'SELECT, INSERT, UPDATE ("membershipVersion")', NULL, NULL),
  ('onboarding_application_history',              'SELECT, INSERT',         NULL, NULL),
  ('onboarding_application_ruleset_bindings',     'SELECT, INSERT',         NULL, NULL),
  ('onboarding_application_ruleset_pins',         'SELECT',                 NULL, NULL),
  ('onboarding_applications',                     'SELECT, INSERT, UPDATE', NULL, NULL),
  -- Phase A3: the runtime may only LINK a portfolio (once, evidence-guarded); holdings/transactions stay read-only.
  ('portfolios',                                  'SELECT, UPDATE ("investmentAccountId", "authzEvidence")', NULL, NULL),
  -- Phase A3 (migration 20261213090000): account of record, lifecycle markers and the masked bank foundation.
  -- Every write below is additionally refused by zz_authz_evidence_guard without verifier evidence (ADMIN_A3_AUTHZ_GUARDS.sql).
  ('investment_accounts',                         'SELECT, INSERT, UPDATE ("status", "displayName", "kycClearedAt", "activatedAt", "activationApprovalId", "suspendedAt", "suspensionApprovalId", "closedAt", "closureApprovalId", "lastChangeApprovalId", "version", "updatedAt", "authzEvidence")', NULL, NULL),
  ('investment_account_backfill_runs',            'SELECT',                 NULL, NULL),
  ('investment_account_quarantine',               'SELECT, UPDATE ("status", "resolution", "resolvedAccountId", "resolutionApprovalId", "resolvedAt", "version", "updatedAt", "authzEvidence")', NULL, NULL),
  ('investor_deactivations',                      'SELECT, INSERT',         NULL, NULL),
  ('bank_account_records',                        'SELECT, INSERT, UPDATE ("status", "verifiedAt", "verifiedByStaffId", "verificationMethod", "verificationReference", "verificationNote", "supersededAt", "supersededByApprovalId", "version", "updatedAt", "authzEvidence")', NULL, NULL),
  -- Phase A4/A5 (migration 20261214090000): products, investments, maturities, transactions and the double-entry ledger.
  -- Column-limited UPDATE only where a state machine moves; every write is additionally refused by the integrity triggers and
  -- by zz_authz_evidence_guard without verifier evidence (ADMIN_A4A5_AUTHZ_GUARDS.sql). ledger_positions: written only by
  -- the entry/reservation triggers (ledger_positions_guard refuses direct writes). No CLI or auditor access.
  ('ledger_currencies',                             'SELECT, UPDATE ("adjustmentVersion", "lastAdjustmentApprovalId", "updatedAt", "authzEvidence")', NULL, NULL),
  ('ledger_accounts',                               'SELECT', NULL, NULL),
  ('products',                                      'SELECT, INSERT, UPDATE ("name", "status", "publishedTermVersionId", "lastChangeApprovalId", "publishedAt", "deactivatedAt", "version", "updatedAt", "authzEvidence")', NULL, NULL),
  ('product_term_versions',                         'SELECT, INSERT, UPDATE ("currency", "minAmountMinor", "maxAmountMinor", "tenorDays", "annualRateBps", "calculationPolicyCode", "eligibility", "effectiveFrom", "termsReference", "status", "approvedAt", "approvedByStaffId", "approvalRequestId", "interestPaymentFrequency", "earlyRedemptionAllowed", "earlyRedemptionPenaltyBps", "partialRedemptionAllowed", "minRedemptionMinor", "minRemainingPrincipalMinor", "rolloverOptions", "withholdingTaxPolicyCode", "updatedAt", "authzEvidence")', NULL, NULL),
  ('investments',                                   'SELECT, INSERT, UPDATE ("status", "amountInvestedMinor", "startDate", "maturityDate", "bookedAt", "maturedAt", "approvalRequestId", "fundingApprovalId", "bookingApprovalId", "maturityApprovalId", "releaseApprovalId", "releasedAt", "redeemedPrincipalMinor", "closedApprovalId", "closedAt", "version", "updatedAt", "authzEvidence")', NULL, NULL),
  ('investment_maturities',                         'SELECT, INSERT, UPDATE ("status", "actualReturnMinor", "settlementJournalId", "settledAt", "settlementApprovalId", "principalMinor", "expectedReturnMinor", "taxableReturnMinor", "taxWithheldMinor", "whtPolicyCode", "whtRateBps", "periodicInterestPaidMinor", "periodicTaxPaidMinor", "version", "updatedAt", "authzEvidence")', NULL, NULL),
  ('financial_transactions',                        'SELECT, INSERT, UPDATE ("status", "approvalRequestId", "payoutBankRecordId", "payoutBankRecordVersion", "settlementApprovalId", "occurredAt", "journalId", "reversalApprovalId", "reversalJournalId", "reversedAt", "version", "updatedAt", "authzEvidence")', NULL, NULL),
  ('financial_settlements',                         'SELECT, INSERT', NULL, NULL),
  -- 0.4.0 (migration 20261215090000): append-only redemption and rollover records (consent evidence).
  ('investment_redemptions',                        'SELECT, INSERT', NULL, NULL),
  ('investment_rollovers',                          'SELECT, INSERT', NULL, NULL),
  -- 0.5.0 (migration 20261216090000): interim interest periods (settled once, column-limited) and the append-only
  -- independent money-flow verification record (three-person flows).
  ('investment_interest_periods',                   'SELECT, INSERT, UPDATE ("status", "principalMinor", "cumulativeGrossMinor", "priorGrossMinor", "grossInterestMinor", "whtPolicyCode", "whtRateBps", "cumulativeTaxMinor", "priorTaxMinor", "taxWithheldMinor", "settlementJournalId", "settlementApprovalId", "settledAt", "version", "updatedAt", "authzEvidence")', NULL, NULL),
  ('money_flow_verifications',                      'SELECT, INSERT', NULL, NULL),
  ('ledger_journals',                               'SELECT, INSERT', NULL, NULL),
  ('ledger_entries',                                'SELECT, INSERT', NULL, NULL),
  ('ledger_positions',                              'SELECT, INSERT ("investmentAccountId", "currency"), UPDATE ("cashMinor", "principalMinor", "reservedMinor", "updatedAt")', NULL, NULL),
  ('ledger_reservations',                           'SELECT, INSERT, UPDATE ("status", "closedAt", "closeApprovalId", "updatedAt", "authzEvidence")', NULL, NULL),
  ('ledger_reference_keys',                         'SELECT, INSERT', NULL, NULL),
  ('bank_statements',                               'SELECT, INSERT', NULL, NULL),
  ('bank_statement_lines',                          'SELECT, INSERT', NULL, NULL),
  ('reconciliation_items',                          'SELECT, INSERT, UPDATE ("status", "matchedTransactionId", "resolutionCode", "resolutionApprovalId", "resolvedAt", "version", "updatedAt", "authzEvidence")', NULL, NULL),
  -- Operational closeout (migration 20261219090000). Release decisions are read-only for the runtime (the database owner
  -- records them with ADMIN_A4A5_RELEASE_DECISION_RECORD.sql). WHT remittance batches move through a column-limited state
  -- machine; allocations are released only by their batch's trigger. No CLI or auditor access (the auditor reads the
  -- derived reconcile functions in admin_authz instead).
  ('a4a5_release_decisions',                        'SELECT', NULL, NULL),
  ('wht_remittance_batches',                        'SELECT, INSERT, UPDATE ("status", "version", "updatedAt", "authorizeApprovalId", "authorizedAt", "settleApprovalId", "settledAt", "failureCode", "statementLineId", "referenceKeyId", "referenceDigest", "referenceMasked", "valueDate", "evidenceReference", "journalId", "cancelApprovalId", "cancelReasonCode", "cancelledAt", "correctionApprovalId", "correctionReasonCode", "correctionJournalId", "correctedAt", "authzEvidence")', NULL, NULL),
  ('wht_remittance_allocations',                    'SELECT, INSERT, UPDATE ("active", "releasedAt", "releaseReason")', NULL, NULL),
  -- Phase A7 (migration 20261218090000): notification templates, manual notifications / campaigns, settings and the
  -- outbox. Column-limited UPDATE only where a state machine moves; every write is additionally refused by the integrity
  -- triggers and by zz_authz_evidence_guard (ADMIN_A7_AUTHZ_GUARDS.sql). Dispatch fields and delivery attempts belong to
  -- the dedicated notification worker role (ADMIN_A7_WORKER_PRIVILEGES.sql), not to the runtime role. No CLI or auditor access.
  ('notification_templates',                        'SELECT, INSERT, UPDATE ("activeVersionId", "version", "updatedAt", "authzEvidence")', NULL, NULL),
  ('notification_template_versions',                'SELECT, INSERT, UPDATE ("status", "approvalRequestId", "approvedByStaffId", "approvedAt", "updatedAt", "authzEvidence")', NULL, NULL),
  ('notification_requests',                         'SELECT, INSERT, UPDATE ("name", "status", "currentVersionId", "version", "approvalRequestId", "approvedVersionId", "approvedBindingHash", "approvedAt", "publishedAt", "publishedByStaffId", "scheduledFor", "cancelledAt", "cancelledByStaffId", "cancelReason", "updatedAt", "authzEvidence")', NULL, NULL),
  ('notification_request_versions',                 'SELECT, INSERT', NULL, NULL),
  ('notification_settings_versions',                'SELECT, INSERT', NULL, NULL),
  ('notification_events',                           'SELECT, INSERT', NULL, NULL),
  ('notification_messages',                         'SELECT, INSERT', NULL, NULL),
  ('notification_deliveries',                       'SELECT, INSERT, UPDATE ("status", "readAt", "cancelledAt", "nextAttemptAt", "updatedAt")', NULL, NULL),
  ('notification_delivery_attempts',                'SELECT', NULL, NULL),
  ('marketing_consent_events',                      'SELECT, INSERT', NULL, NULL),
  -- Phase A8/A9 (migration 20261221090000): document access grants, support, export jobs and typed settings. Append-only
  -- except the column-limited redemption / ticket-state UPDATEs; tickets have NO runtime INSERT (D-35: no approved intake
  -- channel); export jobs move and artifacts are written only by the dedicated export worker role
  -- (ADMIN_A8A9_EXPORT_WORKER_PRIVILEGES.sql). Every write is additionally guarded (ADMIN_A8A9_AUTHZ_GUARDS.sql). No CLI or auditor access.
  ('document_access_grants',                        'SELECT, INSERT, UPDATE ("redeemedAt", "redeemedSessionId", "urlExpiresAt", "authzEvidence")', NULL, NULL),
  ('support_tickets',                               'SELECT, UPDATE ("status", "assigneeStaffId", "escalationLevel", "version", "updatedAt", "lastMessageAt", "authzEvidence")', NULL, NULL),
  ('support_messages',                              'SELECT, INSERT', NULL, NULL),
  ('support_internal_notes',                        'SELECT, INSERT', NULL, NULL),
  ('support_ticket_events',                         'SELECT, INSERT', NULL, NULL),
  ('report_export_jobs',                            'SELECT, INSERT', NULL, NULL),
  ('report_export_artifacts',                       'SELECT', NULL, NULL),
  ('report_export_retrievals',                      'SELECT, INSERT', NULL, NULL),
  ('admin_setting_versions',                        'SELECT, INSERT', NULL, NULL),
  ('provider_verification_attempts',              'SELECT, INSERT',         NULL, NULL),
  ('provider_verification_evidence_events',       'SELECT, INSERT',         NULL, NULL),
  ('refresh_tokens',                              'SELECT, INSERT, UPDATE', NULL, NULL),
  ('transactions',                                'SELECT',                 NULL, NULL),
  ('users',                                       'SELECT, INSERT, UPDATE', NULL, NULL),
  ('verification_check_definitions',              'SELECT, INSERT, DELETE', NULL, NULL),
  ('verification_consent_events',                 'SELECT, INSERT',         NULL, NULL),
  ('verification_document_events',                'SELECT, INSERT',         NULL, NULL),
  ('verification_documents',                      'SELECT, INSERT, UPDATE', NULL, NULL),
  ('verification_ruleset_versions',               'SELECT, INSERT, UPDATE', NULL, NULL),
  ('verification_rulesets',                       'SELECT, INSERT',         NULL, NULL),
  ('verification_subject_definitions',            'SELECT, INSERT, DELETE', NULL, NULL),
  -- staff / admin
  ('staff_accounts',                'SELECT, INSERT, UPDATE', 'SELECT, INSERT, UPDATE', NULL),
  ('staff_invitations',             'SELECT, UPDATE',         'SELECT, INSERT, UPDATE', NULL),
  ('staff_mfa_factors',             'SELECT, INSERT, UPDATE', 'SELECT, UPDATE',         NULL),
  ('staff_recovery_codes',          'SELECT, INSERT, UPDATE', 'SELECT, UPDATE',         NULL),
  ('staff_auth_challenges',         'SELECT, INSERT, UPDATE', 'SELECT, UPDATE',         NULL),
  ('staff_sessions',                'SELECT, INSERT, UPDATE', 'SELECT, UPDATE',         NULL),
  ('staff_step_up_grants',          'SELECT, INSERT, UPDATE', 'SELECT, UPDATE',         NULL),
  ('staff_password_resets',         'SELECT, INSERT, UPDATE', 'SELECT, UPDATE',         NULL),
  ('staff_recovery_authorizations', 'SELECT, INSERT, UPDATE', 'SELECT, UPDATE',         NULL),
  ('staff_permissions',             'SELECT',                 'SELECT',                 NULL),
  ('staff_role_definitions',        'SELECT, INSERT',         'SELECT, INSERT',         NULL),
  ('staff_role_approvals',          'SELECT, INSERT',         'SELECT, INSERT',         NULL),
  ('staff_role_assignments',        'SELECT, INSERT, UPDATE', 'SELECT, INSERT, UPDATE', NULL),
  ('admin_audit_events',            'SELECT, INSERT',         'SELECT, INSERT',         'SELECT'),
  ('admin_service_nonces',          'SELECT, INSERT, DELETE', 'SELECT, DELETE',         NULL),
  ('admin_bootstrap_state',         'SELECT, UPDATE',         'SELECT, INSERT, UPDATE', NULL),
  ('admin_approval_requests',       'SELECT',                 'SELECT',                 NULL),   -- + section 3
  ('staff_provisioning_tickets',    'SELECT',                 'SELECT',                 'SELECT'), -- + section 3
  ('_prisma_migrations',            NULL,                     NULL,                     NULL);

-- 1. Preconditions (refuse before changing anything).
-- Phase A3 rows apply only once the A3 migration exists (this script stays valid for an A2-only database). A present
-- A3 table without its row would still be refused as unclassified below.
DELETE FROM sf_priv_matrix WHERE tbl IN ('investment_accounts', 'investment_account_backfill_runs', 'investment_account_quarantine',
  'investor_deactivations', 'bank_account_records') AND to_regclass(format('public.%I', tbl)) IS NULL;
UPDATE sf_priv_matrix SET app = 'SELECT' WHERE tbl = 'portfolios' AND to_regclass('public.investment_accounts') IS NULL;
-- Phase A4/A5 rows likewise apply only once the A4/A5 migration exists.
DELETE FROM sf_priv_matrix WHERE tbl IN ('ledger_currencies', 'ledger_accounts', 'products', 'product_term_versions', 'investments', 'investment_maturities', 'financial_transactions', 'financial_settlements', 'ledger_journals', 'ledger_entries', 'ledger_positions', 'ledger_reservations', 'ledger_reference_keys', 'bank_statements', 'bank_statement_lines', 'reconciliation_items', 'investment_redemptions', 'investment_rollovers', 'investment_interest_periods', 'money_flow_verifications')
  AND to_regclass(format('public.%I', tbl)) IS NULL;
-- Phase A7 rows (migration 20261218090000) likewise apply only once the A7 migration exists.
DELETE FROM sf_priv_matrix WHERE tbl IN ('notification_templates', 'notification_template_versions', 'notification_requests', 'notification_request_versions',
  'notification_settings_versions', 'notification_events', 'notification_messages', 'notification_deliveries', 'notification_delivery_attempts',
  'marketing_consent_events') AND to_regclass(format('public.%I', tbl)) IS NULL;
-- Phase A8/A9 rows (migration 20261221090000) likewise apply only once that migration exists.
DELETE FROM sf_priv_matrix WHERE tbl IN ('document_access_grants', 'support_tickets', 'support_messages', 'support_internal_notes', 'support_ticket_events', 'report_export_jobs', 'report_export_artifacts', 'report_export_retrievals', 'admin_setting_versions')
  AND to_regclass(format('public.%I', tbl)) IS NULL;
-- Operational closeout rows (migration 20261219090000) likewise apply only once that migration exists.
DELETE FROM sf_priv_matrix WHERE tbl IN ('a4a5_release_decisions', 'wht_remittance_batches', 'wht_remittance_allocations')
  AND to_regclass(format('public.%I', tbl)) IS NULL;
-- 0.5.0 columns (migration 20261216090000) likewise only once they exist.
UPDATE sf_priv_matrix SET app = replace(app, ', "periodicInterestPaidMinor", "periodicTaxPaidMinor"', '') WHERE tbl = 'investment_maturities' AND to_regclass('public.investment_interest_periods') IS NULL;
-- 0.4.0 columns (migration 20261215090000) are granted only once they exist: an A4/A5-only (migration 25) database keeps
-- the 0.3.0 column grants.
UPDATE sf_priv_matrix SET app = replace(app, ', "interestPaymentFrequency", "earlyRedemptionAllowed", "earlyRedemptionPenaltyBps", "partialRedemptionAllowed", "minRedemptionMinor", "minRemainingPrincipalMinor", "rolloverOptions", "withholdingTaxPolicyCode"', '') WHERE tbl = 'product_term_versions' AND to_regclass('public.investment_redemptions') IS NULL;
UPDATE sf_priv_matrix SET app = replace(app, ', "redeemedPrincipalMinor", "closedApprovalId", "closedAt"', '') WHERE tbl = 'investments' AND to_regclass('public.investment_redemptions') IS NULL;
UPDATE sf_priv_matrix SET app = replace(app, ', "principalMinor", "expectedReturnMinor", "taxableReturnMinor", "taxWithheldMinor", "whtPolicyCode", "whtRateBps"', '') WHERE tbl = 'investment_maturities' AND to_regclass('public.investment_redemptions') IS NULL;

DO $$
DECLARE
  app_r text := current_setting('starfetch.app_role');
  cli_r text := current_setting('starfetch.cli_role');
  aud_r text := current_setting('starfetch.auditor_role');
  r text;
  bad text;
BEGIN
  FOREACH r IN ARRAY ARRAY[app_r, cli_r, aud_r] LOOP
    IF r IS NULL OR btrim(r) = '' THEN RAISE EXCEPTION 'DB_PRIVILEGES_REFUSED: all three role variables are required'; END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      RAISE EXCEPTION 'DB_PRIVILEGES_REFUSED: role % does not exist (the platform team creates it with SQL)', r;
    END IF;
    IF r = current_user OR r = session_user THEN RAISE EXCEPTION 'DB_PRIVILEGES_REFUSED: run as the owner role, not as %', r; END IF;
    SELECT string_agg(a, ', ') INTO bad FROM pg_roles p,
      LATERAL (VALUES (CASE WHEN p.rolsuper THEN 'SUPERUSER' END), (CASE WHEN p.rolbypassrls THEN 'BYPASSRLS' END),
                      (CASE WHEN p.rolcreaterole THEN 'CREATEROLE' END), (CASE WHEN p.rolcreatedb THEN 'CREATEDB' END),
                      (CASE WHEN p.rolreplication THEN 'REPLICATION' END)) v(a)
     WHERE p.rolname = r AND a IS NOT NULL;
    IF bad IS NOT NULL THEN RAISE EXCEPTION 'DB_PRIVILEGES_REFUSED: role % has attributes %', r, bad; END IF;
    -- Any membership (direct or inherited) can override the matrix: neon_superuser, pg_read_all_data, pg_write_all_data,
    -- pg_database_owner, the owner role, or a group that holds grants.
    WITH RECURSIVE m(roleid) AS (
      SELECT am.roleid FROM pg_auth_members am JOIN pg_roles me ON me.oid = am.member WHERE me.rolname = r
      UNION SELECT am.roleid FROM pg_auth_members am JOIN m ON am.member = m.roleid)
    SELECT string_agg(pg_get_userbyid(roleid), ', ') INTO bad FROM m;
    IF bad IS NOT NULL THEN
      RAISE EXCEPTION 'DB_PRIVILEGES_REFUSED: role % is a member of % (on Neon: recreate the role with SQL, not the Console/API)', r, bad;
    END IF;
    SELECT string_agg(DISTINCT kind, ', ') INTO bad FROM (
      SELECT 'relation ' || c.relname AS kind FROM pg_class c WHERE c.relowner = (SELECT oid FROM pg_roles WHERE rolname = r)
      UNION ALL SELECT 'function ' || p.proname FROM pg_proc p WHERE p.proowner = (SELECT oid FROM pg_roles WHERE rolname = r)
      UNION ALL SELECT 'schema ' || n.nspname FROM pg_namespace n WHERE n.nspowner = (SELECT oid FROM pg_roles WHERE rolname = r)
      UNION ALL SELECT 'type ' || t.typname FROM pg_type t WHERE t.typowner = (SELECT oid FROM pg_roles WHERE rolname = r)
      UNION ALL SELECT 'database ' || d.datname FROM pg_database d WHERE d.datdba = (SELECT oid FROM pg_roles WHERE rolname = r)) o;
    IF bad IS NOT NULL THEN RAISE EXCEPTION 'DB_PRIVILEGES_REFUSED: role % owns objects (%)', r, bad; END IF;
  END LOOP;
  IF app_r = cli_r OR app_r = aud_r OR cli_r = aud_r THEN RAISE EXCEPTION 'DB_PRIVILEGES_REFUSED: the three roles must be distinct'; END IF;

  SELECT string_agg(c.relname, ', ') INTO bad FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') AND NOT pg_has_role(current_user, c.relowner, 'USAGE');
  IF bad IS NOT NULL THEN RAISE EXCEPTION 'DB_PRIVILEGES_REFUSED: % does not own: %', current_user, bad; END IF;

  SELECT string_agg(c.relname, ', ') INTO bad FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p', 'v', 'm', 'f') AND c.relname NOT IN (SELECT tbl FROM sf_priv_matrix);
  IF bad IS NOT NULL THEN RAISE EXCEPTION 'DB_PRIVILEGES_REFUSED: unclassified relations in public (review the matrix): %', bad; END IF;
  SELECT string_agg(tbl, ', ') INTO bad FROM sf_priv_matrix WHERE to_regclass(format('public.%I', tbl)) IS NULL;
  IF bad IS NOT NULL THEN RAISE EXCEPTION 'DB_PRIVILEGES_REFUSED: tables missing (apply the migrations first): %', bad; END IF;
  IF EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relkind = 'S') THEN
    RAISE EXCEPTION 'DB_PRIVILEGES_REFUSED: sequences exist in public; classify their USAGE first';
  END IF;

  SELECT string_agg(column_name, ', ') INTO bad FROM information_schema.columns
   WHERE table_schema = 'public' AND table_name = 'admin_approval_requests' AND column_name NOT IN (
     'id','action','targetType','targetId','targetStaffId','targetVersion','payload','payloadHash','reason','makerKind',
     'makerStaffId','makerAuthorityKeyId','makerSignatureHash','makerSessionId','makerPermission','checkerPermission','authorizationMode',
     'idempotencyKey','status','version','emergency','authorityNotBefore','checkerKind','checkerStaffId','checkerSessionId',
     'authorityKeyId','authoritySignatureHash','decisionReason','decisionDetails','decidedAt','executedAt','executionResult',
     'expiresAt','createdAt','authzEvidence');
  IF bad IS NOT NULL THEN RAISE EXCEPTION 'DB_PRIVILEGES_REFUSED: unclassified admin_approval_requests columns: %', bad; END IF;
  SELECT string_agg(column_name, ', ') INTO bad FROM information_schema.columns
   WHERE table_schema = 'public' AND table_name = 'staff_provisioning_tickets' AND column_name NOT IN (
     'id','staffAccountId','purpose','approvalRequestId','status','invitationId','issuedAt','issuedByOperator',
     'issueReference','cancelledAt','cancelReason','expiresAt','createdAt');
  IF bad IS NOT NULL THEN RAISE EXCEPTION 'DB_PRIVILEGES_REFUSED: unclassified staff_provisioning_tickets columns: %', bad; END IF;
END
$$;

-- 2. Reset: nothing for PUBLIC or the three roles on any table in public; schema USAGE only; no CREATE.
DO $$
DECLARE
  t text;
  roles text := format('PUBLIC, %I, %I, %I',
    current_setting('starfetch.app_role'), current_setting('starfetch.cli_role'), current_setting('starfetch.auditor_role'));
BEGIN
  FOR t IN SELECT tbl FROM sf_priv_matrix LOOP
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM %s', t, roles);
  END LOOP;
  EXECUTE format('REVOKE CREATE ON SCHEMA public FROM %s', roles);
  EXECUTE format('GRANT USAGE ON SCHEMA public TO %I, %I, %I',
    current_setting('starfetch.app_role'), current_setting('starfetch.cli_role'), current_setting('starfetch.auditor_role'));
  -- Future tables created by the owner start with no grants for anyone (re-run this script after each migration).
  EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES FROM %s', roles);
  EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON SEQUENCES FROM %s', roles);
  EXECUTE format('GRANT CONNECT ON DATABASE %I TO %I, %I, %I', current_database(),
    current_setting('starfetch.app_role'), current_setting('starfetch.cli_role'), current_setting('starfetch.auditor_role'));
END
$$;

-- 3. Grant the matrix, then the column-limited privileges.
DO $$
DECLARE
  app_r text := current_setting('starfetch.app_role');
  cli_r text := current_setting('starfetch.cli_role');
  aud_r text := current_setting('starfetch.auditor_role');
  g record;
BEGIN
  FOR g IN SELECT * FROM sf_priv_matrix LOOP
    IF g.app IS NOT NULL THEN EXECUTE format('GRANT %s ON TABLE public.%I TO %I', g.app, g.tbl, app_r); END IF;
    IF g.cli IS NOT NULL THEN EXECUTE format('GRANT %s ON TABLE public.%I TO %I', g.cli, g.tbl, cli_r); END IF;
    IF g.aud IS NOT NULL THEN EXECUTE format('GRANT %s ON TABLE public.%I TO %I', g.aud, g.tbl, aud_r); END IF;
  END LOOP;

  -- admin_approval_requests — app: staff-made requests and staff decisions only.
  -- INSERT includes "status"/"version" because Prisma sends literal @default values explicitly; that is safe because
  -- admin_approval_requests_guard forces status = 'PENDING' AND version = 1 on INSERT, and the decision CHECK forces
  -- every checker/authority column to be NULL while PENDING. Decision columns are therefore writable only by UPDATE.
  EXECUTE format($g$GRANT INSERT ("id","action","targetType","targetId","targetStaffId","targetVersion","payload","payloadHash",
    "reason","makerKind","makerStaffId","makerSessionId","makerPermission","checkerPermission","authorizationMode","idempotencyKey","emergency","status","version",
    "authorityNotBefore","expiresAt","createdAt","authzEvidence") ON TABLE public.admin_approval_requests TO %I$g$, app_r);
  EXECUTE format($g$GRANT UPDATE ("status","version","checkerKind","checkerStaffId","checkerSessionId","decisionReason",
    "decisionDetails","decidedAt","executedAt","executionResult","authzEvidence") ON TABLE public.admin_approval_requests TO %I$g$, app_r);
  -- admin_approval_requests — CLI: authority-made requests (E2) and authority decisions only.
  EXECUTE format($g$GRANT INSERT ("id","action","targetType","targetId","targetStaffId","targetVersion","payload","payloadHash",
    "reason","makerKind","makerAuthorityKeyId","makerSignatureHash","makerPermission","checkerPermission","authorizationMode","idempotencyKey",
    "emergency","status","version","authorityNotBefore","expiresAt","createdAt","authzEvidence") ON TABLE public.admin_approval_requests TO %I$g$, cli_r);
  EXECUTE format($g$GRANT UPDATE ("status","version","checkerKind","authorityKeyId","authoritySignatureHash","decisionReason",
    "decisionDetails","decidedAt","executedAt","executionResult","authzEvidence") ON TABLE public.admin_approval_requests TO %I$g$, cli_r);
  -- admin_approval_requests — auditor: everything except session ids and idempotency keys.
  EXECUTE format($g$GRANT SELECT ("id","action","targetType","targetId","targetStaffId","targetVersion","payload","payloadHash",
    "reason","makerKind","makerStaffId","makerAuthorityKeyId","makerSignatureHash","makerPermission","checkerPermission","authorizationMode",
    "status","version","emergency","authorityNotBefore","checkerKind","checkerStaffId","authorityKeyId",
    "authoritySignatureHash","decisionReason","decisionDetails","decidedAt","executedAt","executionResult","expiresAt",
    "createdAt") ON TABLE public.admin_approval_requests TO %I$g$, aud_r);

  -- staff_provisioning_tickets — app opens and cancels; the CLI issues (and opens, for authority-approved recovery).
  -- "status" is in INSERT for the same Prisma reason; staff_provisioning_tickets_guard forces status = 'OPEN' on INSERT
  -- and requires an APPROVED request for the same staff account.
  EXECUTE format($g$GRANT INSERT ("id","staffAccountId","purpose","approvalRequestId","status","expiresAt","createdAt")
    ON TABLE public.staff_provisioning_tickets TO %I, %I$g$, app_r, cli_r);
  EXECUTE format($g$GRANT UPDATE ("status","cancelledAt","cancelReason") ON TABLE public.staff_provisioning_tickets TO %I$g$, app_r);
  EXECUTE format($g$GRANT UPDATE ("status","invitationId","issuedAt","issuedByOperator","issueReference","cancelledAt","cancelReason")
    ON TABLE public.staff_provisioning_tickets TO %I$g$, cli_r);

  -- Functions: the audit-chain verifier (SECURITY INVOKER, STABLE, read-only over admin_audit_events, which all three
  -- roles may SELECT) is used by the app's security monitor and audit-integrity check, the CLI's audit-verify command
  -- and the auditor. PUBLIC loses EXECUTE. Helper functions called from trigger bodies (admin_audit_field,
  -- admin_audit_event_hash, staff_super_admin_forbidden_permissions — all SECURITY INVOKER, IMMUTABLE) keep their
  -- default EXECUTE because triggers run them with the caller's rights.
  EXECUTE 'REVOKE ALL ON FUNCTION public.admin_is_super_admin_single_actor_request(UUID, UUID) FROM PUBLIC';
  EXECUTE format('GRANT EXECUTE ON FUNCTION public.admin_is_super_admin_single_actor_request(UUID, UUID) TO %I', app_r);
  EXECUTE 'REVOKE ALL ON FUNCTION public.admin_audit_chain_first_break() FROM PUBLIC';
  EXECUTE format('GRANT EXECUTE ON FUNCTION public.admin_audit_chain_first_break() TO %I, %I, %I', app_r, cli_r, aud_r);
END
$$;

COMMIT;

-- 4. Report (for the change record): effective table and column grants of the three roles and PUBLIC.
SELECT grantee, table_name, string_agg(privilege_type, ',' ORDER BY privilege_type) AS table_privileges
  FROM information_schema.role_table_grants
 WHERE table_schema = 'public'
   AND grantee IN (current_setting('starfetch.app_role'), current_setting('starfetch.cli_role'),
                   current_setting('starfetch.auditor_role'), 'PUBLIC')
 GROUP BY grantee, table_name ORDER BY grantee, table_name;
SELECT grantee, table_name, privilege_type, string_agg(column_name, ',' ORDER BY column_name) AS columns
  FROM information_schema.column_privileges
 WHERE table_schema = 'public' AND table_name IN ('admin_approval_requests', 'staff_provisioning_tickets')
   AND grantee IN (current_setting('starfetch.app_role'), current_setting('starfetch.cli_role'), current_setting('starfetch.auditor_role'))
   AND (grantee, table_name, privilege_type) NOT IN (
     SELECT grantee, table_name, privilege_type FROM information_schema.role_table_grants WHERE table_schema = 'public')
 GROUP BY grantee, table_name, privilege_type ORDER BY grantee, table_name, privilege_type;
