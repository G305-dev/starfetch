-- =============================================================================
-- Starfetch Admin A1 — roll back ONLY the hardening migration
-- 20261128120000_admin_a1_security_hardening (decision H-16).
--
--   psql "$OWNER_DATABASE_URL" -v ON_ERROR_STOP=1 -v operator="<name>" -v approval_ref="<ticket>" \
--     -f docs/admin/sql/ADMIN_A1_HARDENING_ROLLBACK.sql
--   then: revert the code to the A1 patch, and re-run ADMIN_A1_DB_PRIVILEGES.sql if roles are used.
--
-- Run as the OWNER. One transaction; either everything below happens or nothing does.
--
-- Precondition (refused otherwise, nothing changes):
--   * -v operator (>= 2 characters) and -v approval_ref (>= 3 characters) are given;
--   * the hardening migration is applied;
--   * every recovery-restricted account is SUSPENDED or OFFBOARDED. The A1 code cannot represent the restriction
--     and would let an INVITED / PENDING_MFA / ACTIVE restricted account sign in again (suspend it with the CLI first).
--
-- What it does:
--   1. archives the recovery restrictions and the role-definition approvals into the insert-only tables
--      admin_a1_hardening_rollback_recovery_reviews / admin_a1_hardening_rollback_role_approvals (kept after the
--      rollback; a later rollback appends under a new rollbackId);
--   2. drops the hardening columns, constraints, indexes, triggers, functions and the staff_role_approvals table;
--   3. restores the A1 audit-chain function (no isolation check);
--   4. deletes the _prisma_migrations row, so `prisma migrate deploy` can re-apply the hardening later;
--   5. appends ADMIN_SCHEMA_HARDENING_ROLLED_BACK to the audit chain (actor CLI, operator + approval reference).
--
-- Note: approved Super Admin definitions revert to A1 semantics (the resolver no longer requires an approval).
-- Re-applying the hardening migration refuses while APPROVED definitions exist (see its precondition).
-- =============================================================================

\set ON_ERROR_STOP on

\if :{?operator}
\else
  DO $$ BEGIN RAISE EXCEPTION 'refusing rollback: -v operator=<name> is required'; END $$;
\endif
\if :{?approval_ref}
\else
  DO $$ BEGIN RAISE EXCEPTION 'refusing rollback: -v approval_ref=<ticket> is required'; END $$;
\endif

SELECT set_config('starfetch.rollback_operator', :'operator', false),
       -- (\gset into a throwaway psql variable instead of \g /dev/null: works with psql on Windows, Linux and macOS)
       set_config('starfetch.rollback_approval_ref', :'approval_ref', false) \gset sf_discard_

BEGIN;

-- Offline operation: no admin writes may interleave with the checks and the DDL.
LOCK TABLE "staff_accounts", "staff_auth_challenges", "staff_mfa_factors", "staff_role_definitions"
  IN ACCESS EXCLUSIVE MODE;

DO $$
DECLARE
  op  text := btrim(current_setting('starfetch.rollback_operator'));
  ref text := btrim(current_setting('starfetch.rollback_approval_ref'));
  open_restrictions int;
BEGIN
  IF length(op) < 2 THEN
    RAISE EXCEPTION 'refusing rollback: -v operator must name the operator (at least 2 characters)';
  END IF;
  IF length(ref) < 3 THEN
    RAISE EXCEPTION 'refusing rollback: -v approval_ref must reference the approved change (at least 3 characters)';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM "_prisma_migrations"
                  WHERE "migration_name" = '20261128120000_admin_a1_security_hardening' AND "finished_at" IS NOT NULL)
     OR to_regclass('public.staff_role_approvals') IS NULL THEN
    RAISE EXCEPTION 'refusing rollback: the hardening migration 20261128120000_admin_a1_security_hardening is not applied';
  END IF;
  SELECT count(*) INTO open_restrictions FROM "staff_accounts"
   WHERE "recoveryReviewRequiredAt" IS NOT NULL AND "status" NOT IN ('SUSPENDED', 'OFFBOARDED');
  IF open_restrictions > 0 THEN
    RAISE EXCEPTION 'refusing rollback: % account(s) with an outstanding recovery security review are not suspended/offboarded (suspend them with the CLI first)', open_restrictions;
  END IF;
