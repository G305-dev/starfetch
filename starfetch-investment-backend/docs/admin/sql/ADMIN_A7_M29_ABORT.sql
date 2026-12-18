-- =============================================================================
-- Starfetch Admin A7 — ABORT of migration 20261218090000_admin_a7_notifications (m29), BEFORE ANY A7 DATA EXISTS.
--
-- Use only when the m29 change window is aborted (deploy failed halfway, VERIFY failed, or the release is called off)
-- and NO A7 record has been written. It returns the schema to the exact migration-28 state:
--   * drops the 10 A7 tables (their indexes, triggers and seeded system templates go with them),
--   * drops the A7 functions of m29 (public) and of ADMIN_A7_AUTHZ_GUARDS.sql (admin_authz custody schema),
--   * restores the three admin_approval_requests CHECK constraints byte-for-byte from migration 27 (unchanged in m28),
--   * revokes every privilege of the dedicated notification worker role (the role itself is cluster-level; drop it
--     separately with DROP ROLE if desired),
--   * deletes the m29 row from _prisma_migrations so a later `prisma migrate deploy` re-applies it cleanly.
-- REFUSES (and changes nothing) when m29 is not recorded as completely applied (a failed deploy is recovered with
-- `prisma migrate resolve --rolled-back` instead), when any A7 row other than the m29 system-template seed exists, or when an approval
-- request uses an A7 action / target type: from then on the records are immutable evidence and the only way on is a
-- FORWARD FIX (gates OFF, new migration), never this script. Rehearsed in the A6/A7 upgrade rehearsal (abort step).
--
-- Run as the schema OWNER (custody objects are dropped through SET ROLE to the custody role, as in the install):
--   psql "$OWNER_DATABASE_URL" -X -v ON_ERROR_STOP=1 -v authz_role=starfetch_authz -v worker_role=starfetch_notification_worker \
--        -f docs/admin/sql/ADMIN_A7_M29_ABORT.sql
-- One transaction: either everything is undone or nothing is.
-- =============================================================================
\set ON_ERROR_STOP on
\if :{?authz_role}
\else
  \echo 'pass -v authz_role=<custody role> -v worker_role=<notification worker role>'
  SELECT 1/0;
\endif
\if :{?worker_role}
\else
  \echo 'pass -v worker_role=<notification worker role>'
  SELECT 1/0;
