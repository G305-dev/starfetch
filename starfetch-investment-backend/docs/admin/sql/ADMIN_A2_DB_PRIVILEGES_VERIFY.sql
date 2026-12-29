-- =============================================================================
-- Starfetch A2 — POSITIVE privilege verification (changes nothing: temp tables only, rolled back; safe on production).
--
--   psql "$OWNER_DATABASE_URL" -X -v ON_ERROR_STOP=1 \
--     -v app_role=starfetch_app -v cli_role=starfetch_admin_cli -v auditor_role=starfetch_admin_auditor \
--     -f docs/admin/sql/ADMIN_A2_DB_PRIVILEGES_VERIFY.sql
--
-- Computes the EFFECTIVE privileges (has_table_privilege / has_column_privilege, which include everything inherited
-- through role membership and PUBLIC) of each role on every table in public, for SELECT, INSERT, UPDATE, DELETE,
-- TRUNCATE, REFERENCES and TRIGGER, and compares them with the expected matrix below (an independent copy of the
-- matrix in ADMIN_A2_DB_PRIVILEGES.sql). Any difference — a missing OR an extra privilege — raises an exception.
-- Also checks role attributes, memberships, ownership, schema CREATE, function EXECUTE and grant options.
-- Prints "DB_PRIVILEGES_VERIFIED" on success.
-- =============================================================================
\set ON_ERROR_STOP on
SELECT set_config('starfetch.app_role', :'app_role', false),
       set_config('starfetch.cli_role', :'cli_role', false),
       -- (\gset into a throwaway psql variable instead of \g /dev/null: works with psql on Windows, Linux and macOS)
       set_config('starfetch.auditor_role', :'auditor_role', false) \gset sf_discard_