END
$$;

-- 1. Evidence archive (insert-only; reuses the A1 guard function, so no new function is introduced).
CREATE TABLE IF NOT EXISTS "admin_a1_hardening_rollback_recovery_reviews" (
  "rollbackId"               UUID NOT NULL,
  "archivedAt"               TIMESTAMPTZ(3) NOT NULL,
  "staffAccountId"           UUID NOT NULL,
  "staffStatus"              TEXT NOT NULL,
  "recoveryReviewRequiredAt" TIMESTAMPTZ(3) NOT NULL,
  "recoveryAuthorizationId"  UUID NOT NULL,
  "authorizationStatus"      VARCHAR(48),
  "challengeId"              UUID,
  "recoveryCodeId"           UUID,
  "authorizationCreatedAt"   TIMESTAMPTZ(3),
  CONSTRAINT "admin_a1_hardening_rollback_recovery_reviews_pkey" PRIMARY KEY ("rollbackId", "staffAccountId")
);
CREATE TABLE IF NOT EXISTS "admin_a1_hardening_rollback_role_approvals" (
  "rollbackId"        UUID NOT NULL,
  "archivedAt"        TIMESTAMPTZ(3) NOT NULL,
  "id"                UUID NOT NULL,
  "kind"              VARCHAR(40) NOT NULL,
  "roleKey"           VARCHAR(40) NOT NULL,
  "approvalReference" VARCHAR(120) NOT NULL,
  "operatorLabel"     VARCHAR(120),
  "makerStaffId"      UUID,
  "checkerStaffId"    UUID,
  "approvedAt"        TIMESTAMPTZ(3) NOT NULL,
  "createdAt"         TIMESTAMPTZ(3) NOT NULL,
  "definitionIds"     UUID[] NOT NULL,
  CONSTRAINT "admin_a1_hardening_rollback_role_approvals_pkey" PRIMARY KEY ("rollbackId", "id")
);
CREATE OR REPLACE TRIGGER "rb_recovery_reviews_immutable" BEFORE UPDATE OR DELETE ON "admin_a1_hardening_rollback_recovery_reviews"
  FOR EACH ROW EXECUTE FUNCTION "admin_reject_mutation"();
CREATE OR REPLACE TRIGGER "rb_recovery_reviews_no_truncate_immutable" BEFORE TRUNCATE ON "admin_a1_hardening_rollback_recovery_reviews"
  FOR EACH STATEMENT EXECUTE FUNCTION "admin_reject_mutation"();
CREATE OR REPLACE TRIGGER "rb_role_approvals_immutable" BEFORE UPDATE OR DELETE ON "admin_a1_hardening_rollback_role_approvals"
  FOR EACH ROW EXECUTE FUNCTION "admin_reject_mutation"();
CREATE OR REPLACE TRIGGER "rb_role_approvals_no_truncate_immutable" BEFORE TRUNCATE ON "admin_a1_hardening_rollback_role_approvals"
  FOR EACH STATEMENT EXECUTE FUNCTION "admin_reject_mutation"();
REVOKE ALL ON TABLE "admin_a1_hardening_rollback_recovery_reviews", "admin_a1_hardening_rollback_role_approvals" FROM PUBLIC;

-- (\gset into a throwaway psql variable instead of \g /dev/null: works with psql on Windows, Linux and macOS)
SELECT set_config('starfetch.rollback_id', gen_random_uuid()::text, false) \gset sf_discard_

INSERT INTO "admin_a1_hardening_rollback_recovery_reviews"
SELECT current_setting('starfetch.rollback_id')::uuid, date_trunc('milliseconds', now()),
       s."id", s."status"::text, s."recoveryReviewRequiredAt", s."recoveryReviewAuthorizationId",
       a."status", a."challengeId", a."recoveryCodeId", a."createdAt"
  FROM "staff_accounts" s
  LEFT JOIN "staff_recovery_authorizations" a ON a."id" = s."recoveryReviewAuthorizationId"
 WHERE s."recoveryReviewRequiredAt" IS NOT NULL;