\endif
BEGIN;
SELECT set_config('starfetch.a7_worker_role', :'worker_role', true) \gset sf_discard_
DO $do$
DECLARE
  n bigint := 0;
  t text;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM "_prisma_migrations" WHERE migration_name = '20261218090000_admin_a7_notifications') THEN
    RAISE EXCEPTION 'A7_ABORT_REFUSED: migration 20261218090000_admin_a7_notifications is not recorded (nothing to abort)';
  END IF;
  -- A FAILED deploy (Prisma P3018) leaves a row with finished_at NULL and, on PostgreSQL, no m29 object: nothing to drop.
  -- That case is recovered with `prisma migrate resolve --rolled-back` (staged-migration runbook), never with this script.
  IF NOT EXISTS (SELECT 1 FROM "_prisma_migrations" WHERE migration_name = '20261218090000_admin_a7_notifications'
                  AND finished_at IS NOT NULL AND rolled_back_at IS NULL) THEN
    RAISE EXCEPTION 'A7_ABORT_REFUSED: migration 20261218090000_admin_a7_notifications is not completely applied (failed or rolled-back record): use prisma migrate resolve --rolled-back, see the staged-migration runbook';
  END IF;
  FOREACH t IN ARRAY ARRAY['notification_template_versions', 'notification_templates'] LOOP
    IF to_regclass(format('public.%I', t)) IS NOT NULL THEN
      -- Only the 14 + 14 fixed-id system rows seeded by m29 may exist (any staff template, draft or new version has another id).
      EXECUTE format('SELECT count(*) FROM %I WHERE %s', t,
        CASE t WHEN 'notification_templates' THEN '"id"::text NOT LIKE ''a7000000-0000-4000-8000-%''' ELSE '"id"::text NOT LIKE ''a7000000-0000-4000-8001-%'' OR "versionNo" <> 1' END) INTO n;
      IF n > 0 THEN RAISE EXCEPTION 'A7_ABORT_REFUSED: % has % staff-created row(s): forward fix only', t, n; END IF;
    END IF;
  END LOOP;
  FOREACH t IN ARRAY ARRAY['notification_requests', 'notification_request_versions', 'notification_settings_versions', 'notification_events',
                           'notification_messages', 'notification_deliveries', 'notification_delivery_attempts', 'marketing_consent_events'] LOOP
    IF to_regclass(format('public.%I', t)) IS NOT NULL THEN
      EXECUTE format('SELECT count(*) FROM %I', t) INTO n;
      IF n > 0 THEN RAISE EXCEPTION 'A7_ABORT_REFUSED: % has % row(s): forward fix only', t, n; END IF;
    END IF;
  END LOOP;
  SELECT count(*) INTO n FROM "admin_approval_requests"
   WHERE "action" IN ('NOTIFICATION_TEMPLATE_APPROVE', 'NOTIFICATION_SEND', 'CAMPAIGN_APPROVE', 'NOTIFICATION_RETRY', 'NOTIFICATION_SETTINGS_CHANGE')
      OR "targetType" IN ('notification_template_version', 'notification_request', 'notification_delivery', 'notification_settings');
  IF n > 0 THEN RAISE EXCEPTION 'A7_ABORT_REFUSED: % A7 approval request(s) exist: forward fix only', n; END IF;
END $do$;

-- the worker role: every privilege on the remaining (pre-A7) objects. REVOKE on a table also revokes its column grants.
DO $do$
DECLARE w text := current_setting('starfetch.a7_worker_role');
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = w) THEN
    EXECUTE format('REVOKE ALL ON ALL TABLES IN SCHEMA public FROM %I', w);
    EXECUTE format('REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM %I', w);
    EXECUTE format('REVOKE ALL ON ALL FUNCTIONS IN SCHEMA public FROM %I', w);
    EXECUTE format('REVOKE ALL ON SCHEMA public FROM %I', w);
    EXECUTE format('REVOKE ALL ON DATABASE %I FROM %I', current_database(), w);
  END IF;
END $do$;

-- the custody role's column grants added by ADMIN_A7_AUTHZ_GUARDS.sql step 2 on pre-A7 tables (A1–A6 grant none of these)
REVOKE SELECT ("id", "role") ON TABLE "users" FROM :"authz_role";
REVOKE SELECT ("jointAccountId", "userId") ON TABLE "joint_account_members" FROM :"authz_role";

-- m29 tables (CASCADE: their own indexes, triggers, FKs between A7 tables) and functions
DROP TABLE "notification_delivery_attempts", "notification_deliveries", "notification_messages", "notification_events",
           "notification_settings_versions", "notification_request_versions", "notification_requests",
           "notification_template_versions", "notification_templates", "marketing_consent_events" CASCADE;
DROP FUNCTION "admin_a7_authz_guard_pending"();
DROP FUNCTION "notification_templates_integrity"();
DROP FUNCTION "notification_template_versions_integrity"();
DROP FUNCTION "notification_request_versions_integrity"();
DROP FUNCTION "notification_requests_integrity"();
DROP FUNCTION "notification_settings_versions_integrity"();
DROP FUNCTION "notification_events_integrity"();
DROP FUNCTION "notification_messages_integrity"();
DROP FUNCTION "notification_deliveries_integrity"();
DROP FUNCTION "notification_delivery_attempts_integrity"();
DROP FUNCTION "a7_template_content_hash"(UUID, TEXT, INT, TEXT[], TEXT, TEXT, TEXT, TEXT, TEXT, TEXT[]);
DROP FUNCTION "a7_sha256"(TEXT);
DROP FUNCTION "a7_lp"(TEXT);


