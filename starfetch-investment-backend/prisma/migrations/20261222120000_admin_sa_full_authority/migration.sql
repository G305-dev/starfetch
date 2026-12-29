-- SA-FULL-AUTHORITY-V1: permanent built-in full supported authority for every ACTIVE SUPER_ADMIN assignment.
--
-- This migration changes authorization policy, not authentication, MFA, step-up, sessions, CSRF/BFF, concurrency,
-- idempotency, financial validation, audit, immutable history, or the restricted runtime DB role. It records the actual
-- maker/verifier/checker/executor identity at each stage. The single-actor branch is accepted only for an explicitly
-- signed request whose maker is an ACTIVE, unrestricted Super Admin. The application release gate additionally requires
-- documented compliance approval; it is OFF unless operations explicitly sets the exact feature flag, approval marker,
-- and reference. No approval has been supplied for production, so production must keep that gate OFF.
--
-- Migrations 1–31 are immutable. Existing requests receive STANDARD_MAKER_CHECKER_V1; existing history is not rewritten.

ALTER TABLE "admin_approval_requests"
  ADD COLUMN "authorizationMode" VARCHAR(48) NOT NULL DEFAULT 'STANDARD_MAKER_CHECKER_V1';
ALTER TABLE "admin_approval_requests"
  ADD CONSTRAINT "admin_approval_requests_authorization_mode" CHECK (
    "authorizationMode" IN ('STANDARD_MAKER_CHECKER_V1', 'SUPER_ADMIN_SINGLE_ACTOR_V1'));

-- A deliberately narrow predicate used by DB guards below. The actual mode is also covered by the A2-FAS signed
-- authorization evidence. This predicate exposes no staff data and requires an ACTIVE, unrestricted Super Admin.
CREATE OR REPLACE FUNCTION "admin_is_super_admin_single_actor_request"(p_request_id UUID, p_actor_id UUID)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT EXISTS (
    SELECT 1
      FROM public."admin_approval_requests" r
      JOIN public."staff_accounts" s ON s."id" = p_actor_id
     WHERE r."id" = p_request_id
       AND r."authorizationMode" = 'SUPER_ADMIN_SINGLE_ACTOR_V1'
       AND r."makerKind" = 'STAFF'
       AND r."makerStaffId" = p_actor_id
       AND r."emergency" = false
       AND (r."targetStaffId" IS NULL OR r."targetStaffId" <> p_actor_id)
       AND s."status" = 'ACTIVE'
       AND s."recoveryReviewRequiredAt" IS NULL
       AND s."recoveryReviewAuthorizationId" IS NULL
       AND EXISTS (
         SELECT 1 FROM public."staff_role_assignments" a
          WHERE a."staffAccountId" = p_actor_id AND a."roleKey" = 'SUPER_ADMIN' AND a."status" = 'ACTIVE'));
$$;

