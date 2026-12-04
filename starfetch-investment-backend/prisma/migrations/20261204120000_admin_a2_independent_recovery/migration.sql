-- ═════════════════════════════════════════════════════════════════════════════
-- Admin Phase A2 correction A2-IR: independently authorized recovery of a
-- recovery-restricted staff account by ONE eligible Super Admin.
--
-- Incremental, forward-only. The original A2 migration
-- (20261202120000_admin_a2_staff_governance) is NOT modified. No table or
-- column is added, no row is changed, no investor/financial/KYC object is
-- touched. Changed: two CHECK constraints and one trigger function on
-- admin_approval_requests, the staff_provisioning_tickets guard, plus one
-- partial unique index. The privilege matrix is unchanged (the runtime role
-- already holds exactly the column grants this path uses), so
-- ADMIN_A2_DB_PRIVILEGES.sql does not need to change; re-running it is harmless.
--
-- The ONLY new decision shape is checkerKind = 'SINGLE_AUTHORIZER':
--   * action STAFF_RECOVERY_COMPLETE only; never emergency; never REJECTED;
--   * NO checker is recorded: checkerStaffId, checkerSessionId and every
--     authority column stay NULL, so the row can never be read as, or turned
--     into, a two-person approval;
--   * the row is created PENDING (the normal insert rules) and moved to APPROVED
--     by its own maker in ONE step, decidedAt = executedAt = createdAt;
--   * at that transition the database verifies the authorizer (ACTIVE, not
--     recovery-restricted, an ACTIVE authenticator, an ACTIVE SUPER_ADMIN
--     assignment, both staff.mfa.reset.request and staff.mfa.reset.approve
--     through the newest APPROVED effective role definition, a live non-
--     recovery-code session that is the request's maker session), a CONSUMED
--     step-up grant bound to operation governance.recovery.authorize and to this
--     exact target, target version and body digest (usable for ONE authorization
--     only — partial unique index), and the target (a different, ACTIVE,
--     recovery-restricted account at the bound version whose pending recovery
--     record is the one named in the payload).
-- Every other action and every other decision keeps its independent checker:
-- the STAFF and RECOVERY_AUTHORITY branches of the decision CHECK are unchanged.
-- ═════════════════════════════════════════════════════════════════════════════

-- ── 1. Decision shapes ────────────────────────────────────────────────────────
ALTER TABLE "admin_approval_requests" DROP CONSTRAINT "admin_approval_requests_checker_kind";
ALTER TABLE "admin_approval_requests"
  ADD CONSTRAINT "admin_approval_requests_checker_kind" CHECK ("checkerKind" IS NULL OR "checkerKind" IN ('STAFF', 'RECOVERY_AUTHORITY', 'SINGLE_AUTHORIZER'));

-- Identical to the original A2 constraint, plus the third (single-authorizer) branch.
ALTER TABLE "admin_approval_requests" DROP CONSTRAINT "admin_approval_requests_decision";
ALTER TABLE "admin_approval_requests"
  ADD CONSTRAINT "admin_approval_requests_decision" CHECK (
    ("status" = 'PENDING' AND "checkerKind" IS NULL AND "checkerStaffId" IS NULL AND "decidedAt" IS NULL AND "executedAt" IS NULL
       AND "authorityKeyId" IS NULL AND "authoritySignatureHash" IS NULL)
    OR ("status" IN ('APPROVED', 'REJECTED') AND "decidedAt" IS NOT NULL AND length(btrim(coalesce("decisionReason", ''))) >= 8 AND (
          ("checkerKind" = 'STAFF' AND "makerKind" = 'STAFF' AND "checkerStaffId" IS NOT NULL AND "checkerStaffId" <> "makerStaffId"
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

-- Replay protection in the database: one step-up grant backs at most one independent authorization.
CREATE UNIQUE INDEX "admin_approval_requests_single_authorizer_grant" ON "admin_approval_requests" (("decisionDetails"->>'authorizerStepUpGrantId'))
  WHERE "checkerKind" = 'SINGLE_AUTHORIZER';

-- ── 2. Transition guard (same trigger; body = original A2 + the single-authorizer verification) ──────────────
-- SECURITY INVOKER like every A2 trigger function: it reads with the caller's grants (the runtime role has SELECT on
-- every table read here). Times are compared with the request's own decidedAt (application clock); decidedAt may
-- not lie in the future of the database clock.
CREATE OR REPLACE FUNCTION "admin_approval_requests_guard"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  authorizer_perms text[];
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

  IF NEW."checkerKind" = 'SINGLE_AUTHORIZER' THEN
    -- (a) One step: the maker's own freshly created request, decided at its creation instant, never future-dated.
    IF OLD."version" <> 1 OR NEW."decidedAt" IS DISTINCT FROM OLD."createdAt" OR NEW."decidedAt" > now() + interval '5 minutes'
       OR NEW."status" <> 'APPROVED' OR OLD."action" <> 'STAFF_RECOVERY_COMPLETE' OR OLD."emergency" THEN
      RAISE EXCEPTION 'An independent recovery authorization is recorded in one step, when it is made' USING ERRCODE = '55000';
    END IF;
    IF coalesce(OLD."payload"->'identityVerification'->>'method', '') NOT IN ('VIDEO_CALL', 'IN_PERSON', 'CALLBACK_REGISTERED_PHONE', 'LINE_MANAGER_ATTESTATION')
       OR length(btrim(coalesce(OLD."payload"->'identityVerification'->>'reference', ''))) NOT BETWEEN 3 AND 120 THEN
      RAISE EXCEPTION 'An independent recovery authorization needs an identity-verification method and reference' USING ERRCODE = '23514';
    END IF;
    -- (b) The authorizer: ACTIVE, unrestricted, an ACTIVE authenticator and an ACTIVE SUPER_ADMIN assignment.
    IF NOT EXISTS (SELECT 1 FROM "staff_accounts" s
                    WHERE s."id" = OLD."makerStaffId" AND s."status" = 'ACTIVE'
                      AND s."recoveryReviewRequiredAt" IS NULL AND s."recoveryReviewAuthorizationId" IS NULL)
       OR NOT EXISTS (SELECT 1 FROM "staff_mfa_factors" f WHERE f."staffAccountId" = OLD."makerStaffId" AND f."status" = 'ACTIVE')
       OR NOT EXISTS (SELECT 1 FROM "staff_role_assignments" a
                       WHERE a."staffAccountId" = OLD."makerStaffId" AND a."roleKey" = 'SUPER_ADMIN' AND a."status" = 'ACTIVE') THEN
      RAISE EXCEPTION 'Only an active, unrestricted Super Admin with an enrolled authenticator can authorize a recovery'
        USING ERRCODE = '42501';
    END IF;
    -- Effective permissions, same rule as the application resolver: per ACTIVE role, the newest APPROVED definition
    -- that is linked to an approval record and effective at the decision time. Both recovery permissions are required.
    SELECT coalesce(array_agg(DISTINCT p), ARRAY[]::text[]) INTO authorizer_perms
      FROM (SELECT DISTINCT ON (d."roleKey") d."permissions" AS perms
              FROM "staff_role_definitions" d
             WHERE d."status" = 'APPROVED' AND d."approvalId" IS NOT NULL AND d."effectiveAt" <= NEW."decidedAt"
               AND d."roleKey" IN (SELECT a."roleKey" FROM "staff_role_assignments" a
                                    WHERE a."staffAccountId" = OLD."makerStaffId" AND a."status" = 'ACTIVE')
             ORDER BY d."roleKey", d."version" DESC) eff
      CROSS JOIN LATERAL unnest(eff.perms) AS p;
    IF NOT (authorizer_perms @> ARRAY['staff.mfa.reset.request', 'staff.mfa.reset.approve']::text[]) THEN
      RAISE EXCEPTION 'The authorizer does not hold the recovery permissions' USING ERRCODE = '42501';
    END IF;
    -- (c) A live session of the authorizer that was not opened with a recovery code.
    IF NOT EXISTS (SELECT 1 FROM "staff_sessions" ss
                    WHERE ss."id" = OLD."makerSessionId" AND ss."staffAccountId" = OLD."makerStaffId" AND ss."revokedAt" IS NULL
                      AND ss."recoveryCodeUsed" = false
                      AND ss."absoluteExpiresAt" > NEW."decidedAt" AND ss."idleExpiresAt" > NEW."decidedAt") THEN
      RAISE EXCEPTION 'An independent recovery authorization requires a live MFA session of the authorizer' USING ERRCODE = '42501';
    END IF;
    -- (d) A consumed step-up grant from that session, bound to exactly this operation, target, version and body.
    IF NOT EXISTS (SELECT 1 FROM "staff_step_up_grants" g
                    WHERE g."id"::text = NEW."decisionDetails"->>'authorizerStepUpGrantId'
                      AND g."staffAccountId" = OLD."makerStaffId" AND g."sessionId" = OLD."makerSessionId"
                      AND g."operation" = 'governance.recovery.authorize' AND g."targetType" = 'staff_account'
                      AND g."targetId" = OLD."targetId" AND g."targetVersion" = OLD."targetVersion"
                      AND g."payloadHash" = OLD."payloadHash"
                      AND g."consumedAt" IS NOT NULL AND g."consumedAt" < g."expiresAt") THEN
      RAISE EXCEPTION 'An independent recovery authorization requires a fresh step-up bound to this exact operation'
        USING ERRCODE = '42501';
    END IF;
    -- (e) The target: a different, ACTIVE, recovery-restricted account at the bound version, with this pending record.
    IF NOT EXISTS (SELECT 1 FROM "staff_accounts" t
                     JOIN "staff_recovery_authorizations" ra ON ra."id" = t."recoveryReviewAuthorizationId" AND ra."staffAccountId" = t."id"
                    WHERE t."id" = OLD."targetStaffId" AND t."id" <> OLD."makerStaffId" AND t."status" = 'ACTIVE'
                      AND t."recoveryReviewRequiredAt" IS NOT NULL AND t."version" = OLD."targetVersion"
                      AND ra."id"::text = OLD."payload"->>'recoveryAuthorizationId'
                      AND ra."status" = 'RESTRICTED_PENDING_SECURITY_REVIEW') THEN
      RAISE EXCEPTION 'The target is not an active account awaiting this recovery review' USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

-- ── 3. Provisioning tickets: an independently authorized request backs RECOVERY credentials only ─────────────
CREATE OR REPLACE FUNCTION "staff_provisioning_tickets_guard"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'staff_provisioning_tickets rows cannot be deleted' USING ERRCODE = '55000';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW."status" <> 'OPEN' OR NOT EXISTS (
         SELECT 1 FROM "admin_approval_requests" r
          WHERE r."id" = NEW."approvalRequestId" AND r."status" = 'APPROVED'
            AND (r."targetStaffId" = NEW."staffAccountId" OR (r."action" = 'STAFF_INVITE' AND r."targetId" = NEW."staffAccountId"::text))
            AND (r."checkerKind" IS DISTINCT FROM 'SINGLE_AUTHORIZER' OR NEW."purpose" = 'RECOVERY')) THEN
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

-- staff_recovery_authorizations_guard is intentionally unchanged: it already requires an APPROVED
-- STAFF_RECOVERY_COMPLETE request for this record whose maker (and checker, if any) is not the account itself; the
-- single-authorizer row can only reach APPROVED through the verification in section 2. Completion still requires a
-- NEW password and a NEW confirmed authenticator, and staff_accounts_recovery_review_guard still clears the
-- restriction only together with a COMPLETED record and ACTIVE status.
