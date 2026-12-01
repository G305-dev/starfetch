-- Phase A1 — admin staff security foundation (M1). Additive only.
-- Generated DDL (prisma migrate diff) followed by hand-written constraints, triggers and seed.

-- CreateEnum
CREATE TYPE "StaffAccountStatus" AS ENUM ('INVITED', 'PENDING_MFA', 'ACTIVE', 'SUSPENDED', 'OFFBOARDED');

-- CreateEnum
CREATE TYPE "StaffMfaFactorType" AS ENUM ('TOTP', 'WEBAUTHN');

-- CreateEnum
CREATE TYPE "StaffMfaFactorStatus" AS ENUM ('PENDING', 'ACTIVE', 'REVOKED');

-- CreateEnum
CREATE TYPE "StaffChallengePurpose" AS ENUM ('LOGIN', 'ENROLMENT', 'STEP_UP');

-- CreateTable
CREATE TABLE "staff_accounts" (
    "id" UUID NOT NULL,
    "email" VARCHAR(254) NOT NULL,
    "normalizedEmail" VARCHAR(254) NOT NULL,
    "displayName" VARCHAR(120) NOT NULL,
    "passwordHash" TEXT,
    "status" "StaffAccountStatus" NOT NULL DEFAULT 'INVITED',
    "passwordChangedAt" TIMESTAMPTZ(3),
    "lockedUntil" TIMESTAMPTZ(3),
    "activatedAt" TIMESTAMPTZ(3),
    "suspendedAt" TIMESTAMPTZ(3),
    "suspendReason" VARCHAR(200),
    "offboardedAt" TIMESTAMPTZ(3),
    "lastLoginAt" TIMESTAMPTZ(3),
    "isBootstrapIdentity" BOOLEAN NOT NULL DEFAULT false,
    "version" INTEGER NOT NULL DEFAULT 1,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "staff_accounts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "staff_invitations" (
    "id" UUID NOT NULL,
    "staffAccountId" UUID NOT NULL,
    "tokenHash" CHAR(64) NOT NULL,
    "enrolmentPinHmac" CHAR(64) NOT NULL,
    "pinAttempts" INTEGER NOT NULL DEFAULT 0,
    "pinConsumedAt" TIMESTAMPTZ(3),
    "invitedByStaffId" UUID,
    "approvalReference" VARCHAR(120),
    "expiresAt" TIMESTAMPTZ(3) NOT NULL,
    "acceptedAt" TIMESTAMPTZ(3),
    "revokedAt" TIMESTAMPTZ(3),
    "revokeReason" VARCHAR(40),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "staff_invitations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "staff_mfa_factors" (
    "id" UUID NOT NULL,
    "staffAccountId" UUID NOT NULL,
    "type" "StaffMfaFactorType" NOT NULL,
    "status" "StaffMfaFactorStatus" NOT NULL DEFAULT 'PENDING',
    "secretCiphertext" TEXT NOT NULL,
    "secretIv" VARCHAR(32) NOT NULL,
    "secretAuthTag" VARCHAR(32) NOT NULL,
    "keyVersion" VARCHAR(64) NOT NULL,
    "lastUsedStep" BIGINT NOT NULL DEFAULT 0,
    "confirmedAt" TIMESTAMPTZ(3),
    "revokedAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "staff_mfa_factors_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "staff_recovery_codes" (
    "id" UUID NOT NULL,
    "staffAccountId" UUID NOT NULL,
    "batchId" UUID NOT NULL,
    "codeHmac" CHAR(64) NOT NULL,
    "usedAt" TIMESTAMPTZ(3),
    "invalidatedAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "staff_recovery_codes_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "staff_auth_challenges" (
    "id" UUID NOT NULL,
    "staffAccountId" UUID NOT NULL,
    "purpose" "StaffChallengePurpose" NOT NULL,
    "tokenHash" CHAR(64),
    "sessionId" UUID,
    "enrolmentFactorId" UUID,
    "ipClassHash" CHAR(64) NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "expiresAt" TIMESTAMPTZ(3) NOT NULL,
    "consumedAt" TIMESTAMPTZ(3),
    "consumedReason" VARCHAR(24),
    "lockedAt" TIMESTAMPTZ(3),
    "passwordVerifiedAt" TIMESTAMPTZ(3),
    "operation" VARCHAR(80),
    "targetType" VARCHAR(60),
    "targetId" VARCHAR(80),
    "targetVersion" INTEGER,
    "payloadHash" CHAR(64),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "staff_auth_challenges_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "staff_sessions" (
    "id" UUID NOT NULL,
    "staffAccountId" UUID NOT NULL,
    "tokenHash" CHAR(64) NOT NULL,
    "factorId" UUID NOT NULL,
    "amr" TEXT[],
    "recoveryCodeUsed" BOOLEAN NOT NULL DEFAULT false,
    "mfaVerifiedAt" TIMESTAMPTZ(3) NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL,
    "lastActivityAt" TIMESTAMPTZ(3) NOT NULL,
    "idleExpiresAt" TIMESTAMPTZ(3) NOT NULL,
    "absoluteExpiresAt" TIMESTAMPTZ(3) NOT NULL,
    "ipClassHash" CHAR(64) NOT NULL,
    "ipClassLabel" VARCHAR(64) NOT NULL,
    "revokedAt" TIMESTAMPTZ(3),
    "revokeReason" VARCHAR(40),

    CONSTRAINT "staff_sessions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "staff_step_up_grants" (
    "id" UUID NOT NULL,
    "staffAccountId" UUID NOT NULL,
    "sessionId" UUID NOT NULL,
    "challengeId" UUID NOT NULL,
    "tokenHash" CHAR(64) NOT NULL,
    "operation" VARCHAR(80) NOT NULL,
    "targetType" VARCHAR(60) NOT NULL,
    "targetId" VARCHAR(80) NOT NULL,
    "targetVersion" INTEGER NOT NULL,
    "payloadHash" CHAR(64) NOT NULL,
    "expiresAt" TIMESTAMPTZ(3) NOT NULL,
    "consumedAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "staff_step_up_grants_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "staff_password_resets" (
    "id" UUID NOT NULL,
    "staffAccountId" UUID NOT NULL,
    "tokenHash" CHAR(64) NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "expiresAt" TIMESTAMPTZ(3) NOT NULL,
    "consumedAt" TIMESTAMPTZ(3),
    "revokedAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "staff_password_resets_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "staff_recovery_authorizations" (
    "id" UUID NOT NULL,
    "staffAccountId" UUID NOT NULL,
    "challengeId" UUID NOT NULL,
    "recoveryCodeId" UUID NOT NULL,
    "status" VARCHAR(48) NOT NULL DEFAULT 'RESTRICTED_PENDING_SECURITY_REVIEW',
    "ipClassHash" CHAR(64) NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "staff_recovery_authorizations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "staff_permissions" (
    "key" VARCHAR(128) NOT NULL,
    "nonGrantable" BOOLEAN NOT NULL DEFAULT false,
    "source" VARCHAR(24) NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "staff_permissions_pkey" PRIMARY KEY ("key")
);

-- CreateTable
CREATE TABLE "staff_role_definitions" (
    "id" UUID NOT NULL,
    "roleKey" VARCHAR(40) NOT NULL,
    "version" INTEGER NOT NULL,
    "permissions" TEXT[],
    "status" VARCHAR(32) NOT NULL,
    "approvalId" UUID,
    "effectiveAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "staff_role_definitions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "staff_role_assignments" (
    "id" UUID NOT NULL,
    "staffAccountId" UUID NOT NULL,
    "roleKey" VARCHAR(40) NOT NULL,
    "status" VARCHAR(24) NOT NULL,
    "grantedApprovalId" UUID,
    "bootstrap" BOOLEAN NOT NULL DEFAULT false,
    "activatedAt" TIMESTAMPTZ(3),
    "revokedAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "staff_role_assignments_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "admin_audit_events" (
    "id" UUID NOT NULL,
    "sequence" BIGINT NOT NULL DEFAULT 0,
    "occurredAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "actorKind" VARCHAR(16) NOT NULL,
    "actorStaffId" UUID,
    "sessionId" UUID,
    "action" VARCHAR(80) NOT NULL,
    "targetType" VARCHAR(60),
    "targetId" VARCHAR(80),
    "outcome" VARCHAR(16) NOT NULL,
    "reasonCode" VARCHAR(80),
    "requestId" VARCHAR(100),
    "ipClassHash" CHAR(64),
    "details" JSONB,
    "prevHash" VARCHAR(64) NOT NULL DEFAULT '',
    "eventHash" VARCHAR(64) NOT NULL DEFAULT '',

    CONSTRAINT "admin_audit_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "admin_service_nonces" (
    "id" UUID NOT NULL,
    "keyId" VARCHAR(64) NOT NULL,
    "nonce" VARCHAR(64) NOT NULL,
    "requestTimestamp" TIMESTAMPTZ(3) NOT NULL,
    "expiresAt" TIMESTAMPTZ(3) NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "admin_service_nonces_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "admin_bootstrap_state" (
    "id" SMALLINT NOT NULL DEFAULT 1,
    "status" VARCHAR(24) NOT NULL,
    "approvalReference" VARCHAR(120) NOT NULL,
    "operatorLabel" VARCHAR(120) NOT NULL,
    "staffAccountIds" UUID[],
    "reissueCount" INTEGER NOT NULL DEFAULT 0,
    "issuedAt" TIMESTAMPTZ(3) NOT NULL,
    "completedAt" TIMESTAMPTZ(3),

    CONSTRAINT "admin_bootstrap_state_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "staff_accounts_normalizedEmail_key" ON "staff_accounts"("normalizedEmail");

-- CreateIndex
CREATE INDEX "staff_accounts_status_idx" ON "staff_accounts"("status");

-- CreateIndex
CREATE UNIQUE INDEX "staff_invitations_tokenHash_key" ON "staff_invitations"("tokenHash");

-- CreateIndex
CREATE INDEX "staff_invitations_staffAccountId_idx" ON "staff_invitations"("staffAccountId");

-- CreateIndex
CREATE INDEX "staff_mfa_factors_staffAccountId_status_idx" ON "staff_mfa_factors"("staffAccountId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "staff_recovery_codes_codeHmac_key" ON "staff_recovery_codes"("codeHmac");

-- CreateIndex
CREATE INDEX "staff_recovery_codes_staffAccountId_batchId_idx" ON "staff_recovery_codes"("staffAccountId", "batchId");

-- CreateIndex
CREATE UNIQUE INDEX "staff_auth_challenges_tokenHash_key" ON "staff_auth_challenges"("tokenHash");

-- CreateIndex
CREATE INDEX "staff_auth_challenges_staffAccountId_createdAt_idx" ON "staff_auth_challenges"("staffAccountId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "staff_sessions_tokenHash_key" ON "staff_sessions"("tokenHash");

-- CreateIndex
CREATE INDEX "staff_sessions_staffAccountId_createdAt_idx" ON "staff_sessions"("staffAccountId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "staff_step_up_grants_challengeId_key" ON "staff_step_up_grants"("challengeId");

-- CreateIndex
CREATE UNIQUE INDEX "staff_step_up_grants_tokenHash_key" ON "staff_step_up_grants"("tokenHash");

-- CreateIndex
CREATE INDEX "staff_step_up_grants_sessionId_idx" ON "staff_step_up_grants"("sessionId");

-- CreateIndex
CREATE UNIQUE INDEX "staff_password_resets_tokenHash_key" ON "staff_password_resets"("tokenHash");

-- CreateIndex
CREATE INDEX "staff_password_resets_staffAccountId_idx" ON "staff_password_resets"("staffAccountId");

-- CreateIndex
CREATE UNIQUE INDEX "staff_recovery_authorizations_challengeId_key" ON "staff_recovery_authorizations"("challengeId");

-- CreateIndex
CREATE UNIQUE INDEX "staff_recovery_authorizations_recoveryCodeId_key" ON "staff_recovery_authorizations"("recoveryCodeId");

-- CreateIndex
CREATE INDEX "staff_recovery_authorizations_staffAccountId_status_idx" ON "staff_recovery_authorizations"("staffAccountId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "staff_role_definitions_approvalId_key" ON "staff_role_definitions"("approvalId");

-- CreateIndex
CREATE UNIQUE INDEX "staff_role_definitions_roleKey_version_key" ON "staff_role_definitions"("roleKey", "version");

-- CreateIndex
CREATE INDEX "staff_role_assignments_staffAccountId_status_idx" ON "staff_role_assignments"("staffAccountId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "admin_audit_events_sequence_key" ON "admin_audit_events"("sequence");

-- CreateIndex
CREATE INDEX "admin_audit_events_actorStaffId_occurredAt_idx" ON "admin_audit_events"("actorStaffId", "occurredAt");

-- CreateIndex
CREATE INDEX "admin_audit_events_targetType_targetId_occurredAt_idx" ON "admin_audit_events"("targetType", "targetId", "occurredAt");

-- CreateIndex
CREATE INDEX "admin_service_nonces_expiresAt_idx" ON "admin_service_nonces"("expiresAt");

-- CreateIndex
CREATE UNIQUE INDEX "admin_service_nonces_keyId_nonce_key" ON "admin_service_nonces"("keyId", "nonce");

-- AddForeignKey
ALTER TABLE "staff_invitations" ADD CONSTRAINT "staff_invitations_staffAccountId_fkey" FOREIGN KEY ("staffAccountId") REFERENCES "staff_accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "staff_invitations" ADD CONSTRAINT "staff_invitations_invitedByStaffId_fkey" FOREIGN KEY ("invitedByStaffId") REFERENCES "staff_accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "staff_mfa_factors" ADD CONSTRAINT "staff_mfa_factors_staffAccountId_fkey" FOREIGN KEY ("staffAccountId") REFERENCES "staff_accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "staff_recovery_codes" ADD CONSTRAINT "staff_recovery_codes_staffAccountId_fkey" FOREIGN KEY ("staffAccountId") REFERENCES "staff_accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "staff_auth_challenges" ADD CONSTRAINT "staff_auth_challenges_staffAccountId_fkey" FOREIGN KEY ("staffAccountId") REFERENCES "staff_accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "staff_auth_challenges" ADD CONSTRAINT "staff_auth_challenges_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "staff_sessions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "staff_auth_challenges" ADD CONSTRAINT "staff_auth_challenges_enrolmentFactorId_fkey" FOREIGN KEY ("enrolmentFactorId") REFERENCES "staff_mfa_factors"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "staff_sessions" ADD CONSTRAINT "staff_sessions_staffAccountId_fkey" FOREIGN KEY ("staffAccountId") REFERENCES "staff_accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "staff_sessions" ADD CONSTRAINT "staff_sessions_factorId_fkey" FOREIGN KEY ("factorId") REFERENCES "staff_mfa_factors"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "staff_step_up_grants" ADD CONSTRAINT "staff_step_up_grants_staffAccountId_fkey" FOREIGN KEY ("staffAccountId") REFERENCES "staff_accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "staff_step_up_grants" ADD CONSTRAINT "staff_step_up_grants_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "staff_sessions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "staff_password_resets" ADD CONSTRAINT "staff_password_resets_staffAccountId_fkey" FOREIGN KEY ("staffAccountId") REFERENCES "staff_accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "staff_recovery_authorizations" ADD CONSTRAINT "staff_recovery_authorizations_staffAccountId_fkey" FOREIGN KEY ("staffAccountId") REFERENCES "staff_accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "staff_role_assignments" ADD CONSTRAINT "staff_role_assignments_staffAccountId_fkey" FOREIGN KEY ("staffAccountId") REFERENCES "staff_accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- ═════════════════════════════════════════════════════════════════════════════
-- Phase A1 — constraints Prisma cannot express. Everything below is additive and
-- touches ONLY admin/staff tables. No investor, financial or KYC table changes.
-- ═════════════════════════════════════════════════════════════════════════════

-- staff_accounts ---------------------------------------------------------------
ALTER TABLE "staff_accounts"
  ADD CONSTRAINT "staff_accounts_email_shape" CHECK (length(btrim("email")) BETWEEN 3 AND 254 AND position('@' in "email") > 1),
  ADD CONSTRAINT "staff_accounts_normalized_email" CHECK ("normalizedEmail" = lower(btrim("email"))),
  ADD CONSTRAINT "staff_accounts_display_name" CHECK (length(btrim("displayName")) BETWEEN 1 AND 120),
  ADD CONSTRAINT "staff_accounts_active_has_password" CHECK ("status" NOT IN ('PENDING_MFA', 'ACTIVE') OR "passwordHash" IS NOT NULL),
  ADD CONSTRAINT "staff_accounts_active_has_activation" CHECK ("status" <> 'ACTIVE' OR "activatedAt" IS NOT NULL),
  ADD CONSTRAINT "staff_accounts_version_positive" CHECK ("version" >= 1);

-- staff_invitations ------------------------------------------------------------
ALTER TABLE "staff_invitations"
  ADD CONSTRAINT "staff_invitations_pin_attempts" CHECK ("pinAttempts" BETWEEN 0 AND 5),
  ADD CONSTRAINT "staff_invitations_issuer_or_approval" CHECK ("invitedByStaffId" IS NOT NULL OR length(btrim(coalesce("approvalReference", ''))) >= 3),
  ADD CONSTRAINT "staff_invitations_ttl" CHECK ("expiresAt" > "createdAt" AND "expiresAt" <= "createdAt" + interval '72 hours'),
  ADD CONSTRAINT "staff_invitations_hash_shape" CHECK ("tokenHash" ~ '^[0-9a-f]{64}$' AND "enrolmentPinHmac" ~ '^[0-9a-f]{64}$');
-- At most one open invitation per staff account.
CREATE UNIQUE INDEX "staff_invitations_one_open" ON "staff_invitations" ("staffAccountId")
  WHERE "revokedAt" IS NULL AND "pinConsumedAt" IS NULL;

-- staff_mfa_factors ------------------------------------------------------------
ALTER TABLE "staff_mfa_factors"
  -- Passkeys are not operational in A1: only TOTP factors can exist.
  ADD CONSTRAINT "staff_mfa_factors_totp_only_a1" CHECK ("type" = 'TOTP'),
  ADD CONSTRAINT "staff_mfa_factors_active_confirmed" CHECK ("status" <> 'ACTIVE' OR "confirmedAt" IS NOT NULL),
  ADD CONSTRAINT "staff_mfa_factors_revoked_at" CHECK ("status" <> 'REVOKED' OR "revokedAt" IS NOT NULL),
  ADD CONSTRAINT "staff_mfa_factors_step" CHECK ("lastUsedStep" >= 0);
CREATE UNIQUE INDEX "staff_mfa_factors_one_active" ON "staff_mfa_factors" ("staffAccountId") WHERE "status" = 'ACTIVE';
CREATE UNIQUE INDEX "staff_mfa_factors_one_pending" ON "staff_mfa_factors" ("staffAccountId") WHERE "status" = 'PENDING';

-- staff_auth_challenges ----------------------------------------------------------
ALTER TABLE "staff_auth_challenges"
  ADD CONSTRAINT "staff_auth_challenges_attempts" CHECK ("attempts" BETWEEN 0 AND 5),
  ADD CONSTRAINT "staff_auth_challenges_ttl" CHECK ("expiresAt" > "createdAt" AND "expiresAt" <= "createdAt" + interval '300 seconds'),
  ADD CONSTRAINT "staff_auth_challenges_binding" CHECK (
    ("purpose" = 'STEP_UP' AND "tokenHash" IS NULL AND "sessionId" IS NOT NULL AND "operation" IS NOT NULL
       AND "targetType" IS NOT NULL AND "targetId" IS NOT NULL AND "targetVersion" IS NOT NULL
       AND "payloadHash" ~ '^[0-9a-f]{64}$')
    OR ("purpose" IN ('LOGIN', 'ENROLMENT') AND "tokenHash" IS NOT NULL AND "sessionId" IS NULL AND "operation" IS NULL
        AND "passwordVerifiedAt" IS NOT NULL)
  );

-- staff_sessions -----------------------------------------------------------------
ALTER TABLE "staff_sessions"
  ADD CONSTRAINT "staff_sessions_absolute_8h" CHECK ("absoluteExpiresAt" > "createdAt" AND "absoluteExpiresAt" <= "createdAt" + interval '8 hours'),
  ADD CONSTRAINT "staff_sessions_idle_within_absolute" CHECK ("idleExpiresAt" <= "absoluteExpiresAt"),
  ADD CONSTRAINT "staff_sessions_idle_15m" CHECK ("idleExpiresAt" <= "lastActivityAt" + interval '15 minutes'),
  ADD CONSTRAINT "staff_sessions_amr_nonempty" CHECK (cardinality("amr") > 0),
  -- Positive MFA assurance: a session row cannot exist without a second factor.
  ADD CONSTRAINT "staff_sessions_amr_has_mfa" CHECK ('mfa' = ANY ("amr") AND ('otp' = ANY ("amr") OR 'webauthn' = ANY ("amr"))),
  -- Recovery-code logins never create sessions (D-20).
  ADD CONSTRAINT "staff_sessions_no_recovery" CHECK ("recoveryCodeUsed" = false),
  ADD CONSTRAINT "staff_sessions_revoke_reason" CHECK (("revokedAt" IS NULL) = ("revokeReason" IS NULL));
-- D-07b: at most one live session per staff member.
CREATE UNIQUE INDEX "staff_sessions_one_live" ON "staff_sessions" ("staffAccountId") WHERE "revokedAt" IS NULL;

-- staff_step_up_grants -----------------------------------------------------------
ALTER TABLE "staff_step_up_grants"
  ADD CONSTRAINT "staff_step_up_grants_ttl" CHECK ("expiresAt" > "createdAt" AND "expiresAt" <= "createdAt" + interval '5 minutes'),
  ADD CONSTRAINT "staff_step_up_grants_payload" CHECK ("payloadHash" ~ '^[0-9a-f]{64}$');

-- staff_password_resets ----------------------------------------------------------
ALTER TABLE "staff_password_resets"
  ADD CONSTRAINT "staff_password_resets_ttl" CHECK ("expiresAt" > "createdAt" AND "expiresAt" <= "createdAt" + interval '30 minutes'),
  ADD CONSTRAINT "staff_password_resets_attempts" CHECK ("attempts" BETWEEN 0 AND 5);

-- staff_recovery_authorizations (D-20) -------------------------------------------
-- A1 permits exactly one status. Completing a recovery requires the A2
-- independent-approval workflow and a later migration that relaxes this CHECK.
ALTER TABLE "staff_recovery_authorizations"
  ADD CONSTRAINT "staff_recovery_authorizations_restricted_a1" CHECK ("status" = 'RESTRICTED_PENDING_SECURITY_REVIEW');

-- staff_role_assignments ---------------------------------------------------------
ALTER TABLE "staff_role_assignments"
  ADD CONSTRAINT "staff_role_assignments_status" CHECK ("status" IN ('PENDING_APPROVAL', 'PENDING_ACTIVATION', 'ACTIVE', 'REVOKED')),
  ADD CONSTRAINT "staff_role_assignments_role" CHECK ("roleKey" IN ('SUPER_ADMIN', 'OPERATIONS', 'COMPLIANCE', 'FINANCE', 'INVESTMENT_MANAGER', 'MARKETING', 'AUDITOR')),
  ADD CONSTRAINT "staff_role_assignments_revoked" CHECK (("status" = 'REVOKED') = ("revokedAt" IS NOT NULL)),
  -- A1 only ever creates the two bootstrap SUPER_ADMIN assignments; any other
  -- assignment needs the A2 approval engine (grantedApprovalId).
  ADD CONSTRAINT "staff_role_assignments_a1_origin" CHECK ("bootstrap" = true OR "grantedApprovalId" IS NOT NULL),
  ADD CONSTRAINT "staff_role_assignments_bootstrap_super_admin" CHECK ("bootstrap" = false OR "roleKey" = 'SUPER_ADMIN');
CREATE UNIQUE INDEX "staff_role_assignments_one_open" ON "staff_role_assignments" ("staffAccountId", "roleKey") WHERE "status" <> 'REVOKED';

-- admin_service_nonces -----------------------------------------------------------
ALTER TABLE "admin_service_nonces"
  ADD CONSTRAINT "admin_service_nonces_shape" CHECK ("nonce" ~ '^[A-Za-z0-9_-]{22,64}$' AND "expiresAt" > "requestTimestamp");

-- admin_bootstrap_state ----------------------------------------------------------
ALTER TABLE "admin_bootstrap_state"
  ADD CONSTRAINT "admin_bootstrap_state_singleton" CHECK ("id" = 1),
  ADD CONSTRAINT "admin_bootstrap_state_status" CHECK ("status" IN ('INVITATIONS_ISSUED', 'COMPLETED')),
  ADD CONSTRAINT "admin_bootstrap_state_two_distinct" CHECK (cardinality("staffAccountIds") = 2 AND "staffAccountIds"[1] <> "staffAccountIds"[2]),
  ADD CONSTRAINT "admin_bootstrap_state_reference" CHECK (length(btrim("approvalReference")) >= 3 AND length(btrim("operatorLabel")) >= 2),
  ADD CONSTRAINT "admin_bootstrap_state_completed" CHECK (("status" = 'COMPLETED') = ("completedAt" IS NOT NULL));

-- admin_audit_events -------------------------------------------------------------
ALTER TABLE "admin_audit_events"
  ADD CONSTRAINT "admin_audit_events_actor_kind" CHECK ("actorKind" IN ('STAFF', 'SYSTEM', 'CLI', 'BFF')),
  ADD CONSTRAINT "admin_audit_events_outcome" CHECK ("outcome" IN ('SUCCESS', 'DENIED', 'FAILED'));

-- ── Generic immutability guards (SQLSTATE 55000) ──────────────────────────────
CREATE FUNCTION "admin_reject_mutation"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% on % is not permitted (append-only)', TG_OP, TG_TABLE_NAME USING ERRCODE = '55000';
END;
$$;

-- ── Audit hash chain ──────────────────────────────────────────────────────────
CREATE FUNCTION "admin_audit_field"(v text) RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE WHEN v IS NULL THEN '|~' ELSE '|' || length(v)::text || ':' || v END
$$;

CREATE FUNCTION "admin_audit_event_hash"(
  seq bigint, occurred timestamptz, actor_kind text, actor uuid, sess uuid, act text, ttype text, tid text,
  outcome text, reason text, req text, ipc text, det jsonb, prev text
) RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT encode(sha256(convert_to(
    'sf-admin-audit-v1'
    || "admin_audit_field"(seq::text)
    || "admin_audit_field"(to_char(occurred AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
    || "admin_audit_field"(actor_kind) || "admin_audit_field"(actor::text) || "admin_audit_field"(sess::text)
    || "admin_audit_field"(act) || "admin_audit_field"(ttype) || "admin_audit_field"(tid)
    || "admin_audit_field"(outcome) || "admin_audit_field"(reason) || "admin_audit_field"(req)
    || "admin_audit_field"(ipc) || "admin_audit_field"(det::text) || "admin_audit_field"(prev),
    'UTF8')), 'hex')
$$;

-- Serialised with a transaction-scoped advisory lock: concurrent writers wait,
-- so the chain order equals commit order and the sequence is gap-free.
CREATE FUNCTION "admin_audit_events_chain"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  last_seq bigint;
  last_hash text;
BEGIN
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

CREATE TRIGGER "admin_audit_events_chain" BEFORE INSERT ON "admin_audit_events"
  FOR EACH ROW EXECUTE FUNCTION "admin_audit_events_chain"();
CREATE TRIGGER "admin_audit_events_append_only" BEFORE UPDATE OR DELETE ON "admin_audit_events"
  FOR EACH ROW EXECUTE FUNCTION "admin_reject_mutation"();
CREATE TRIGGER "admin_audit_events_no_truncate" BEFORE TRUNCATE ON "admin_audit_events"
  FOR EACH STATEMENT EXECUTE FUNCTION "admin_reject_mutation"();

-- Returns the first sequence whose link or hash does not verify, or NULL.
-- Detects modified, re-ordered or removed interior rows. Tail truncation is
-- only detectable against an externally anchored head hash (documented).
CREATE FUNCTION "admin_audit_chain_first_break"() RETURNS bigint LANGUAGE plpgsql STABLE AS $$
DECLARE
  r record;
  expected_prev text := repeat('0', 64);
  expected_seq bigint := 1;
BEGIN
  FOR r IN SELECT * FROM "admin_audit_events" ORDER BY "sequence" LOOP
    IF r."sequence" <> expected_seq OR r."prevHash" <> expected_prev OR r."eventHash" <> "admin_audit_event_hash"(
        r."sequence", r."occurredAt", r."actorKind", r."actorStaffId", r."sessionId", r."action", r."targetType",
        r."targetId", r."outcome", r."reasonCode", r."requestId", r."ipClassHash", r."details", r."prevHash") THEN
      RETURN r."sequence";
    END IF;
    expected_prev := r."eventHash";
    expected_seq := expected_seq + 1;
  END LOOP;
  RETURN NULL;
END;
$$;

-- ── Permission catalogue / role definitions are migration-managed data ──────
CREATE TRIGGER "staff_permissions_immutable" BEFORE UPDATE OR DELETE ON "staff_permissions"
  FOR EACH ROW EXECUTE FUNCTION "admin_reject_mutation"();
CREATE TRIGGER "staff_permissions_no_truncate" BEFORE TRUNCATE ON "staff_permissions"
  FOR EACH STATEMENT EXECUTE FUNCTION "admin_reject_mutation"();

CREATE FUNCTION "staff_role_definitions_validate"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  bad text;
BEGIN
  SELECT p INTO bad FROM unnest(NEW."permissions") AS p
   WHERE NOT EXISTS (SELECT 1 FROM "staff_permissions" sp WHERE sp."key" = p AND sp."nonGrantable" = false)
   LIMIT 1;
  IF bad IS NOT NULL THEN
    RAISE EXCEPTION 'Role definition % v% contains an unknown or non-grantable permission', NEW."roleKey", NEW."version"
      USING ERRCODE = '23514';
  END IF;
  IF cardinality(NEW."permissions") <> (SELECT count(DISTINCT p) FROM unnest(NEW."permissions") AS p) THEN
    RAISE EXCEPTION 'Role definition contains duplicate permissions' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "staff_role_definitions_validate" BEFORE INSERT ON "staff_role_definitions"
  FOR EACH ROW EXECUTE FUNCTION "staff_role_definitions_validate"();
CREATE TRIGGER "staff_role_definitions_immutable" BEFORE UPDATE OR DELETE ON "staff_role_definitions"
  FOR EACH ROW EXECUTE FUNCTION "admin_reject_mutation"();
CREATE TRIGGER "staff_role_definitions_no_truncate" BEFORE TRUNCATE ON "staff_role_definitions"
  FOR EACH STATEMENT EXECUTE FUNCTION "admin_reject_mutation"();
ALTER TABLE "staff_role_definitions"
  ADD CONSTRAINT "staff_role_definitions_role" CHECK ("roleKey" IN ('SUPER_ADMIN', 'OPERATIONS', 'COMPLIANCE', 'FINANCE', 'INVESTMENT_MANAGER', 'MARKETING', 'AUDITOR')),
  ADD CONSTRAINT "staff_role_definitions_status" CHECK ("status" IN ('UNAPPROVED_BASELINE', 'APPROVED')),
  ADD CONSTRAINT "staff_role_definitions_approved" CHECK ("status" <> 'APPROVED' OR ("approvalId" IS NOT NULL AND "effectiveAt" IS NOT NULL));

-- ── Recovery authorizations are durable evidence ─────────────────────────────
CREATE TRIGGER "staff_recovery_authorizations_immutable" BEFORE UPDATE OR DELETE ON "staff_recovery_authorizations"
  FOR EACH ROW EXECUTE FUNCTION "admin_reject_mutation"();
CREATE TRIGGER "staff_recovery_authorizations_no_truncate" BEFORE TRUNCATE ON "staff_recovery_authorizations"
  FOR EACH STATEMENT EXECUTE FUNCTION "admin_reject_mutation"();

-- ── Bootstrap state: never deleted, never reset ─────────────────────────────
CREATE FUNCTION "admin_bootstrap_state_guard"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'admin_bootstrap_state cannot be deleted' USING ERRCODE = '55000';
  END IF;
  IF NEW."id" <> OLD."id" OR NEW."approvalReference" <> OLD."approvalReference"
     OR NEW."operatorLabel" <> OLD."operatorLabel" OR NEW."staffAccountIds" <> OLD."staffAccountIds"
     OR NEW."issuedAt" <> OLD."issuedAt" OR NEW."reissueCount" < OLD."reissueCount"
     OR (OLD."status" = 'COMPLETED' AND (NEW."status" <> 'COMPLETED' OR NEW."completedAt" IS DISTINCT FROM OLD."completedAt"))
     OR (OLD."status" = 'COMPLETED' AND NEW."reissueCount" <> OLD."reissueCount") THEN
    RAISE EXCEPTION 'admin_bootstrap_state can only move forward' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "admin_bootstrap_state_guard" BEFORE UPDATE OR DELETE ON "admin_bootstrap_state"
  FOR EACH ROW EXECUTE FUNCTION "admin_bootstrap_state_guard"();
CREATE TRIGGER "admin_bootstrap_state_no_truncate" BEFORE TRUNCATE ON "admin_bootstrap_state"
  FOR EACH STATEMENT EXECUTE FUNCTION "admin_reject_mutation"();


-- ── Permission catalogue seed (83 frontend + 19 A0 additions; 2 non-grantable) ──
INSERT INTO "staff_permissions" ("key", "nonGrantable", "source") VALUES
  ('admin.dashboard.read', false, 'frontend'),
  ('investors.read', false, 'frontend'),
  ('investors.invite', false, 'frontend'),
  ('investors.deactivate.request', false, 'frontend'),
  ('kyc.read', false, 'frontend'),
  ('kyc.review', false, 'frontend'),
  ('kyc.compliance.final', false, 'frontend'),
  ('investments.read', false, 'frontend'),
  ('investments.prepare', false, 'frontend'),
  ('transactions.read', false, 'frontend'),
  ('transactions.prepare', false, 'frontend'),
  ('portfolios.read', false, 'frontend'),
  ('settings.read', false, 'frontend'),
  ('audit.read', false, 'frontend'),
  ('accounts.read', false, 'frontend'),
  ('accounts.update.request', false, 'frontend'),
  ('accounts.suspend.request', false, 'frontend'),
  ('accounts.close.request', false, 'frontend'),
  ('bank-details.read', false, 'frontend'),
  ('bank-details.change.request', false, 'frontend'),
  ('kyc.documents.view', false, 'frontend'),
  ('kyc.amend-review.request', false, 'frontend'),
  ('compliance.aml-review', false, 'frontend'),
  ('compliance.pep-review', false, 'frontend'),
  ('compliance.risk-assess', false, 'frontend'),
  ('investments.approve', false, 'frontend'),
  ('investments.funding.verify', false, 'frontend'),
  ('investments.book', false, 'frontend'),
  ('investments.redemption.request', false, 'frontend'),
  ('investments.rollover.request', false, 'frontend'),
  ('transactions.approve', false, 'frontend'),
  ('transactions.settle.verify', false, 'frontend'),
  ('transactions.reverse.request', false, 'frontend'),
  ('portfolios.valuation-adjust.request', false, 'frontend'),
  ('products.read', false, 'frontend'),
  ('products.draft', false, 'frontend'),
  ('products.approve', false, 'frontend'),
  ('products.publish', false, 'frontend'),
  ('products.rate-change.request', false, 'frontend'),
  ('campaigns.read', false, 'frontend'),
  ('campaigns.draft', false, 'frontend'),
  ('campaigns.approve', false, 'frontend'),
  ('campaigns.publish', false, 'frontend'),
  ('notifications.read', false, 'frontend'),
  ('notifications.compose', false, 'frontend'),
  ('notifications.approve', false, 'frontend'),
  ('notifications.schedule', false, 'frontend'),
  ('notifications.templates.manage', false, 'frontend'),
  ('notifications.retry.request', false, 'frontend'),
  ('notifications.settings.manage', false, 'frontend'),
  ('approvals.read', false, 'frontend'),
  ('approvals.approve', true, 'frontend'),
  ('approvals.reject', true, 'frontend'),
  ('maturities.read', false, 'frontend'),
  ('maturities.settlement.verify', false, 'frontend'),
  ('finance.read', false, 'frontend'),
  ('finance.reconcile', false, 'frontend'),
  ('finance.statement-import', false, 'frontend'),
  ('finance.adjustment.request', false, 'frontend'),
  ('finance.approve', false, 'frontend'),
  ('reports.read', false, 'frontend'),
  ('reports.export.request', false, 'frontend'),
  ('documents.read', false, 'frontend'),
  ('documents.view', false, 'frontend'),
  ('documents.download.request', false, 'frontend'),
  ('documents.access-history.read', false, 'frontend'),
  ('support.read', false, 'frontend'),
  ('support.respond', false, 'frontend'),
  ('support.assign', false, 'frontend'),
  ('support.escalate', false, 'frontend'),
  ('support.internal-notes.read', false, 'frontend'),
  ('staff.read', false, 'frontend'),
  ('staff.invite', false, 'frontend'),
  ('staff.role.assign.request', false, 'frontend'),
  ('staff.suspend.request', false, 'frontend'),
  ('staff.sessions.read', false, 'frontend'),
  ('staff.sessions.revoke.request', false, 'frontend'),
  ('staff.permissions.approve', false, 'frontend'),
  ('audit.export.request', false, 'frontend'),
  ('security.monitor.read', false, 'frontend'),
  ('settings.general.manage', false, 'frontend'),
  ('settings.security.manage', false, 'frontend'),
  ('settings.integration.read', false, 'frontend'),
  ('investors.deactivate.approve', false, 'a0-additional'),
  ('investments.redemption.approve', false, 'a0-additional'),
  ('investments.rollover.approve', false, 'a0-additional'),
  ('transactions.reverse.approve', false, 'a0-additional'),
  ('portfolios.valuation-adjust.approve', false, 'a0-additional'),
  ('settings.change.approve', false, 'a0-additional'),
  ('audit.export.approve', false, 'a0-additional'),
  ('accounts.activate.request', false, 'a0-additional'),
  ('accounts.activate.approve', false, 'a0-additional'),
  ('accounts.change.approve', false, 'a0-additional'),
  ('bank-details.verify', false, 'a0-additional'),
  ('bank-details.change.approve', false, 'a0-additional'),
  ('finance.reconcile.approve', false, 'a0-additional'),
  ('reports.export.approve', false, 'a0-additional'),
  ('documents.download.approve', false, 'a0-additional'),
  ('staff.reinstate.request', false, 'a0-additional'),
  ('staff.offboard.request', false, 'a0-additional'),
  ('staff.mfa.reset.request', false, 'a0-additional'),
  ('staff.mfa.reset.approve', false, 'a0-additional');

-- ── Role definitions v1: UNAPPROVED_BASELINE (D-45). Definitions only; no assignments. ──
INSERT INTO "staff_role_definitions" ("id", "roleKey", "version", "permissions", "status", "approvalId", "effectiveAt") VALUES
  (gen_random_uuid(), 'SUPER_ADMIN', 1, '{"admin.dashboard.read","investors.read","kyc.read","investments.read","transactions.read","portfolios.read","settings.read","settings.general.manage","settings.security.manage","settings.integration.read","settings.change.approve","audit.read","accounts.read","bank-details.read","products.read","campaigns.read","notifications.read","notifications.settings.manage","approvals.read","maturities.read","reports.read","documents.read","documents.access-history.read","support.read","staff.read","staff.invite","staff.role.assign.request","staff.suspend.request","staff.sessions.read","staff.sessions.revoke.request","staff.permissions.approve","staff.reinstate.request","staff.offboard.request","staff.mfa.reset.request","staff.mfa.reset.approve","security.monitor.read"}'::text[], 'UNAPPROVED_BASELINE', NULL, NULL),
  (gen_random_uuid(), 'OPERATIONS', 1, '{"admin.dashboard.read","investors.read","investors.invite","investors.deactivate.request","kyc.read","kyc.review","kyc.documents.view","kyc.amend-review.request","investments.read","investments.prepare","investments.redemption.request","investments.rollover.request","transactions.read","transactions.prepare","transactions.reverse.request","portfolios.read","settings.read","settings.integration.read","accounts.read","accounts.update.request","accounts.suspend.request","accounts.close.request","accounts.activate.request","bank-details.read","bank-details.change.request","bank-details.verify","products.read","campaigns.read","notifications.read","notifications.compose","notifications.schedule","notifications.templates.manage","notifications.retry.request","approvals.read","maturities.read","reports.read","reports.export.request","documents.read","documents.view","documents.download.request","support.read","support.respond","support.assign","support.escalate","support.internal-notes.read"}'::text[], 'UNAPPROVED_BASELINE', NULL, NULL),
  (gen_random_uuid(), 'COMPLIANCE', 1, '{"admin.dashboard.read","investors.read","investors.deactivate.request","investors.deactivate.approve","kyc.read","kyc.review","kyc.compliance.final","kyc.documents.view","kyc.amend-review.request","investments.read","transactions.read","transactions.reverse.request","portfolios.read","settings.read","settings.integration.read","audit.read","audit.export.request","audit.export.approve","accounts.read","accounts.suspend.request","accounts.close.request","accounts.activate.approve","accounts.change.approve","bank-details.read","bank-details.change.approve","compliance.aml-review","compliance.pep-review","compliance.risk-assess","products.read","products.approve","campaigns.read","campaigns.draft","campaigns.approve","notifications.read","notifications.compose","notifications.approve","notifications.templates.manage","approvals.read","maturities.read","finance.read","reports.read","reports.export.request","reports.export.approve","documents.read","documents.view","documents.download.request","documents.access-history.read","documents.download.approve","support.read","support.escalate","support.internal-notes.read","staff.read","staff.role.assign.request","staff.suspend.request","staff.sessions.read","staff.sessions.revoke.request","security.monitor.read"}'::text[], 'UNAPPROVED_BASELINE', NULL, NULL),
  (gen_random_uuid(), 'FINANCE', 1, '{"admin.dashboard.read","investors.read","investments.read","investments.approve","investments.funding.verify","investments.book","investments.redemption.request","investments.rollover.request","investments.redemption.approve","investments.rollover.approve","transactions.read","transactions.prepare","transactions.approve","transactions.settle.verify","transactions.reverse.request","portfolios.read","portfolios.valuation-adjust.request","portfolios.valuation-adjust.approve","settings.read","settings.integration.read","audit.read","accounts.read","bank-details.read","bank-details.change.request","products.read","products.rate-change.request","notifications.read","approvals.read","maturities.read","maturities.settlement.verify","finance.read","finance.reconcile","finance.statement-import","finance.adjustment.request","finance.reconcile.approve","reports.read","reports.export.request","documents.read","documents.view","documents.download.request"}'::text[], 'UNAPPROVED_BASELINE', NULL, NULL),
  (gen_random_uuid(), 'INVESTMENT_MANAGER', 1, '{"admin.dashboard.read","investors.read","investments.read","investments.prepare","investments.redemption.request","investments.rollover.request","transactions.read","portfolios.read","portfolios.valuation-adjust.request","settings.read","products.read","products.draft","products.publish","products.rate-change.request","approvals.read","maturities.read","reports.read","reports.export.request","documents.read","documents.view","documents.download.request"}'::text[], 'UNAPPROVED_BASELINE', NULL, NULL),
  (gen_random_uuid(), 'MARKETING', 1, '{"admin.dashboard.read","products.read","campaigns.read","campaigns.draft","campaigns.publish","notifications.read","notifications.compose","notifications.schedule","notifications.templates.manage","notifications.retry.request","reports.read"}'::text[], 'UNAPPROVED_BASELINE', NULL, NULL),
  (gen_random_uuid(), 'AUDITOR', 1, '{"admin.dashboard.read","investors.read","kyc.read","investments.read","transactions.read","portfolios.read","settings.read","settings.integration.read","audit.read","audit.export.request","accounts.read","bank-details.read","products.read","campaigns.read","notifications.read","approvals.read","maturities.read","finance.read","reports.read","documents.read","documents.access-history.read","support.read","staff.read","staff.sessions.read","security.monitor.read"}'::text[], 'UNAPPROVED_BASELINE', NULL, NULL);
