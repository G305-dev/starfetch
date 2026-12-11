-- Phase A3 — Investor & Account Management (M3 account of record) and read-only Portfolio Management.
--
-- Incremental on top of the 23 existing migrations (all unchanged). Additive only: no investor record is deleted,
-- reclassified or overwritten. Synthetic / isolated databases only until the production change is approved.
--
--  1. investment_accounts            — the account of record; exactly one owner (individual user, joint account or
--                                      corporate account), enforced by CHECK + FK + trigger. Created PENDING_ACTIVATION
--                                      only (backfill or an approved quarantine resolution); never auto-activated.
--  2. portfolios."investmentAccountId" — nullable, unique, RESTRICT. Set once (NULL → account), owner-consistent.
--  3. RESTRICT instead of CASCADE on portfolios.userId, holdings.portfolioId, transactions.portfolioId: deleting a
--     user or portfolio can no longer silently delete financial records (no production code path deletes them).
--  4. investment_account_backfill_runs / investment_account_quarantine — deterministic, idempotent backfill with a
--     quarantine for ambiguous ownership and a reconciliation workflow (approval-backed resolution).
--  5. investor_deactivations         — the persisted deactivation marker (login / refresh / access guard refuse it).
--  6. bank_account_records           — MINIMAL masked foundation (bank name + last 4 digits + source reference +
--                                      manual verification state). The full account number stays ONLY in the existing
--                                      KMS-encrypted stores (individual KYC envelope / corporate profile); nothing here
--                                      can reconstruct it.
--  7. admin_approval_requests        — the A2 approval engine is generalised (no parallel engine): the action, target
--                                      type and target shape CHECKs are widened for the A3 actions.
--
-- Evidence boundary: every new table (and the portfolio link column) carries "authzEvidence". Until the key-custody
-- script docs/admin/sql/ADMIN_A3_AUTHZ_GUARDS.sql replaces them, the zz_authz_evidence_guard triggers created here
-- REFUSE every protected write (fail closed). The custody guards then require verifier evidence bound to an APPROVED,
-- not-yet-executed approval request (or to a backfill run sealed by the operator), so the runtime database credential
-- alone cannot activate, suspend, close, amend, deactivate, change bank details, verify them or link portfolios.

-- ── 1. Backfill runs ─────────────────────────────────────────────────────────────────────────────────────────────
CREATE TABLE "investment_account_backfill_runs" (
  "id"              UUID         NOT NULL,
  "changeReference" VARCHAR(64)  NOT NULL,
  "operator"        VARCHAR(120) NOT NULL,
  "startedAt"       TIMESTAMPTZ(3) NOT NULL,
  "completedAt"     TIMESTAMPTZ(3),
  "summary"         JSONB,
  "createdAt"       TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "authzEvidence"   TEXT,
  CONSTRAINT "investment_account_backfill_runs_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "investment_account_backfill_runs_change_ref" CHECK ("changeReference" ~ '^[A-Za-z0-9][A-Za-z0-9._:/-]{2,63}$'),
  CONSTRAINT "investment_account_backfill_runs_operator" CHECK (length(btrim("operator")) BETWEEN 2 AND 120),
  CONSTRAINT "investment_account_backfill_runs_completion" CHECK (("completedAt" IS NULL) = ("summary" IS NULL))
);

