-- ═════════════════════════════════════════════════════════════════════════════
-- Admin Phase A1 — security hardening (decision register H-01…H-16).
-- Additive; touches ONLY admin/staff tables. No investor, financial or KYC
-- table is changed. Rollback: docs/admin/sql/ADMIN_A1_HARDENING_ROLLBACK.sql.
-- After applying (and after any rollback), re-run
-- docs/admin/sql/ADMIN_A1_DB_PRIVILEGES.sql as the owner (H-13).
-- ═════════════════════════════════════════════════════════════════════════════

-- Pre-condition: A1 never creates APPROVED role definitions; refuse to continue
-- if any exist, because they could not satisfy the new approval policy.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM "staff_role_definitions" WHERE "status" = 'APPROVED') THEN
    RAISE EXCEPTION 'hardening migration: APPROVED role definitions exist without approval records; resolve manually first';
  END IF;
END
$$;

-- AlterTable
ALTER TABLE "staff_accounts" ADD COLUMN     "recoveryReviewAuthorizationId" UUID,
ADD COLUMN     "recoveryReviewRequiredAt" TIMESTAMPTZ(3);

-- AlterTable
ALTER TABLE "staff_mfa_factors" ADD COLUMN     "version" INTEGER NOT NULL DEFAULT 1;

-- AlterTable
ALTER TABLE "staff_auth_challenges" ADD COLUMN     "replacedById" UUID;