-- custody-schema objects of ADMIN_A7_AUTHZ_GUARDS.sql (absent if the guard step never ran). Dropped AFTER the tables, so
-- the zz_authz_evidence_guard triggers that use them are already gone (no CASCADE needed).
SET LOCAL ROLE :"authz_role";
DROP FUNCTION IF EXISTS "admin_authz"."a7_monitor_stats"();
DROP FUNCTION IF EXISTS "admin_authz"."a7_audience_member"(JSONB, UUID);
DROP FUNCTION IF EXISTS "admin_authz"."a7_written_now"(XID);
DROP FUNCTION IF EXISTS "admin_authz"."guard_notification_templates"();
DROP FUNCTION IF EXISTS "admin_authz"."guard_notification_template_versions"();
DROP FUNCTION IF EXISTS "admin_authz"."guard_notification_requests"();
DROP FUNCTION IF EXISTS "admin_authz"."guard_notification_request_versions"();
DROP FUNCTION IF EXISTS "admin_authz"."guard_notification_settings_versions"();
DROP FUNCTION IF EXISTS "admin_authz"."guard_notification_events"();
DROP FUNCTION IF EXISTS "admin_authz"."guard_notification_messages"();
DROP FUNCTION IF EXISTS "admin_authz"."guard_notification_deliveries"();
DROP FUNCTION IF EXISTS "admin_authz"."guard_notification_delivery_attempts"();
DROP FUNCTION IF EXISTS "admin_authz"."guard_marketing_consent_events"();
DROP FUNCTION IF EXISTS "admin_authz"."a7_is_worker"();
RESET ROLE;

-- admin_approval_requests: the migration-27 constraints (m28 did not change them), copied byte-for-byte
ALTER TABLE "admin_approval_requests" DROP CONSTRAINT "admin_approval_requests_action";
ALTER TABLE "admin_approval_requests" DROP CONSTRAINT "admin_approval_requests_target_type";
ALTER TABLE "admin_approval_requests" DROP CONSTRAINT "admin_approval_requests_target_shape";
ALTER TABLE "admin_approval_requests" ADD CONSTRAINT "admin_approval_requests_action" CHECK ("action" IN (
  'STAFF_INVITE', 'STAFF_INVITATION_REISSUE', 'STAFF_INVITATION_REVOKE', 'STAFF_SUSPEND', 'STAFF_REINSTATE', 'STAFF_OFFBOARD',
  'STAFF_SESSIONS_REVOKE', 'STAFF_MFA_RESET', 'STAFF_RECOVERY_COMPLETE', 'STAFF_ROLE_GRANT', 'STAFF_ROLE_REVOKE', 'ROLE_DEFINITION_CHANGE',
  'INVESTOR_DEACTIVATE', 'ACCOUNT_ACTIVATE', 'ACCOUNT_AMEND', 'ACCOUNT_SUSPEND', 'ACCOUNT_CLOSE', 'BANK_DETAILS_CHANGE',
  'ACCOUNT_QUARANTINE_RESOLVE',
  'PRODUCT_APPROVE', 'PRODUCT_PUBLISH', 'PRODUCT_DEACTIVATE', 'PRODUCT_TERMS_CHANGE',
  'INVESTMENT_APPROVE', 'INVESTMENT_FUNDING_VERIFY', 'INVESTMENT_FUNDING_RELEASE', 'INVESTMENT_BOOK', 'INVESTMENT_REDEMPTION', 'INVESTMENT_ROLLOVER',
  'MATURITY_SETTLEMENT', 'INTEREST_PAYMENT_SETTLEMENT', 'TRANSACTION_APPROVE', 'TRANSACTION_SETTLE', 'TRANSACTION_REVERSE',
  'RECONCILIATION_MATCH', 'RECONCILIATION_RESOLVE', 'LEDGER_ADJUSTMENT'));
