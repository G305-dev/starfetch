-- =============================================================================
-- Starfetch Admin A3: roll back ONE investment-account backfill run (rollback reference BACKFILL:<runId>).
--
--   psql "$OWNER_DATABASE_URL" -X -v ON_ERROR_STOP=1 -v operator="<name>" -v approval_ref="<ticket>" \
--     -v run_id=<uuid printed by investment-accounts-backfill> -f docs/admin/sql/ADMIN_A3_BACKFILL_ROLLBACK.sql
--
-- Run as the OWNER (migration / break-glass credential; never a runtime). One transaction: all or nothing.
--
-- Investment accounts, quarantine findings and backfill runs cannot be deleted by any role in normal operation (row
-- triggers). This script is the ONLY sanctioned exception and it removes a run's rows only while the run is still
-- untouched by governance. It REFUSES (and changes nothing) when any of the following holds:
--   * the run does not exist or has not completed;
--   * an account of the run moved past version 1 (any approved activation / amendment / suspension / closure);
--   * any approval request (pending or decided) targets an account of the run or a quarantine record of the run;
--   * a bank account record exists for an account of the run;
--   * a quarantine record of the run was resolved, or a resolution of another record linked to / created from an
--     account of the run;
--   * a later backfill run exists (roll back newest first).
-- What it does: unlinks the portfolios linked to the run's accounts (holdings / transactions are never touched),
-- deletes the run's quarantine records, accounts and the run record, and appends an audit event
-- INVESTMENT_ACCOUNT_BACKFILL_ROLLED_BACK (actorKind CLI, reasonCode BACKFILL:<runId>). The authz evidence ledger keeps
-- every entry of the run (evidence is never destroyed). Then run `investment-accounts-backfill-verify`; a fresh
-- backfill can be run afterwards.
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
\if :{?run_id}
\else
  DO $$ BEGIN RAISE EXCEPTION 'refusing rollback: -v run_id=<uuid> is required'; END $$;
\endif

SELECT set_config('starfetch.rb_operator', :'operator', false),
       set_config('starfetch.rb_ref', :'approval_ref', false),
       set_config('starfetch.rb_run', :'run_id', false) \gset sf_discard_

BEGIN;
SET LOCAL lock_timeout = '10s';
-- Serialize with any backfill (same advisory key as the CLI) and freeze the affected tables.
SELECT pg_advisory_xact_lock(hashtext('starfetch:a3:investment-account-backfill')) \gset sf_discard_
LOCK TABLE "investment_accounts", "investment_account_quarantine", "investment_account_backfill_runs", "portfolios",
           "bank_account_records" IN SHARE ROW EXCLUSIVE MODE;

DO $$
DECLARE
  op TEXT := btrim(current_setting('starfetch.rb_operator'));
  ref TEXT := btrim(current_setting('starfetch.rb_ref'));
  run UUID;
  r RECORD;
  n BIGINT;
BEGIN
  IF length(op) < 2 THEN RAISE EXCEPTION 'refusing rollback: operator must be at least 2 characters'; END IF;
  IF length(ref) < 3 THEN RAISE EXCEPTION 'refusing rollback: approval_ref must be at least 3 characters'; END IF;
  BEGIN
    run := current_setting('starfetch.rb_run')::uuid;
  EXCEPTION WHEN others THEN
    RAISE EXCEPTION 'refusing rollback: run_id is not a UUID';
  END;
  SELECT * INTO r FROM "investment_account_backfill_runs" WHERE "id" = run;
  IF NOT FOUND THEN RAISE EXCEPTION 'refusing rollback: backfill run % does not exist', run; END IF;
  IF r."completedAt" IS NULL THEN RAISE EXCEPTION 'refusing rollback: backfill run % has not completed', run; END IF;
  IF EXISTS (SELECT 1 FROM "investment_account_backfill_runs" WHERE "startedAt" > r."startedAt") THEN
    RAISE EXCEPTION 'refusing rollback: a later backfill run exists (roll back newest first)';
  END IF;
  SELECT count(*) INTO n FROM "investment_accounts" WHERE "backfillRunId" = run AND "version" <> 1;
  IF n > 0 THEN RAISE EXCEPTION 'refusing rollback: % account(s) of the run were changed by approved requests', n; END IF;
  SELECT count(*) INTO n FROM "admin_approval_requests" q
   WHERE (q."targetType" = 'investment_account' AND q."targetId" IN (SELECT a."id"::text FROM "investment_accounts" a WHERE a."backfillRunId" = run))
      OR (q."targetType" = 'account_quarantine' AND q."targetId" IN (SELECT x."id"::text FROM "investment_account_quarantine" x WHERE x."runId" = run));
  IF n > 0 THEN RAISE EXCEPTION 'refusing rollback: % approval request(s) target accounts or quarantine records of the run', n; END IF;
  SELECT count(*) INTO n FROM "bank_account_records" b JOIN "investment_accounts" a ON a."id" = b."investmentAccountId" WHERE a."backfillRunId" = run;
  IF n > 0 THEN RAISE EXCEPTION 'refusing rollback: % bank account record(s) exist for accounts of the run', n; END IF;
  SELECT count(*) INTO n FROM "investment_account_quarantine" x
   WHERE (x."runId" = run AND x."status" <> 'OPEN')
      OR x."resolvedAccountId" IN (SELECT a."id" FROM "investment_accounts" a WHERE a."backfillRunId" = run);
  IF n > 0 THEN RAISE EXCEPTION 'refusing rollback: % quarantine record(s) of / referring to the run were resolved', n; END IF;
