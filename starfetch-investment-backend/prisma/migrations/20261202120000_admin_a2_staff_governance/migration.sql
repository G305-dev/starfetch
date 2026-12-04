-- ═════════════════════════════════════════════════════════════════════════════
-- Admin Phase A2: staff governance (decision register A2-01…A2-12).
--
-- Forward-only and additive. It touches ONLY admin/staff tables. No investor,
-- financial or KYC table is changed, and no staff account is created.
-- Existing rows (2 bootstrap Super Admins, the approved Super Admin
-- definition, factors, sessions, recovery authorizations, audit chain) are
-- preserved unchanged.
--
-- After applying, re-run docs/admin/sql/ADMIN_A2_DB_PRIVILEGES.sql as the owner.
-- ═════════════════════════════════════════════════════════════════════════════

-- ── 1. Maker-checker approval requests (A2-01) ───────────────────────────────
CREATE TABLE "admin_approval_requests" (
    "id"                     UUID NOT NULL,
    "action"                 VARCHAR(60) NOT NULL,
    "targetType"             VARCHAR(60) NOT NULL,
    "targetId"               VARCHAR(80) NOT NULL,
    "targetStaffId"          UUID,
    "targetVersion"          INTEGER NOT NULL,
    "payload"                JSONB NOT NULL,
    "payloadHash"            CHAR(64) NOT NULL,
    "reason"                 VARCHAR(2000) NOT NULL,
    "makerKind"              VARCHAR(24) NOT NULL DEFAULT 'STAFF',
    "makerStaffId"           UUID,
    "makerAuthorityKeyId"    VARCHAR(64),
    "makerSignatureHash"     CHAR(64),
    "makerSessionId"         UUID,
    "makerPermission"        VARCHAR(128) NOT NULL,
    "checkerPermission"      VARCHAR(128) NOT NULL,
    "idempotencyKey"         VARCHAR(64) NOT NULL,
    "status"                 VARCHAR(16) NOT NULL DEFAULT 'PENDING',
    "version"                INTEGER NOT NULL DEFAULT 1,
    "emergency"              BOOLEAN NOT NULL DEFAULT false,
    "authorityNotBefore"     TIMESTAMPTZ(3),
    "checkerKind"            VARCHAR(24),
    "checkerStaffId"         UUID,
    "checkerSessionId"       UUID,
    "authorityKeyId"         VARCHAR(64),
    "authoritySignatureHash" CHAR(64),
    "decisionReason"         VARCHAR(2000),
    "decisionDetails"        JSONB,
    "decidedAt"              TIMESTAMPTZ(3),
    "executedAt"             TIMESTAMPTZ(3),
    "executionResult"        JSONB,
    "expiresAt"              TIMESTAMPTZ(3) NOT NULL,
    "createdAt"              TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "admin_approval_requests_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "admin_approval_requests_makerStaffId_idempotencyKey_key" ON "admin_approval_requests"("makerStaffId", "idempotencyKey");
CREATE UNIQUE INDEX "admin_approval_requests_authoritySignatureHash_key" ON "admin_approval_requests"("authoritySignatureHash");
-- A2-06 replay protection: a recovery-authority signature (maker or checker) can be used once only.
CREATE UNIQUE INDEX "admin_approval_requests_makerSignatureHash_key" ON "admin_approval_requests"("makerSignatureHash");
CREATE INDEX "admin_approval_requests_status_createdAt_idx" ON "admin_approval_requests"("status", "createdAt");
CREATE INDEX "admin_approval_requests_targetStaffId_createdAt_idx" ON "admin_approval_requests"("targetStaffId", "createdAt");
CREATE INDEX "admin_approval_requests_makerStaffId_createdAt_idx" ON "admin_approval_requests"("makerStaffId", "createdAt");

ALTER TABLE "admin_approval_requests" ADD CONSTRAINT "admin_approval_requests_targetStaffId_fkey" FOREIGN KEY ("targetStaffId") REFERENCES "staff_accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "admin_approval_requests" ADD CONSTRAINT "admin_approval_requests_makerStaffId_fkey" FOREIGN KEY ("makerStaffId") REFERENCES "staff_accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "admin_approval_requests" ADD CONSTRAINT "admin_approval_requests_checkerStaffId_fkey" FOREIGN KEY ("checkerStaffId") REFERENCES "staff_accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "admin_approval_requests"
  ADD CONSTRAINT "admin_approval_requests_action" CHECK ("action" IN (
    'STAFF_INVITE', 'STAFF_INVITATION_REISSUE', 'STAFF_INVITATION_REVOKE',
    'STAFF_SUSPEND', 'STAFF_REINSTATE', 'STAFF_OFFBOARD', 'STAFF_SESSIONS_REVOKE',
    'STAFF_MFA_RESET', 'STAFF_RECOVERY_COMPLETE',
    'STAFF_ROLE_GRANT', 'STAFF_ROLE_REVOKE', 'ROLE_DEFINITION_CHANGE')),
  ADD CONSTRAINT "admin_approval_requests_status" CHECK ("status" IN ('PENDING', 'APPROVED', 'REJECTED', 'CANCELLED', 'EXPIRED', 'STALE')),
  ADD CONSTRAINT "admin_approval_requests_target_type" CHECK ("targetType" IN ('staff_account', 'staff_role')),
  ADD CONSTRAINT "admin_approval_requests_reason" CHECK (length(btrim("reason")) BETWEEN 8 AND 2000),
  ADD CONSTRAINT "admin_approval_requests_payload_hash" CHECK ("payloadHash" ~ '^[0-9a-f]{64}$'),
  ADD CONSTRAINT "admin_approval_requests_idempotency" CHECK ("idempotencyKey" ~ '^[A-Za-z0-9_-]{16,64}$'),
  ADD CONSTRAINT "admin_approval_requests_ttl" CHECK ("expiresAt" > "createdAt" AND "expiresAt" <= "createdAt" + interval '7 days'),
  ADD CONSTRAINT "admin_approval_requests_version" CHECK ("version" >= 1 AND "targetVersion" >= 0),
  -- The maker can never be the affected identity (no self-requests, no self-escalation).
  ADD CONSTRAINT "admin_approval_requests_maker_not_target" CHECK ("targetStaffId" IS NULL OR "makerStaffId" IS NULL OR "targetStaffId" <> "makerStaffId"),
  -- A2-06: a staff maker, or (total lockout only) a signed recovery-authority request for an emergency recovery.
  ADD CONSTRAINT "admin_approval_requests_maker_kind" CHECK (
    ("makerKind" = 'STAFF' AND "makerStaffId" IS NOT NULL AND "makerAuthorityKeyId" IS NULL AND "makerSignatureHash" IS NULL)
    OR ("makerKind" = 'RECOVERY_AUTHORITY' AND "makerStaffId" IS NULL AND "emergency" = true
        AND "makerAuthorityKeyId" IS NOT NULL AND "makerSignatureHash" ~ '^[0-9a-f]{64}$')),
  -- Staff-targeted actions name the affected identity; role-definition changes target a role.
  ADD CONSTRAINT "admin_approval_requests_target_shape" CHECK (
    ("action" = 'ROLE_DEFINITION_CHANGE' AND "targetType" = 'staff_role' AND "targetStaffId" IS NULL)
    OR ("action" = 'STAFF_INVITE' AND "targetType" = 'staff_account' AND "targetStaffId" IS NULL)
    OR ("action" NOT IN ('ROLE_DEFINITION_CHANGE', 'STAFF_INVITE') AND "targetType" = 'staff_account'
        AND "targetStaffId" IS NOT NULL AND "targetId" = "targetStaffId"::text)),
  -- Only recovery completion can use the independent recovery authority (A2-06).
  ADD CONSTRAINT "admin_approval_requests_emergency" CHECK (
    "emergency" = false OR ("action" = 'STAFF_RECOVERY_COMPLETE' AND "authorityNotBefore" IS NOT NULL)),
  ADD CONSTRAINT "admin_approval_requests_checker_kind" CHECK ("checkerKind" IS NULL OR "checkerKind" IN ('STAFF', 'RECOVERY_AUTHORITY')),
  -- Decision consistency (also enforced by the transition trigger below).
  ADD CONSTRAINT "admin_approval_requests_decision" CHECK (
    ("status" = 'PENDING' AND "checkerKind" IS NULL AND "checkerStaffId" IS NULL AND "decidedAt" IS NULL AND "executedAt" IS NULL
       AND "authorityKeyId" IS NULL AND "authoritySignatureHash" IS NULL)
    OR ("status" IN ('APPROVED', 'REJECTED') AND "decidedAt" IS NOT NULL AND length(btrim(coalesce("decisionReason", ''))) >= 8 AND (
          ("checkerKind" = 'STAFF' AND "makerKind" = 'STAFF' AND "checkerStaffId" IS NOT NULL AND "checkerStaffId" <> "makerStaffId"
             AND ("targetStaffId" IS NULL OR "checkerStaffId" <> "targetStaffId")
             AND "authorityKeyId" IS NULL AND "authoritySignatureHash" IS NULL)
          OR ("checkerKind" = 'RECOVERY_AUTHORITY' AND "emergency" = true AND "status" = 'APPROVED' AND "checkerStaffId" IS NULL
             AND "authorityKeyId" IS NOT NULL AND "authoritySignatureHash" ~ '^[0-9a-f]{64}$'
             AND ("makerAuthorityKeyId" IS NULL OR "makerAuthorityKeyId" <> "authorityKeyId"))))
    OR ("status" IN ('CANCELLED', 'EXPIRED', 'STALE') AND "checkerKind" IS NULL AND "checkerStaffId" IS NULL
        AND "executedAt" IS NULL AND "decidedAt" IS NOT NULL)),
  ADD CONSTRAINT "admin_approval_requests_executed" CHECK (("status" = 'APPROVED') = ("executedAt" IS NOT NULL));

-- One pending request per action and target. A new staff invitation is unique per normalised email.
CREATE UNIQUE INDEX "admin_approval_requests_one_pending" ON "admin_approval_requests" ("action", "targetType", "targetId")
  WHERE "status" = 'PENDING';
CREATE UNIQUE INDEX "admin_approval_requests_one_pending_invite" ON "admin_approval_requests" (("payload"->>'normalizedEmail'))
  WHERE "status" = 'PENDING' AND "action" = 'STAFF_INVITE';

-- Transition guard: rows are inserted PENDING at version 1, move forward exactly once, and never change afterwards.
CREATE FUNCTION "admin_approval_requests_guard"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'admin_approval_requests rows cannot be deleted' USING ERRCODE = '55000';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW."status" <> 'PENDING' OR NEW."version" <> 1 THEN
      RAISE EXCEPTION 'Approval requests are created PENDING at version 1' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;
  IF OLD."status" = 'APPROVED' AND OLD."executionResult" IS NULL AND NEW."executionResult" IS NOT NULL
     AND (to_jsonb(NEW) - 'executionResult') = (to_jsonb(OLD) - 'executionResult') THEN
    -- The execution summary is recorded once, in the approving transaction, after the effects ran.
    RETURN NEW;
  END IF;
  IF OLD."status" <> 'PENDING' THEN
    RAISE EXCEPTION 'Approval request % is final (%)', OLD."id", OLD."status" USING ERRCODE = '55000';
  END IF;
  IF NEW."id" <> OLD."id" OR NEW."action" <> OLD."action" OR NEW."targetType" <> OLD."targetType"
     OR NEW."targetId" <> OLD."targetId" OR NEW."targetStaffId" IS DISTINCT FROM OLD."targetStaffId"
     OR NEW."targetVersion" <> OLD."targetVersion" OR NEW."payload" <> OLD."payload" OR NEW."payloadHash" <> OLD."payloadHash"
     OR NEW."reason" <> OLD."reason" OR NEW."makerKind" <> OLD."makerKind" OR NEW."makerStaffId" IS DISTINCT FROM OLD."makerStaffId"
     OR NEW."makerAuthorityKeyId" IS DISTINCT FROM OLD."makerAuthorityKeyId" OR NEW."makerSignatureHash" IS DISTINCT FROM OLD."makerSignatureHash"
     OR NEW."makerSessionId" IS DISTINCT FROM OLD."makerSessionId" OR NEW."makerPermission" <> OLD."makerPermission"
     OR NEW."checkerPermission" <> OLD."checkerPermission" OR NEW."idempotencyKey" <> OLD."idempotencyKey"
     OR NEW."emergency" <> OLD."emergency" OR NEW."authorityNotBefore" IS DISTINCT FROM OLD."authorityNotBefore"
     OR NEW."expiresAt" <> OLD."expiresAt" OR NEW."createdAt" <> OLD."createdAt" THEN
    RAISE EXCEPTION 'Approval request core fields are immutable' USING ERRCODE = '55000';
  END IF;
  IF NEW."status" = 'PENDING' OR NEW."version" <> OLD."version" + 1 THEN
    RAISE EXCEPTION 'An approval request moves from PENDING to a final state exactly once' USING ERRCODE = '55000';
  END IF;
  IF NEW."status" = 'APPROVED' AND NEW."checkerKind" = 'RECOVERY_AUTHORITY'
     AND (now() < OLD."authorityNotBefore" OR NEW."decidedAt" < OLD."authorityNotBefore") THEN
    RAISE EXCEPTION 'The emergency recovery cool-off period has not elapsed' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "admin_approval_requests_guard" BEFORE INSERT OR UPDATE OR DELETE ON "admin_approval_requests"
  FOR EACH ROW EXECUTE FUNCTION "admin_approval_requests_guard"();
CREATE TRIGGER "admin_approval_requests_no_truncate" BEFORE TRUNCATE ON "admin_approval_requests"
  FOR EACH STATEMENT EXECUTE FUNCTION "admin_reject_mutation"();

-- ── 2. Credential provisioning tickets (A2-04) ───────────────────────────────
-- An executed approval authorises credentials; a restricted operator turns the ticket into an invitation link and a
-- separately delivered PIN (CLI staff-credentials-issue). The API never returns tokens or PINs.
CREATE TABLE "staff_provisioning_tickets" (
    "id"                UUID NOT NULL,
    "staffAccountId"    UUID NOT NULL,
    "purpose"           VARCHAR(16) NOT NULL,
    "approvalRequestId" UUID NOT NULL,
    "status"            VARCHAR(16) NOT NULL DEFAULT 'OPEN',
    "invitationId"      UUID,
    "issuedAt"          TIMESTAMPTZ(3),
    "issuedByOperator"  VARCHAR(120),
    "issueReference"    VARCHAR(120),
    "cancelledAt"       TIMESTAMPTZ(3),
    "cancelReason"      VARCHAR(40),
    "expiresAt"         TIMESTAMPTZ(3) NOT NULL,
    "createdAt"         TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "staff_provisioning_tickets_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "staff_provisioning_tickets_invitationId_key" ON "staff_provisioning_tickets"("invitationId");
CREATE INDEX "staff_provisioning_tickets_staffAccountId_createdAt_idx" ON "staff_provisioning_tickets"("staffAccountId", "createdAt");
CREATE UNIQUE INDEX "staff_provisioning_tickets_one_open" ON "staff_provisioning_tickets" ("staffAccountId") WHERE "status" = 'OPEN';
ALTER TABLE "staff_provisioning_tickets" ADD CONSTRAINT "staff_provisioning_tickets_staffAccountId_fkey" FOREIGN KEY ("staffAccountId") REFERENCES "staff_accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "staff_provisioning_tickets" ADD CONSTRAINT "staff_provisioning_tickets_approvalRequestId_fkey" FOREIGN KEY ("approvalRequestId") REFERENCES "admin_approval_requests"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "staff_provisioning_tickets" ADD CONSTRAINT "staff_provisioning_tickets_invitationId_fkey" FOREIGN KEY ("invitationId") REFERENCES "staff_invitations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "staff_provisioning_tickets"
  ADD CONSTRAINT "staff_provisioning_tickets_purpose" CHECK ("purpose" IN ('ONBOARDING', 'RECOVERY', 'MFA_RESET')),
  ADD CONSTRAINT "staff_provisioning_tickets_status" CHECK ("status" IN ('OPEN', 'ISSUED', 'CANCELLED')),
  ADD CONSTRAINT "staff_provisioning_tickets_ttl" CHECK ("expiresAt" > "createdAt" AND "expiresAt" <= "createdAt" + interval '14 days'),
  ADD CONSTRAINT "staff_provisioning_tickets_issued" CHECK (
    ("status" = 'ISSUED') = ("invitationId" IS NOT NULL AND "issuedAt" IS NOT NULL AND length(btrim(coalesce("issuedByOperator", ''))) >= 2)),
  ADD CONSTRAINT "staff_provisioning_tickets_cancelled" CHECK (("status" = 'CANCELLED') = ("cancelledAt" IS NOT NULL AND "cancelReason" IS NOT NULL));

CREATE FUNCTION "staff_provisioning_tickets_guard"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'staff_provisioning_tickets rows cannot be deleted' USING ERRCODE = '55000';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW."status" <> 'OPEN' OR NOT EXISTS (
         SELECT 1 FROM "admin_approval_requests" r
          WHERE r."id" = NEW."approvalRequestId" AND r."status" = 'APPROVED'
            AND (r."targetStaffId" = NEW."staffAccountId" OR (r."action" = 'STAFF_INVITE' AND r."targetId" = NEW."staffAccountId"::text))) THEN
      RAISE EXCEPTION 'A provisioning ticket needs an executed approval for the same staff account' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;
  IF OLD."status" <> 'OPEN' THEN
    RAISE EXCEPTION 'Provisioning ticket % is final', OLD."id" USING ERRCODE = '55000';
  END IF;
  IF NEW."id" <> OLD."id" OR NEW."staffAccountId" <> OLD."staffAccountId" OR NEW."purpose" <> OLD."purpose"
     OR NEW."approvalRequestId" <> OLD."approvalRequestId" OR NEW."expiresAt" <> OLD."expiresAt" OR NEW."createdAt" <> OLD."createdAt" THEN
    RAISE EXCEPTION 'Provisioning ticket core fields are immutable' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "staff_provisioning_tickets_guard" BEFORE INSERT OR UPDATE OR DELETE ON "staff_provisioning_tickets"
  FOR EACH ROW EXECUTE FUNCTION "staff_provisioning_tickets_guard"();
CREATE TRIGGER "staff_provisioning_tickets_no_truncate" BEFORE TRUNCATE ON "staff_provisioning_tickets"
  FOR EACH STATEMENT EXECUTE FUNCTION "admin_reject_mutation"();

-- ── 3. Role assignments and role-definition approvals reference their approval request (A2-01) ──
-- grantedApprovalId / revokedApprovalId / staff_role_approvals.approvalRequestId are validated by the insert/update
-- triggers below rather than by foreign keys. Approval requests can never be deleted (guard trigger, no DELETE grant),
-- so the reference stays valid. Existing bootstrap rows keep grantedApprovalId NULL (bootstrap = true).
ALTER TABLE "staff_role_assignments" ADD COLUMN "revokedApprovalId" UUID;
ALTER TABLE "staff_role_assignments"
  ADD CONSTRAINT "staff_role_assignments_revoked_approval" CHECK ("revokedApprovalId" IS NULL OR "status" = 'REVOKED');

-- A non-bootstrap assignment can only be created by an executed STAFF_INVITE / STAFF_ROLE_GRANT approval that names
-- this staff account and this role. Bootstrap assignments remain limited by admin_bootstrap_state (CLI only).
CREATE FUNCTION "staff_role_assignments_origin_guard"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' AND NEW."bootstrap" = false AND NOT EXISTS (
       SELECT 1 FROM "admin_approval_requests" r
        WHERE r."id" = NEW."grantedApprovalId" AND r."status" = 'APPROVED'
          AND r."targetId" = NEW."staffAccountId"::text
          AND ((r."action" = 'STAFF_ROLE_GRANT' AND r."payload"->>'roleKey' = NEW."roleKey")
            OR (r."action" = 'STAFF_INVITE' AND r."payload"->'roleKeys' ? NEW."roleKey"))) THEN
    RAISE EXCEPTION 'A role assignment requires an executed independent approval for this staff member and role'
      USING ERRCODE = '23514';
  END IF;
  IF TG_OP = 'UPDATE' THEN
    IF NEW."staffAccountId" <> OLD."staffAccountId" OR NEW."roleKey" <> OLD."roleKey" OR NEW."bootstrap" <> OLD."bootstrap"
       OR NEW."grantedApprovalId" IS DISTINCT FROM OLD."grantedApprovalId" OR NEW."createdAt" <> OLD."createdAt"
       OR OLD."status" = 'REVOKED' THEN
      RAISE EXCEPTION 'Role assignment identity is immutable and revocation is final' USING ERRCODE = '55000';
    END IF;
    IF NEW."revokedApprovalId" IS NOT NULL AND NOT EXISTS (
         SELECT 1 FROM "admin_approval_requests" r
          WHERE r."id" = NEW."revokedApprovalId" AND r."status" = 'APPROVED' AND r."targetId" = NEW."staffAccountId"::text
            AND r."action" IN ('STAFF_ROLE_REVOKE', 'STAFF_OFFBOARD')) THEN
      RAISE EXCEPTION 'A role revocation must reference an executed approval for this staff member' USING ERRCODE = '23514';
    END IF;
  END IF;
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Role assignments are durable evidence and cannot be deleted' USING ERRCODE = '55000';
  END IF;
  RETURN COALESCE(NEW, OLD);
END;
$$;
CREATE TRIGGER "staff_role_assignments_origin_guard" BEFORE INSERT OR UPDATE OR DELETE ON "staff_role_assignments"
  FOR EACH ROW EXECUTE FUNCTION "staff_role_assignments_origin_guard"();

ALTER TABLE "staff_role_approvals" ADD COLUMN "approvalRequestId" UUID;
CREATE UNIQUE INDEX "staff_role_approvals_approvalRequestId_key" ON "staff_role_approvals"("approvalRequestId");
ALTER TABLE "staff_role_approvals"
  ADD CONSTRAINT "staff_role_approvals_a2_request" CHECK (("kind" = 'A2_MAKER_CHECKER') = ("approvalRequestId" IS NOT NULL));
CREATE FUNCTION "staff_role_approvals_a2_guard"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."kind" = 'A2_MAKER_CHECKER' AND NOT EXISTS (
       SELECT 1 FROM "admin_approval_requests" r
        WHERE r."id" = NEW."approvalRequestId" AND r."status" = 'APPROVED' AND r."action" = 'ROLE_DEFINITION_CHANGE'
          AND r."targetId" = NEW."roleKey" AND r."makerStaffId" = NEW."makerStaffId" AND r."checkerStaffId" = NEW."checkerStaffId") THEN
    RAISE EXCEPTION 'A maker-checker role approval must mirror an executed ROLE_DEFINITION_CHANGE request' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "staff_role_approvals_a2_guard" BEFORE INSERT ON "staff_role_approvals"
  FOR EACH ROW EXECUTE FUNCTION "staff_role_approvals_a2_guard"();


-- ── 4. Recovery authorizations: controlled transitions (A2-05) ───────────────
ALTER TABLE "staff_recovery_authorizations"
  ADD COLUMN "approvalRequestId" UUID,
  ADD COLUMN "approvedAt" TIMESTAMPTZ(3),
  ADD COLUMN "completedAt" TIMESTAMPTZ(3);
CREATE UNIQUE INDEX "staff_recovery_authorizations_approvalRequestId_key" ON "staff_recovery_authorizations"("approvalRequestId");
ALTER TABLE "staff_recovery_authorizations" ADD CONSTRAINT "staff_recovery_authorizations_approvalRequestId_fkey" FOREIGN KEY ("approvalRequestId") REFERENCES "admin_approval_requests"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "staff_recovery_authorizations" DROP CONSTRAINT "staff_recovery_authorizations_restricted_a1";
ALTER TABLE "staff_recovery_authorizations"
  ADD CONSTRAINT "staff_recovery_authorizations_status" CHECK ("status" IN (
    'RESTRICTED_PENDING_SECURITY_REVIEW', 'RECOVERY_APPROVED_REENROLMENT_PENDING', 'RECOVERY_COMPLETED')),
  ADD CONSTRAINT "staff_recovery_authorizations_progress" CHECK (
    ("status" = 'RESTRICTED_PENDING_SECURITY_REVIEW' AND "approvalRequestId" IS NULL AND "approvedAt" IS NULL AND "completedAt" IS NULL)
    OR ("status" = 'RECOVERY_APPROVED_REENROLMENT_PENDING' AND "approvalRequestId" IS NOT NULL AND "approvedAt" IS NOT NULL AND "completedAt" IS NULL)
    OR ("status" = 'RECOVERY_COMPLETED' AND "approvalRequestId" IS NOT NULL AND "approvedAt" IS NOT NULL AND "completedAt" >= "approvedAt"));

-- The A1 immutability trigger is replaced by a transition guard. The original evidence columns stay immutable;
-- the status can only move forward, and each step needs proof in the same transaction.
DROP TRIGGER "staff_recovery_authorizations_immutable" ON "staff_recovery_authorizations";
CREATE FUNCTION "staff_recovery_authorizations_guard"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Recovery authorizations are durable evidence and cannot be deleted' USING ERRCODE = '55000';
  END IF;
  IF NEW."id" <> OLD."id" OR NEW."staffAccountId" <> OLD."staffAccountId" OR NEW."challengeId" <> OLD."challengeId"
     OR NEW."recoveryCodeId" <> OLD."recoveryCodeId" OR NEW."ipClassHash" <> OLD."ipClassHash" OR NEW."createdAt" <> OLD."createdAt" THEN
    RAISE EXCEPTION 'Recovery authorization evidence is immutable' USING ERRCODE = '55000';
  END IF;
  IF OLD."status" = 'RESTRICTED_PENDING_SECURITY_REVIEW' AND NEW."status" = 'RECOVERY_APPROVED_REENROLMENT_PENDING' THEN
    -- Approval: an executed, independently approved recovery request for this account and this authorization.
    IF NOT EXISTS (
      SELECT 1 FROM "admin_approval_requests" r
       WHERE r."id" = NEW."approvalRequestId" AND r."action" = 'STAFF_RECOVERY_COMPLETE' AND r."status" = 'APPROVED'
         AND r."targetStaffId" = NEW."staffAccountId" AND r."payload"->>'recoveryAuthorizationId' = NEW."id"::text
         AND r."makerStaffId" IS DISTINCT FROM NEW."staffAccountId" AND (r."checkerStaffId" IS NULL OR r."checkerStaffId" <> NEW."staffAccountId")) THEN
      RAISE EXCEPTION 'Recovery approval requires an executed independent approval for this authorization' USING ERRCODE = '55000';
    END IF;
    RETURN NEW;
  END IF;
  IF OLD."status" = 'RECOVERY_APPROVED_REENROLMENT_PENDING' AND NEW."status" = 'RECOVERY_COMPLETED'
     AND NEW."approvalRequestId" = OLD."approvalRequestId" AND NEW."approvedAt" = OLD."approvedAt" THEN
    -- Completion: a NEW password and a NEW confirmed authenticator, both set after the approval.
    IF NOT EXISTS (
      SELECT 1 FROM "staff_accounts" s
       WHERE s."id" = NEW."staffAccountId" AND s."passwordHash" IS NOT NULL AND s."passwordChangedAt" >= OLD."approvedAt")
       OR NOT EXISTS (
      SELECT 1 FROM "staff_mfa_factors" f
       WHERE f."staffAccountId" = NEW."staffAccountId" AND f."status" = 'ACTIVE' AND f."confirmedAt" >= OLD."approvedAt"
         AND f."createdAt" >= OLD."approvedAt") THEN
      RAISE EXCEPTION 'Recovery completion requires a new password and a newly enrolled authenticator' USING ERRCODE = '55000';
    END IF;
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'Recovery authorization transition % -> % is not permitted', OLD."status", NEW."status" USING ERRCODE = '55000';
END;
$$;
CREATE TRIGGER "staff_recovery_authorizations_guard" BEFORE UPDATE OR DELETE ON "staff_recovery_authorizations"
  FOR EACH ROW EXECUTE FUNCTION "staff_recovery_authorizations_guard"();

-- ── 5. Controlled recovery-review clearance (A2-05) ──────────────────────────
-- Replaces the A1 guard (which forbade any clearance). The restriction can now be cleared ONLY when the linked
-- authorization is RECOVERY_COMPLETED and the account becomes ACTIVE in the same statement; a restricted account
-- can never become ACTIVE while restricted (no reinstatement around the review).
CREATE OR REPLACE FUNCTION "staff_accounts_recovery_review_guard"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND OLD."recoveryReviewRequiredAt" IS NOT NULL AND (
       NEW."recoveryReviewRequiredAt" IS DISTINCT FROM OLD."recoveryReviewRequiredAt"
    OR NEW."recoveryReviewAuthorizationId" IS DISTINCT FROM OLD."recoveryReviewAuthorizationId") THEN
    IF NEW."recoveryReviewRequiredAt" IS NOT NULL OR NEW."recoveryReviewAuthorizationId" IS NOT NULL
       OR NEW."status" <> 'ACTIVE'
       OR NOT EXISTS (SELECT 1 FROM "staff_recovery_authorizations" a
                       WHERE a."id" = OLD."recoveryReviewAuthorizationId" AND a."staffAccountId" = OLD."id"
                         AND a."status" = 'RECOVERY_COMPLETED') THEN
      RAISE EXCEPTION 'A recovery security review cannot be cleared or replaced except by completing the approved recovery'
        USING ERRCODE = '55000';
    END IF;
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' AND NEW."recoveryReviewRequiredAt" IS NOT NULL AND NEW."status" = 'ACTIVE' AND OLD."status" <> 'ACTIVE' THEN
    RAISE EXCEPTION 'A recovery-restricted account cannot be (re)activated before the recovery is completed'
      USING ERRCODE = '55000';
  END IF;
  IF NEW."recoveryReviewAuthorizationId" IS NOT NULL
     AND (TG_OP = 'INSERT' OR OLD."recoveryReviewAuthorizationId" IS NULL)
     AND NOT EXISTS (SELECT 1 FROM "staff_recovery_authorizations" a
                      WHERE a."id" = NEW."recoveryReviewAuthorizationId" AND a."staffAccountId" = NEW."id"
                        AND a."status" = 'RESTRICTED_PENDING_SECURITY_REVIEW') THEN
    RAISE EXCEPTION 'The recovery authorization does not belong to this staff account' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

-- ── 6. Offboarding is final ──────────────────────────────────────────────────
CREATE FUNCTION "staff_accounts_offboarded_final"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD."status" = 'OFFBOARDED' AND (NEW."status" <> 'OFFBOARDED' OR NEW."passwordHash" IS NOT NULL) THEN
    RAISE EXCEPTION 'An offboarded staff account cannot be reactivated' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "staff_accounts_offboarded_final" BEFORE UPDATE ON "staff_accounts"
  FOR EACH ROW EXECUTE FUNCTION "staff_accounts_offboarded_final"();

-- ── 7. Security-monitoring index ─────────────────────────────────────────────
CREATE INDEX "admin_audit_events_action_occurredAt_idx" ON "admin_audit_events"("action", "occurredAt");