-- Only temp tables are created; the transaction is always rolled back (nothing persists).
BEGIN;
CREATE TEMP TABLE sf_expected (tbl text, who text, privs text) ON COMMIT DROP;
-- who: app | cli | aud. privs: letters S I U D (table level). Tables absent for a role = no privilege at all.
INSERT INTO sf_expected VALUES
  ('accepted_evidence_source_definitions','app','SID'), ('application_ruleset_binding_events','app','SI'),
  ('application_staff_review_events','app','SI'), ('application_verification_requirements','app','SI'),
  ('application_verification_snapshots','app','SI'), ('application_verification_subject_snapshots','app','SI'),
  ('auth_sessions','app','SIU'), ('conditional_document_requirement_definitions','app','SID'),
  ('corporate_accounts','app','SI'), ('corporate_applicant_profiles','app','SI'),
  ('corporate_application_submissions','app','SI'), ('corporate_details_revisions','app','SI'),
  ('corporate_draft_creations','app','SI'), ('corporate_draft_idempotency_keys','app','SI'),
  ('corporate_kyc_document_events','app','SI'), ('corporate_kyc_documents','app','SIU'),
  ('corporate_onboarding_details','app','SIU'), ('corporate_profile_revisions','app','SI'),
  ('corporate_profiles','app','SIU'), ('email_verification_challenges','app','SIU'), ('holdings','app','S'),
  ('individual_kyc_document_review_events','app','SI'), ('individual_kyc_documents','app','SIU'),
  ('individual_kyc_profile_events','app','SI'), ('individual_kyc_profiles','app','SIU'),
  ('individual_kyc_worker_request_nonces','app','SID'), ('investor_profiles','app','SIU'),
  ('joint_account_invitations','app','SIU'), ('joint_account_members','app','SI'), ('joint_accounts','app','SI'),
  ('onboarding_application_history','app','SI'), ('onboarding_application_ruleset_bindings','app','SI'),
  ('onboarding_application_ruleset_pins','app','S'), ('onboarding_applications','app','SIU'), ('portfolios','app','S'),
  ('investment_accounts','app','SI'), ('investment_account_backfill_runs','app','S'), ('investment_account_quarantine','app','S'),
  ('investor_deactivations','app','SI'), ('bank_account_records','app','SI'),
  ('ledger_currencies','app','S'), ('ledger_accounts','app','S'), ('products','app','SI'), ('product_term_versions','app','SI'), ('investments','app','SI'), ('investment_maturities','app','SI'), ('financial_transactions','app','SI'), ('financial_settlements','app','SI'), ('ledger_journals','app','SI'), ('ledger_entries','app','SI'), ('ledger_positions','app','S'), ('ledger_reservations','app','SI'), ('ledger_reference_keys','app','SI'), ('bank_statements','app','SI'), ('bank_statement_lines','app','SI'), ('reconciliation_items','app','SI'), ('investment_redemptions','app','SI'), ('investment_rollovers','app','SI'), ('investment_interest_periods','app','SI'), ('money_flow_verifications','app','SI'),
  ('notification_templates','app','SI'), ('notification_template_versions','app','SI'), ('notification_requests','app','SI'), ('notification_request_versions','app','SI'), ('notification_settings_versions','app','SI'), ('notification_events','app','SI'), ('notification_messages','app','SI'), ('notification_deliveries','app','SI'), ('notification_delivery_attempts','app','S'), ('marketing_consent_events','app','SI'),
  ('a4a5_release_decisions','app','S'), ('wht_remittance_batches','app','SI'), ('wht_remittance_allocations','app','SI'),
  ('document_access_grants','app','SI'), ('support_tickets','app','S'), ('support_messages','app','SI'), ('support_internal_notes','app','SI'), ('support_ticket_events','app','SI'), ('report_export_jobs','app','SI'), ('report_export_artifacts','app','S'), ('report_export_retrievals','app','SI'), ('admin_setting_versions','app','SI'),
  ('provider_verification_attempts','app','SI'), ('provider_verification_evidence_events','app','SI'),
  ('refresh_tokens','app','SIU'), ('transactions','app','S'), ('users','app','SIU'),
  ('verification_check_definitions','app','SID'), ('verification_consent_events','app','SI'),
  ('verification_document_events','app','SI'), ('verification_documents','app','SIU'),
  ('verification_ruleset_versions','app','SIU'), ('verification_rulesets','app','SI'),
  ('verification_subject_definitions','app','SID'),
  ('staff_accounts','app','SIU'), ('staff_invitations','app','SU'), ('staff_mfa_factors','app','SIU'),
  ('staff_recovery_codes','app','SIU'), ('staff_auth_challenges','app','SIU'), ('staff_sessions','app','SIU'),
  ('staff_step_up_grants','app','SIU'), ('staff_password_resets','app','SIU'), ('staff_recovery_authorizations','app','SIU'),
  ('staff_permissions','app','S'), ('staff_role_definitions','app','SI'), ('staff_role_approvals','app','SI'),
  ('staff_role_assignments','app','SIU'), ('admin_audit_events','app','SI'), ('admin_service_nonces','app','SID'),
  ('admin_bootstrap_state','app','SU'), ('admin_approval_requests','app','S'), ('staff_provisioning_tickets','app','S'),
  ('staff_accounts','cli','SIU'), ('staff_invitations','cli','SIU'), ('staff_mfa_factors','cli','SU'),
  ('staff_recovery_codes','cli','SU'), ('staff_auth_challenges','cli','SU'), ('staff_sessions','cli','SU'),
  ('staff_step_up_grants','cli','SU'), ('staff_password_resets','cli','SU'), ('staff_recovery_authorizations','cli','SU'),
  ('staff_permissions','cli','S'), ('staff_role_definitions','cli','SI'), ('staff_role_approvals','cli','SI'),
  ('staff_role_assignments','cli','SIU'), ('admin_audit_events','cli','SI'), ('admin_service_nonces','cli','SD'),
  ('admin_bootstrap_state','cli','SIU'), ('admin_approval_requests','cli','S'), ('staff_provisioning_tickets','cli','S'),
  ('admin_audit_events','aud','S'), ('staff_provisioning_tickets','aud','S');