END $$;

-- The only sanctioned exception to the A3 row guards: disabled inside this transaction (ACCESS EXCLUSIVE until commit).
ALTER TABLE "portfolios" DISABLE TRIGGER "portfolios_account_link_integrity";
ALTER TABLE "portfolios" DISABLE TRIGGER "zz_authz_evidence_guard";
ALTER TABLE "investment_account_quarantine" DISABLE TRIGGER "investment_account_quarantine_integrity";
ALTER TABLE "investment_accounts" DISABLE TRIGGER "investment_accounts_integrity";
ALTER TABLE "investment_account_backfill_runs" DISABLE TRIGGER "investment_account_backfill_runs_integrity";

CREATE TEMP TABLE sf_rb_counts ON COMMIT DROP AS
SELECT
  (SELECT count(*) FROM "portfolios" p JOIN "investment_accounts" a ON a."id" = p."investmentAccountId"
    WHERE a."backfillRunId" = current_setting('starfetch.rb_run')::uuid) AS portfolios_unlinked,
  (SELECT count(*) FROM "investment_account_quarantine" WHERE "runId" = current_setting('starfetch.rb_run')::uuid) AS quarantine_deleted,
  (SELECT count(*) FROM "investment_accounts" WHERE "backfillRunId" = current_setting('starfetch.rb_run')::uuid) AS accounts_deleted;

UPDATE "portfolios" SET "investmentAccountId" = NULL, "authzEvidence" = NULL
 WHERE "investmentAccountId" IN (SELECT "id" FROM "investment_accounts" WHERE "backfillRunId" = current_setting('starfetch.rb_run')::uuid);
DELETE FROM "investment_account_quarantine" WHERE "runId" = current_setting('starfetch.rb_run')::uuid;
DELETE FROM "investment_accounts" WHERE "backfillRunId" = current_setting('starfetch.rb_run')::uuid;
DELETE FROM "investment_account_backfill_runs" WHERE "id" = current_setting('starfetch.rb_run')::uuid;

ALTER TABLE "portfolios" ENABLE TRIGGER "portfolios_account_link_integrity";
ALTER TABLE "portfolios" ENABLE TRIGGER "zz_authz_evidence_guard";
ALTER TABLE "investment_account_quarantine" ENABLE TRIGGER "investment_account_quarantine_integrity";
ALTER TABLE "investment_accounts" ENABLE TRIGGER "investment_accounts_integrity";
ALTER TABLE "investment_account_backfill_runs" ENABLE TRIGGER "investment_account_backfill_runs_integrity";

INSERT INTO "admin_audit_events" ("id", "actorKind", "action", "targetType", "targetId", "outcome", "reasonCode", "details")
SELECT gen_random_uuid(), 'CLI', 'INVESTMENT_ACCOUNT_BACKFILL_ROLLED_BACK', 'investment_account_backfill_run',
       current_setting('starfetch.rb_run'), 'SUCCESS', 'BACKFILL:' || current_setting('starfetch.rb_run'),
       jsonb_build_object('operator', btrim(current_setting('starfetch.rb_operator')), 'approvalReference', btrim(current_setting('starfetch.rb_ref')),
                          'portfoliosUnlinked', c.portfolios_unlinked, 'quarantineDeleted', c.quarantine_deleted, 'accountsDeleted', c.accounts_deleted)
  FROM sf_rb_counts c;

SELECT 'A3_BACKFILL_ROLLED_BACK: run ' || current_setting('starfetch.rb_run') || ' accounts=' || accounts_deleted
       || ' quarantine=' || quarantine_deleted || ' portfoliosUnlinked=' || portfolios_unlinked AS result FROM sf_rb_counts;

COMMIT;