INSERT INTO "admin_a1_hardening_rollback_role_approvals"
SELECT current_setting('starfetch.rollback_id')::uuid, date_trunc('milliseconds', now()),
       ap."id", ap."kind", ap."roleKey", ap."approvalReference", ap."operatorLabel", ap."makerStaffId", ap."checkerStaffId",
       ap."approvedAt", ap."createdAt",
       coalesce((SELECT array_agg(d."id" ORDER BY d."id") FROM "staff_role_definitions" d WHERE d."approvalId" = ap."id"), '{}')
  FROM "staff_role_approvals" ap;

-- 2. Drop the hardening objects (reverse order of the migration).
DROP TRIGGER "staff_role_definitions_policy" ON "staff_role_definitions";
DROP FUNCTION "staff_role_definitions_policy"();
DROP FUNCTION "staff_super_admin_forbidden_permissions"();
ALTER TABLE "staff_role_definitions" DROP CONSTRAINT "staff_role_definitions_approvalId_fkey";
DROP TABLE "staff_role_approvals";

ALTER TABLE "staff_mfa_factors" DROP CONSTRAINT "staff_mfa_factors_version_positive";
ALTER TABLE "staff_mfa_factors" DROP COLUMN "version";

ALTER TABLE "staff_auth_challenges" DROP CONSTRAINT "staff_auth_challenges_replacement";
ALTER TABLE "staff_auth_challenges" DROP CONSTRAINT "staff_auth_challenges_replacedById_fkey";
ALTER TABLE "staff_auth_challenges" DROP COLUMN "replacedById";

DROP TRIGGER "staff_accounts_recovery_review_guard" ON "staff_accounts";
DROP FUNCTION "staff_accounts_recovery_review_guard"();
ALTER TABLE "staff_accounts" DROP CONSTRAINT "staff_accounts_recovery_review_pair";
ALTER TABLE "staff_accounts" DROP CONSTRAINT "staff_accounts_recoveryReviewAuthorizationId_fkey";
DROP INDEX "staff_accounts_recoveryReviewAuthorizationId_key";
ALTER TABLE "staff_accounts" DROP COLUMN "recoveryReviewRequiredAt";
ALTER TABLE "staff_accounts" DROP COLUMN "recoveryReviewAuthorizationId";

-- 3. The A1 audit-chain function, verbatim from 20261127120000_admin_a1_staff_security_foundation.
CREATE OR REPLACE FUNCTION "admin_audit_events_chain"() RETURNS trigger LANGUAGE plpgsql AS $$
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

-- 4. Forget the migration so it can be re-applied later.
DELETE FROM "_prisma_migrations" WHERE "migration_name" = '20261128120000_admin_a1_security_hardening';

-- 5. Audit.
INSERT INTO "admin_audit_events" ("id", "actorKind", "action", "targetType", "targetId", "outcome", "reasonCode", "details")
SELECT gen_random_uuid(), 'CLI', 'ADMIN_SCHEMA_HARDENING_ROLLED_BACK', 'schema_migration',
       '20261128120000_admin_a1_security_hardening', 'SUCCESS', 'H-16',
       jsonb_build_object(
         'operator', btrim(current_setting('starfetch.rollback_operator')),
         'approvalReference', btrim(current_setting('starfetch.rollback_approval_ref')),
         'rollbackId', current_setting('starfetch.rollback_id'),
         'archivedRecoveryReviews', (SELECT count(*) FROM "admin_a1_hardening_rollback_recovery_reviews"
                                      WHERE "rollbackId" = current_setting('starfetch.rollback_id')::uuid),
         'archivedRoleApprovals', (SELECT count(*) FROM "admin_a1_hardening_rollback_role_approvals"
                                    WHERE "rollbackId" = current_setting('starfetch.rollback_id')::uuid));

COMMIT;

SELECT 'hardening rolled back; rollbackId=' || current_setting('starfetch.rollback_id') AS result;