-- Column-level privileges on the two governance tables (beyond the table-level ones above).
CREATE TEMP TABLE sf_expected_cols (tbl text, who text, priv text, cols text[]) ON COMMIT DROP;
INSERT INTO sf_expected_cols VALUES
  ('admin_approval_requests','app','INSERT', ARRAY['id','action','targetType','targetId','targetStaffId','targetVersion','payload','payloadHash','reason','makerKind','makerStaffId','makerSessionId','makerPermission','checkerPermission','authorizationMode','idempotencyKey','emergency','status','version','authorityNotBefore','expiresAt','createdAt','authzEvidence']),
  ('admin_approval_requests','app','UPDATE', ARRAY['status','version','checkerKind','checkerStaffId','checkerSessionId','decisionReason','decisionDetails','decidedAt','executedAt','executionResult','authzEvidence']),
  ('admin_approval_requests','cli','INSERT', ARRAY['id','action','targetType','targetId','targetStaffId','targetVersion','payload','payloadHash','reason','makerKind','makerAuthorityKeyId','makerSignatureHash','makerPermission','checkerPermission','authorizationMode','idempotencyKey','emergency','status','version','authorityNotBefore','expiresAt','createdAt','authzEvidence']),
  ('admin_approval_requests','cli','UPDATE', ARRAY['status','version','checkerKind','authorityKeyId','authoritySignatureHash','decisionReason','decisionDetails','decidedAt','executedAt','executionResult','authzEvidence']),
  ('admin_approval_requests','aud','SELECT', ARRAY['id','action','targetType','targetId','targetStaffId','targetVersion','payload','payloadHash','reason','makerKind','makerStaffId','makerAuthorityKeyId','makerSignatureHash','makerPermission','checkerPermission','authorizationMode','status','version','emergency','authorityNotBefore','checkerKind','checkerStaffId','authorityKeyId','authoritySignatureHash','decisionReason','decisionDetails','decidedAt','executedAt','executionResult','expiresAt','createdAt']),
  ('joint_accounts','app','UPDATE', ARRAY['membershipVersion']),
  ('portfolios','app','UPDATE', ARRAY['investmentAccountId','authzEvidence']),
  ('investment_accounts','app','UPDATE', ARRAY['status','displayName','kycClearedAt','activatedAt','activationApprovalId','suspendedAt','suspensionApprovalId','closedAt','closureApprovalId','lastChangeApprovalId','version','updatedAt','authzEvidence']),
  ('investment_account_quarantine','app','UPDATE', ARRAY['status','resolution','resolvedAccountId','resolutionApprovalId','resolvedAt','version','updatedAt','authzEvidence']),
  ('bank_account_records','app','UPDATE', ARRAY['status','verifiedAt','verifiedByStaffId','verificationMethod','verificationReference','verificationNote','supersededAt','supersededByApprovalId','version','updatedAt','authzEvidence']),
  ('ledger_currencies','app','UPDATE', ARRAY['adjustmentVersion','lastAdjustmentApprovalId','updatedAt','authzEvidence']),
  ('products','app','UPDATE', ARRAY['name','status','publishedTermVersionId','lastChangeApprovalId','publishedAt','deactivatedAt','version','updatedAt','authzEvidence']),
  ('product_term_versions','app','UPDATE', ARRAY['currency','minAmountMinor','maxAmountMinor','tenorDays','annualRateBps','calculationPolicyCode','eligibility','effectiveFrom','termsReference','status','approvedAt','approvedByStaffId','approvalRequestId','interestPaymentFrequency','earlyRedemptionAllowed','earlyRedemptionPenaltyBps','partialRedemptionAllowed','minRedemptionMinor','minRemainingPrincipalMinor','rolloverOptions','withholdingTaxPolicyCode','updatedAt','authzEvidence']),
  ('investments','app','UPDATE', ARRAY['status','amountInvestedMinor','startDate','maturityDate','bookedAt','maturedAt','approvalRequestId','fundingApprovalId','bookingApprovalId','maturityApprovalId','releaseApprovalId','releasedAt','redeemedPrincipalMinor','closedApprovalId','closedAt','version','updatedAt','authzEvidence']),
  ('investment_maturities','app','UPDATE', ARRAY['status','actualReturnMinor','settlementJournalId','settledAt','settlementApprovalId','principalMinor','expectedReturnMinor','taxableReturnMinor','taxWithheldMinor','whtPolicyCode','whtRateBps','periodicInterestPaidMinor','periodicTaxPaidMinor','version','updatedAt','authzEvidence']),
  ('investment_interest_periods','app','UPDATE', ARRAY['status','principalMinor','cumulativeGrossMinor','priorGrossMinor','grossInterestMinor','whtPolicyCode','whtRateBps','cumulativeTaxMinor','priorTaxMinor','taxWithheldMinor','settlementJournalId','settlementApprovalId','settledAt','version','updatedAt','authzEvidence']),
  ('financial_transactions','app','UPDATE', ARRAY['status','approvalRequestId','payoutBankRecordId','payoutBankRecordVersion','settlementApprovalId','occurredAt','journalId','reversalApprovalId','reversalJournalId','reversedAt','version','updatedAt','authzEvidence']),
  ('ledger_positions','app','UPDATE', ARRAY['cashMinor','principalMinor','reservedMinor','updatedAt']),
  ('ledger_reservations','app','UPDATE', ARRAY['status','closedAt','closeApprovalId','updatedAt','authzEvidence']),
  ('reconciliation_items','app','UPDATE', ARRAY['status','matchedTransactionId','resolutionCode','resolutionApprovalId','resolvedAt','version','updatedAt','authzEvidence']),
  ('ledger_positions','app','INSERT', ARRAY['investmentAccountId','currency']),
  ('wht_remittance_batches','app','UPDATE', ARRAY['status','version','updatedAt','authorizeApprovalId','authorizedAt','settleApprovalId','settledAt','failureCode','statementLineId','referenceKeyId','referenceDigest','referenceMasked','valueDate','evidenceReference','journalId','cancelApprovalId','cancelReasonCode','cancelledAt','correctionApprovalId','correctionReasonCode','correctionJournalId','correctedAt','authzEvidence']),
  ('wht_remittance_allocations','app','UPDATE', ARRAY['active','releasedAt','releaseReason']),
  ('document_access_grants','app','UPDATE', ARRAY['redeemedAt','redeemedSessionId','urlExpiresAt','authzEvidence']),
  ('support_tickets','app','UPDATE', ARRAY['status','assigneeStaffId','escalationLevel','version','updatedAt','lastMessageAt','authzEvidence']),
  ('notification_templates','app','UPDATE', ARRAY['activeVersionId','version','updatedAt','authzEvidence']),
  ('notification_template_versions','app','UPDATE', ARRAY['status','approvalRequestId','approvedByStaffId','approvedAt','updatedAt','authzEvidence']),
  ('notification_requests','app','UPDATE', ARRAY['name','status','currentVersionId','version','approvalRequestId','approvedVersionId','approvedBindingHash','approvedAt','publishedAt','publishedByStaffId','scheduledFor','cancelledAt','cancelledByStaffId','cancelReason','updatedAt','authzEvidence']),
  ('notification_deliveries','app','UPDATE', ARRAY['status','readAt','cancelledAt','nextAttemptAt','updatedAt']),
  ('staff_provisioning_tickets','app','INSERT', ARRAY['id','staffAccountId','purpose','approvalRequestId','status','expiresAt','createdAt']),
  ('staff_provisioning_tickets','app','UPDATE', ARRAY['status','cancelledAt','cancelReason']),
  ('staff_provisioning_tickets','cli','INSERT', ARRAY['id','staffAccountId','purpose','approvalRequestId','status','expiresAt','createdAt']),
  ('staff_provisioning_tickets','cli','UPDATE', ARRAY['status','invitationId','issuedAt','issuedByOperator','issueReference','cancelledAt','cancelReason']);