-- ── 2. Investment accounts ───────────────────────────────────────────────────────────────────────────────────────
CREATE TABLE "investment_accounts" (
  "id"                      UUID         NOT NULL,
  "accountReference"        VARCHAR(24)  NOT NULL,
  "ownerKind"               VARCHAR(12)  NOT NULL,
  "ownerUserId"             UUID,
  "ownerJointAccountId"     UUID,
  "ownerCorporateAccountId" UUID,
  "status"                  VARCHAR(24)  NOT NULL DEFAULT 'PENDING_ACTIVATION',
  "displayName"             VARCHAR(120),
  "currency"                CHAR(3)      NOT NULL DEFAULT 'NGN',
  "origin"                  VARCHAR(24)  NOT NULL,
  "backfillRunId"           UUID,
  "creationApprovalId"      UUID,
  "kycClearedAt"            TIMESTAMPTZ(3),
  "activatedAt"             TIMESTAMPTZ(3),
  "activationApprovalId"    UUID,
  "suspendedAt"             TIMESTAMPTZ(3),
  "suspensionApprovalId"    UUID,
  "closedAt"                TIMESTAMPTZ(3),
  "closureApprovalId"       UUID,
  "lastChangeApprovalId"    UUID,
  "version"                 INTEGER      NOT NULL DEFAULT 1,
  "createdAt"               TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt"               TIMESTAMPTZ(3) NOT NULL,
  "authzEvidence"           TEXT,
  CONSTRAINT "investment_accounts_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "investment_accounts_reference_format" CHECK ("accountReference" ~ '^SF[IJC]-[0-9A-HJKMNP-TV-Z]{10}$'),
  CONSTRAINT "investment_accounts_owner_kind" CHECK ("ownerKind" IN ('INDIVIDUAL', 'JOINT', 'CORPORATE')),
  CONSTRAINT "investment_accounts_exactly_one_owner" CHECK (
       ("ownerKind" = 'INDIVIDUAL' AND "ownerUserId" IS NOT NULL AND "ownerJointAccountId" IS NULL AND "ownerCorporateAccountId" IS NULL)
    OR ("ownerKind" = 'JOINT' AND "ownerUserId" IS NULL AND "ownerJointAccountId" IS NOT NULL AND "ownerCorporateAccountId" IS NULL)
    OR ("ownerKind" = 'CORPORATE' AND "ownerUserId" IS NULL AND "ownerJointAccountId" IS NULL AND "ownerCorporateAccountId" IS NOT NULL)),
  CONSTRAINT "investment_accounts_reference_kind" CHECK (substr("accountReference", 3, 1) = substr("ownerKind", 1, 1)),
  CONSTRAINT "investment_accounts_status" CHECK ("status" IN ('PENDING_ACTIVATION', 'ACTIVE', 'RESTRICTED', 'SUSPENDED', 'CLOSED')),
  CONSTRAINT "investment_accounts_currency" CHECK ("currency" = 'NGN'),
  CONSTRAINT "investment_accounts_origin" CHECK (
       ("origin" = 'BACKFILL' AND "backfillRunId" IS NOT NULL AND "creationApprovalId" IS NULL)
    OR ("origin" = 'QUARANTINE_RESOLUTION' AND "creationApprovalId" IS NOT NULL AND "backfillRunId" IS NULL)),
  CONSTRAINT "investment_accounts_active_requires" CHECK (
    "status" <> 'ACTIVE' OR ("activatedAt" IS NOT NULL AND "activationApprovalId" IS NOT NULL AND "kycClearedAt" IS NOT NULL)),
  CONSTRAINT "investment_accounts_suspended_requires" CHECK (
    "status" <> 'SUSPENDED' OR ("suspendedAt" IS NOT NULL AND "suspensionApprovalId" IS NOT NULL)),
  CONSTRAINT "investment_accounts_closed_requires" CHECK (
    "status" <> 'CLOSED' OR ("closedAt" IS NOT NULL AND "closureApprovalId" IS NOT NULL)),
  CONSTRAINT "investment_accounts_display_name" CHECK ("displayName" IS NULL OR length(btrim("displayName")) BETWEEN 2 AND 120),
  CONSTRAINT "investment_accounts_version" CHECK ("version" >= 1)
);
CREATE UNIQUE INDEX "investment_accounts_accountReference_key" ON "investment_accounts" ("accountReference");
CREATE UNIQUE INDEX "investment_accounts_ownerUserId_key" ON "investment_accounts" ("ownerUserId");
CREATE UNIQUE INDEX "investment_accounts_ownerJointAccountId_key" ON "investment_accounts" ("ownerJointAccountId");
CREATE UNIQUE INDEX "investment_accounts_ownerCorporateAccountId_key" ON "investment_accounts" ("ownerCorporateAccountId");
CREATE INDEX "investment_accounts_status_createdAt_idx" ON "investment_accounts" ("status", "createdAt");
ALTER TABLE "investment_accounts"
  ADD CONSTRAINT "investment_accounts_ownerUserId_fkey" FOREIGN KEY ("ownerUserId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "investment_accounts_ownerJointAccountId_fkey" FOREIGN KEY ("ownerJointAccountId") REFERENCES "joint_accounts"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "investment_accounts_ownerCorporateAccountId_fkey" FOREIGN KEY ("ownerCorporateAccountId") REFERENCES "corporate_accounts"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "investment_accounts_backfillRunId_fkey" FOREIGN KEY ("backfillRunId") REFERENCES "investment_account_backfill_runs"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "investment_accounts_creationApprovalId_fkey" FOREIGN KEY ("creationApprovalId") REFERENCES "admin_approval_requests"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "investment_accounts_activationApprovalId_fkey" FOREIGN KEY ("activationApprovalId") REFERENCES "admin_approval_requests"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "investment_accounts_suspensionApprovalId_fkey" FOREIGN KEY ("suspensionApprovalId") REFERENCES "admin_approval_requests"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "investment_accounts_closureApprovalId_fkey" FOREIGN KEY ("closureApprovalId") REFERENCES "admin_approval_requests"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "investment_accounts_lastChangeApprovalId_fkey" FOREIGN KEY ("lastChangeApprovalId") REFERENCES "admin_approval_requests"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- Integrity (all roles, including the owner): owner eligibility, immutable identity, legal transitions, version +1.
CREATE FUNCTION "investment_accounts_integrity"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'investment_accounts rows cannot be deleted (close the account instead)' USING ERRCODE = '55000';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW."status" <> 'PENDING_ACTIVATION' OR NEW."version" <> 1 OR NEW."activatedAt" IS NOT NULL OR NEW."activationApprovalId" IS NOT NULL
       OR NEW."kycClearedAt" IS NOT NULL OR NEW."suspendedAt" IS NOT NULL OR NEW."closedAt" IS NOT NULL OR NEW."lastChangeApprovalId" IS NOT NULL THEN
      RAISE EXCEPTION 'An investment account is created PENDING_ACTIVATION at version 1 (never auto-activated)' USING ERRCODE = '23514';
    END IF;
  ELSE
    IF NEW."id" <> OLD."id" OR NEW."accountReference" <> OLD."accountReference" OR NEW."ownerKind" <> OLD."ownerKind"
       OR NEW."ownerUserId" IS DISTINCT FROM OLD."ownerUserId" OR NEW."ownerJointAccountId" IS DISTINCT FROM OLD."ownerJointAccountId"
       OR NEW."ownerCorporateAccountId" IS DISTINCT FROM OLD."ownerCorporateAccountId" OR NEW."currency" <> OLD."currency"
       OR NEW."origin" <> OLD."origin" OR NEW."backfillRunId" IS DISTINCT FROM OLD."backfillRunId"
       OR NEW."creationApprovalId" IS DISTINCT FROM OLD."creationApprovalId" OR NEW."createdAt" <> OLD."createdAt" THEN
      RAISE EXCEPTION 'Investment account % identity and ownership are immutable', OLD."id" USING ERRCODE = '55000';
    END IF;
    IF OLD."status" = 'CLOSED' THEN
      RAISE EXCEPTION 'Investment account % is CLOSED (final)', OLD."id" USING ERRCODE = '55000';
    END IF;
    IF NEW."version" <> OLD."version" + 1 THEN
      RAISE EXCEPTION 'Investment account % changes move its version by exactly one', OLD."id" USING ERRCODE = '55000';
    END IF;
    IF NEW."status" IS DISTINCT FROM OLD."status" AND NOT (
         (OLD."status" IN ('PENDING_ACTIVATION', 'SUSPENDED') AND NEW."status" = 'ACTIVE')
      OR (OLD."status" = 'ACTIVE' AND NEW."status" = 'SUSPENDED')
      OR (OLD."status" IN ('PENDING_ACTIVATION', 'ACTIVE', 'SUSPENDED', 'RESTRICTED') AND NEW."status" = 'CLOSED')) THEN
      RAISE EXCEPTION 'Investment account transition % -> % is not allowed', OLD."status", NEW."status" USING ERRCODE = '23514';
    END IF;
    -- Activation prerequisites are re-checked by the database for every role (the service checks them first and
    -- returns explicit blockers): final KYC approval, a VERIFIED bank account record, no deactivated owner.
    IF NEW."status" = 'ACTIVE' AND OLD."status" IS DISTINCT FROM 'ACTIVE' THEN
      IF NOT EXISTS (SELECT 1 FROM "bank_account_records" b WHERE b."investmentAccountId" = NEW."id" AND b."status" = 'VERIFIED') THEN
        RAISE EXCEPTION 'Activation of % requires a VERIFIED bank account record', NEW."id" USING ERRCODE = '23514';
      END IF;
      -- The VERIFIED record must describe the owner's CURRENT approved source revision (row + version, owner-bound;
      -- source rows locked FOR SHARE until commit). A later source revision fails closed: adopt + verify again.
      -- JOINT has no bank source, so a JOINT account can never be activated here.
      IF NOT EXISTS (SELECT 1 FROM "bank_account_records" b
                      WHERE b."investmentAccountId" = NEW."id" AND b."status" = 'VERIFIED'
                        AND "a3_bank_source_matches"(NEW."id", b."source", b."sourceRecordId", b."sourceVersion")) THEN
        RAISE EXCEPTION 'Activation of % refused: the VERIFIED bank details no longer match the current approved source (BANK_SOURCE_CHANGED)', NEW."id" USING ERRCODE = '23514';
      END IF;
      IF NOT (
           (NEW."ownerKind" = 'INDIVIDUAL' AND EXISTS (
              SELECT 1 FROM "individual_kyc_profiles" k WHERE k."investorUserId" = NEW."ownerUserId" AND k."status" = 'APPROVED'))
        OR (NEW."ownerKind" = 'CORPORATE' AND EXISTS (
              SELECT 1 FROM "onboarding_applications" o
               WHERE o."kind" = 'CORPORATE' AND o."ownerCorporateAccountId" = NEW."ownerCorporateAccountId" AND o."status" = 'APPROVED'))
        OR (NEW."ownerKind" = 'JOINT' AND EXISTS (
              SELECT 1 FROM "onboarding_applications" o
               WHERE o."kind" = 'JOINT' AND o."ownerJointAccountId" = NEW."ownerJointAccountId" AND o."status" = 'APPROVED')
            AND EXISTS (SELECT 1 FROM "joint_account_members" m WHERE m."jointAccountId" = NEW."ownerJointAccountId")
            AND NOT EXISTS (
              SELECT 1 FROM "joint_account_members" m
               WHERE m."jointAccountId" = NEW."ownerJointAccountId"
                 AND NOT EXISTS (SELECT 1 FROM "individual_kyc_profiles" k WHERE k."investorUserId" = m."userId" AND k."status" = 'APPROVED')))) THEN
        RAISE EXCEPTION 'Activation of % requires final KYC approval of every owner', NEW."id" USING ERRCODE = '23514';
      END IF;
      IF EXISTS (SELECT 1 FROM "investor_deactivations" d
                  WHERE d."userId" = NEW."ownerUserId"
                     OR d."userId" IN (SELECT m."userId" FROM "joint_account_members" m WHERE m."jointAccountId" = NEW."ownerJointAccountId")) THEN
        RAISE EXCEPTION 'Activation of % is refused: an owner is deactivated', NEW."id" USING ERRCODE = '23514';
      END IF;
    END IF;
  END IF;
  -- Owner eligibility: an INDIVIDUAL account is created (and activated) only for an INVESTOR who selected the
  -- INDIVIDUAL account type; an UNCLASSIFIED investor (NULL type) is not an eligible owner.
  IF NEW."ownerKind" = 'INDIVIDUAL' AND (TG_OP = 'INSERT' OR (NEW."status" = 'ACTIVE' AND OLD."status" IS DISTINCT FROM 'ACTIVE')) AND NOT EXISTS (
       SELECT 1 FROM "users" u WHERE u."id" = NEW."ownerUserId" AND u."role" = 'INVESTOR' AND u."primaryAccountType" = 'INDIVIDUAL') THEN
    RAISE EXCEPTION 'An INDIVIDUAL investment account must be owned by an INVESTOR user of the INDIVIDUAL account type' USING ERRCODE = '23514';
  END IF;
  IF NEW."ownerKind" = 'INDIVIDUAL' AND NOT EXISTS (
       SELECT 1 FROM "users" u WHERE u."id" = NEW."ownerUserId" AND u."role" = 'INVESTOR'
          AND u."primaryAccountType" IS DISTINCT FROM 'CORPORATE') THEN
    RAISE EXCEPTION 'An INDIVIDUAL investment account must be owned by an individual INVESTOR user' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "investment_accounts_integrity" BEFORE INSERT OR UPDATE OR DELETE ON "investment_accounts"
  FOR EACH ROW EXECUTE FUNCTION "investment_accounts_integrity"();