-- Preserve the recovery-only SINGLE_AUTHORIZER shape from migration 4, while allowing an equal STAFF maker/checker only
-- for the new explicit single-actor mode. The triggers below establish that the mode is signed and actor-eligible.
ALTER TABLE "admin_approval_requests" DROP CONSTRAINT "admin_approval_requests_decision";
ALTER TABLE "admin_approval_requests"
  ADD CONSTRAINT "admin_approval_requests_decision" CHECK (
    ("status" = 'PENDING' AND "checkerKind" IS NULL AND "checkerStaffId" IS NULL AND "decidedAt" IS NULL AND "executedAt" IS NULL
       AND "authorityKeyId" IS NULL AND "authoritySignatureHash" IS NULL)
    OR ("status" IN ('APPROVED', 'REJECTED') AND "decidedAt" IS NOT NULL AND length(btrim(coalesce("decisionReason", ''))) >= 8 AND (
          ("checkerKind" = 'STAFF' AND "makerKind" = 'STAFF' AND "checkerStaffId" IS NOT NULL
             AND ("checkerStaffId" <> "makerStaffId" OR "authorizationMode" = 'SUPER_ADMIN_SINGLE_ACTOR_V1')
             AND ("targetStaffId" IS NULL OR "checkerStaffId" <> "targetStaffId")
             AND "authorityKeyId" IS NULL AND "authoritySignatureHash" IS NULL)
          OR ("checkerKind" = 'RECOVERY_AUTHORITY' AND "emergency" = true AND "status" = 'APPROVED' AND "checkerStaffId" IS NULL
             AND "authorityKeyId" IS NOT NULL AND "authoritySignatureHash" ~ '^[0-9a-f]{64}$'
             AND ("makerAuthorityKeyId" IS NULL OR "makerAuthorityKeyId" <> "authorityKeyId"))
          OR ("checkerKind" = 'SINGLE_AUTHORIZER' AND "status" = 'APPROVED' AND "action" = 'STAFF_RECOVERY_COMPLETE'
             AND "targetType" = 'staff_account' AND "emergency" = false AND "authorityNotBefore" IS NULL
             AND "makerKind" = 'STAFF' AND "makerStaffId" IS NOT NULL AND "makerSessionId" IS NOT NULL
             AND "targetStaffId" IS NOT NULL AND "makerStaffId" <> "targetStaffId"
             AND "makerPermission" = 'staff.mfa.reset.request' AND "checkerPermission" = 'staff.mfa.reset.approve'
             AND "checkerStaffId" IS NULL AND "checkerSessionId" IS NULL
             AND "authorityKeyId" IS NULL AND "authoritySignatureHash" IS NULL
             AND "makerAuthorityKeyId" IS NULL AND "makerSignatureHash" IS NULL
             AND "decidedAt" = "createdAt" AND "executedAt" = "createdAt"
             AND coalesce("decisionDetails"->>'identityVerified', '') = 'true'
             AND coalesce("decisionDetails"->>'authorizerStepUpGrantId', '') ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$')))
    OR ("status" IN ('CANCELLED', 'EXPIRED', 'STALE') AND "checkerKind" IS NULL AND "checkerStaffId" IS NULL
        AND "executedAt" IS NULL AND "decidedAt" IS NOT NULL));

-- New mode is write-once and can be inserted only for an ACTIVE, unrestricted Super Admin. Mode changes never edit old
-- approval history or convert an existing standard request into a self-approval request.
CREATE FUNCTION "admin_approval_requests_single_actor_policy"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW."authorizationMode" NOT IN ('STANDARD_MAKER_CHECKER_V1', 'SUPER_ADMIN_SINGLE_ACTOR_V1') THEN
      RAISE EXCEPTION 'Unknown authorization mode' USING ERRCODE = '23514';
    END IF;
    IF NEW."authorizationMode" = 'SUPER_ADMIN_SINGLE_ACTOR_V1' AND (
         NEW."makerKind" <> 'STAFF' OR NEW."makerStaffId" IS NULL OR NEW."emergency" OR
         NOT EXISTS (SELECT 1 FROM "staff_accounts" s WHERE s."id" = NEW."makerStaffId" AND s."status" = 'ACTIVE'
                      AND s."recoveryReviewRequiredAt" IS NULL AND s."recoveryReviewAuthorizationId" IS NULL) OR
         NOT EXISTS (SELECT 1 FROM "staff_role_assignments" a WHERE a."staffAccountId" = NEW."makerStaffId"
                      AND a."roleKey" = 'SUPER_ADMIN' AND a."status" = 'ACTIVE') OR
         NEW."targetStaffId" = NEW."makerStaffId") THEN
      RAISE EXCEPTION 'Single-actor authorization requires an ACTIVE, unrestricted Super Admin maker who is not the affected party'
        USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW."authorizationMode" IS DISTINCT FROM OLD."authorizationMode" THEN
    RAISE EXCEPTION 'Approval authorization mode is immutable' USING ERRCODE = '55000';
  END IF;
  IF OLD."status" = 'PENDING' AND NEW."status" IN ('APPROVED', 'REJECTED')
     AND NEW."authorizationMode" = 'SUPER_ADMIN_SINGLE_ACTOR_V1' THEN
    IF NEW."checkerKind" <> 'STAFF' OR NEW."checkerStaffId" IS DISTINCT FROM OLD."makerStaffId"
       OR NOT public."admin_is_super_admin_single_actor_request"(OLD."id", NEW."checkerStaffId") THEN
      RAISE EXCEPTION 'A single-actor request must be decided by its same ACTIVE Super Admin maker'
        USING ERRCODE = '42501';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM "staff_sessions" ss WHERE ss."id" = NEW."checkerSessionId"
                    AND ss."staffAccountId" = NEW."checkerStaffId" AND ss."revokedAt" IS NULL
                    AND ss."mfaVerifiedAt" IS NOT NULL AND ss."recoveryCodeUsed" = false AND ss."absoluteExpiresAt" > NEW."decidedAt"
                    AND ss."idleExpiresAt" > NEW."decidedAt") THEN
      RAISE EXCEPTION 'Single-actor decision requires the maker''s live MFA session' USING ERRCODE = '42501';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "admin_approval_requests_single_actor_policy" BEFORE INSERT OR UPDATE ON "admin_approval_requests"
  FOR EACH ROW EXECUTE FUNCTION "admin_approval_requests_single_actor_policy"();

-- A1 role-definition approvals remain immutable and request-bound. Same-person approval is permitted only when the
-- executed request is the signed single-actor mode and the same maker is still an active Super Admin.
ALTER TABLE "staff_role_approvals" DROP CONSTRAINT "staff_role_approvals_maker_checker";
ALTER TABLE "staff_role_approvals"
  ADD CONSTRAINT "staff_role_approvals_maker_checker" CHECK (
    "kind" <> 'A2_MAKER_CHECKER' OR
    ("makerStaffId" IS NOT NULL AND "checkerStaffId" IS NOT NULL
      AND ("makerStaffId" <> "checkerStaffId" OR "approvalRequestId" IS NOT NULL)));
CREATE FUNCTION "staff_role_approvals_single_actor_policy"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."kind" = 'A2_MAKER_CHECKER' AND NEW."makerStaffId" = NEW."checkerStaffId"
     AND NOT public."admin_is_super_admin_single_actor_request"(NEW."approvalRequestId", NEW."makerStaffId") THEN
    RAISE EXCEPTION 'A same-actor role-definition approval requires its signed Super Admin single-actor request'
      USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "staff_role_approvals_single_actor_policy" BEFORE INSERT ON "staff_role_approvals"
  FOR EACH ROW EXECUTE FUNCTION "staff_role_approvals_single_actor_policy"();

-- A3 bank verification remains bound to the current approved owner-source snapshot and fresh step-up evidence. Only the
-- previously prohibited identity-independence comparison is relaxed for the same signed Super Admin single actor.
CREATE OR REPLACE FUNCTION "bank_account_records_integrity"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  acct_status TEXT;
  change_request RECORD;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Bank account records cannot be deleted' USING ERRCODE = '55000';
  END IF;
  SELECT "status"::text INTO acct_status FROM "investment_accounts" WHERE "id" = NEW."investmentAccountId" FOR UPDATE;
  IF TG_OP = 'INSERT' AND NOT FOUND THEN
    RETURN NEW;
  END IF;
  IF (TG_OP = 'INSERT' OR NEW."status" IS DISTINCT FROM OLD."status")
     AND (acct_status IS NULL OR acct_status NOT IN ('PENDING_ACTIVATION', 'SUSPENDED')) THEN
    RAISE EXCEPTION 'Bank details of account % change only while it is PENDING_ACTIVATION or SUSPENDED (status %; ACCOUNT_MUST_BE_SUSPENDED_FOR_BANK_CHANGE)',
      NEW."investmentAccountId", acct_status USING ERRCODE = '23514';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW."status" <> 'PENDING_VERIFICATION' OR NEW."version" <> 1 OR NEW."verifiedAt" IS NOT NULL OR NEW."supersededAt" IS NOT NULL THEN
      RAISE EXCEPTION 'A bank account record is created PENDING_VERIFICATION at version 1' USING ERRCODE = '23514';
    END IF;
    IF NOT "a3_bank_source_matches"(NEW."investmentAccountId", NEW."source", NEW."sourceRecordId", NEW."sourceVersion") THEN
      RAISE EXCEPTION 'Bank details for % must be adopted from the owner''s current approved source revision (BANK_SOURCE_CHANGED)', NEW."investmentAccountId" USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;
  IF (to_jsonb(NEW) - ARRAY['status', 'verifiedAt', 'verifiedByStaffId', 'verificationMethod', 'verificationReference', 'verificationNote',
                            'supersededAt', 'supersededByApprovalId', 'version', 'updatedAt', 'authzEvidence'])
     IS DISTINCT FROM (to_jsonb(OLD) - ARRAY['status', 'verifiedAt', 'verifiedByStaffId', 'verificationMethod', 'verificationReference', 'verificationNote',
                            'supersededAt', 'supersededByApprovalId', 'version', 'updatedAt', 'authzEvidence']) THEN
    RAISE EXCEPTION 'Bank account record % source, masked number and account are immutable', OLD."id" USING ERRCODE = '55000';
  END IF;
  IF NEW."version" <> OLD."version" + 1 OR NOT (
       (OLD."status" = 'PENDING_VERIFICATION' AND NEW."status" IN ('VERIFIED', 'REJECTED', 'SUPERSEDED'))
    OR (OLD."status" = 'VERIFIED' AND NEW."status" = 'SUPERSEDED')) THEN
    RAISE EXCEPTION 'Bank account record transition % -> % is not allowed', OLD."status", NEW."status" USING ERRCODE = '23514';
  END IF;
  IF OLD."verifiedAt" IS NOT NULL AND (NEW."verifiedAt" IS DISTINCT FROM OLD."verifiedAt" OR NEW."verifiedByStaffId" IS DISTINCT FROM OLD."verifiedByStaffId"
       OR NEW."verificationMethod" IS DISTINCT FROM OLD."verificationMethod" OR NEW."verificationReference" IS DISTINCT FROM OLD."verificationReference"
       OR NEW."verificationNote" IS DISTINCT FROM OLD."verificationNote") THEN
    RAISE EXCEPTION 'A recorded verification decision is immutable' USING ERRCODE = '55000';
  END IF;
  IF NEW."status" = 'VERIFIED' AND OLD."status" = 'PENDING_VERIFICATION'
     AND NOT "a3_bank_source_matches"(NEW."investmentAccountId", NEW."source", NEW."sourceRecordId", NEW."sourceVersion") THEN
    RAISE EXCEPTION 'Bank details % cannot be VERIFIED: the owner''s source changed after adoption (BANK_SOURCE_CHANGED)', NEW."id" USING ERRCODE = '23514';
  END IF;
  IF NEW."verifiedByStaffId" IS NOT NULL AND OLD."verifiedByStaffId" IS NULL THEN
    SELECT r."authorizationMode", r."makerStaffId", r."checkerStaffId"
      INTO change_request FROM "admin_approval_requests" r WHERE r."id" = NEW."changeApprovalId";
    IF FOUND AND change_request."authorizationMode" = 'SUPER_ADMIN_SINGLE_ACTOR_V1' THEN
      IF NEW."verifiedByStaffId" IS DISTINCT FROM change_request."makerStaffId"
         OR (change_request."checkerStaffId" IS NOT NULL AND change_request."checkerStaffId" IS DISTINCT FROM NEW."verifiedByStaffId")
         OR NOT public."admin_is_super_admin_single_actor_request"(NEW."changeApprovalId", NEW."verifiedByStaffId") THEN
        RAISE EXCEPTION 'A single-actor bank verification must be performed by its same ACTIVE Super Admin maker'
          USING ERRCODE = '42501';
      END IF;
    ELSIF FOUND AND (change_request."makerStaffId" = NEW."verifiedByStaffId" OR change_request."checkerStaffId" = NEW."verifiedByStaffId") THEN
      RAISE EXCEPTION 'The verifier of bank details must be independent of the change maker and checker' USING ERRCODE = '42501';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

-- The current runtime catalogue also requires a verification for WHT authorization and correction; include those two
-- governed A5 actions in the same insert-only, request/version/hash-bound evidence table (no earlier history is changed).
ALTER TABLE "money_flow_verifications" DROP CONSTRAINT "money_flow_verifications_action";
ALTER TABLE "money_flow_verifications"
  ADD CONSTRAINT "money_flow_verifications_action" CHECK ("action" IN (
    'INVESTMENT_REDEMPTION', 'INVESTMENT_ROLLOVER', 'MATURITY_SETTLEMENT', 'INTEREST_PAYMENT_SETTLEMENT',
    'TRANSACTION_REVERSE', 'LEDGER_ADJUSTMENT', 'WHT_REMITTANCE_AUTHORIZE', 'WHT_REMITTANCE_CORRECTION'));

-- A4/A5 money-flow verification stays insert-only and request/version/hash-bound. The requester's actual Super Admin
-- identity may occupy the verification stage only in its matching signed single-actor mode.
ALTER TABLE "money_flow_verifications" DROP CONSTRAINT "money_flow_verifications_independent";
CREATE FUNCTION "money_flow_verifications_single_actor_policy"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  req RECORD;
BEGIN
  IF TG_OP <> 'INSERT' THEN
    RAISE EXCEPTION 'money-flow verifications are insert-only' USING ERRCODE = '55000';
  END IF;
  SELECT r."authorizationMode", r."makerStaffId" INTO req
    FROM "admin_approval_requests" r WHERE r."id" = NEW."approvalRequestId";
  IF NOT FOUND THEN
    RAISE EXCEPTION 'APPROVAL_REQUEST_STALE: money-flow request is missing' USING ERRCODE = '23514';
  END IF;
  IF req."authorizationMode" = 'SUPER_ADMIN_SINGLE_ACTOR_V1' THEN
    IF NEW."verifierStaffId" IS DISTINCT FROM req."makerStaffId"
       OR NOT public."admin_is_super_admin_single_actor_request"(NEW."approvalRequestId", NEW."verifierStaffId") THEN
      RAISE EXCEPTION 'A single-actor money-flow verification must use the same ACTIVE Super Admin maker'
        USING ERRCODE = '42501';
    END IF;
  ELSIF NEW."verifierStaffId" = NEW."makerStaffId" THEN
    RAISE EXCEPTION 'The verifier of money flow must be independent of the request maker' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "money_flow_verifications_single_actor_policy" BEFORE INSERT ON "money_flow_verifications"
  FOR EACH ROW EXECUTE FUNCTION "money_flow_verifications_single_actor_policy"();

-- Three-person verification remains mandatory for exactly the existing money-flow action set. In single-actor mode,
-- the evidence must still bind request id/action/version/hash/maker, and verifier/checker/maker are explicitly the same
-- active Super Admin. All other requests continue to require a distinct third verifier.
CREATE OR REPLACE FUNCTION "admin_approval_requests_three_person"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  money_actions TEXT[] := ARRAY[
    'INVESTMENT_REDEMPTION', 'INVESTMENT_ROLLOVER', 'MATURITY_SETTLEMENT', 'INTEREST_PAYMENT_SETTLEMENT',
    'TRANSACTION_REVERSE', 'LEDGER_ADJUSTMENT', 'WHT_REMITTANCE_AUTHORIZE', 'WHT_REMITTANCE_CORRECTION'];
BEGIN
  IF NEW."status" = 'APPROVED' AND OLD."status" IS DISTINCT FROM 'APPROVED' AND NEW."action" = ANY (money_actions) THEN
    IF NEW."authorizationMode" = 'SUPER_ADMIN_SINGLE_ACTOR_V1' THEN
      IF NEW."checkerStaffId" IS DISTINCT FROM NEW."makerStaffId"
         OR NOT public."admin_is_super_admin_single_actor_request"(NEW."id", NEW."checkerStaffId")
         OR NOT EXISTS (SELECT 1 FROM "money_flow_verifications" v
                         WHERE v."approvalRequestId" = NEW."id" AND v."action" = NEW."action"
                           AND v."requestVersion" = OLD."version" AND v."requestPayloadHash" = NEW."payloadHash"
                           AND v."makerStaffId" IS NOT DISTINCT FROM NEW."makerStaffId"
                           AND v."verifierStaffId" = NEW."checkerStaffId") THEN
        RAISE EXCEPTION 'SUPER_ADMIN_SINGLE_ACTOR_VERIFICATION_REQUIRED: % needs the same Super Admin maker/verifier/approver and matching verification', NEW."action"
          USING ERRCODE = '42501';
      END IF;
    ELSIF NOT EXISTS (SELECT 1 FROM "money_flow_verifications" v
                       WHERE v."approvalRequestId" = NEW."id" AND v."action" = NEW."action"
                         AND v."requestVersion" = OLD."version" AND v."requestPayloadHash" = NEW."payloadHash"
                         AND v."makerStaffId" IS NOT DISTINCT FROM NEW."makerStaffId"
                         AND NEW."checkerStaffId" IS NOT NULL
                         AND v."verifierStaffId" <> NEW."makerStaffId" AND v."verifierStaffId" <> NEW."checkerStaffId") THEN
      RAISE EXCEPTION 'INDEPENDENT_VERIFICATION_REQUIRED: % needs a verification by a third person before approval', NEW."action" USING ERRCODE = '42501';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

-- A4/A5 insert-only financial outcomes keep their immutable requester/approver identities. Equal IDs are accepted only
-- when the rows are tied to this signed single-actor approval request. All amount, arithmetic, product, policy, payload,
-- ledger and ownership checks continue to run in the original integrity functions.
ALTER TABLE "investment_redemptions" DROP CONSTRAINT "investment_redemptions_independent";
CREATE FUNCTION "investment_redemptions_single_actor_policy"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."requestedByStaffId" = NEW."approvedByStaffId"
     AND NOT public."admin_is_super_admin_single_actor_request"(NEW."approvalRequestId", NEW."approvedByStaffId") THEN
    RAISE EXCEPTION 'A redemption may use one actor only under its signed Super Admin single-actor request' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "investment_redemptions_single_actor_policy" BEFORE INSERT ON "investment_redemptions"
  FOR EACH ROW EXECUTE FUNCTION "investment_redemptions_single_actor_policy"();

ALTER TABLE "investment_rollovers" DROP CONSTRAINT "investment_rollovers_independent";
CREATE FUNCTION "investment_rollovers_single_actor_policy"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."consentCapturedByStaffId" = NEW."consentVerifiedByStaffId"
     AND NOT public."admin_is_super_admin_single_actor_request"(NEW."approvalRequestId", NEW."consentVerifiedByStaffId") THEN
    RAISE EXCEPTION 'A rollover may use one actor only under its signed Super Admin single-actor request' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "investment_rollovers_single_actor_policy" BEFORE INSERT ON "investment_rollovers"
  FOR EACH ROW EXECUTE FUNCTION "investment_rollovers_single_actor_policy"();

-- A7 notification settings and A8/A9 export/settings records preserve the separate requester/approver columns while
-- permitting the same actual actor only where the linked request's single-actor policy authorizes it.
ALTER TABLE "notification_settings_versions" DROP CONSTRAINT "notification_settings_versions_independent";
CREATE FUNCTION "notification_settings_versions_single_actor_policy"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  approval RECORD;
BEGIN
  SELECT * INTO approval FROM "admin_approval_requests" r WHERE r."id" = NEW."approvalRequestId";
  IF approval."id" IS NULL OR approval."status" <> 'APPROVED' OR approval."executedAt" IS NULL
     OR approval."action" <> 'NOTIFICATION_SETTINGS_CHANGE' OR approval."targetType" <> 'notification_settings'
     OR approval."targetId" <> 'global' OR approval."targetVersion" <> NEW."versionNo" - 1
     OR approval."makerStaffId" IS DISTINCT FROM NEW."requestedByStaffId"
     OR approval."checkerStaffId" IS DISTINCT FROM NEW."approvedByStaffId"
     OR approval."payload" -> 'settings' IS DISTINCT FROM NEW."settings" THEN
    RAISE EXCEPTION 'Notification settings rows must mirror the exact executed approval, version and settings payload' USING ERRCODE = '23514';
  END IF;
  IF approval."authorizationMode" = 'SUPER_ADMIN_SINGLE_ACTOR_V1' THEN
    IF NEW."requestedByStaffId" IS DISTINCT FROM NEW."approvedByStaffId"
       OR NOT public."admin_is_super_admin_single_actor_request"(approval."id", NEW."approvedByStaffId") THEN
      RAISE EXCEPTION 'Single-actor notification settings must use the same ACTIVE Super Admin maker and approver' USING ERRCODE = '42501';
    END IF;
  ELSIF NEW."requestedByStaffId" = NEW."approvedByStaffId" THEN
    RAISE EXCEPTION 'Notification settings require independent staff unless the signed Super Admin single-actor policy applies' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "notification_settings_versions_single_actor_policy" BEFORE INSERT ON "notification_settings_versions"
  FOR EACH ROW EXECUTE FUNCTION "notification_settings_versions_single_actor_policy"();

ALTER TABLE "report_export_jobs" DROP CONSTRAINT "report_export_jobs_independent";
CREATE FUNCTION "report_export_jobs_single_actor_policy"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."requestedByStaffId" = NEW."approvedByStaffId"
     AND NOT public."admin_is_super_admin_single_actor_request"(NEW."approvalRequestId", NEW."approvedByStaffId") THEN
    RAISE EXCEPTION 'Export jobs require independent staff unless the signed Super Admin single-actor policy applies' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "report_export_jobs_single_actor_policy" BEFORE INSERT ON "report_export_jobs"
  FOR EACH ROW EXECUTE FUNCTION "report_export_jobs_single_actor_policy"();

ALTER TABLE "admin_setting_versions" DROP CONSTRAINT "admin_setting_versions_independent";
CREATE FUNCTION "admin_setting_versions_single_actor_policy"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."requestedByStaffId" = NEW."approvedByStaffId"
     AND NOT public."admin_is_super_admin_single_actor_request"(NEW."approvalRequestId", NEW."approvedByStaffId") THEN
    RAISE EXCEPTION 'Admin setting versions require independent staff unless the signed Super Admin single-actor policy applies' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "admin_setting_versions_single_actor_policy" BEFORE INSERT ON "admin_setting_versions"
  FOR EACH ROW EXECUTE FUNCTION "admin_setting_versions_single_actor_policy"();

-- A7 template approval keeps the normal author/checker separation. The signed single-actor exception binds the
-- immutable template-version author, approval-request maker, decision checker and currently active Super Admin.
CREATE OR REPLACE FUNCTION "notification_template_versions_integrity"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  cat TEXT;
  aud TEXT;
  nxt INT;
  approval RECORD;
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'template versions are never deleted' USING ERRCODE = '55000'; END IF;
  SELECT t."category", t."audience" INTO cat, aud FROM "notification_templates" t WHERE t."id" = NEW."templateId";
  IF cat IS NULL THEN RAISE EXCEPTION 'unknown template' USING ERRCODE = '23503'; END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW."status" <> 'DRAFT' OR NEW."approvedAt" IS NOT NULL OR NEW."approvalRequestId" IS NOT NULL OR NEW."approvedByStaffId" IS NOT NULL THEN
      RAISE EXCEPTION 'a template version is created as DRAFT' USING ERRCODE = '23514';
    END IF;
    SELECT COALESCE(max("versionNo"), 0) + 1 INTO nxt FROM "notification_template_versions" WHERE "templateId" = NEW."templateId";
    IF NEW."versionNo" <> nxt THEN RAISE EXCEPTION 'template versions are numbered 1..n without gaps (expected %)', nxt USING ERRCODE = '23514'; END IF;
    IF aud = 'STAFF' AND NEW."channels" <> ARRAY['IN_APP']::VARCHAR(8)[] THEN
      RAISE EXCEPTION 'staff notifications are in-app only' USING ERRCODE = '23514';
    END IF;
    NEW."contentHash" := "a7_template_content_hash"(NEW."templateId", cat, NEW."versionNo", NEW."channels"::text[], NEW."subject", NEW."bodyText",
                                                    NEW."inAppTitle", NEW."inAppBody", NEW."ctaUrl", NEW."variables"::text[]);
    RETURN NEW;
  END IF;
  IF (to_jsonb(NEW) - ARRAY['status', 'approvalRequestId', 'approvedByStaffId', 'approvedAt', 'updatedAt', 'authzEvidence'])
     IS DISTINCT FROM (to_jsonb(OLD) - ARRAY['status', 'approvalRequestId', 'approvedByStaffId', 'approvedAt', 'updatedAt', 'authzEvidence']) THEN
    RAISE EXCEPTION 'template version % content is immutable (create a new version)', OLD."id" USING ERRCODE = '55000';
  END IF;
  IF NOT ((OLD."status" = 'DRAFT' AND NEW."status" = 'APPROVED') OR (OLD."status" = 'APPROVED' AND NEW."status" = 'SUPERSEDED')) THEN
    RAISE EXCEPTION 'template version status % -> % is not allowed', OLD."status", NEW."status" USING ERRCODE = '23514';
  END IF;
  IF OLD."status" = 'APPROVED' AND (NEW."approvalRequestId" IS DISTINCT FROM OLD."approvalRequestId" OR NEW."approvedAt" IS DISTINCT FROM OLD."approvedAt"
                                   OR NEW."approvedByStaffId" IS DISTINCT FROM OLD."approvedByStaffId") THEN
    RAISE EXCEPTION 'approval facts are immutable' USING ERRCODE = '55000';
  END IF;
  IF NEW."status" = 'APPROVED' THEN
    IF NEW."approvedByStaffId" IS NULL THEN
      RAISE EXCEPTION 'a template version approval records its actual checker' USING ERRCODE = '23514';
    END IF;
    SELECT * INTO approval FROM "admin_approval_requests" r WHERE r."id" = NEW."approvalRequestId";
    IF approval."id" IS NOT NULL AND approval."authorizationMode" = 'SUPER_ADMIN_SINGLE_ACTOR_V1' THEN
      IF approval."status" <> 'APPROVED' OR approval."executedAt" IS NULL OR approval."action" <> 'NOTIFICATION_TEMPLATE_APPROVE'
         OR approval."targetType" <> 'notification_template_version' OR approval."targetId" <> NEW."id"::text
         OR approval."makerStaffId" IS DISTINCT FROM NEW."createdByStaffId"
         OR approval."checkerStaffId" IS DISTINCT FROM NEW."approvedByStaffId"
         OR approval."checkerStaffId" IS DISTINCT FROM approval."makerStaffId"
         OR NOT public."admin_is_super_admin_single_actor_request"(approval."id", NEW."approvedByStaffId") THEN
        RAISE EXCEPTION 'single-actor template approval must bind the same active Super Admin author, maker and checker'
          USING ERRCODE = '42501';
      END IF;
    ELSIF NEW."approvedByStaffId" IS NOT DISTINCT FROM NEW."createdByStaffId" THEN
      RAISE EXCEPTION 'a template version is approved by a person other than its author' USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

-- A7 campaign publication is a distinct, step-up-protected action after approval. A normal request keeps its
-- author/publisher separation; a single-actor request binds the draft author, immutable version author, approval maker,
-- approval checker and publisher to the same still-active Super Admin. Marketing-delivery gates are unchanged.
CREATE OR REPLACE FUNCTION "notification_requests_integrity"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v RECORD;
  approval RECORD;
  ok BOOLEAN;
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'notification requests are never deleted (cancel them)' USING ERRCODE = '55000'; END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW."status" <> 'DRAFT' OR NEW."version" <> 1 OR NEW."currentVersionId" IS NOT NULL OR NEW."approvalRequestId" IS NOT NULL OR NEW."approvedAt" IS NOT NULL
       OR NEW."publishedAt" IS NOT NULL OR NEW."fanoutStartedAt" IS NOT NULL OR NEW."recipientCount" IS NOT NULL THEN
      RAISE EXCEPTION 'a request is created DRAFT, version 1, without versions or approval' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW."id" <> OLD."id" OR NEW."kind" <> OLD."kind" OR NEW."reference" <> OLD."reference" OR NEW."createdByStaffId" <> OLD."createdByStaffId" OR NEW."createdAt" <> OLD."createdAt" THEN
    RAISE EXCEPTION 'request identity is immutable' USING ERRCODE = '55000';
  END IF;
  IF NEW."currentVersionId" IS DISTINCT FROM OLD."currentVersionId" THEN
    IF OLD."status" <> 'DRAFT' THEN RAISE EXCEPTION 'the content of a request is frozen after approval' USING ERRCODE = '55000'; END IF;
    SELECT * INTO v FROM "notification_request_versions" WHERE "id" = NEW."currentVersionId";
    IF v."id" IS NULL OR v."requestId" <> NEW."id" THEN RAISE EXCEPTION 'current version must belong to this request' USING ERRCODE = '23514'; END IF;
  END IF;
  ok := (OLD."status" = NEW."status")
     OR (OLD."status" = 'DRAFT' AND NEW."status" IN ('SCHEDULED', 'APPROVED', 'CANCELLED'))
     OR (OLD."status" = 'APPROVED' AND NEW."status" IN ('SCHEDULED', 'CANCELLED'))
     OR (OLD."status" = 'SCHEDULED' AND NEW."status" IN ('DISPATCHING', 'CANCELLED'))
     OR (OLD."status" = 'DISPATCHING' AND NEW."status" IN ('COMPLETED', 'CANCELLED'));
  IF NOT ok OR OLD."status" IN ('COMPLETED', 'CANCELLED') THEN
    RAISE EXCEPTION 'request status % -> % is not allowed', OLD."status", NEW."status" USING ERRCODE = '23514';
  END IF;
  IF OLD."status" = 'DRAFT' AND NEW."status" IN ('SCHEDULED', 'APPROVED') THEN
    SELECT * INTO v FROM "notification_request_versions" WHERE "id" = NEW."approvedVersionId";
    IF NEW."approvalRequestId" IS NULL OR NEW."approvedAt" IS NULL OR v."id" IS NULL OR v."id" <> NEW."currentVersionId"
       OR v."bindingHash" <> NEW."approvedBindingHash" OR NEW."scheduledFor" IS DISTINCT FROM v."scheduledFor" THEN
      RAISE EXCEPTION 'approval binds the current version, its binding hash and schedule' USING ERRCODE = '23514';
    END IF;
    SELECT * INTO approval FROM "admin_approval_requests" r WHERE r."id" = NEW."approvalRequestId";
    IF approval."id" IS NULL OR approval."status" <> 'APPROVED' OR approval."executedAt" IS NULL
       OR approval."targetType" <> 'notification_request' OR approval."targetId" <> NEW."id"::text
       OR approval."action" <> (CASE NEW."kind" WHEN 'CAMPAIGN' THEN 'CAMPAIGN_APPROVE' ELSE 'NOTIFICATION_SEND' END) THEN
      RAISE EXCEPTION 'a notification transition requires its exact executed approval request' USING ERRCODE = '23514';
    END IF;
    IF approval."authorizationMode" = 'SUPER_ADMIN_SINGLE_ACTOR_V1'
       AND (approval."makerStaffId" IS DISTINCT FROM NEW."createdByStaffId"
            OR approval."checkerStaffId" IS DISTINCT FROM approval."makerStaffId"
            OR v."createdByStaffId" IS DISTINCT FROM approval."makerStaffId"
            OR NOT public."admin_is_super_admin_single_actor_request"(approval."id", approval."checkerStaffId")) THEN
      RAISE EXCEPTION 'single-actor notification approval must bind the same active Super Admin draft author, version author, maker and checker'
        USING ERRCODE = '42501';
    END IF;
  ELSIF NEW."approvedVersionId" IS DISTINCT FROM OLD."approvedVersionId" OR NEW."approvedBindingHash" IS DISTINCT FROM OLD."approvedBindingHash"
     OR NEW."approvalRequestId" IS DISTINCT FROM OLD."approvalRequestId" OR NEW."approvedAt" IS DISTINCT FROM OLD."approvedAt" THEN
    RAISE EXCEPTION 'approval facts are written once, by the approval' USING ERRCODE = '55000';
  END IF;
  IF OLD."status" <> 'DRAFT' AND NEW."scheduledFor" IS DISTINCT FROM OLD."scheduledFor" THEN
    RAISE EXCEPTION 'the schedule is frozen by the approval' USING ERRCODE = '55000';
  END IF;
  IF OLD."status" = 'APPROVED' AND NEW."status" = 'SCHEDULED' THEN
    IF NEW."publishedAt" IS NULL OR NEW."publishedByStaffId" IS NULL THEN
      RAISE EXCEPTION 'publication requires a timestamp and actual staff actor' USING ERRCODE = '23514';
    END IF;
    SELECT * INTO approval FROM "admin_approval_requests" r WHERE r."id" = NEW."approvalRequestId";
    IF approval."id" IS NULL OR approval."status" <> 'APPROVED' OR approval."executedAt" IS NULL
       OR approval."action" <> 'CAMPAIGN_APPROVE' OR approval."targetType" <> 'notification_request'
       OR approval."targetId" <> NEW."id"::text THEN
      RAISE EXCEPTION 'campaign publication requires its exact executed approval request' USING ERRCODE = '23514';
    END IF;
    IF approval."authorizationMode" = 'SUPER_ADMIN_SINGLE_ACTOR_V1' THEN
      SELECT * INTO v FROM "notification_request_versions" WHERE "id" = NEW."approvedVersionId";
      IF NEW."kind" <> 'CAMPAIGN' OR NEW."publishedByStaffId" IS DISTINCT FROM approval."makerStaffId"
         OR NEW."createdByStaffId" IS DISTINCT FROM approval."makerStaffId"
         OR v."id" IS NULL OR v."createdByStaffId" IS DISTINCT FROM approval."makerStaffId"
         OR approval."checkerStaffId" IS DISTINCT FROM NEW."publishedByStaffId"
         OR NOT public."admin_is_super_admin_single_actor_request"(approval."id", NEW."publishedByStaffId") THEN
        RAISE EXCEPTION 'single-actor campaign publication must use the same active Super Admin for authoring, request, approval and publication'
          USING ERRCODE = '42501';
      END IF;
    ELSIF NEW."publishedByStaffId" = NEW."createdByStaffId" THEN
      RAISE EXCEPTION 'a campaign is published by a person other than its author' USING ERRCODE = '23514';
    END IF;
  END IF;
  IF (NEW."publishedAt" IS DISTINCT FROM OLD."publishedAt" OR NEW."publishedByStaffId" IS DISTINCT FROM OLD."publishedByStaffId")
     AND NOT (OLD."status" = 'APPROVED' AND NEW."status" = 'SCHEDULED') THEN
    RAISE EXCEPTION 'publication facts are written once, by the publication' USING ERRCODE = '55000';
  END IF;
  IF NEW."version" <> OLD."version" + 1 AND NOT (OLD."status" IN ('SCHEDULED', 'DISPATCHING') AND NEW."status" IN ('DISPATCHING', 'COMPLETED', 'SCHEDULED') AND NEW."version" = OLD."version") THEN
    RAISE EXCEPTION 'request version must advance by one (dispatch progress keeps it)' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

-- A2-FAS: bind the new immutable authorizationMode to the same one-use HMAC evidence already required for request
-- creation and approval. The runtime DB role still has no access to the verifier key/schema.
CREATE OR REPLACE FUNCTION "admin_authz"."guard_admin_approval_requests"() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  claim JSONB;
BEGIN
  IF TG_OP = 'INSERT' THEN
    claim := "admin_authz"."accept_evidence"(TG_TABLE_NAME, 'I', NEW."id"::text, to_jsonb(NEW),
      ARRAY['action', 'targetType', 'targetId', 'targetStaffId', 'targetVersion', 'payloadHash', 'makerKind', 'makerStaffId', 'makerSessionId',
            'makerAuthorityKeyId', 'makerSignatureHash', 'makerPermission', 'checkerPermission', 'authorizationMode', 'emergency', 'expiresAt'],
      ARRAY['expiresAt'], ARRAY[]::TEXT[], NEW."authzEvidence");
    IF NEW."authorizationMode" = 'SUPER_ADMIN_SINGLE_ACTOR_V1' AND (
         NEW."makerKind" <> 'STAFF' OR NEW."makerStaffId" IS NULL OR NEW."emergency" OR
         NOT EXISTS (SELECT 1 FROM public."staff_accounts" s WHERE s."id" = NEW."makerStaffId" AND s."status" = 'ACTIVE'
                      AND s."recoveryReviewRequiredAt" IS NULL AND s."recoveryReviewAuthorizationId" IS NULL) OR
         NOT EXISTS (SELECT 1 FROM public."staff_role_assignments" a WHERE a."staffAccountId" = NEW."makerStaffId"
                      AND a."roleKey" = 'SUPER_ADMIN' AND a."status" = 'ACTIVE') OR NEW."targetStaffId" = NEW."makerStaffId") THEN
      RAISE EXCEPTION 'AUTHZ_BOUNDARY: single-actor mode requires an ACTIVE, unrestricted Super Admin maker who is not the affected party'
        USING ERRCODE = '42501';
    END IF;
    IF NEW."makerKind" = 'STAFF' AND NOT EXISTS (
         SELECT 1 FROM public."staff_step_up_grants" g
          WHERE g."id"::text = claim -> 'x' ->> 'makerGrant' AND g."staffAccountId" = NEW."makerStaffId" AND g."sessionId" = NEW."makerSessionId"
            AND (g."operation" = 'governance.request.' || NEW."action"
                 OR (NEW."action" = 'STAFF_RECOVERY_COMPLETE' AND g."operation" = 'governance.recovery.authorize'))
            AND g."payloadHash" = NEW."payloadHash" AND g."consumedAt" IS NOT NULL
            AND g."targetVersion" = NEW."targetVersion"
            AND ((NEW."action" = 'STAFF_INVITE' AND g."targetType" = 'staff_directory' AND g."targetId" = 'invite')
                 OR (NEW."action" <> 'STAFF_INVITE' AND g."targetType" = NEW."targetType" AND g."targetId" = NEW."targetId"))) THEN
      RAISE EXCEPTION 'AUTHZ_BOUNDARY: a staff-made approval request must be backed by the maker''s consumed step-up grant' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW."status" = 'APPROVED' AND OLD."status" IS DISTINCT FROM 'APPROVED' THEN
    IF NEW."authzEvidence" IS NOT DISTINCT FROM OLD."authzEvidence" THEN
      RAISE EXCEPTION 'AUTHZ_EVIDENCE_REQUIRED: approving request % needs fresh checker evidence', OLD."id" USING ERRCODE = '42501';
    END IF;
    claim := "admin_authz"."accept_evidence"(TG_TABLE_NAME, 'U', NEW."id"::text, to_jsonb(NEW),
      ARRAY['status', 'checkerKind', 'checkerStaffId', 'checkerSessionId', 'authorizationMode', 'authorityKeyId', 'authoritySignatureHash', 'decidedAt'],
      ARRAY['decidedAt'], ARRAY[]::TEXT[], NEW."authzEvidence");
    IF NEW."authorizationMode" = 'SUPER_ADMIN_SINGLE_ACTOR_V1'
       AND (NEW."checkerKind" <> 'STAFF' OR NEW."checkerStaffId" IS DISTINCT FROM NEW."makerStaffId"
            OR NOT public."admin_is_super_admin_single_actor_request"(OLD."id", NEW."checkerStaffId")) THEN
      RAISE EXCEPTION 'AUTHZ_BOUNDARY: this single-actor approval must be the same ACTIVE Super Admin maker'
        USING ERRCODE = '42501';
    END IF;
    IF NEW."checkerKind" = 'STAFF' AND NOT EXISTS (
         SELECT 1 FROM public."staff_step_up_grants" g
          WHERE g."id"::text = claim -> 'x' ->> 'checkerGrant' AND g."staffAccountId" = NEW."checkerStaffId"
            AND g."sessionId" = NEW."checkerSessionId" AND g."operation" = 'governance.approve'
            AND g."targetType" = 'admin_approval_request' AND g."targetId" = NEW."id"::text AND g."targetVersion" = OLD."version"
            AND g."consumedAt" IS NOT NULL) THEN
      RAISE EXCEPTION 'AUTHZ_BOUNDARY: a maker-checker approval must be backed by the checker''s consumed step-up grant for this request'
        USING ERRCODE = '42501';
    END IF;
    IF NEW."checkerKind" = 'SINGLE_AUTHORIZER' AND NOT EXISTS (
         SELECT 1 FROM public."staff_step_up_grants" g
          WHERE g."id"::text = claim -> 'x' ->> 'authorizerGrant' AND g."id"::text = NEW."decisionDetails" ->> 'authorizerStepUpGrantId'
            AND g."staffAccountId" = NEW."makerStaffId" AND g."sessionId" = NEW."makerSessionId"
            AND g."operation" = 'governance.recovery.authorize' AND g."targetType" = 'staff_account' AND g."targetId" = NEW."targetId"
            AND g."targetVersion" = NEW."targetVersion" AND g."payloadHash" = NEW."payloadHash"
            AND g."consumedAt" IS NOT NULL) THEN
      RAISE EXCEPTION 'AUTHZ_BOUNDARY: an independent recovery authorization must be backed by the authorizer''s consumed step-up grant'
        USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW."authzEvidence" IS DISTINCT FROM OLD."authzEvidence" THEN
    RAISE EXCEPTION 'AUTHZ_BOUNDARY: approval evidence of % can only change when it is approved', OLD."id" USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;

-- Migration 1–31's staff_super_admin_forbidden_permissions() remains unchanged. Its role-definition deny-list stays
-- active while the full-authority release gate is OFF; when ON, PermissionResolver supplies the full catalogue directly
-- from the built-in SUPER_ADMIN assignment, without writing an editable role definition.

-- Restrict the single-actor authorization predicate.
REVOKE ALL ON FUNCTION public.admin_is_super_admin_single_actor_request(UUID, UUID) FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'starfetch_authz') THEN
    GRANT EXECUTE ON FUNCTION public.admin_is_super_admin_single_actor_request(UUID, UUID) TO starfetch_authz;
  END IF;
END;
$$;