ALTER TABLE "admin_approval_requests" ADD CONSTRAINT "admin_approval_requests_target_type" CHECK ("targetType" IN (
  'staff_account', 'staff_role', 'investor_user', 'investment_account', 'account_quarantine',
  'product', 'investment', 'investment_maturity', 'investment_interest_period', 'financial_transaction', 'reconciliation_item', 'ledger_currency'));
ALTER TABLE "admin_approval_requests" ADD CONSTRAINT "admin_approval_requests_target_shape" CHECK (
     ("action" = 'ROLE_DEFINITION_CHANGE' AND "targetType" = 'staff_role' AND "targetStaffId" IS NULL)
  OR ("action" = 'STAFF_INVITE' AND "targetType" = 'staff_account' AND "targetStaffId" IS NULL)
  OR ("action" IN ('STAFF_INVITATION_REISSUE', 'STAFF_INVITATION_REVOKE', 'STAFF_SUSPEND', 'STAFF_REINSTATE', 'STAFF_OFFBOARD',
                   'STAFF_SESSIONS_REVOKE', 'STAFF_MFA_RESET', 'STAFF_RECOVERY_COMPLETE', 'STAFF_ROLE_GRANT', 'STAFF_ROLE_REVOKE')
      AND "targetType" = 'staff_account' AND "targetStaffId" IS NOT NULL AND "targetId"::text = "targetStaffId"::text)
  OR ("action" = 'INVESTOR_DEACTIVATE' AND "targetType" = 'investor_user' AND "targetStaffId" IS NULL)
  OR ("action" IN ('ACCOUNT_ACTIVATE', 'ACCOUNT_AMEND', 'ACCOUNT_SUSPEND', 'ACCOUNT_CLOSE', 'BANK_DETAILS_CHANGE')
      AND "targetType" = 'investment_account' AND "targetStaffId" IS NULL)
  OR ("action" = 'ACCOUNT_QUARANTINE_RESOLVE' AND "targetType" = 'account_quarantine' AND "targetStaffId" IS NULL)
  OR ("action" IN ('PRODUCT_APPROVE', 'PRODUCT_PUBLISH', 'PRODUCT_DEACTIVATE', 'PRODUCT_TERMS_CHANGE') AND "targetType" = 'product' AND "targetStaffId" IS NULL)
  OR ("action" IN ('INVESTMENT_APPROVE', 'INVESTMENT_FUNDING_VERIFY', 'INVESTMENT_FUNDING_RELEASE', 'INVESTMENT_BOOK', 'INVESTMENT_REDEMPTION', 'INVESTMENT_ROLLOVER')
      AND "targetType" = 'investment' AND "targetStaffId" IS NULL)
  OR ("action" = 'MATURITY_SETTLEMENT' AND "targetType" = 'investment_maturity' AND "targetStaffId" IS NULL)
  OR ("action" = 'INTEREST_PAYMENT_SETTLEMENT' AND "targetType" = 'investment_interest_period' AND "targetStaffId" IS NULL)
  OR ("action" IN ('TRANSACTION_APPROVE', 'TRANSACTION_SETTLE', 'TRANSACTION_REVERSE') AND "targetType" = 'financial_transaction' AND "targetStaffId" IS NULL)
  OR ("action" IN ('RECONCILIATION_MATCH', 'RECONCILIATION_RESOLVE') AND "targetType" = 'reconciliation_item' AND "targetStaffId" IS NULL)
  OR ("action" = 'LEDGER_ADJUSTMENT' AND "targetType" = 'ledger_currency' AND "targetStaffId" IS NULL AND "targetId" ~ '^[A-Z]{3}$'));

DELETE FROM "_prisma_migrations" WHERE migration_name = '20261218090000_admin_a7_notifications';
DO $do$ BEGIN RAISE NOTICE 'A7_M29_ABORT_OK: schema returned to migration 28'; END $do$;
COMMIT;