-- CreateTable
CREATE TABLE "staff_role_approvals" (
    "id" UUID NOT NULL,
    "kind" VARCHAR(40) NOT NULL,
    "roleKey" VARCHAR(40) NOT NULL,
    "approvalReference" VARCHAR(120) NOT NULL,
    "operatorLabel" VARCHAR(120),
    "makerStaffId" UUID,
    "checkerStaffId" UUID,
    "approvedAt" TIMESTAMPTZ(3) NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "staff_role_approvals_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "staff_role_approvals_roleKey_idx" ON "staff_role_approvals"("roleKey");

-- CreateIndex
CREATE UNIQUE INDEX "staff_accounts_recoveryReviewAuthorizationId_key" ON "staff_accounts"("recoveryReviewAuthorizationId");

-- AddForeignKey
ALTER TABLE "staff_accounts" ADD CONSTRAINT "staff_accounts_recoveryReviewAuthorizationId_fkey" FOREIGN KEY ("recoveryReviewAuthorizationId") REFERENCES "staff_recovery_authorizations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "staff_auth_challenges" ADD CONSTRAINT "staff_auth_challenges_replacedById_fkey" FOREIGN KEY ("replacedById") REFERENCES "staff_auth_challenges"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "staff_role_definitions" ADD CONSTRAINT "staff_role_definitions_approvalId_fkey" FOREIGN KEY ("approvalId") REFERENCES "staff_role_approvals"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- ═════════════════════════════════════════════════════════════════════════════
-- Constraints Prisma cannot express.
-- ═════════════════════════════════════════════════════════════════════════════

-- §1 Recovery-code restriction (H-07) ------------------------------------------
ALTER TABLE "staff_accounts"
  ADD CONSTRAINT "staff_accounts_recovery_review_pair" CHECK (("recoveryReviewRequiredAt" IS NULL) = ("recoveryReviewAuthorizationId" IS NULL));

-- Once set, the restriction cannot be cleared or replaced in A1; it can only be
-- set to an authorization that belongs to the same staff account.
CREATE FUNCTION "staff_accounts_recovery_review_guard"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND OLD."recoveryReviewRequiredAt" IS NOT NULL AND (
       NEW."recoveryReviewRequiredAt" IS DISTINCT FROM OLD."recoveryReviewRequiredAt"
    OR NEW."recoveryReviewAuthorizationId" IS DISTINCT FROM OLD."recoveryReviewAuthorizationId") THEN
    RAISE EXCEPTION 'A recovery security review cannot be cleared or replaced in Phase A1 (requires the A2 independent approval)'
      USING ERRCODE = '55000';
  END IF;
  IF NEW."recoveryReviewAuthorizationId" IS NOT NULL
     AND (TG_OP = 'INSERT' OR OLD."recoveryReviewAuthorizationId" IS NULL)
     AND NOT EXISTS (SELECT 1 FROM "staff_recovery_authorizations" a
                      WHERE a."id" = NEW."recoveryReviewAuthorizationId" AND a."staffAccountId" = NEW."id") THEN
    RAISE EXCEPTION 'The recovery authorization does not belong to this staff account' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "staff_accounts_recovery_review_guard" BEFORE INSERT OR UPDATE ON "staff_accounts"
  FOR EACH ROW EXECUTE FUNCTION "staff_accounts_recovery_review_guard"();

-- §2 Challenge supersession (H-02) ---------------------------------------------
ALTER TABLE "staff_auth_challenges"
  ADD CONSTRAINT "staff_auth_challenges_replacement" CHECK (
    "replacedById" IS NULL OR ("consumedReason" = 'REPLACED' AND "replacedById" <> "id"));

-- §3 Factor version (H-10) -----------------------------------------------------
ALTER TABLE "staff_mfa_factors"
  ADD CONSTRAINT "staff_mfa_factors_version_positive" CHECK ("version" >= 1);

-- §4 Role-definition approvals (H-08) ------------------------------------------
ALTER TABLE "staff_role_approvals"
  ADD CONSTRAINT "staff_role_approvals_kind" CHECK ("kind" IN ('BOOTSTRAP_SUPER_ADMIN_DEFINITION', 'A2_MAKER_CHECKER')),
  ADD CONSTRAINT "staff_role_approvals_role" CHECK ("roleKey" IN ('SUPER_ADMIN', 'OPERATIONS', 'COMPLIANCE', 'FINANCE', 'INVESTMENT_MANAGER', 'MARKETING', 'AUDITOR')),
  ADD CONSTRAINT "staff_role_approvals_reference" CHECK (length(btrim("approvalReference")) >= 3),
  ADD CONSTRAINT "staff_role_approvals_bootstrap" CHECK (
    "kind" <> 'BOOTSTRAP_SUPER_ADMIN_DEFINITION'
    OR ("roleKey" = 'SUPER_ADMIN' AND length(btrim(coalesce("operatorLabel", ''))) >= 2)),
  -- A2 precondition (H-09): maker and checker are two distinct staff members.
  ADD CONSTRAINT "staff_role_approvals_maker_checker" CHECK (
    "kind" <> 'A2_MAKER_CHECKER'
    OR ("makerStaffId" IS NOT NULL AND "checkerStaffId" IS NOT NULL AND "makerStaffId" <> "checkerStaffId"));
-- The CLI bootstrap approval can exist at most once.
CREATE UNIQUE INDEX "staff_role_approvals_one_bootstrap" ON "staff_role_approvals" ("kind")
  WHERE "kind" = 'BOOTSTRAP_SUPER_ADMIN_DEFINITION';
CREATE TRIGGER "staff_role_approvals_immutable" BEFORE UPDATE OR DELETE ON "staff_role_approvals"
  FOR EACH ROW EXECUTE FUNCTION "admin_reject_mutation"();
CREATE TRIGGER "staff_role_approvals_no_truncate" BEFORE TRUNCATE ON "staff_role_approvals"
  FOR EACH STATEMENT EXECUTE FUNCTION "admin_reject_mutation"();

-- Keys an APPROVED Super Admin definition may never contain (27): financial
-- execution, KYC final decision, compliance decisions and generic business
-- approvals. Mirrored by SUPER_ADMIN_FORBIDDEN_PERMISSIONS in
-- src/modules/admin/rbac/permission-catalogue.ts (parity-tested).
CREATE FUNCTION "staff_super_admin_forbidden_permissions"() RETURNS text[] LANGUAGE sql IMMUTABLE AS $$
  SELECT ARRAY[
    'kyc.compliance.final',
    'investments.approve', 'investments.book', 'investments.funding.verify',
    'investments.redemption.approve', 'investments.rollover.approve',
    'transactions.approve', 'transactions.settle.verify', 'transactions.reverse.approve',
    'portfolios.valuation-adjust.approve', 'maturities.settlement.verify',
    'finance.reconcile', 'finance.reconcile.approve', 'finance.approve',
    'compliance.aml-review', 'compliance.pep-review', 'compliance.risk-assess',
    'investors.deactivate.approve', 'accounts.activate.approve', 'accounts.change.approve',
    'bank-details.change.approve',
    'products.approve', 'campaigns.approve', 'notifications.approve',
    'audit.export.approve', 'reports.export.approve', 'documents.download.approve'
  ]::text[]
$$;

CREATE FUNCTION "staff_role_definitions_policy"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  approval_role text;
  bad text;
BEGIN
  IF NEW."status" = 'APPROVED' THEN
    SELECT "roleKey" INTO approval_role FROM "staff_role_approvals" WHERE "id" = NEW."approvalId";
    IF approval_role IS NULL OR approval_role <> NEW."roleKey" THEN
      RAISE EXCEPTION 'An APPROVED definition of % must reference an approval record for the same role', NEW."roleKey"
        USING ERRCODE = '23514';
    END IF;
    IF NEW."roleKey" = 'SUPER_ADMIN' THEN
      SELECT p INTO bad FROM unnest(NEW."permissions") AS p
       WHERE p = ANY ("staff_super_admin_forbidden_permissions"()) LIMIT 1;
      IF bad IS NOT NULL THEN
        RAISE EXCEPTION 'An APPROVED Super Admin definition may not contain the forbidden permission %', bad
          USING ERRCODE = '23514';
      END IF;
    END IF;
  ELSIF NEW."approvalId" IS NOT NULL THEN
    RAISE EXCEPTION 'Only APPROVED role definitions may reference an approval' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "staff_role_definitions_policy" BEFORE INSERT ON "staff_role_definitions"
  FOR EACH ROW EXECUTE FUNCTION "staff_role_definitions_policy"();

-- §5 Audit chain isolation (H-01) ----------------------------------------------
-- Under REPEATABLE READ / SERIALIZABLE the chain-head SELECT runs on the
-- transaction snapshot taken BEFORE the advisory lock was granted, so two
-- writers could compute the same sequence (found by test K-07). The trigger
-- therefore refuses any isolation level other than READ COMMITTED.
CREATE OR REPLACE FUNCTION "admin_audit_events_chain"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  last_seq bigint;
  last_hash text;
BEGIN
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'admin_audit_events must be written under READ COMMITTED (current: %)', current_setting('transaction_isolation')
      USING ERRCODE = '0A000';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtext('starfetch.admin_audit_events.chain'));
  SELECT "sequence", "eventHash" INTO last_seq, last_hash
    FROM "admin_audit_events" ORDER BY "sequence" DESC LIMIT 1;
  NEW."sequence" := coalesce(last_seq, 0) + 1;
  NEW."prevHash" := coalesce(last_hash, repeat('0', 64));
  NEW."occurredAt" := date_trunc('milliseconds', coalesce(NEW."occurredAt", now()));
  NEW."eventHash" := "admin_audit_event_hash"(
    NEW."sequence", NEW."occurredAt", NEW."actorKind", NEW."actorStaffId", NEW."sessionId", NEW."action",
    NEW."targetType", NEW."targetId", NEW."outcome", NEW."reasonCode", NEW."requestId", NEW."ipClassHash",
    NEW."details", NEW."prevHash");
  RETURN NEW;
END;
$$;