CREATE TRIGGER "investment_accounts_no_truncate" BEFORE TRUNCATE ON "investment_accounts"
  FOR EACH STATEMENT EXECUTE FUNCTION "admin_reject_mutation"();

-- ── 3. Portfolio link + RESTRICT financial foreign keys ──────────────────────────────────────────────────────────
ALTER TABLE "portfolios" ADD COLUMN "investmentAccountId" UUID, ADD COLUMN "authzEvidence" TEXT;
CREATE UNIQUE INDEX "portfolios_investmentAccountId_key" ON "portfolios" ("investmentAccountId");
ALTER TABLE "portfolios" ADD CONSTRAINT "portfolios_investmentAccountId_fkey" FOREIGN KEY ("investmentAccountId")
  REFERENCES "investment_accounts"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

ALTER TABLE "portfolios" DROP CONSTRAINT "portfolios_userId_fkey";
ALTER TABLE "portfolios" ADD CONSTRAINT "portfolios_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "holdings" DROP CONSTRAINT "holdings_portfolioId_fkey";
ALTER TABLE "holdings" ADD CONSTRAINT "holdings_portfolioId_fkey" FOREIGN KEY ("portfolioId") REFERENCES "portfolios"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "transactions" DROP CONSTRAINT "transactions_portfolioId_fkey";
ALTER TABLE "transactions" ADD CONSTRAINT "transactions_portfolioId_fkey" FOREIGN KEY ("portfolioId") REFERENCES "portfolios"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- The link is set once and must match the portfolio's existing owner (no reassignment of financial records).
CREATE FUNCTION "portfolios_account_link_integrity"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  a RECORD;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF OLD."investmentAccountId" IS NOT NULL AND NEW."investmentAccountId" IS DISTINCT FROM OLD."investmentAccountId" THEN
      RAISE EXCEPTION 'Portfolio % is already linked to an investment account (links are permanent)', OLD."id" USING ERRCODE = '55000';
    END IF;
    IF OLD."investmentAccountId" IS NOT NULL AND (NEW."userId" IS DISTINCT FROM OLD."userId" OR NEW."jointAccountId" IS DISTINCT FROM OLD."jointAccountId") THEN
      RAISE EXCEPTION 'The owner of linked portfolio % is immutable', OLD."id" USING ERRCODE = '55000';
    END IF;
    IF NEW."authzEvidence" IS DISTINCT FROM OLD."authzEvidence" AND NEW."investmentAccountId" IS NOT DISTINCT FROM OLD."investmentAccountId" THEN
      RAISE EXCEPTION 'Portfolio link evidence changes only with the link' USING ERRCODE = '55000';
    END IF;
  END IF;
  IF NEW."investmentAccountId" IS NULL THEN
    RETURN NEW;
  END IF;
  SELECT * INTO a FROM "investment_accounts" WHERE "id" = NEW."investmentAccountId";
  IF a."status" = 'CLOSED' THEN
    RAISE EXCEPTION 'A portfolio cannot be linked to a CLOSED investment account' USING ERRCODE = '23514';
  END IF;
  IF NOT (
       (a."ownerKind" = 'INDIVIDUAL' AND NEW."userId" = a."ownerUserId")
    OR (a."ownerKind" = 'JOINT' AND NEW."jointAccountId" = a."ownerJointAccountId")
    OR (a."ownerKind" = 'CORPORATE' AND NEW."userId" IS NOT NULL AND EXISTS (
          SELECT 1 FROM "onboarding_applications" o
           WHERE o."kind" = 'CORPORATE' AND o."ownerCorporateAccountId" = a."ownerCorporateAccountId"
             AND o."initiatingUserId" = NEW."userId"))) THEN
    RAISE EXCEPTION 'Portfolio % owner does not match investment account %', NEW."id", a."id" USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "portfolios_account_link_integrity" BEFORE INSERT OR UPDATE ON "portfolios"
  FOR EACH ROW EXECUTE FUNCTION "portfolios_account_link_integrity"();