DO $$
DECLARE
  roles jsonb := jsonb_build_object('app', current_setting('starfetch.app_role'), 'cli', current_setting('starfetch.cli_role'),
                                    'aud', current_setting('starfetch.auditor_role'));
  rk text; r text; t record; p text; letter text; want boolean; have boolean; diffs text[] := '{}'; gt record; col text;
  privs text[] := ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER'];
BEGIN
  FOR rk IN SELECT jsonb_object_keys(roles) LOOP
    r := roles ->> rk;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN RAISE EXCEPTION 'role % does not exist', r; END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r AND (rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb OR rolreplication)) THEN
      diffs := diffs || format('%s has a privileged role attribute', r);
    END IF;
    IF EXISTS (SELECT 1 FROM pg_auth_members am JOIN pg_roles me ON me.oid = am.member WHERE me.rolname = r) THEN
      diffs := diffs || format('%s is a member of another role', r);
    END IF;
    IF has_schema_privilege(r, 'public', 'CREATE') THEN diffs := diffs || format('%s can CREATE in schema public', r); END IF;
    IF NOT has_schema_privilege(r, 'public', 'USAGE') THEN diffs := diffs || format('%s lacks USAGE on schema public', r); END IF;
    IF EXISTS (SELECT 1 FROM pg_class c JOIN pg_roles o ON o.oid = c.relowner WHERE o.rolname = r) THEN
      diffs := diffs || format('%s owns relations', r);
    END IF;
    FOR t IN SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
              WHERE n.nspname = 'public' AND c.relkind IN ('r','p','v','m','f') ORDER BY 1 LOOP
      FOREACH p IN ARRAY privs LOOP
        letter := CASE p WHEN 'SELECT' THEN 'S' WHEN 'INSERT' THEN 'I' WHEN 'UPDATE' THEN 'U' WHEN 'DELETE' THEN 'D' ELSE '-' END;
        want := EXISTS (SELECT 1 FROM sf_expected e WHERE e.tbl = t.relname AND e.who = rk AND position(letter IN e.privs) > 0);
        have := has_table_privilege(r, format('public.%I', t.relname), p);
        IF want <> have THEN diffs := diffs || format('%s %s on %s: expected %s, effective %s', r, p, t.relname, want::text, have::text); END IF;
        IF have AND has_table_privilege(r, format('public.%I', t.relname), p || ' WITH GRANT OPTION') THEN
          diffs := diffs || format('%s holds %s on %s WITH GRANT OPTION', r, p, t.relname);
        END IF;
      END LOOP;
    END LOOP;
    -- Column level on the governance tables: exactly the listed columns, no others.
    FOR gt IN SELECT * FROM (VALUES ('admin_approval_requests'), ('staff_provisioning_tickets'), ('joint_accounts'), ('portfolios'),
                               ('investment_accounts'), ('investment_account_quarantine'), ('bank_account_records'),
                               ('ledger_currencies'), ('products'), ('product_term_versions'), ('investments'), ('investment_maturities'), ('financial_transactions'), ('ledger_positions'), ('ledger_reservations'), ('reconciliation_items'),
                               ('notification_templates'), ('notification_template_versions'), ('notification_requests'), ('notification_deliveries'),
                               ('wht_remittance_batches'), ('wht_remittance_allocations'), ('document_access_grants'), ('support_tickets')) v(tbl)
               WHERE to_regclass(format('public.%I', v.tbl)) IS NOT NULL LOOP
      FOREACH p IN ARRAY ARRAY['SELECT','INSERT','UPDATE'] LOOP
        IF p = 'SELECT' AND rk <> 'aud' THEN CONTINUE; END IF;
        IF p = 'SELECT' AND gt.tbl <> 'admin_approval_requests' THEN CONTINUE; END IF;
        -- table-level INSERT (or none), checked above
        IF p = 'INSERT' AND gt.tbl IN ('joint_accounts', 'portfolios', 'investment_accounts', 'investment_account_quarantine', 'bank_account_records',
                                       'ledger_currencies', 'products', 'product_term_versions', 'investments', 'investment_maturities', 'financial_transactions', 'ledger_reservations', 'reconciliation_items',
                                       'notification_templates', 'notification_template_versions', 'notification_requests', 'notification_deliveries',
                                       'wht_remittance_batches', 'wht_remittance_allocations', 'document_access_grants') THEN CONTINUE; END IF;
        FOR col IN SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = gt.tbl LOOP
          want := EXISTS (SELECT 1 FROM sf_expected_cols e WHERE e.tbl = gt.tbl AND e.who = rk AND e.priv = p AND col = ANY (e.cols));
          have := has_column_privilege(r, format('public.%I', gt.tbl), col, p);
          IF want <> have THEN diffs := diffs || format('%s %s(%s) on %s: expected %s, effective %s', r, p, col, gt.tbl, want::text, have::text); END IF;
        END LOOP;
      END LOOP;
    END LOOP;
  END LOOP;
  FOR rk IN SELECT jsonb_object_keys(roles) LOOP
    IF NOT has_function_privilege(roles ->> rk, 'public.admin_audit_chain_first_break()', 'EXECUTE') THEN
      diffs := diffs || format('%s cannot EXECUTE admin_audit_chain_first_break()', roles ->> rk);
    END IF;
  END LOOP;
  IF EXISTS (SELECT 1 FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND prosecdef) THEN
    diffs := diffs || 'a SECURITY DEFINER function exists in public (review: it would run with the owner''s rights)'::text;
  END IF;
  IF has_function_privilege('public', 'public.admin_audit_chain_first_break()', 'EXECUTE') THEN
    diffs := diffs || 'PUBLIC can EXECUTE admin_audit_chain_first_break()'::text;
  END IF;
  IF array_length(diffs, 1) IS NOT NULL THEN
    RAISE EXCEPTION 'DB_PRIVILEGES_MISMATCH (% differences):%', array_length(diffs, 1), E'\n  - ' || array_to_string(diffs, E'\n  - ');
  END IF;
  RAISE NOTICE 'DB_PRIVILEGES_VERIFIED: % tables x 7 privileges x 3 roles + governance columns match the matrix exactly',
    (SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relkind IN ('r','p'));
END
$$;
ROLLBACK;