-- ── 4. Quarantine (ambiguous ownership is never guessed) ─────────────────────────────────────────────────────────
CREATE TABLE "investment_account_quarantine" (
  "id"                         UUID          NOT NULL,
  "subjectKind"                VARCHAR(24)   NOT NULL, -- acceptance correction: was 16, too short for CORPORATE_ACCOUNT (17)
  "portfolioId"                UUID,
  "subjectUserId"              UUID,
  "subjectJointAccountId"      UUID,
  "subjectCorporateAccountId"  UUID,
  "reasonCode"                 VARCHAR(48)   NOT NULL,
  "details"                    JSONB         NOT NULL DEFAULT '{}',
  "holdingsCount"              INTEGER       NOT NULL DEFAULT 0,
  "holdingsValueMinorSum"      NUMERIC(38,0) NOT NULL DEFAULT 0,
  "transactionsCount"          INTEGER       NOT NULL DEFAULT 0,
  "transactionsAmountMinorSum" NUMERIC(38,0) NOT NULL DEFAULT 0,
  "totalsCurrency"             VARCHAR(8)    NOT NULL DEFAULT 'NONE',
  "totalsByCurrency"           JSONB         NOT NULL DEFAULT '{}',
  "runId"                      UUID          NOT NULL,
  "status"                     VARCHAR(24)   NOT NULL DEFAULT 'OPEN',
  "resolution"                 VARCHAR(24),
  "resolvedAccountId"          UUID,
  "resolutionApprovalId"       UUID,
  "resolvedAt"                 TIMESTAMPTZ(3),
  "version"                    INTEGER       NOT NULL DEFAULT 1,
  "createdAt"                  TIMESTAMPTZ(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt"                  TIMESTAMPTZ(3)  NOT NULL,
  "authzEvidence"              TEXT,
  CONSTRAINT "investment_account_quarantine_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "investment_account_quarantine_subject" CHECK (
       ("subjectKind" = 'PORTFOLIO' AND "portfolioId" IS NOT NULL AND "subjectUserId" IS NULL AND "subjectJointAccountId" IS NULL AND "subjectCorporateAccountId" IS NULL)
    OR ("subjectKind" = 'USER' AND "portfolioId" IS NULL AND "subjectUserId" IS NOT NULL AND "subjectJointAccountId" IS NULL AND "subjectCorporateAccountId" IS NULL)
    OR ("subjectKind" = 'JOINT_ACCOUNT' AND "portfolioId" IS NULL AND "subjectUserId" IS NULL AND "subjectJointAccountId" IS NOT NULL AND "subjectCorporateAccountId" IS NULL)
    OR ("subjectKind" = 'CORPORATE_ACCOUNT' AND "portfolioId" IS NULL AND "subjectUserId" IS NULL AND "subjectJointAccountId" IS NULL AND "subjectCorporateAccountId" IS NOT NULL)),
  CONSTRAINT "investment_account_quarantine_reason" CHECK ("reasonCode" ~ '^[A-Z][A-Z0-9_]{2,47}$'),
  CONSTRAINT "investment_account_quarantine_status" CHECK (
       ("status" = 'OPEN' AND "resolution" IS NULL AND "resolvedAt" IS NULL AND "resolutionApprovalId" IS NULL AND "resolvedAccountId" IS NULL)
    OR ("status" = 'RESOLVED' AND "resolution" IN ('LINKED_EXISTING', 'CREATED_ACCOUNT') AND "resolvedAt" IS NOT NULL AND "resolutionApprovalId" IS NOT NULL AND "resolvedAccountId" IS NOT NULL)
    OR ("status" = 'RESOLVED' AND "resolution" = 'NO_ACCOUNT' AND "resolvedAt" IS NOT NULL AND "resolutionApprovalId" IS NOT NULL AND "resolvedAccountId" IS NULL)),
  CONSTRAINT "investment_account_quarantine_counts" CHECK ("holdingsCount" >= 0 AND "transactionsCount" >= 0),
  -- The two sum columns are in "totalsCurrency" (never added up across currencies). A portfolio holding several
  -- currencies is MIXED, a subject without holdings/transactions is NONE: then the sum columns stay 0 and the
  -- per-currency frozen totals are in "totalsByCurrency" ({} for NONE).
  CONSTRAINT "investment_account_quarantine_totals_currency" CHECK (
       ("totalsCurrency" ~ '^[A-Z]{3}$')
    OR ("totalsCurrency" IN ('MIXED', 'NONE') AND "holdingsValueMinorSum" = 0 AND "transactionsAmountMinorSum" = 0)),
  CONSTRAINT "investment_account_quarantine_totals_by_currency" CHECK (jsonb_typeof("totalsByCurrency") = 'object'),
  CONSTRAINT "investment_account_quarantine_version" CHECK ("version" >= 1)
);
CREATE UNIQUE INDEX "investment_account_quarantine_open_portfolio" ON "investment_account_quarantine" ("portfolioId") WHERE "status" = 'OPEN';
CREATE UNIQUE INDEX "investment_account_quarantine_open_user" ON "investment_account_quarantine" ("subjectUserId") WHERE "status" = 'OPEN';
CREATE UNIQUE INDEX "investment_account_quarantine_open_joint" ON "investment_account_quarantine" ("subjectJointAccountId") WHERE "status" = 'OPEN';
CREATE UNIQUE INDEX "investment_account_quarantine_open_corporate" ON "investment_account_quarantine" ("subjectCorporateAccountId") WHERE "status" = 'OPEN';
CREATE INDEX "investment_account_quarantine_status_createdAt_idx" ON "investment_account_quarantine" ("status", "createdAt");
ALTER TABLE "investment_account_quarantine"
  ADD CONSTRAINT "investment_account_quarantine_portfolioId_fkey" FOREIGN KEY ("portfolioId") REFERENCES "portfolios"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "investment_account_quarantine_subjectUserId_fkey" FOREIGN KEY ("subjectUserId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "investment_account_quarantine_subjectJointAccountId_fkey" FOREIGN KEY ("subjectJointAccountId") REFERENCES "joint_accounts"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "investment_account_quarantine_subjectCorporateAccountId_fkey" FOREIGN KEY ("subjectCorporateAccountId") REFERENCES "corporate_accounts"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "investment_account_quarantine_runId_fkey" FOREIGN KEY ("runId") REFERENCES "investment_account_backfill_runs"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "investment_account_quarantine_resolvedAccountId_fkey" FOREIGN KEY ("resolvedAccountId") REFERENCES "investment_accounts"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "investment_account_quarantine_resolutionApprovalId_fkey" FOREIGN KEY ("resolutionApprovalId") REFERENCES "admin_approval_requests"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

CREATE FUNCTION "investment_account_quarantine_integrity"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Quarantine records cannot be deleted (resolve them)' USING ERRCODE = '55000';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW."status" <> 'OPEN' OR NEW."version" <> 1 THEN
      RAISE EXCEPTION 'Quarantine records are created OPEN at version 1' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;
  IF OLD."status" <> 'OPEN' THEN
    RAISE EXCEPTION 'Quarantine record % is resolved (final)', OLD."id" USING ERRCODE = '55000';
  END IF;
  IF (to_jsonb(NEW) - ARRAY['status', 'resolution', 'resolvedAccountId', 'resolutionApprovalId', 'resolvedAt', 'version', 'updatedAt', 'authzEvidence'])
     IS DISTINCT FROM (to_jsonb(OLD) - ARRAY['status', 'resolution', 'resolvedAccountId', 'resolutionApprovalId', 'resolvedAt', 'version', 'updatedAt', 'authzEvidence'])
     OR NEW."version" <> OLD."version" + 1 OR NEW."status" <> 'RESOLVED' THEN
    RAISE EXCEPTION 'Quarantine record % moves from OPEN to RESOLVED exactly once; its findings are immutable', OLD."id" USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "investment_account_quarantine_integrity" BEFORE INSERT OR UPDATE OR DELETE ON "investment_account_quarantine"
  FOR EACH ROW EXECUTE FUNCTION "investment_account_quarantine_integrity"();
CREATE TRIGGER "investment_account_quarantine_no_truncate" BEFORE TRUNCATE ON "investment_account_quarantine"
  FOR EACH STATEMENT EXECUTE FUNCTION "admin_reject_mutation"();

CREATE FUNCTION "investment_account_backfill_runs_integrity"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Backfill run records cannot be deleted' USING ERRCODE = '55000';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW."completedAt" IS NOT NULL THEN
      RAISE EXCEPTION 'A backfill run is recorded before it completes' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;
  IF OLD."completedAt" IS NOT NULL OR NEW."completedAt" IS NULL
     OR (to_jsonb(NEW) - ARRAY['completedAt', 'summary']) IS DISTINCT FROM (to_jsonb(OLD) - ARRAY['completedAt', 'summary']) THEN
    RAISE EXCEPTION 'A backfill run record is completed exactly once and is otherwise immutable' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "investment_account_backfill_runs_integrity" BEFORE INSERT OR UPDATE OR DELETE ON "investment_account_backfill_runs"
  FOR EACH ROW EXECUTE FUNCTION "investment_account_backfill_runs_integrity"();
CREATE TRIGGER "investment_account_backfill_runs_no_truncate" BEFORE TRUNCATE ON "investment_account_backfill_runs"
  FOR EACH STATEMENT EXECUTE FUNCTION "admin_reject_mutation"();

-- ── 5. Investor deactivation marker ──────────────────────────────────────────────────────────────────────────────
CREATE TABLE "investor_deactivations" (
  "id"              UUID         NOT NULL,
  "userId"          UUID         NOT NULL,
  "approvalId"      UUID         NOT NULL,
  "reasonCode"      VARCHAR(32)  NOT NULL,
  "deactivatedAt"   TIMESTAMPTZ(3) NOT NULL,
  "sessionsRevoked" INTEGER      NOT NULL DEFAULT 0,
  "createdAt"       TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "authzEvidence"   TEXT,
  CONSTRAINT "investor_deactivations_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "investor_deactivations_reason" CHECK ("reasonCode" IN ('INVESTOR_REQUEST', 'DECEASED', 'REGULATORY_INSTRUCTION', 'FRAUD_RISK', 'DUPLICATE_PROFILE', 'OTHER')),
  CONSTRAINT "investor_deactivations_sessions" CHECK ("sessionsRevoked" >= 0)
);
CREATE UNIQUE INDEX "investor_deactivations_userId_key" ON "investor_deactivations" ("userId");
CREATE UNIQUE INDEX "investor_deactivations_approvalId_key" ON "investor_deactivations" ("approvalId");
ALTER TABLE "investor_deactivations"
  ADD CONSTRAINT "investor_deactivations_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "investor_deactivations_approvalId_fkey" FOREIGN KEY ("approvalId") REFERENCES "admin_approval_requests"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

CREATE FUNCTION "investor_deactivations_integrity"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP <> 'INSERT' THEN
    RAISE EXCEPTION 'Investor deactivation records are immutable' USING ERRCODE = '55000';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM "users" u WHERE u."id" = NEW."userId" AND u."role" = 'INVESTOR') THEN
    RAISE EXCEPTION 'Only INVESTOR users can be deactivated here' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "investor_deactivations_integrity" BEFORE INSERT OR UPDATE OR DELETE ON "investor_deactivations"
  FOR EACH ROW EXECUTE FUNCTION "investor_deactivations_integrity"();
CREATE TRIGGER "investor_deactivations_no_truncate" BEFORE TRUNCATE ON "investor_deactivations"
  FOR EACH STATEMENT EXECUTE FUNCTION "admin_reject_mutation"();

-- ── 6. Bank account records (masked foundation; no account number, no hash of it) ────────────────────────────────
CREATE TABLE "bank_account_records" (
  "id"                     UUID         NOT NULL,
  "investmentAccountId"    UUID         NOT NULL,
  "source"                 VARCHAR(24)  NOT NULL,
  "sourceRecordId"         UUID         NOT NULL,
  "sourceVersion"          INTEGER      NOT NULL,
  "bankName"               VARCHAR(120) NOT NULL,
  "accountNumberLast4"     CHAR(4)      NOT NULL,
  "status"                 VARCHAR(24)  NOT NULL DEFAULT 'PENDING_VERIFICATION',
  "changeApprovalId"       UUID         NOT NULL,
  "verifiedAt"             TIMESTAMPTZ(3),
  "verifiedByStaffId"      UUID,
  "verificationMethod"     VARCHAR(32),
  "verificationReference"  VARCHAR(120),
  "verificationNote"       VARCHAR(500),
  "supersededAt"           TIMESTAMPTZ(3),
  "supersededByApprovalId" UUID,
  "version"                INTEGER      NOT NULL DEFAULT 1,
  "createdAt"              TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt"              TIMESTAMPTZ(3) NOT NULL,
  "authzEvidence"          TEXT,
  CONSTRAINT "bank_account_records_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "bank_account_records_source" CHECK ("source" IN ('INDIVIDUAL_KYC', 'CORPORATE_PROFILE')),
  CONSTRAINT "bank_account_records_last4" CHECK ("accountNumberLast4" ~ '^[0-9]{4}$'),
  CONSTRAINT "bank_account_records_bank_name" CHECK (length(btrim("bankName")) BETWEEN 2 AND 120),
  CONSTRAINT "bank_account_records_status" CHECK ("status" IN ('PENDING_VERIFICATION', 'VERIFIED', 'REJECTED', 'SUPERSEDED')),
  CONSTRAINT "bank_account_records_method" CHECK ("verificationMethod" IS NULL OR "verificationMethod" IN ('MANUAL_BANK_STATEMENT', 'MANUAL_BANK_LETTER', 'MANUAL_CANCELLED_CHEQUE', 'MANUAL_OTHER_DOCUMENT')),
  CONSTRAINT "bank_account_records_decided" CHECK (
    ("verifiedAt" IS NULL AND "verifiedByStaffId" IS NULL AND "verificationMethod" IS NULL AND "verificationReference" IS NULL)
    OR ("verifiedAt" IS NOT NULL AND "verifiedByStaffId" IS NOT NULL AND "verificationMethod" IS NOT NULL AND length(btrim(coalesce("verificationReference", ''))) BETWEEN 3 AND 120)),
  CONSTRAINT "bank_account_records_decided_status" CHECK ("status" NOT IN ('VERIFIED', 'REJECTED') OR "verifiedAt" IS NOT NULL),
  CONSTRAINT "bank_account_records_superseded" CHECK (("status" = 'SUPERSEDED') = ("supersededAt" IS NOT NULL AND "supersededByApprovalId" IS NOT NULL)),
  CONSTRAINT "bank_account_records_version" CHECK ("version" >= 1 AND "sourceVersion" >= 0)
);
CREATE UNIQUE INDEX "bank_account_records_one_current" ON "bank_account_records" ("investmentAccountId") WHERE "status" IN ('PENDING_VERIFICATION', 'VERIFIED');
CREATE UNIQUE INDEX "bank_account_records_changeApprovalId_key" ON "bank_account_records" ("changeApprovalId");
CREATE INDEX "bank_account_records_investmentAccountId_createdAt_idx" ON "bank_account_records" ("investmentAccountId", "createdAt");
ALTER TABLE "bank_account_records"
  ADD CONSTRAINT "bank_account_records_investmentAccountId_fkey" FOREIGN KEY ("investmentAccountId") REFERENCES "investment_accounts"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "bank_account_records_changeApprovalId_fkey" FOREIGN KEY ("changeApprovalId") REFERENCES "admin_approval_requests"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "bank_account_records_supersededByApprovalId_fkey" FOREIGN KEY ("supersededByApprovalId") REFERENCES "admin_approval_requests"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "bank_account_records_verifiedByStaffId_fkey" FOREIGN KEY ("verifiedByStaffId") REFERENCES "staff_accounts"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- The bank-details source of an account owner (no decryption, identity only), shared by the bank-record and
-- activation checks:
--   INDIVIDUAL → individual_kyc_profiles of the owner, status APPROVED;  sourceRecordId = profile id, version = version
--   CORPORATE  → corporate_profiles of the most recent APPROVED CORPORATE application of the corporate account;
--                sourceRecordId = applicationId, version = profileVersion
--   JOINT      → none (no joint bank source exists; members' own sources are never used) → always false.
-- The source rows are locked FOR SHARE until the calling transaction ends, so a concurrent source revision either
-- commits first (and is seen → false) or waits until after the decision. SECURITY INVOKER: the caller needs SELECT and
-- one column-level UPDATE privilege on the source tables (the runtime role has both; no new grant). EXECUTE stays with
-- PUBLIC on purpose: it is called from the integrity triggers under the writer's own privileges and reveals nothing
-- the caller could not SELECT itself.
CREATE FUNCTION "a3_bank_source_matches"(p_account UUID, p_source TEXT, p_record UUID, p_version INT) RETURNS BOOLEAN LANGUAGE plpgsql AS $$
DECLARE
  a RECORD;
  k RECORD;
  app UUID;
  cp RECORD;
BEGIN
  SELECT "ownerKind", "ownerUserId", "ownerCorporateAccountId" INTO a FROM "investment_accounts" WHERE "id" = p_account;
  IF NOT FOUND OR p_record IS NULL OR p_version IS NULL THEN
    RETURN FALSE;
  END IF;
  IF a."ownerKind" = 'INDIVIDUAL' THEN
    SELECT "id", "version", "status" INTO k FROM "individual_kyc_profiles" WHERE "investorUserId" = a."ownerUserId" FOR SHARE;
    RETURN FOUND AND p_source = 'INDIVIDUAL_KYC' AND k."status" = 'APPROVED'
       AND k."id" = p_record AND k."version" = p_version;
  ELSIF a."ownerKind" = 'CORPORATE' THEN
    SELECT o."id" INTO app FROM "onboarding_applications" o
     WHERE o."kind" = 'CORPORATE' AND o."ownerCorporateAccountId" = a."ownerCorporateAccountId" AND o."status" = 'APPROVED'
     ORDER BY o."createdAt" DESC, o."id" ASC LIMIT 1 FOR SHARE;
    IF app IS NULL THEN
      RETURN FALSE;
    END IF;
    SELECT "applicationId", "profileVersion" INTO cp FROM "corporate_profiles" WHERE "applicationId" = app FOR SHARE;
    RETURN FOUND AND p_source = 'CORPORATE_PROFILE' AND cp."applicationId" = p_record AND cp."profileVersion" = p_version;
  END IF;
  RETURN FALSE;
END;
$$;

-- Manual verification is independent: the verifier is neither the maker nor the checker of the change it verifies.
-- Bank details of an account change (adopt, supersede, verify, reject) only while the account is PENDING_ACTIVATION
-- or SUSPENDED: the account row is locked first, so a concurrent activation and replacement serialize, and an ACTIVE
-- account is never left without its VERIFIED record (suspend it through an approved ACCOUNT_SUSPEND first).
CREATE FUNCTION "bank_account_records_integrity"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  acct_status TEXT;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Bank account records cannot be deleted' USING ERRCODE = '55000';
  END IF;
  SELECT "status"::text INTO acct_status FROM "investment_accounts" WHERE "id" = NEW."investmentAccountId" FOR UPDATE;
  -- INSERT for a missing account: refused by NOT NULL / the foreign key, which are checked after every BEFORE trigger
  -- (so the custody evidence guard reports first, as the A2 negative checks B33/B34 expect).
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
  -- VERIFIED only for the owner's current approved source revision (fails closed on any later revision).
  IF NEW."status" = 'VERIFIED' AND OLD."status" = 'PENDING_VERIFICATION'
     AND NOT "a3_bank_source_matches"(NEW."investmentAccountId", NEW."source", NEW."sourceRecordId", NEW."sourceVersion") THEN
    RAISE EXCEPTION 'Bank details % cannot be VERIFIED: the owner''s source changed after adoption (BANK_SOURCE_CHANGED)', NEW."id" USING ERRCODE = '23514';
  END IF;
  IF NEW."verifiedByStaffId" IS NOT NULL AND OLD."verifiedByStaffId" IS NULL AND EXISTS (
       SELECT 1 FROM "admin_approval_requests" r
        WHERE r."id" = NEW."changeApprovalId" AND (r."makerStaffId" = NEW."verifiedByStaffId" OR r."checkerStaffId" = NEW."verifiedByStaffId")) THEN
    RAISE EXCEPTION 'The verifier of bank details must be independent of the change maker and checker' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "bank_account_records_integrity" BEFORE INSERT OR UPDATE OR DELETE ON "bank_account_records"
  FOR EACH ROW EXECUTE FUNCTION "bank_account_records_integrity"();
CREATE TRIGGER "bank_account_records_no_truncate" BEFORE TRUNCATE ON "bank_account_records"
  FOR EACH STATEMENT EXECUTE FUNCTION "admin_reject_mutation"();

-- ── 7. Fail-closed evidence placeholders (replaced by docs/admin/sql/ADMIN_A3_AUTHZ_GUARDS.sql) ───────────────────
CREATE FUNCTION "admin_a3_authz_guard_pending"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'AUTHZ_GUARD_NOT_INSTALLED: % writes are refused until the key-custody A3 guards are installed (ADMIN_A3_AUTHZ_GUARDS.sql)', TG_TABLE_NAME
    USING ERRCODE = '42501';
END;
$$;
CREATE TRIGGER "zz_authz_evidence_guard" BEFORE INSERT OR UPDATE ON "investment_accounts"
  FOR EACH ROW EXECUTE FUNCTION "admin_a3_authz_guard_pending"();
CREATE TRIGGER "zz_authz_evidence_guard" BEFORE INSERT OR UPDATE ON "investment_account_backfill_runs"
  FOR EACH ROW EXECUTE FUNCTION "admin_a3_authz_guard_pending"();
CREATE TRIGGER "zz_authz_evidence_guard" BEFORE INSERT OR UPDATE ON "investment_account_quarantine"
  FOR EACH ROW EXECUTE FUNCTION "admin_a3_authz_guard_pending"();
CREATE TRIGGER "zz_authz_evidence_guard" BEFORE INSERT ON "investor_deactivations"
  FOR EACH ROW EXECUTE FUNCTION "admin_a3_authz_guard_pending"();
CREATE TRIGGER "zz_authz_evidence_guard" BEFORE INSERT OR UPDATE ON "bank_account_records"
  FOR EACH ROW EXECUTE FUNCTION "admin_a3_authz_guard_pending"();
CREATE TRIGGER "zz_authz_evidence_guard" BEFORE UPDATE OF "investmentAccountId", "authzEvidence" ON "portfolios"
  FOR EACH ROW WHEN (NEW."investmentAccountId" IS DISTINCT FROM OLD."investmentAccountId" OR NEW."authzEvidence" IS DISTINCT FROM OLD."authzEvidence")
  EXECUTE FUNCTION "admin_a3_authz_guard_pending"();
CREATE TRIGGER "zz_authz_evidence_guard_insert" BEFORE INSERT ON "portfolios"
  FOR EACH ROW WHEN (NEW."investmentAccountId" IS NOT NULL OR NEW."authzEvidence" IS NOT NULL)
  EXECUTE FUNCTION "admin_a3_authz_guard_pending"();

-- ── 8. Generalise the A2 approval engine for the A3 actions (same table, same guards, wider whitelists) ──────────
ALTER TABLE "admin_approval_requests" DROP CONSTRAINT "admin_approval_requests_action";
ALTER TABLE "admin_approval_requests" ADD CONSTRAINT "admin_approval_requests_action" CHECK ("action" IN (
  'STAFF_INVITE', 'STAFF_INVITATION_REISSUE', 'STAFF_INVITATION_REVOKE', 'STAFF_SUSPEND', 'STAFF_REINSTATE', 'STAFF_OFFBOARD',
  'STAFF_SESSIONS_REVOKE', 'STAFF_MFA_RESET', 'STAFF_RECOVERY_COMPLETE', 'STAFF_ROLE_GRANT', 'STAFF_ROLE_REVOKE', 'ROLE_DEFINITION_CHANGE',
  'INVESTOR_DEACTIVATE', 'ACCOUNT_ACTIVATE', 'ACCOUNT_AMEND', 'ACCOUNT_SUSPEND', 'ACCOUNT_CLOSE', 'BANK_DETAILS_CHANGE',
  'ACCOUNT_QUARANTINE_RESOLVE'));
ALTER TABLE "admin_approval_requests" DROP CONSTRAINT "admin_approval_requests_target_type";
ALTER TABLE "admin_approval_requests" ADD CONSTRAINT "admin_approval_requests_target_type" CHECK ("targetType" IN (
  'staff_account', 'staff_role', 'investor_user', 'investment_account', 'account_quarantine'));
ALTER TABLE "admin_approval_requests" DROP CONSTRAINT "admin_approval_requests_target_shape";
ALTER TABLE "admin_approval_requests" ADD CONSTRAINT "admin_approval_requests_target_shape" CHECK (
     ("action" = 'ROLE_DEFINITION_CHANGE' AND "targetType" = 'staff_role' AND "targetStaffId" IS NULL)
  OR ("action" = 'STAFF_INVITE' AND "targetType" = 'staff_account' AND "targetStaffId" IS NULL)
  OR ("action" IN ('STAFF_INVITATION_REISSUE', 'STAFF_INVITATION_REVOKE', 'STAFF_SUSPEND', 'STAFF_REINSTATE', 'STAFF_OFFBOARD',
                   'STAFF_SESSIONS_REVOKE', 'STAFF_MFA_RESET', 'STAFF_RECOVERY_COMPLETE', 'STAFF_ROLE_GRANT', 'STAFF_ROLE_REVOKE')
      AND "targetType" = 'staff_account' AND "targetStaffId" IS NOT NULL AND "targetId"::text = "targetStaffId"::text)
  OR ("action" = 'INVESTOR_DEACTIVATE' AND "targetType" = 'investor_user' AND "targetStaffId" IS NULL)
  OR ("action" IN ('ACCOUNT_ACTIVATE', 'ACCOUNT_AMEND', 'ACCOUNT_SUSPEND', 'ACCOUNT_CLOSE', 'BANK_DETAILS_CHANGE')
      AND "targetType" = 'investment_account' AND "targetStaffId" IS NULL)
  OR ("action" = 'ACCOUNT_QUARANTINE_RESOLVE' AND "targetType" = 'account_quarantine' AND "targetStaffId" IS NULL));
