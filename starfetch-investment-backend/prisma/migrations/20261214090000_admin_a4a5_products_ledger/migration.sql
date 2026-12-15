-- Phase A4 (products, immutable term versions, investment instructions, maturities) + Phase A5 (deposit/withdrawal
-- transactions, double-entry ledger, reservations, bank statements, reconciliation).
--
-- Forward-only, additive migration number 25. The 24 earlier migrations are unchanged (byte-exact). No legacy row is
-- read, changed, moved or re-labelled: portfolios / holdings / transactions stay exactly as they are; no opening
-- balance and no history is created (decision D-24). Synthetic / isolated databases only until production approval.
--
--  0. ledger_currencies / ledger_accounts — reference data (NGN; proposed chart of accounts, POL-01 PENDING). Immutable.
--  1. products / product_term_versions   — DRAFT → APPROVED → PUBLISHED → DEACTIVATED; APPROVED term versions frozen.
--  2. investments / investment_maturities — instruction bound to an A3 investment account and an exact term version.
--  3. financial_transactions / financial_settlements — DEPOSIT / WITHDRAWAL; settlement evidence bound to the exact
--                                           amount, currency and the SPECIFIC VERIFIED A3 bank record id + version of the
--                                           account (D-11; withdrawals: the payout record bound at approval). Bank
--                                           references are stored masked + as a KEYED digest (HMAC, key id recorded).
--  4. ledger_journals / ledger_entries / ledger_positions / ledger_reservations — append-only double entry, balanced per
--                                           journal at commit, one journal per source event, one reversal per journal;
--                                           positions maintained ONLY by (invoker) triggers with CHECK (no negative
--                                           cash, no over-reservation) → parallel double-spend fails in the database.
--  5. bank_statements / bank_statement_lines / reconciliation_items — immutable staged import + reconciliation queue.
--  6. Fail-closed evidence placeholders (replaced by docs/admin/sql/ADMIN_A4A5_AUTHZ_GUARDS.sql).
--  7. admin_approval_requests CHECKs widened for the 17 A4/A5 actions and 6 target types (same engine, same guards).
--  8. Proposed permission keys (POL-09) + Super Admin deny-list extension (27 → 29).
--
-- Integrity triggers apply to EVERY role (owner included): only the test cleanup disables them, inside one transaction.
-- Amount bound: 1 ≤ amount ≤ 999 999 999 999 999 (15 digits; exact in IEEE doubles, so evidence claims stay exact).

-- ── 0. Reference data ──────────────────────────────────────────────────────────────────────────────────────────
CREATE TABLE "ledger_currencies" (
  "code"                     CHAR(3)        NOT NULL,
  "adjustmentVersion"        INTEGER        NOT NULL DEFAULT 0,
  "lastAdjustmentApprovalId" UUID,
  "createdAt"                TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt"                TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "authzEvidence"            TEXT,
  CONSTRAINT "ledger_currencies_pkey" PRIMARY KEY ("code"),
  CONSTRAINT "ledger_currencies_code" CHECK ("code" ~ '^[A-Z]{3}$'),
  CONSTRAINT "ledger_currencies_version" CHECK ("adjustmentVersion" >= 0),
  CONSTRAINT "ledger_currencies_approval" CHECK (("adjustmentVersion" = 0) = ("lastAdjustmentApprovalId" IS NULL))
);
INSERT INTO "ledger_currencies" ("code") VALUES ('NGN');
ALTER TABLE "ledger_currencies" ADD CONSTRAINT "ledger_currencies_lastAdjustmentApprovalId_fkey"
  FOREIGN KEY ("lastAdjustmentApprovalId") REFERENCES "admin_approval_requests"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

CREATE FUNCTION "ledger_currencies_integrity"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP <> 'UPDATE' THEN
    RAISE EXCEPTION 'ledger_currencies: % refused (currencies change only by a reviewed migration)', TG_OP USING ERRCODE = '55000';
  END IF;
  IF NEW."code" <> OLD."code" OR NEW."createdAt" <> OLD."createdAt" OR NEW."adjustmentVersion" <> OLD."adjustmentVersion" + 1
     OR NEW."lastAdjustmentApprovalId" IS NULL OR NEW."lastAdjustmentApprovalId" IS NOT DISTINCT FROM OLD."lastAdjustmentApprovalId" THEN
    RAISE EXCEPTION 'ledger_currencies %: only the adjustment version moves, by one, with a new approval', OLD."code" USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "ledger_currencies_integrity" BEFORE INSERT OR UPDATE OR DELETE ON "ledger_currencies"
  FOR EACH ROW EXECUTE FUNCTION "ledger_currencies_integrity"();
CREATE TRIGGER "ledger_currencies_no_truncate" BEFORE TRUNCATE ON "ledger_currencies"
  FOR EACH STATEMENT EXECUTE FUNCTION "admin_reject_mutation"();

CREATE TABLE "ledger_accounts" (
  "code"                 VARCHAR(4)     NOT NULL,
  "name"                 VARCHAR(80)    NOT NULL,
  "class"                VARCHAR(12)    NOT NULL,
  "normalBalance"        VARCHAR(6)     NOT NULL,
  "perInvestmentAccount" BOOLEAN        NOT NULL,
  "createdAt"            TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "ledger_accounts_pkey" PRIMARY KEY ("code"),
  CONSTRAINT "ledger_accounts_code" CHECK ("code" ~ '^[0-9]{4}$'),
  CONSTRAINT "ledger_accounts_class" CHECK ("class" IN ('ASSET', 'LIABILITY', 'EQUITY', 'INCOME', 'EXPENSE')),
  CONSTRAINT "ledger_accounts_normal" CHECK ("normalBalance" IN ('DEBIT', 'CREDIT'))
);
INSERT INTO "ledger_accounts" ("code", "name", "class", "normalBalance", "perInvestmentAccount") VALUES
  ('1010', 'Client money bank clearing', 'ASSET', 'DEBIT', false),
  ('2010', 'Investor cash held', 'LIABILITY', 'CREDIT', true),
  ('2020', 'Investor investment principal', 'LIABILITY', 'CREDIT', true),
  ('2990', 'Adjustment suspense', 'LIABILITY', 'CREDIT', false),
  ('5010', 'Investment return expense', 'EXPENSE', 'DEBIT', false);
CREATE TRIGGER "ledger_accounts_immutable" BEFORE INSERT OR UPDATE OR DELETE ON "ledger_accounts"
  FOR EACH ROW EXECUTE FUNCTION "admin_reject_mutation"();
CREATE TRIGGER "ledger_accounts_no_truncate" BEFORE TRUNCATE ON "ledger_accounts"
  FOR EACH STATEMENT EXECUTE FUNCTION "admin_reject_mutation"();

-- ── 1. Products and term versions ──────────────────────────────────────────────────────────────────────────────
CREATE TABLE "products" (
  "id"                     UUID           NOT NULL,
  "productReference"       VARCHAR(24)    NOT NULL,
  "name"                   VARCHAR(120)   NOT NULL,
  "solutionCode"           VARCHAR(48)    NOT NULL,
  "status"                 VARCHAR(16)    NOT NULL DEFAULT 'DRAFT',
  "publishedTermVersionId" UUID,
  "createdByStaffId"       UUID           NOT NULL,
  "lastChangeApprovalId"   UUID,
  "publishedAt"            TIMESTAMPTZ(3),
  "deactivatedAt"          TIMESTAMPTZ(3),
  "version"                INTEGER        NOT NULL DEFAULT 1,
  "createdAt"              TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt"              TIMESTAMPTZ(3) NOT NULL,
  "authzEvidence"          TEXT,
  CONSTRAINT "products_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "products_reference_format" CHECK ("productReference" ~ '^SFP-[0-9A-HJKMNP-TV-Z]{10}$'),
  CONSTRAINT "products_name" CHECK (length(btrim("name")) BETWEEN 3 AND 120),
  CONSTRAINT "products_solution" CHECK ("solutionCode" IN ('FIXED_NOTE', 'DISCRETIONARY_PORTFOLIO_MANAGEMENT', 'NON_DISCRETIONARY_PORTFOLIO_MANAGEMENT')),
  CONSTRAINT "products_status" CHECK ("status" IN ('DRAFT', 'APPROVED', 'PUBLISHED', 'DEACTIVATED')),
  CONSTRAINT "products_published_requires" CHECK ("status" <> 'PUBLISHED' OR ("publishedTermVersionId" IS NOT NULL AND "publishedAt" IS NOT NULL)),
  CONSTRAINT "products_deactivated_requires" CHECK (("status" = 'DEACTIVATED') = ("deactivatedAt" IS NOT NULL)),
  CONSTRAINT "products_approval_requires" CHECK (("status" = 'DRAFT') = ("lastChangeApprovalId" IS NULL)),
  CONSTRAINT "products_draft_unpublished" CHECK ("status" <> 'DRAFT' OR ("publishedTermVersionId" IS NULL AND "publishedAt" IS NULL)),
  CONSTRAINT "products_version" CHECK ("version" >= 1)
);
CREATE UNIQUE INDEX "products_productReference_key" ON "products" ("productReference");
CREATE INDEX "products_status_createdAt_idx" ON "products" ("status", "createdAt");

CREATE TABLE "product_term_versions" (
  "id"                    UUID           NOT NULL,
  "productId"             UUID           NOT NULL,
  "version"               INTEGER        NOT NULL,
  "status"                VARCHAR(12)    NOT NULL DEFAULT 'DRAFT',
  "currency"              CHAR(3)        NOT NULL,
  "minAmountMinor"        BIGINT         NOT NULL,
  "maxAmountMinor"        BIGINT,
  "tenorDays"             INTEGER,
  "annualRateBps"         INTEGER,
  "calculationPolicyCode" VARCHAR(48),
  "eligibility"           VARCHAR(12)[]  NOT NULL,
  "effectiveFrom"         DATE,
  "termsReference"        VARCHAR(120),
  "contentHash"           CHAR(64)       NOT NULL DEFAULT repeat('0', 64),
  "approvedAt"            TIMESTAMPTZ(3),
  "approvedByStaffId"     UUID,
  "approvalRequestId"     UUID,
  "createdByStaffId"      UUID           NOT NULL,
  "createdAt"             TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt"             TIMESTAMPTZ(3) NOT NULL,
  "authzEvidence"         TEXT,
  CONSTRAINT "product_term_versions_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "product_term_versions_version" CHECK ("version" >= 1),
  CONSTRAINT "product_term_versions_status" CHECK ("status" IN ('DRAFT', 'APPROVED')),
  CONSTRAINT "product_term_versions_min" CHECK ("minAmountMinor" BETWEEN 1 AND 999999999999999),
  CONSTRAINT "product_term_versions_max" CHECK ("maxAmountMinor" IS NULL OR ("maxAmountMinor" BETWEEN "minAmountMinor" AND 999999999999999)),
  CONSTRAINT "product_term_versions_tenor" CHECK ("tenorDays" IS NULL OR "tenorDays" BETWEEN 1 AND 3650),
  CONSTRAINT "product_term_versions_rate" CHECK ("annualRateBps" IS NULL OR "annualRateBps" BETWEEN 0 AND 100000),
  CONSTRAINT "product_term_versions_policy" CHECK ("calculationPolicyCode" IS NULL OR "calculationPolicyCode" IN ('SYNTHETIC_SIMPLE_ACT365_FLOOR')),
  CONSTRAINT "product_term_versions_eligibility" CHECK (cardinality("eligibility") BETWEEN 1 AND 3
    AND "eligibility" <@ ARRAY['INDIVIDUAL', 'CORPORATE', 'JOINT']::VARCHAR(12)[] AND array_position("eligibility", NULL) IS NULL),
  CONSTRAINT "product_term_versions_terms_ref" CHECK ("termsReference" IS NULL OR "termsReference" ~ '^[A-Za-z0-9][A-Za-z0-9/_.: -]{2,119}$'),
  CONSTRAINT "product_term_versions_hash" CHECK ("contentHash" ~ '^[0-9a-f]{64}$'),
  CONSTRAINT "product_term_versions_approved_requires" CHECK (
       ("status" = 'APPROVED' AND "approvedAt" IS NOT NULL AND "approvedByStaffId" IS NOT NULL AND "approvalRequestId" IS NOT NULL)
    OR ("status" = 'DRAFT' AND "approvedAt" IS NULL AND "approvedByStaffId" IS NULL AND "approvalRequestId" IS NULL))
);
CREATE UNIQUE INDEX "product_term_versions_productId_version_key" ON "product_term_versions" ("productId", "version");
CREATE UNIQUE INDEX "product_term_versions_one_draft" ON "product_term_versions" ("productId") WHERE "status" = 'DRAFT';
ALTER TABLE "product_term_versions"
  ADD CONSTRAINT "product_term_versions_productId_fkey" FOREIGN KEY ("productId") REFERENCES "products"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "product_term_versions_currency_fkey" FOREIGN KEY ("currency") REFERENCES "ledger_currencies"("code") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "product_term_versions_approvedByStaffId_fkey" FOREIGN KEY ("approvedByStaffId") REFERENCES "staff_accounts"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "product_term_versions_approvalRequestId_fkey" FOREIGN KEY ("approvalRequestId") REFERENCES "admin_approval_requests"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "product_term_versions_createdByStaffId_fkey" FOREIGN KEY ("createdByStaffId") REFERENCES "staff_accounts"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "products"
  ADD CONSTRAINT "products_publishedTermVersionId_fkey" FOREIGN KEY ("publishedTermVersionId") REFERENCES "product_term_versions"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "products_createdByStaffId_fkey" FOREIGN KEY ("createdByStaffId") REFERENCES "staff_accounts"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "products_lastChangeApprovalId_fkey" FOREIGN KEY ("lastChangeApprovalId") REFERENCES "admin_approval_requests"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- Canonical content hash of a term version (the service shows it; the database computes it, so it cannot be faked).
CREATE FUNCTION "a4a5_term_content_hash"(p "product_term_versions") RETURNS TEXT LANGUAGE sql IMMUTABLE AS $$
  SELECT encode(sha256(convert_to(concat_ws('|', 'a4a5-terms-v1', p."currency", p."minAmountMinor"::text, coalesce(p."maxAmountMinor"::text, '~'),
    coalesce(p."tenorDays"::text, '~'), coalesce(p."annualRateBps"::text, '~'), coalesce(p."calculationPolicyCode", '~'),
    (SELECT string_agg(e, ',' ORDER BY e) FROM unnest(p."eligibility") e), coalesce(p."effectiveFrom"::text, '~'),
    coalesce(p."termsReference", '~')), 'UTF8')), 'hex')
$$;

CREATE FUNCTION "products_integrity"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'products rows cannot be deleted (deactivate the product instead)' USING ERRCODE = '55000';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW."status" <> 'DRAFT' OR NEW."version" <> 1 OR NEW."publishedTermVersionId" IS NOT NULL OR NEW."lastChangeApprovalId" IS NOT NULL
       OR NEW."publishedAt" IS NOT NULL OR NEW."deactivatedAt" IS NOT NULL THEN
      RAISE EXCEPTION 'A product is created DRAFT at version 1' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW."id" <> OLD."id" OR NEW."productReference" <> OLD."productReference" OR NEW."solutionCode" <> OLD."solutionCode"
     OR NEW."createdByStaffId" <> OLD."createdByStaffId" OR NEW."createdAt" <> OLD."createdAt" THEN
    RAISE EXCEPTION 'Product % identity is immutable', OLD."id" USING ERRCODE = '55000';
  END IF;
  IF OLD."status" = 'DEACTIVATED' THEN
    RAISE EXCEPTION 'Product % is DEACTIVATED (final)', OLD."id" USING ERRCODE = '55000';
  END IF;
  IF NEW."version" <> OLD."version" + 1 THEN
    RAISE EXCEPTION 'Product % changes move its version by exactly one', OLD."id" USING ERRCODE = '55000';
  END IF;
  IF NEW."name" <> OLD."name" AND NOT (OLD."status" = 'DRAFT' AND NEW."status" = 'DRAFT') THEN
    RAISE EXCEPTION 'Product % name changes only while DRAFT', OLD."id" USING ERRCODE = '23514';
  END IF;
  IF NOT ((OLD."status" = 'DRAFT' AND NEW."status" IN ('DRAFT', 'APPROVED'))
       OR (OLD."status" IN ('APPROVED', 'PUBLISHED') AND NEW."status" IN (OLD."status", 'PUBLISHED', 'DEACTIVATED'))) THEN
    RAISE EXCEPTION 'Product transition % -> % is not allowed', OLD."status", NEW."status" USING ERRCODE = '23514';
  END IF;
  IF NEW."status" = 'APPROVED' AND OLD."status" = 'DRAFT' AND NOT EXISTS (
       SELECT 1 FROM "product_term_versions" t WHERE t."productId" = NEW."id" AND t."status" = 'APPROVED') THEN
    RAISE EXCEPTION 'Product % is approved only together with its term version', NEW."id" USING ERRCODE = '23514';
  END IF;
  IF NEW."publishedTermVersionId" IS DISTINCT FROM OLD."publishedTermVersionId" AND (NEW."publishedTermVersionId" IS NULL OR NOT EXISTS (
       SELECT 1 FROM "product_term_versions" t WHERE t."id" = NEW."publishedTermVersionId" AND t."productId" = NEW."id" AND t."status" = 'APPROVED')) THEN
    RAISE EXCEPTION 'Product % can publish only one of its own APPROVED term versions', NEW."id" USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "products_integrity" BEFORE INSERT OR UPDATE OR DELETE ON "products"
  FOR EACH ROW EXECUTE FUNCTION "products_integrity"();
CREATE TRIGGER "products_no_truncate" BEFORE TRUNCATE ON "products"
  FOR EACH STATEMENT EXECUTE FUNCTION "admin_reject_mutation"();

CREATE FUNCTION "product_term_versions_integrity"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  p RECORD;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'product term versions cannot be deleted' USING ERRCODE = '55000';
  END IF;
  IF TG_OP = 'UPDATE' THEN
    IF OLD."status" = 'APPROVED' THEN
      RAISE EXCEPTION 'Term version % is APPROVED and immutable', OLD."id" USING ERRCODE = '55000';
    END IF;
    IF NEW."id" <> OLD."id" OR NEW."productId" <> OLD."productId" OR NEW."version" <> OLD."version"
       OR NEW."createdByStaffId" <> OLD."createdByStaffId" OR NEW."createdAt" <> OLD."createdAt" THEN
      RAISE EXCEPTION 'Term version % identity is immutable', OLD."id" USING ERRCODE = '55000';
    END IF;
  END IF;
  SELECT * INTO p FROM "products" WHERE "id" = NEW."productId" FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Term version needs an existing product' USING ERRCODE = '23503';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW."version" <> coalesce((SELECT max(t."version") FROM "product_term_versions" t WHERE t."productId" = NEW."productId"), 0) + 1 THEN
      RAISE EXCEPTION 'Term versions of % are numbered consecutively', NEW."productId" USING ERRCODE = '23514';
    END IF;
    IF NEW."status" = 'DRAFT' AND (p."status" <> 'DRAFT' OR NEW."version" <> 1) THEN
      RAISE EXCEPTION 'A DRAFT term version exists only as version 1 of a DRAFT product' USING ERRCODE = '23514';
    END IF;
    IF NEW."status" = 'APPROVED' AND p."status" NOT IN ('APPROVED', 'PUBLISHED') THEN
      RAISE EXCEPTION 'A new APPROVED term version is added only to an APPROVED or PUBLISHED product' USING ERRCODE = '23514';
    END IF;
  ELSIF NEW."status" = 'DRAFT' AND p."status" <> 'DRAFT' THEN
    RAISE EXCEPTION 'The draft terms change only while the product is DRAFT' USING ERRCODE = '23514';
  END IF;
  IF NEW."status" = 'APPROVED' AND p."solutionCode" = 'FIXED_NOTE'
     AND (NEW."tenorDays" IS NULL OR NEW."annualRateBps" IS NULL OR NEW."calculationPolicyCode" IS NULL) THEN
    RAISE EXCEPTION 'FIXED_NOTE terms need tenorDays, annualRateBps and calculationPolicyCode (TERMS_INCOMPLETE)' USING ERRCODE = '23514';
  END IF;
  NEW."contentHash" := "a4a5_term_content_hash"(NEW);
  RETURN NEW;
END;
$$;
CREATE TRIGGER "product_term_versions_integrity" BEFORE INSERT OR UPDATE OR DELETE ON "product_term_versions"
  FOR EACH ROW EXECUTE FUNCTION "product_term_versions_integrity"();
CREATE TRIGGER "product_term_versions_no_truncate" BEFORE TRUNCATE ON "product_term_versions"
  FOR EACH STATEMENT EXECUTE FUNCTION "admin_reject_mutation"();

-- ── 2. Ledger core (needed by the subjects' integrity checks) ──────────────────────────────────────────────────
CREATE TABLE "ledger_journals" (
  "id"                  UUID           NOT NULL,
  "journalReference"    VARCHAR(24)    NOT NULL,
  "currency"            CHAR(3)        NOT NULL,
  "sourceType"          VARCHAR(24)    NOT NULL,
  "sourceId"            UUID           NOT NULL,
  "postingTemplate"     VARCHAR(24)    NOT NULL,
  "approvalRequestId"   UUID           NOT NULL,
  "reversalOfJournalId" UUID,
  "entriesDigest"       CHAR(64)       NOT NULL,
  "postedAt"            TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "postingTxid"         BIGINT         NOT NULL DEFAULT (pg_current_xact_id()::text::bigint),
  "createdAt"           TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "authzEvidence"       TEXT,
  CONSTRAINT "ledger_journals_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "ledger_journals_reference_format" CHECK ("journalReference" ~ '^SFL-[0-9A-HJKMNP-TV-Z]{10}$'),
  CONSTRAINT "ledger_journals_source" CHECK ("sourceType" IN ('FINANCIAL_TRANSACTION', 'INVESTMENT_BOOKING', 'MATURITY_SETTLEMENT', 'REVERSAL', 'ADJUSTMENT')),
  CONSTRAINT "ledger_journals_template" CHECK (
       ("sourceType" = 'FINANCIAL_TRANSACTION' AND "postingTemplate" IN ('DEPOSIT_SETTLED', 'WITHDRAWAL_SETTLED'))
    OR ("sourceType" = 'INVESTMENT_BOOKING' AND "postingTemplate" = 'INVESTMENT_BOOKED')
    OR ("sourceType" = 'MATURITY_SETTLEMENT' AND "postingTemplate" = 'MATURITY_SETTLED')
    OR ("sourceType" = 'REVERSAL' AND "postingTemplate" = 'REVERSAL')
    OR ("sourceType" = 'ADJUSTMENT' AND "postingTemplate" = 'ADJUSTMENT')),
  CONSTRAINT "ledger_journals_reversal_link" CHECK (("sourceType" = 'REVERSAL') = ("reversalOfJournalId" IS NOT NULL)),
  CONSTRAINT "ledger_journals_not_self" CHECK ("reversalOfJournalId" IS DISTINCT FROM "id"),
  CONSTRAINT "ledger_journals_entries_digest" CHECK ("entriesDigest" ~ '^[0-9a-f]{64}$')
);
CREATE UNIQUE INDEX "ledger_journals_journalReference_key" ON "ledger_journals" ("journalReference");
CREATE UNIQUE INDEX "ledger_journals_sourceType_sourceId_key" ON "ledger_journals" ("sourceType", "sourceId");
CREATE UNIQUE INDEX "ledger_journals_reversalOfJournalId_key" ON "ledger_journals" ("reversalOfJournalId");
CREATE INDEX "ledger_journals_currency_postedAt_idx" ON "ledger_journals" ("currency", "postedAt");
ALTER TABLE "ledger_journals"
  ADD CONSTRAINT "ledger_journals_currency_fkey" FOREIGN KEY ("currency") REFERENCES "ledger_currencies"("code") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "ledger_journals_approvalRequestId_fkey" FOREIGN KEY ("approvalRequestId") REFERENCES "admin_approval_requests"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "ledger_journals_reversalOfJournalId_fkey" FOREIGN KEY ("reversalOfJournalId") REFERENCES "ledger_journals"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

CREATE TABLE "ledger_entries" (
  "id"                  UUID           NOT NULL,
  "journalId"           UUID           NOT NULL,
  "lineNo"              INTEGER        NOT NULL,
  "ledgerAccountCode"   VARCHAR(4)     NOT NULL,
  "direction"           VARCHAR(6)     NOT NULL,
  "amountMinor"         BIGINT         NOT NULL,
  "currency"            CHAR(3)        NOT NULL,
  "investmentAccountId" UUID,
  "investmentId"        UUID,
  "createdAt"           TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "ledger_entries_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "ledger_entries_line" CHECK ("lineNo" BETWEEN 1 AND 20),
  CONSTRAINT "ledger_entries_direction" CHECK ("direction" IN ('DEBIT', 'CREDIT')),
  CONSTRAINT "ledger_entries_amount" CHECK ("amountMinor" BETWEEN 1 AND 999999999999999)
);
CREATE UNIQUE INDEX "ledger_entries_journalId_lineNo_key" ON "ledger_entries" ("journalId", "lineNo");
CREATE INDEX "ledger_entries_investmentAccountId_idx" ON "ledger_entries" ("investmentAccountId", "currency");
CREATE INDEX "ledger_entries_code_currency_idx" ON "ledger_entries" ("ledgerAccountCode", "currency");
ALTER TABLE "ledger_entries"
  ADD CONSTRAINT "ledger_entries_journalId_fkey" FOREIGN KEY ("journalId") REFERENCES "ledger_journals"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "ledger_entries_code_fkey" FOREIGN KEY ("ledgerAccountCode") REFERENCES "ledger_accounts"("code") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "ledger_entries_currency_fkey" FOREIGN KEY ("currency") REFERENCES "ledger_currencies"("code") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "ledger_entries_investmentAccountId_fkey" FOREIGN KEY ("investmentAccountId") REFERENCES "investment_accounts"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

CREATE TABLE "ledger_positions" (
  "investmentAccountId" UUID           NOT NULL,
  "currency"            CHAR(3)        NOT NULL,
  "cashMinor"           BIGINT         NOT NULL DEFAULT 0,
  "principalMinor"      BIGINT         NOT NULL DEFAULT 0,
  "reservedMinor"       BIGINT         NOT NULL DEFAULT 0,
  "updatedAt"           TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "ledger_positions_pkey" PRIMARY KEY ("investmentAccountId", "currency"),
  CONSTRAINT "ledger_positions_cash" CHECK ("cashMinor" >= 0),
  CONSTRAINT "ledger_positions_principal" CHECK ("principalMinor" >= 0),
  CONSTRAINT "ledger_positions_reserved" CHECK ("reservedMinor" >= 0 AND "reservedMinor" <= "cashMinor")
);
ALTER TABLE "ledger_positions"
  ADD CONSTRAINT "ledger_positions_investmentAccountId_fkey" FOREIGN KEY ("investmentAccountId") REFERENCES "investment_accounts"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "ledger_positions_currency_fkey" FOREIGN KEY ("currency") REFERENCES "ledger_currencies"("code") ON DELETE RESTRICT ON UPDATE RESTRICT;

CREATE TABLE "ledger_reservations" (
  "id"                  UUID           NOT NULL,
  "investmentAccountId" UUID           NOT NULL,
  "currency"            CHAR(3)        NOT NULL,
  "amountMinor"         BIGINT         NOT NULL,
  "status"              VARCHAR(10)    NOT NULL DEFAULT 'ACTIVE',
  "sourceType"          VARCHAR(12)    NOT NULL,
  "sourceId"            UUID           NOT NULL,
  "approvalRequestId"   UUID           NOT NULL,
  "closedAt"            TIMESTAMPTZ(3),
  "closeApprovalId"     UUID,
  "createdAt"           TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt"           TIMESTAMPTZ(3) NOT NULL,
  "authzEvidence"       TEXT,
  CONSTRAINT "ledger_reservations_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "ledger_reservations_amount" CHECK ("amountMinor" BETWEEN 1 AND 999999999999999),
  CONSTRAINT "ledger_reservations_status" CHECK ("status" IN ('ACTIVE', 'CONSUMED', 'RELEASED')),
  CONSTRAINT "ledger_reservations_source" CHECK ("sourceType" IN ('INVESTMENT', 'WITHDRAWAL')),
  CONSTRAINT "ledger_reservations_closed" CHECK (("status" = 'ACTIVE') = ("closedAt" IS NULL AND "closeApprovalId" IS NULL))
);
CREATE UNIQUE INDEX "ledger_reservations_sourceType_sourceId_key" ON "ledger_reservations" ("sourceType", "sourceId");
CREATE INDEX "ledger_reservations_account_idx" ON "ledger_reservations" ("investmentAccountId", "currency", "status");
ALTER TABLE "ledger_reservations"
  ADD CONSTRAINT "ledger_reservations_investmentAccountId_fkey" FOREIGN KEY ("investmentAccountId") REFERENCES "investment_accounts"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "ledger_reservations_currency_fkey" FOREIGN KEY ("currency") REFERENCES "ledger_currencies"("code") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "ledger_reservations_approvalRequestId_fkey" FOREIGN KEY ("approvalRequestId") REFERENCES "admin_approval_requests"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "ledger_reservations_closeApprovalId_fkey" FOREIGN KEY ("closeApprovalId") REFERENCES "admin_approval_requests"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- ── 3. Investments and maturities ──────────────────────────────────────────────────────────────────────────────
CREATE TABLE "investments" (
  "id"                   UUID           NOT NULL,
  "investmentReference"  VARCHAR(24)    NOT NULL,
  "investmentAccountId"  UUID           NOT NULL,
  "productId"            UUID           NOT NULL,
  "productTermVersionId" UUID           NOT NULL,
  "requestedAmountMinor" BIGINT         NOT NULL,
  "currency"             CHAR(3)        NOT NULL,
  "status"               VARCHAR(20)    NOT NULL DEFAULT 'DRAFT',
  "amountInvestedMinor"  BIGINT,
  "startDate"            DATE,
  "maturityDate"         DATE,
  "bookedAt"             TIMESTAMPTZ(3),
  "maturedAt"            TIMESTAMPTZ(3),
  "approvalRequestId"    UUID,
  "fundingApprovalId"    UUID,
  "bookingApprovalId"    UUID,
  "maturityApprovalId"   UUID,
  "releaseApprovalId"    UUID,
  "releasedAt"           TIMESTAMPTZ(3),
  "createdByStaffId"     UUID           NOT NULL,
  "version"              INTEGER        NOT NULL DEFAULT 1,
  "createdAt"            TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt"            TIMESTAMPTZ(3) NOT NULL,
  "authzEvidence"        TEXT,
  CONSTRAINT "investments_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "investments_reference_format" CHECK ("investmentReference" ~ '^SFV-[0-9A-HJKMNP-TV-Z]{10}$'),
  CONSTRAINT "investments_amount" CHECK ("requestedAmountMinor" BETWEEN 1 AND 999999999999999),
  CONSTRAINT "investments_status" CHECK ("status" IN ('DRAFT', 'FUNDING_PENDING', 'FUNDED', 'FUNDING_RELEASED', 'BOOKED', 'MATURED', 'REDEEMED', 'ROLLED_OVER')),
  CONSTRAINT "investments_reserved_statuses" CHECK ("status" NOT IN ('REDEEMED', 'ROLLED_OVER')),
  CONSTRAINT "investments_approved_requires" CHECK (("status" = 'DRAFT') = ("approvalRequestId" IS NULL)),
  CONSTRAINT "investments_funded_requires" CHECK (("status" IN ('FUNDED', 'FUNDING_RELEASED', 'BOOKED', 'MATURED')) = ("fundingApprovalId" IS NOT NULL)),
  CONSTRAINT "investments_released_requires" CHECK (("status" = 'FUNDING_RELEASED') = ("releaseApprovalId" IS NOT NULL AND "releasedAt" IS NOT NULL)),
  CONSTRAINT "investments_booked_requires" CHECK (("status" IN ('BOOKED', 'MATURED')) = (
    "bookingApprovalId" IS NOT NULL AND "bookedAt" IS NOT NULL AND "amountInvestedMinor" IS NOT NULL AND "startDate" IS NOT NULL AND "maturityDate" IS NOT NULL)),
  CONSTRAINT "investments_booked_nulls" CHECK ("status" IN ('BOOKED', 'MATURED') OR (
    "bookingApprovalId" IS NULL AND "bookedAt" IS NULL AND "amountInvestedMinor" IS NULL AND "startDate" IS NULL AND "maturityDate" IS NULL)),
  CONSTRAINT "investments_invested_exact" CHECK ("amountInvestedMinor" IS NULL OR "amountInvestedMinor" = "requestedAmountMinor"),
  CONSTRAINT "investments_matured_requires" CHECK (("status" = 'MATURED') = ("maturityApprovalId" IS NOT NULL AND "maturedAt" IS NOT NULL)),
  CONSTRAINT "investments_matured_nulls" CHECK ("status" = 'MATURED' OR ("maturityApprovalId" IS NULL AND "maturedAt" IS NULL)),
  CONSTRAINT "investments_dates" CHECK ("maturityDate" IS NULL OR "maturityDate" > "startDate"),
  CONSTRAINT "investments_version" CHECK ("version" >= 1)
);
CREATE UNIQUE INDEX "investments_investmentReference_key" ON "investments" ("investmentReference");
CREATE INDEX "investments_account_idx" ON "investments" ("investmentAccountId", "createdAt");
CREATE INDEX "investments_product_idx" ON "investments" ("productId");
CREATE INDEX "investments_status_idx" ON "investments" ("status", "createdAt");
ALTER TABLE "investments"
  ADD CONSTRAINT "investments_investmentAccountId_fkey" FOREIGN KEY ("investmentAccountId") REFERENCES "investment_accounts"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "investments_productId_fkey" FOREIGN KEY ("productId") REFERENCES "products"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "investments_productTermVersionId_fkey" FOREIGN KEY ("productTermVersionId") REFERENCES "product_term_versions"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "investments_currency_fkey" FOREIGN KEY ("currency") REFERENCES "ledger_currencies"("code") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "investments_approvalRequestId_fkey" FOREIGN KEY ("approvalRequestId") REFERENCES "admin_approval_requests"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "investments_fundingApprovalId_fkey" FOREIGN KEY ("fundingApprovalId") REFERENCES "admin_approval_requests"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "investments_bookingApprovalId_fkey" FOREIGN KEY ("bookingApprovalId") REFERENCES "admin_approval_requests"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "investments_maturityApprovalId_fkey" FOREIGN KEY ("maturityApprovalId") REFERENCES "admin_approval_requests"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "investments_releaseApprovalId_fkey" FOREIGN KEY ("releaseApprovalId") REFERENCES "admin_approval_requests"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "investments_createdByStaffId_fkey" FOREIGN KEY ("createdByStaffId") REFERENCES "staff_accounts"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "ledger_entries"
  ADD CONSTRAINT "ledger_entries_investmentId_fkey" FOREIGN KEY ("investmentId") REFERENCES "investments"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

CREATE TABLE "investment_maturities" (
  "id"                    UUID           NOT NULL,
  "investmentId"          UUID           NOT NULL,
  "investmentAccountId"   UUID           NOT NULL,
  "currency"              CHAR(3)        NOT NULL,
  "dueDate"               DATE           NOT NULL,
  "principalMinor"        BIGINT         NOT NULL,
  "expectedReturnMinor"   BIGINT,
  "calculationPolicyCode" VARCHAR(48),
  "status"                VARCHAR(12)    NOT NULL DEFAULT 'SCHEDULED',
  "actualReturnMinor"     BIGINT,
  "settlementJournalId"   UUID,
  "settledAt"             TIMESTAMPTZ(3),
  "settlementApprovalId"  UUID,
  "scheduleApprovalId"    UUID           NOT NULL,
  "version"               INTEGER        NOT NULL DEFAULT 1,
  "createdAt"             TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt"             TIMESTAMPTZ(3) NOT NULL,
  "authzEvidence"         TEXT,
  CONSTRAINT "investment_maturities_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "investment_maturities_principal" CHECK ("principalMinor" BETWEEN 1 AND 999999999999999),
  CONSTRAINT "investment_maturities_expected" CHECK ("expectedReturnMinor" IS NULL OR "expectedReturnMinor" BETWEEN 0 AND 999999999999999),
  CONSTRAINT "investment_maturities_actual" CHECK ("actualReturnMinor" IS NULL OR "actualReturnMinor" BETWEEN 0 AND 999999999999999),
  CONSTRAINT "investment_maturities_status" CHECK ("status" IN ('SCHEDULED', 'SETTLED')),
  CONSTRAINT "investment_maturities_settled" CHECK (("status" = 'SETTLED') = (
    "settlementJournalId" IS NOT NULL AND "settledAt" IS NOT NULL AND "settlementApprovalId" IS NOT NULL AND "actualReturnMinor" IS NOT NULL)),
  CONSTRAINT "investment_maturities_scheduled_nulls" CHECK ("status" = 'SETTLED' OR (
    "settlementJournalId" IS NULL AND "settledAt" IS NULL AND "settlementApprovalId" IS NULL AND "actualReturnMinor" IS NULL)),
  CONSTRAINT "investment_maturities_actual_is_expected" CHECK ("actualReturnMinor" IS NULL OR "actualReturnMinor" = "expectedReturnMinor"),
  CONSTRAINT "investment_maturities_version" CHECK ("version" >= 1)
);
CREATE UNIQUE INDEX "investment_maturities_investmentId_key" ON "investment_maturities" ("investmentId");
CREATE INDEX "investment_maturities_due_idx" ON "investment_maturities" ("status", "dueDate");
ALTER TABLE "investment_maturities"
  ADD CONSTRAINT "investment_maturities_investmentId_fkey" FOREIGN KEY ("investmentId") REFERENCES "investments"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "investment_maturities_investmentAccountId_fkey" FOREIGN KEY ("investmentAccountId") REFERENCES "investment_accounts"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "investment_maturities_currency_fkey" FOREIGN KEY ("currency") REFERENCES "ledger_currencies"("code") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "investment_maturities_settlementJournalId_fkey" FOREIGN KEY ("settlementJournalId") REFERENCES "ledger_journals"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "investment_maturities_settlementApprovalId_fkey" FOREIGN KEY ("settlementApprovalId") REFERENCES "admin_approval_requests"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "investment_maturities_scheduleApprovalId_fkey" FOREIGN KEY ("scheduleApprovalId") REFERENCES "admin_approval_requests"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- ── 4. Transactions and settlements ────────────────────────────────────────────────────────────────────────────
CREATE TABLE "financial_transactions" (
  "id"                      UUID           NOT NULL,
  "transactionReference"    VARCHAR(24)    NOT NULL,
  "investmentAccountId"     UUID           NOT NULL,
  "type"                    VARCHAR(12)    NOT NULL,
  "status"                  VARCHAR(20)    NOT NULL DEFAULT 'DRAFT',
  "amountMinor"             BIGINT         NOT NULL,
  "currency"                CHAR(3)        NOT NULL,
  "note"                    VARCHAR(500),
  "approvalRequestId"       UUID,
  "payoutBankRecordId"      UUID,
  "payoutBankRecordVersion" INTEGER,
  "settlementApprovalId"    UUID,
  "occurredAt"              TIMESTAMPTZ(3),
  "journalId"               UUID,
  "reversalApprovalId"      UUID,
  "reversalJournalId"       UUID,
  "reversedAt"              TIMESTAMPTZ(3),
  "createdByStaffId"        UUID           NOT NULL,
  "version"                 INTEGER        NOT NULL DEFAULT 1,
  "createdAt"               TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt"               TIMESTAMPTZ(3) NOT NULL,
  "authzEvidence"           TEXT,
  CONSTRAINT "financial_transactions_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "financial_transactions_reference_format" CHECK ("transactionReference" ~ '^SFT-[0-9A-HJKMNP-TV-Z]{10}$'),
  CONSTRAINT "financial_transactions_type" CHECK ("type" IN ('DEPOSIT', 'WITHDRAWAL')),
  CONSTRAINT "financial_transactions_status" CHECK ("status" IN ('DRAFT', 'AWAITING_SETTLEMENT', 'POSTED', 'FAILED', 'REVERSED')),
  CONSTRAINT "financial_transactions_amount" CHECK ("amountMinor" BETWEEN 1 AND 999999999999999),
  CONSTRAINT "financial_transactions_note" CHECK ("note" IS NULL OR length(btrim("note")) BETWEEN 1 AND 500),
  CONSTRAINT "financial_transactions_approved" CHECK (("status" = 'DRAFT') = ("approvalRequestId" IS NULL)),
  CONSTRAINT "financial_transactions_payout" CHECK (
    (("type" = 'WITHDRAWAL' AND "status" <> 'DRAFT') = ("payoutBankRecordId" IS NOT NULL AND "payoutBankRecordVersion" IS NOT NULL))
    AND ("payoutBankRecordId" IS NULL) = ("payoutBankRecordVersion" IS NULL)),
  CONSTRAINT "financial_transactions_settled" CHECK (("status" IN ('POSTED', 'FAILED', 'REVERSED')) = ("settlementApprovalId" IS NOT NULL AND "occurredAt" IS NOT NULL)),
  CONSTRAINT "financial_transactions_settled_nulls" CHECK ("status" IN ('POSTED', 'FAILED', 'REVERSED') OR ("settlementApprovalId" IS NULL AND "occurredAt" IS NULL)),
  CONSTRAINT "financial_transactions_journal" CHECK (("status" IN ('POSTED', 'REVERSED')) = ("journalId" IS NOT NULL)),
  CONSTRAINT "financial_transactions_reversed" CHECK (("status" = 'REVERSED') = (
    "reversalApprovalId" IS NOT NULL AND "reversalJournalId" IS NOT NULL AND "reversedAt" IS NOT NULL)),
  CONSTRAINT "financial_transactions_reversed_nulls" CHECK ("status" = 'REVERSED' OR ("reversalApprovalId" IS NULL AND "reversalJournalId" IS NULL AND "reversedAt" IS NULL)),
  CONSTRAINT "financial_transactions_version" CHECK ("version" >= 1)
);
CREATE UNIQUE INDEX "financial_transactions_transactionReference_key" ON "financial_transactions" ("transactionReference");
CREATE UNIQUE INDEX "financial_transactions_journalId_key" ON "financial_transactions" ("journalId");
CREATE UNIQUE INDEX "financial_transactions_reversalJournalId_key" ON "financial_transactions" ("reversalJournalId");
CREATE INDEX "financial_transactions_account_idx" ON "financial_transactions" ("investmentAccountId", "createdAt");
CREATE INDEX "financial_transactions_status_idx" ON "financial_transactions" ("status", "createdAt");
CREATE INDEX "financial_transactions_occurred_idx" ON "financial_transactions" ("investmentAccountId", "occurredAt");
ALTER TABLE "financial_transactions"
  ADD CONSTRAINT "financial_transactions_investmentAccountId_fkey" FOREIGN KEY ("investmentAccountId") REFERENCES "investment_accounts"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "financial_transactions_currency_fkey" FOREIGN KEY ("currency") REFERENCES "ledger_currencies"("code") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "financial_transactions_approvalRequestId_fkey" FOREIGN KEY ("approvalRequestId") REFERENCES "admin_approval_requests"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "financial_transactions_payoutBankRecordId_fkey" FOREIGN KEY ("payoutBankRecordId") REFERENCES "bank_account_records"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "financial_transactions_settlementApprovalId_fkey" FOREIGN KEY ("settlementApprovalId") REFERENCES "admin_approval_requests"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "financial_transactions_journalId_fkey" FOREIGN KEY ("journalId") REFERENCES "ledger_journals"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "financial_transactions_reversalApprovalId_fkey" FOREIGN KEY ("reversalApprovalId") REFERENCES "admin_approval_requests"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "financial_transactions_reversalJournalId_fkey" FOREIGN KEY ("reversalJournalId") REFERENCES "ledger_journals"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "financial_transactions_createdByStaffId_fkey" FOREIGN KEY ("createdByStaffId") REFERENCES "staff_accounts"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- ── 5. Statements and reconciliation (staged, immutable lines) ─────────────────────────────────────────────────
-- Reference-digest key registry (D-20 rev. 2 / CC-17): every keyed bank-reference digest names its key id, and every key id
-- is registered once with a key check value (HMAC of a fixed label under that key). The backend refuses reference work
-- while any registered key is missing from its keyring or a configured key does not reproduce its check value, so
-- rotating or dropping a key can never silently disable duplicate detection or exact matching. Insert-only.
CREATE TABLE "ledger_reference_keys" (
  "keyId"      VARCHAR(64)    NOT NULL,
  "checkValue" CHAR(64)       NOT NULL,
  "createdAt"  TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "ledger_reference_keys_pkey" PRIMARY KEY ("keyId"),
  CONSTRAINT "ledger_reference_keys_key_id" CHECK ("keyId" ~ '^[A-Za-z0-9._-]{1,64}$'),
  CONSTRAINT "ledger_reference_keys_check" CHECK ("checkValue" ~ '^[0-9a-f]{64}$')
);
CREATE TRIGGER "ledger_reference_keys_immutable" BEFORE UPDATE OR DELETE ON "ledger_reference_keys"
  FOR EACH ROW EXECUTE FUNCTION "admin_reject_mutation"();
CREATE TRIGGER "ledger_reference_keys_no_truncate" BEFORE TRUNCATE ON "ledger_reference_keys"
  FOR EACH STATEMENT EXECUTE FUNCTION "admin_reject_mutation"();

CREATE TABLE "bank_statements" (
  "id"                 UUID           NOT NULL,
  "statementReference" VARCHAR(24)    NOT NULL,
  "currency"           CHAR(3)        NOT NULL,
  "sourceLabel"        VARCHAR(60)    NOT NULL,
  "periodFrom"         DATE           NOT NULL,
  "periodTo"           DATE           NOT NULL,
  "fingerprint"        CHAR(64)       NOT NULL,
  "referenceKeyId"     VARCHAR(64)    NOT NULL,
  "linesDigest"        CHAR(64)       NOT NULL,
  "lineCount"          INTEGER        NOT NULL,
  "duplicateLineCount" INTEGER        NOT NULL DEFAULT 0,
  "importedByStaffId"  UUID           NOT NULL,
  "importedAt"         TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "importTxid"         BIGINT         NOT NULL DEFAULT (pg_current_xact_id()::text::bigint),
  "authzEvidence"      TEXT,
  CONSTRAINT "bank_statements_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "bank_statements_reference_format" CHECK ("statementReference" ~ '^SFS-[0-9A-HJKMNP-TV-Z]{10}$'),
  CONSTRAINT "bank_statements_label" CHECK ("sourceLabel" ~ '^[A-Za-z0-9][A-Za-z0-9 _.()-]{2,59}$'),
  CONSTRAINT "bank_statements_period" CHECK ("periodTo" >= "periodFrom"),
  CONSTRAINT "bank_statements_fingerprint" CHECK ("fingerprint" ~ '^[0-9a-f]{64}$' AND "linesDigest" ~ '^[0-9a-f]{64}$'),
  CONSTRAINT "bank_statements_lines" CHECK ("lineCount" BETWEEN 1 AND 300 AND "duplicateLineCount" BETWEEN 0 AND "lineCount")
);
CREATE UNIQUE INDEX "bank_statements_statementReference_key" ON "bank_statements" ("statementReference");
CREATE UNIQUE INDEX "bank_statements_fingerprint_key" ON "bank_statements" ("fingerprint");
CREATE INDEX "bank_statements_imported_idx" ON "bank_statements" ("importedAt");
ALTER TABLE "bank_statements"
  ADD CONSTRAINT "bank_statements_currency_fkey" FOREIGN KEY ("currency") REFERENCES "ledger_currencies"("code") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "bank_statements_referenceKeyId_fkey" FOREIGN KEY ("referenceKeyId") REFERENCES "ledger_reference_keys"("keyId") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "bank_statements_importedByStaffId_fkey" FOREIGN KEY ("importedByStaffId") REFERENCES "staff_accounts"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

CREATE TABLE "bank_statement_lines" (
  "id"                 UUID           NOT NULL,
  "statementId"        UUID           NOT NULL,
  "lineNo"             INTEGER        NOT NULL,
  "valueDate"          DATE           NOT NULL,
  "direction"          VARCHAR(6)     NOT NULL,
  "amountMinor"        BIGINT         NOT NULL,
  "currency"           CHAR(3)        NOT NULL,
  "referenceDigest"    CHAR(64)       NOT NULL,
  "referenceMasked"    VARCHAR(24)    NOT NULL,
  "referenceKeyId"     VARCHAR(64)    NOT NULL,
  "lineFingerprint"    CHAR(64)       NOT NULL,
  "duplicateOfLineId"  UUID,
  "initialMatchStatus" VARCHAR(12)    NOT NULL,
  "createdAt"          TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "bank_statement_lines_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "bank_statement_lines_line" CHECK ("lineNo" BETWEEN 1 AND 300),
  CONSTRAINT "bank_statement_lines_direction" CHECK ("direction" IN ('CREDIT', 'DEBIT')),
  CONSTRAINT "bank_statement_lines_amount" CHECK ("amountMinor" BETWEEN 1 AND 999999999999999),
  CONSTRAINT "bank_statement_lines_digests" CHECK ("referenceDigest" ~ '^[0-9a-f]{64}$' AND "lineFingerprint" ~ '^[0-9a-f]{64}$'),
  CONSTRAINT "bank_statement_lines_key_id" CHECK ("referenceKeyId" ~ '^[A-Za-z0-9._-]{1,64}$'),
  CONSTRAINT "bank_statement_lines_masked" CHECK ("referenceMasked" ~ '^\*+[A-Za-z0-9]{1,4}$'),
  CONSTRAINT "bank_statement_lines_status" CHECK ("initialMatchStatus" IN ('UNMATCHED', 'CANDIDATE', 'EXCEPTION', 'DUPLICATE')),
  CONSTRAINT "bank_statement_lines_duplicate" CHECK (("initialMatchStatus" = 'DUPLICATE') = ("duplicateOfLineId" IS NOT NULL))
);
CREATE UNIQUE INDEX "bank_statement_lines_statementId_lineNo_key" ON "bank_statement_lines" ("statementId", "lineNo");
CREATE UNIQUE INDEX "bank_statement_lines_first_fingerprint" ON "bank_statement_lines" ("lineFingerprint") WHERE "duplicateOfLineId" IS NULL;
CREATE INDEX "bank_statement_lines_reference_idx" ON "bank_statement_lines" ("referenceDigest");
ALTER TABLE "bank_statement_lines"
  ADD CONSTRAINT "bank_statement_lines_statementId_fkey" FOREIGN KEY ("statementId") REFERENCES "bank_statements"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "bank_statement_lines_currency_fkey" FOREIGN KEY ("currency") REFERENCES "ledger_currencies"("code") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "bank_statement_lines_referenceKeyId_fkey" FOREIGN KEY ("referenceKeyId") REFERENCES "ledger_reference_keys"("keyId") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "bank_statement_lines_duplicateOfLineId_fkey" FOREIGN KEY ("duplicateOfLineId") REFERENCES "bank_statement_lines"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

CREATE TABLE "financial_settlements" (
  "id"                   UUID           NOT NULL,
  "transactionId"        UUID           NOT NULL,
  "outcome"              VARCHAR(8)     NOT NULL,
  "method"               VARCHAR(32),
  "referenceDigest"      CHAR(64),
  "referenceMasked"      VARCHAR(24),
  "valueDate"            DATE,
  "amountMinor"          BIGINT,
  "currency"             CHAR(3),
  "evidenceReference"    VARCHAR(64)    NOT NULL,
  "failureCode"          VARCHAR(24),
  "statementLineId"      UUID,
  "referenceKeyId"       VARCHAR(64),
  "bankRecordId"         UUID,
  "bankRecordVersion"    INTEGER,
  "counterpartyAttested" BOOLEAN        NOT NULL,
  "verifiedByStaffId"    UUID           NOT NULL,
  "approvalRequestId"    UUID           NOT NULL,
  "createdAt"            TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "authzEvidence"        TEXT,
  CONSTRAINT "financial_settlements_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "financial_settlements_outcome" CHECK ("outcome" IN ('SETTLED', 'FAILED')),
  CONSTRAINT "financial_settlements_method" CHECK ("method" IS NULL OR "method" IN ('MANUAL_BANK_STATEMENT', 'MANUAL_BANK_CONFIRMATION', 'MANUAL_TRANSFER_RECEIPT')),
  CONSTRAINT "financial_settlements_failure" CHECK ("failureCode" IS NULL OR "failureCode" IN ('NOT_RECEIVED', 'PARTIAL_PAYMENT', 'EXCESS_PAYMENT', 'PAYMENT_RETURNED', 'PAYER_NOT_VERIFIED', 'ACCOUNT_NOT_TRANSACTABLE', 'OTHER')),
  CONSTRAINT "financial_settlements_evidence_ref" CHECK ("evidenceReference" ~ '^[A-Za-z0-9][A-Za-z0-9/_.: -]{2,63}$'),
  CONSTRAINT "financial_settlements_digest" CHECK ("referenceDigest" IS NULL OR "referenceDigest" ~ '^[0-9a-f]{64}$'),
  CONSTRAINT "financial_settlements_masked" CHECK ("referenceMasked" IS NULL OR "referenceMasked" ~ '^\*+[A-Za-z0-9]{1,4}$'),
  CONSTRAINT "financial_settlements_shape" CHECK (
       ("outcome" = 'SETTLED' AND "method" IS NOT NULL AND "referenceDigest" IS NOT NULL AND "referenceMasked" IS NOT NULL AND "valueDate" IS NOT NULL
        AND "amountMinor" IS NOT NULL AND "currency" IS NOT NULL AND "failureCode" IS NULL AND "counterpartyAttested"
        AND "referenceKeyId" IS NOT NULL AND "bankRecordId" IS NOT NULL AND "bankRecordVersion" IS NOT NULL)
    OR ("outcome" = 'FAILED' AND "failureCode" IS NOT NULL AND "failureCode" <> 'ACCOUNT_NOT_TRANSACTABLE' AND "method" IS NULL AND "referenceDigest" IS NULL
        AND "referenceMasked" IS NULL AND "valueDate" IS NULL AND "amountMinor" IS NULL AND "currency" IS NULL AND "statementLineId" IS NULL
        AND NOT "counterpartyAttested" AND "referenceKeyId" IS NULL AND "bankRecordId" IS NULL AND "bankRecordVersion" IS NULL)
    -- CC-15: a genuine external movement that cannot be posted (the A3 account is no longer transactable) keeps its full
    -- evidence, posts nothing and is left to independent exception reconciliation.
    OR ("outcome" = 'FAILED' AND "failureCode" = 'ACCOUNT_NOT_TRANSACTABLE' AND "method" IS NOT NULL AND "referenceDigest" IS NOT NULL
        AND "referenceMasked" IS NOT NULL AND "valueDate" IS NOT NULL AND "amountMinor" IS NOT NULL AND "currency" IS NOT NULL
        AND "referenceKeyId" IS NOT NULL AND ("bankRecordId" IS NULL) = ("bankRecordVersion" IS NULL))),
  CONSTRAINT "financial_settlements_key_id" CHECK ("referenceKeyId" IS NULL OR "referenceKeyId" ~ '^[A-Za-z0-9._-]{1,64}$')
);
CREATE UNIQUE INDEX "financial_settlements_transactionId_key" ON "financial_settlements" ("transactionId");
CREATE UNIQUE INDEX "financial_settlements_approvalRequestId_key" ON "financial_settlements" ("approvalRequestId");
CREATE UNIQUE INDEX "financial_settlements_settled_reference" ON "financial_settlements" ("referenceKeyId", "referenceDigest") WHERE "outcome" = 'SETTLED';
CREATE UNIQUE INDEX "financial_settlements_settled_line" ON "financial_settlements" ("statementLineId") WHERE "outcome" = 'SETTLED';
CREATE INDEX "financial_settlements_referenceDigest_idx" ON "financial_settlements" ("referenceDigest");
ALTER TABLE "financial_settlements"
  ADD CONSTRAINT "financial_settlements_transactionId_fkey" FOREIGN KEY ("transactionId") REFERENCES "financial_transactions"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "financial_settlements_currency_fkey" FOREIGN KEY ("currency") REFERENCES "ledger_currencies"("code") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "financial_settlements_referenceKeyId_fkey" FOREIGN KEY ("referenceKeyId") REFERENCES "ledger_reference_keys"("keyId") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "financial_settlements_bankRecordId_fkey" FOREIGN KEY ("bankRecordId") REFERENCES "bank_account_records"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "financial_settlements_statementLineId_fkey" FOREIGN KEY ("statementLineId") REFERENCES "bank_statement_lines"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "financial_settlements_verifiedByStaffId_fkey" FOREIGN KEY ("verifiedByStaffId") REFERENCES "staff_accounts"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "financial_settlements_approvalRequestId_fkey" FOREIGN KEY ("approvalRequestId") REFERENCES "admin_approval_requests"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

CREATE TABLE "reconciliation_items" (
  "id"                     UUID           NOT NULL,
  "statementLineId"        UUID           NOT NULL,
  "status"                 VARCHAR(12)    NOT NULL,
  "candidateTransactionId" UUID,
  "matchedTransactionId"   UUID,
  "mismatchReasonCode"     VARCHAR(32),
  "resolutionCode"         VARCHAR(32),
  "resolutionApprovalId"   UUID,
  "resolvedAt"             TIMESTAMPTZ(3),
  "version"                INTEGER        NOT NULL DEFAULT 1,
  "createdAt"              TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt"              TIMESTAMPTZ(3) NOT NULL,
  "authzEvidence"          TEXT,
  CONSTRAINT "reconciliation_items_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "reconciliation_items_status" CHECK ("status" IN ('UNMATCHED', 'CANDIDATE', 'MATCHED', 'EXCEPTION', 'RESOLVED')),
  CONSTRAINT "reconciliation_items_reason" CHECK ("mismatchReasonCode" IS NULL OR "mismatchReasonCode" IN ('NO_CANDIDATE', 'RECONCILIATION_AMBIGUOUS', 'DUPLICATE_STATEMENT_LINE', 'SETTLEMENT_NOT_POSTED')),
  CONSTRAINT "reconciliation_items_resolution" CHECK ("resolutionCode" IS NULL OR "resolutionCode" IN ('NOT_INVESTOR_FUNDS', 'BANK_ERROR_REPORTED', 'DUPLICATE_LINE', 'HANDLED_BY_NEW_TRANSACTION', 'FUNDS_RETURNED_TO_SOURCE', 'OTHER')),
  CONSTRAINT "reconciliation_items_candidate" CHECK (("status" = 'CANDIDATE') <= ("candidateTransactionId" IS NOT NULL)),
  CONSTRAINT "reconciliation_items_matched" CHECK (("status" = 'MATCHED') = ("matchedTransactionId" IS NOT NULL)),
  CONSTRAINT "reconciliation_items_resolved" CHECK (("status" = 'RESOLVED') = ("resolutionCode" IS NOT NULL)),
  CONSTRAINT "reconciliation_items_closed" CHECK (("status" IN ('MATCHED', 'RESOLVED')) = ("resolutionApprovalId" IS NOT NULL AND "resolvedAt" IS NOT NULL)),
  CONSTRAINT "reconciliation_items_version" CHECK ("version" >= 1)
);
CREATE UNIQUE INDEX "reconciliation_items_statementLineId_key" ON "reconciliation_items" ("statementLineId");
CREATE UNIQUE INDEX "reconciliation_items_one_match" ON "reconciliation_items" ("matchedTransactionId") WHERE "status" = 'MATCHED';
CREATE INDEX "reconciliation_items_status_idx" ON "reconciliation_items" ("status", "createdAt");
ALTER TABLE "reconciliation_items"
  ADD CONSTRAINT "reconciliation_items_statementLineId_fkey" FOREIGN KEY ("statementLineId") REFERENCES "bank_statement_lines"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "reconciliation_items_candidateTransactionId_fkey" FOREIGN KEY ("candidateTransactionId") REFERENCES "financial_transactions"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "reconciliation_items_matchedTransactionId_fkey" FOREIGN KEY ("matchedTransactionId") REFERENCES "financial_transactions"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "reconciliation_items_resolutionApprovalId_fkey" FOREIGN KEY ("resolutionApprovalId") REFERENCES "admin_approval_requests"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- ── 6. Integrity triggers (every role) ─────────────────────────────────────────────────────────────────────────
-- Shared: the A3 account must be ACTIVE, its owner not deactivated, no open quarantine, and the account currency
-- must match (eligibility the service re-checks with explicit blockers; the database refuses the rest).
CREATE FUNCTION "a4a5_account_transactable"(p_account UUID, p_currency TEXT) RETURNS BOOLEAN LANGUAGE sql STABLE AS $$
  SELECT EXISTS (
    SELECT 1 FROM "investment_accounts" a
     WHERE a."id" = p_account AND a."status" = 'ACTIVE' AND a."currency" = p_currency AND a."ownerKind" <> 'JOINT'
       AND NOT EXISTS (SELECT 1 FROM "investor_deactivations" d WHERE d."userId" = a."ownerUserId"))
$$;

CREATE FUNCTION "investments_integrity"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  t RECORD;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'investments rows cannot be deleted' USING ERRCODE = '55000';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW."status" <> 'DRAFT' OR NEW."version" <> 1 THEN
      RAISE EXCEPTION 'An investment instruction is created DRAFT at version 1' USING ERRCODE = '23514';
    END IF;
    SELECT tv.*, p."status" AS "productStatus", p."publishedTermVersionId" INTO t
      FROM "product_term_versions" tv JOIN "products" p ON p."id" = tv."productId" WHERE tv."id" = NEW."productTermVersionId" FOR SHARE OF p;
    IF NOT FOUND OR t."productId" <> NEW."productId" OR t."productStatus" <> 'PUBLISHED' OR t."publishedTermVersionId" <> NEW."productTermVersionId"
       OR t."currency" <> NEW."currency" OR NEW."requestedAmountMinor" < t."minAmountMinor"
       OR (t."maxAmountMinor" IS NOT NULL AND NEW."requestedAmountMinor" > t."maxAmountMinor") THEN
      RAISE EXCEPTION 'An instruction must use the currently published term version of a PUBLISHED product, its currency and limits' USING ERRCODE = '23514';
    END IF;
    IF NOT "a4a5_account_transactable"(NEW."investmentAccountId", NEW."currency") THEN
      RAISE EXCEPTION 'Investment account % cannot invest (not ACTIVE, JOINT, deactivated owner or currency)', NEW."investmentAccountId" USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW."id" <> OLD."id" OR NEW."investmentReference" <> OLD."investmentReference" OR NEW."investmentAccountId" <> OLD."investmentAccountId"
     OR NEW."productId" <> OLD."productId" OR NEW."productTermVersionId" <> OLD."productTermVersionId"
     OR NEW."requestedAmountMinor" <> OLD."requestedAmountMinor" OR NEW."currency" <> OLD."currency"
     OR NEW."createdByStaffId" <> OLD."createdByStaffId" OR NEW."createdAt" <> OLD."createdAt" THEN
    RAISE EXCEPTION 'Investment % identity, account, product, terms and amount are immutable', OLD."id" USING ERRCODE = '55000';
  END IF;
  IF NEW."version" <> OLD."version" + 1 THEN
    RAISE EXCEPTION 'Investment % changes move its version by exactly one', OLD."id" USING ERRCODE = '55000';
  END IF;
  IF NOT ((OLD."status" = 'DRAFT' AND NEW."status" = 'FUNDING_PENDING') OR (OLD."status" = 'FUNDING_PENDING' AND NEW."status" = 'FUNDED')
       OR (OLD."status" = 'FUNDED' AND NEW."status" IN ('BOOKED', 'FUNDING_RELEASED')) OR (OLD."status" = 'BOOKED' AND NEW."status" = 'MATURED')) THEN
    RAISE EXCEPTION 'Investment transition % -> % is not allowed', OLD."status", NEW."status" USING ERRCODE = '23514';
  END IF;
  IF NEW."status" IN ('FUNDING_PENDING', 'FUNDED', 'BOOKED') AND NOT "a4a5_account_transactable"(NEW."investmentAccountId", NEW."currency") THEN
    RAISE EXCEPTION 'Investment account % is not transactable', NEW."investmentAccountId" USING ERRCODE = '23514';
  END IF;
  -- D-08 / CC-16: approval, funding and booking all require the product to be PUBLISHED at exactly the instruction's term
  -- version. The product row is locked FOR SHARE, so a concurrent publication / deactivation (which updates the product
  -- row) either commits first (and this check refuses) or waits until this step has committed.
  IF NEW."status" IN ('FUNDING_PENDING', 'FUNDED', 'BOOKED') THEN
    PERFORM 1 FROM "products" p WHERE p."id" = NEW."productId" AND p."status" = 'PUBLISHED' AND p."publishedTermVersionId" = NEW."productTermVersionId" FOR SHARE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'PRODUCT_TERMS_CHANGED: investment % needs its product PUBLISHED at the same term version', NEW."id" USING ERRCODE = '23514';
    END IF;
  END IF;
  IF NEW."status" = 'FUNDED' AND NOT EXISTS (
       SELECT 1 FROM "ledger_reservations" r WHERE r."sourceType" = 'INVESTMENT' AND r."sourceId" = NEW."id" AND r."status" = 'ACTIVE'
          AND r."amountMinor" = NEW."requestedAmountMinor" AND r."approvalRequestId" = NEW."fundingApprovalId") THEN
    RAISE EXCEPTION 'Investment % is FUNDED only with its ACTIVE reservation of posted cash', NEW."id" USING ERRCODE = '23514';
  END IF;
  IF NEW."status" = 'BOOKED' AND NOT (
       EXISTS (SELECT 1 FROM "ledger_reservations" r WHERE r."sourceType" = 'INVESTMENT' AND r."sourceId" = NEW."id" AND r."status" = 'CONSUMED'
                  AND r."closeApprovalId" = NEW."bookingApprovalId")
       AND EXISTS (SELECT 1 FROM "ledger_journals" j WHERE j."sourceType" = 'INVESTMENT_BOOKING' AND j."sourceId" = NEW."id"
                  AND j."approvalRequestId" = NEW."bookingApprovalId")
       AND EXISTS (SELECT 1 FROM "investment_maturities" m WHERE m."investmentId" = NEW."id" AND m."dueDate" = NEW."maturityDate")) THEN
    RAISE EXCEPTION 'Investment % is BOOKED only with its consumed reservation, booking journal and maturity', NEW."id" USING ERRCODE = '23514';
  END IF;
  -- Stranded-reservation resolution (CC-13): FUNDED → FUNDING_RELEASED only with its reservation RELEASED by the same
  -- approved INVESTMENT_FUNDING_RELEASE request. Deliberately allowed while the account is not transactable (that is
  -- exactly when a funded instruction can become stranded).
  IF NEW."status" = 'FUNDING_RELEASED' AND NOT EXISTS (
       SELECT 1 FROM "ledger_reservations" r WHERE r."sourceType" = 'INVESTMENT' AND r."sourceId" = NEW."id" AND r."status" = 'RELEASED'
          AND r."closeApprovalId" = NEW."releaseApprovalId") THEN
    RAISE EXCEPTION 'Investment % is FUNDING_RELEASED only with its reservation released by the same approval', NEW."id" USING ERRCODE = '23514';
  END IF;
  IF NEW."status" = 'MATURED' AND NOT EXISTS (
       SELECT 1 FROM "investment_maturities" m WHERE m."investmentId" = NEW."id" AND m."status" = 'SETTLED' AND m."settlementApprovalId" = NEW."maturityApprovalId") THEN
    RAISE EXCEPTION 'Investment % is MATURED only after its maturity settlement', NEW."id" USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "investments_integrity" BEFORE INSERT OR UPDATE OR DELETE ON "investments"
  FOR EACH ROW EXECUTE FUNCTION "investments_integrity"();
CREATE TRIGGER "investments_no_truncate" BEFORE TRUNCATE ON "investments"
  FOR EACH STATEMENT EXECUTE FUNCTION "admin_reject_mutation"();

CREATE FUNCTION "investment_maturities_integrity"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  i RECORD;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'investment maturities cannot be deleted' USING ERRCODE = '55000';
  END IF;
  SELECT * INTO i FROM "investments" WHERE "id" = NEW."investmentId";
  IF TG_OP = 'INSERT' THEN
    IF NEW."status" <> 'SCHEDULED' OR NEW."version" <> 1 OR i."id" IS NULL OR i."status" <> 'FUNDED'
       OR NEW."investmentAccountId" <> i."investmentAccountId" OR NEW."currency" <> i."currency" OR NEW."principalMinor" <> i."requestedAmountMinor"
       OR NOT EXISTS (SELECT 1 FROM "ledger_journals" j WHERE j."sourceType" = 'INVESTMENT_BOOKING' AND j."sourceId" = NEW."investmentId"
                         AND j."approvalRequestId" = NEW."scheduleApprovalId") THEN
      RAISE EXCEPTION 'A maturity is scheduled SCHEDULED v1 by the booking of its FUNDED investment, for its principal' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW."id" <> OLD."id" OR NEW."investmentId" <> OLD."investmentId" OR NEW."investmentAccountId" <> OLD."investmentAccountId"
     OR NEW."currency" <> OLD."currency" OR NEW."dueDate" <> OLD."dueDate" OR NEW."principalMinor" <> OLD."principalMinor"
     OR NEW."expectedReturnMinor" IS DISTINCT FROM OLD."expectedReturnMinor" OR NEW."calculationPolicyCode" IS DISTINCT FROM OLD."calculationPolicyCode"
     OR NEW."scheduleApprovalId" <> OLD."scheduleApprovalId" OR NEW."createdAt" <> OLD."createdAt" THEN
    RAISE EXCEPTION 'Maturity % schedule is immutable', OLD."id" USING ERRCODE = '55000';
  END IF;
  IF NOT (OLD."status" = 'SCHEDULED' AND NEW."status" = 'SETTLED') OR NEW."version" <> OLD."version" + 1 THEN
    RAISE EXCEPTION 'Maturity % only moves SCHEDULED -> SETTLED, version +1', OLD."id" USING ERRCODE = '23514';
  END IF;
  IF NEW."expectedReturnMinor" IS NULL OR NOT EXISTS (
       SELECT 1 FROM "ledger_journals" j WHERE j."id" = NEW."settlementJournalId" AND j."sourceType" = 'MATURITY_SETTLEMENT'
          AND j."sourceId" = NEW."id" AND j."approvalRequestId" = NEW."settlementApprovalId") THEN
    RAISE EXCEPTION 'Maturity % settles only with its computed return and its settlement journal', OLD."id" USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "investment_maturities_integrity" BEFORE INSERT OR UPDATE OR DELETE ON "investment_maturities"
  FOR EACH ROW EXECUTE FUNCTION "investment_maturities_integrity"();
CREATE TRIGGER "investment_maturities_no_truncate" BEFORE TRUNCATE ON "investment_maturities"
  FOR EACH STATEMENT EXECUTE FUNCTION "admin_reject_mutation"();

CREATE FUNCTION "financial_transactions_integrity"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'financial transactions cannot be deleted' USING ERRCODE = '55000';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW."status" <> 'DRAFT' OR NEW."version" <> 1 THEN
      RAISE EXCEPTION 'A transaction is created DRAFT at version 1' USING ERRCODE = '23514';
    END IF;
    IF NOT "a4a5_account_transactable"(NEW."investmentAccountId", NEW."currency") THEN
      RAISE EXCEPTION 'Investment account % cannot transact', NEW."investmentAccountId" USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW."id" <> OLD."id" OR NEW."transactionReference" <> OLD."transactionReference" OR NEW."investmentAccountId" <> OLD."investmentAccountId"
     OR NEW."type" <> OLD."type" OR NEW."amountMinor" <> OLD."amountMinor" OR NEW."currency" <> OLD."currency"
     OR NEW."note" IS DISTINCT FROM OLD."note" OR NEW."createdByStaffId" <> OLD."createdByStaffId" OR NEW."createdAt" <> OLD."createdAt"
     OR (OLD."status" <> 'DRAFT' AND (NEW."approvalRequestId" IS DISTINCT FROM OLD."approvalRequestId"
         OR NEW."payoutBankRecordId" IS DISTINCT FROM OLD."payoutBankRecordId" OR NEW."payoutBankRecordVersion" IS DISTINCT FROM OLD."payoutBankRecordVersion"))
     OR (OLD."status" IN ('POSTED', 'FAILED') AND (NEW."settlementApprovalId" IS DISTINCT FROM OLD."settlementApprovalId"
         OR NEW."occurredAt" IS DISTINCT FROM OLD."occurredAt" OR NEW."journalId" IS DISTINCT FROM OLD."journalId")) THEN
    RAISE EXCEPTION 'Transaction % identity, amount and recorded steps are immutable', OLD."id" USING ERRCODE = '55000';
  END IF;
  IF NEW."version" <> OLD."version" + 1 THEN
    RAISE EXCEPTION 'Transaction % changes move its version by exactly one', OLD."id" USING ERRCODE = '55000';
  END IF;
  IF NOT ((OLD."status" = 'DRAFT' AND NEW."status" = 'AWAITING_SETTLEMENT')
       OR (OLD."status" = 'AWAITING_SETTLEMENT' AND NEW."status" IN ('POSTED', 'FAILED'))
       OR (OLD."status" = 'POSTED' AND NEW."status" = 'REVERSED')) THEN
    RAISE EXCEPTION 'Transaction transition % -> % is not allowed', OLD."status", NEW."status" USING ERRCODE = '23514';
  END IF;
  IF NEW."status" = 'AWAITING_SETTLEMENT' THEN
    IF NOT "a4a5_account_transactable"(NEW."investmentAccountId", NEW."currency") THEN
      RAISE EXCEPTION 'Investment account % is not transactable', NEW."investmentAccountId" USING ERRCODE = '23514';
    END IF;
    IF NEW."type" = 'WITHDRAWAL' AND NOT (
         EXISTS (SELECT 1 FROM "bank_account_records" b WHERE b."id" = NEW."payoutBankRecordId" AND b."investmentAccountId" = NEW."investmentAccountId"
                    AND b."status" = 'VERIFIED' AND b."version" = NEW."payoutBankRecordVersion")
         AND EXISTS (SELECT 1 FROM "ledger_reservations" r WHERE r."sourceType" = 'WITHDRAWAL' AND r."sourceId" = NEW."id" AND r."status" = 'ACTIVE'
                    AND r."amountMinor" = NEW."amountMinor" AND r."approvalRequestId" = NEW."approvalRequestId")) THEN
      RAISE EXCEPTION 'An approved withdrawal binds the VERIFIED bank record of its own account and reserves its amount' USING ERRCODE = '23514';
    END IF;
  END IF;
  IF NEW."status" = 'POSTED' AND OLD."status" = 'AWAITING_SETTLEMENT' AND NOT "a4a5_account_transactable"(NEW."investmentAccountId", NEW."currency") THEN
    RAISE EXCEPTION 'ACCOUNT_NOT_ACTIVE: transaction % cannot post to an account that is not transactable', NEW."id" USING ERRCODE = '23514';
  END IF;
  IF NEW."status" = 'POSTED' AND NOT (
       EXISTS (SELECT 1 FROM "financial_settlements" s WHERE s."transactionId" = NEW."id" AND s."outcome" = 'SETTLED' AND s."approvalRequestId" = NEW."settlementApprovalId")
       AND EXISTS (SELECT 1 FROM "ledger_journals" j WHERE j."id" = NEW."journalId" AND j."sourceType" = 'FINANCIAL_TRANSACTION' AND j."sourceId" = NEW."id")) THEN
    RAISE EXCEPTION 'Transaction % is POSTED only with verified settlement evidence and its journal', NEW."id" USING ERRCODE = '23514';
  END IF;
  IF NEW."status" = 'FAILED' AND NOT EXISTS (
       SELECT 1 FROM "financial_settlements" s WHERE s."transactionId" = NEW."id" AND s."outcome" = 'FAILED' AND s."approvalRequestId" = NEW."settlementApprovalId") THEN
    RAISE EXCEPTION 'Transaction % is FAILED only with a recorded failed settlement', NEW."id" USING ERRCODE = '23514';
  END IF;
  IF NEW."status" IN ('POSTED', 'FAILED') AND NEW."type" = 'WITHDRAWAL' AND EXISTS (
       SELECT 1 FROM "ledger_reservations" r WHERE r."sourceType" = 'WITHDRAWAL' AND r."sourceId" = NEW."id" AND r."status" = 'ACTIVE') THEN
    RAISE EXCEPTION 'Withdrawal % settles only after its reservation is closed', NEW."id" USING ERRCODE = '23514';
  END IF;
  IF NEW."status" = 'REVERSED' AND NOT EXISTS (
       SELECT 1 FROM "ledger_journals" j WHERE j."id" = NEW."reversalJournalId" AND j."sourceType" = 'REVERSAL' AND j."sourceId" = NEW."id"
          AND j."reversalOfJournalId" = NEW."journalId" AND j."approvalRequestId" = NEW."reversalApprovalId") THEN
    RAISE EXCEPTION 'Transaction % is REVERSED only by its reversal journal', NEW."id" USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "financial_transactions_integrity" BEFORE INSERT OR UPDATE OR DELETE ON "financial_transactions"
  FOR EACH ROW EXECUTE FUNCTION "financial_transactions_integrity"();
CREATE TRIGGER "financial_transactions_no_truncate" BEFORE TRUNCATE ON "financial_transactions"
  FOR EACH STATEMENT EXECUTE FUNCTION "admin_reject_mutation"();

-- Settlement evidence is bound to the exact transaction amount and currency, to the SPECIFIC VERIFIED A3 bank record
-- (id + version) of the account — for withdrawals the payout record bound at approval, unchanged — and, when given, to an
-- exactly matching statement line (same keyed reference digest under the same key id).
CREATE FUNCTION "financial_settlements_integrity"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  t RECORD;
  l RECORD;
BEGIN
  IF TG_OP <> 'INSERT' THEN
    RAISE EXCEPTION 'financial settlements are append-only' USING ERRCODE = '55000';
  END IF;
  SELECT * INTO t FROM "financial_transactions" WHERE "id" = NEW."transactionId";
  IF NOT FOUND OR t."status" <> 'AWAITING_SETTLEMENT' THEN
    RAISE EXCEPTION 'Settlement evidence is recorded only for a transaction AWAITING_SETTLEMENT' USING ERRCODE = '23514';
  END IF;
  IF NEW."referenceDigest" IS NOT NULL THEN
    IF NEW."amountMinor" <> t."amountMinor" THEN
      RAISE EXCEPTION 'SETTLEMENT_AMOUNT_MISMATCH: settled amount differs from transaction %', t."id" USING ERRCODE = '23514';
    END IF;
    IF NEW."currency" <> t."currency" THEN
      RAISE EXCEPTION 'SETTLEMENT_CURRENCY_MISMATCH: settlement currency differs from transaction %', t."id" USING ERRCODE = '23514';
    END IF;
    -- A reference already SETTLED (same key id) can never be claimed again, not even as retained failed evidence.
    IF EXISTS (SELECT 1 FROM "financial_settlements" o WHERE o."outcome" = 'SETTLED' AND o."referenceKeyId" = NEW."referenceKeyId"
                  AND o."referenceDigest" = NEW."referenceDigest") THEN
      RAISE EXCEPTION 'DUPLICATE_SETTLEMENT_REFERENCE: this bank reference is already settled' USING ERRCODE = '23514';
    END IF;
    IF NEW."statementLineId" IS NOT NULL THEN
      SELECT * INTO l FROM "bank_statement_lines" WHERE "id" = NEW."statementLineId";
      IF NOT FOUND OR l."amountMinor" <> t."amountMinor" OR l."currency" <> t."currency" OR l."referenceDigest" <> NEW."referenceDigest"
         OR l."referenceKeyId" <> NEW."referenceKeyId"
         OR l."duplicateOfLineId" IS NOT NULL OR l."direction" <> (CASE t."type" WHEN 'DEPOSIT' THEN 'CREDIT' ELSE 'DEBIT' END) THEN
        RAISE EXCEPTION 'RECONCILIATION_MISMATCH: statement line does not match transaction % exactly', t."id" USING ERRCODE = '23514';
      END IF;
    END IF;
  END IF;
  IF NEW."outcome" = 'SETTLED' THEN
    -- CC-15: posting needs the A3 account still transactable at settlement (ACTIVE, not JOINT, owner not deactivated,
    -- account currency). Otherwise the movement is recorded FAILED / ACCOUNT_NOT_TRANSACTABLE with its evidence.
    IF NOT "a4a5_account_transactable"(t."investmentAccountId", t."currency") THEN
      RAISE EXCEPTION 'ACCOUNT_NOT_ACTIVE: transaction % cannot settle into an account that is not transactable', t."id" USING ERRCODE = '23514';
    END IF;
    -- D-11: the SPECIFIC VERIFIED A3 bank record of this account, at the bound version, locked FOR SHARE so a concurrent
    -- bank-detail change (A3: account FOR UPDATE → record FOR UPDATE) waits for this transaction or makes it fail.
    -- Any verified record existing is not enough; third-party funding is not representable (POL-06).
    PERFORM 1 FROM "bank_account_records" b
      WHERE b."id" = NEW."bankRecordId" AND b."investmentAccountId" = t."investmentAccountId" AND b."status" = 'VERIFIED'
        AND b."version" = NEW."bankRecordVersion" FOR SHARE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'SETTLEMENT_SOURCE_MISMATCH: settlement of % is not bound to the current VERIFIED bank record (id + version) of its account', t."id"
        USING ERRCODE = '23514';
    END IF;
    IF t."type" = 'WITHDRAWAL' AND (NEW."bankRecordId" IS DISTINCT FROM t."payoutBankRecordId" OR NEW."bankRecordVersion" IS DISTINCT FROM t."payoutBankRecordVersion") THEN
      RAISE EXCEPTION 'PAYOUT_BANK_RECORD_CHANGED: the verified bank record of withdrawal % changed after approval', t."id" USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "financial_settlements_integrity" BEFORE INSERT OR UPDATE OR DELETE ON "financial_settlements"
  FOR EACH ROW EXECUTE FUNCTION "financial_settlements_integrity"();
CREATE TRIGGER "financial_settlements_no_truncate" BEFORE TRUNCATE ON "financial_settlements"
  FOR EACH STATEMENT EXECUTE FUNCTION "admin_reject_mutation"();

-- Journals: append-only; the posting transaction id is stamped by the database (entries can only be added in the
-- same database transaction that inserted their journal).
CREATE FUNCTION "ledger_journals_integrity"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  o RECORD;
BEGIN
  IF TG_OP <> 'INSERT' THEN
    RAISE EXCEPTION 'ledger journals are append-only (post a reversal instead)' USING ERRCODE = '55000';
  END IF;
  NEW."postingTxid" := pg_current_xact_id()::text::bigint;
  IF NEW."sourceType" = 'REVERSAL' THEN
    SELECT * INTO o FROM "ledger_journals" WHERE "id" = NEW."reversalOfJournalId";
    IF NOT FOUND OR o."sourceType" <> 'FINANCIAL_TRANSACTION' OR o."sourceId" <> NEW."sourceId" OR o."currency" <> NEW."currency" THEN
      RAISE EXCEPTION 'A reversal mirrors one posted deposit/withdrawal journal of its own transaction, same currency' USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "ledger_journals_integrity" BEFORE INSERT OR UPDATE OR DELETE ON "ledger_journals"
  FOR EACH ROW EXECUTE FUNCTION "ledger_journals_integrity"();
CREATE TRIGGER "ledger_journals_no_truncate" BEFORE TRUNCATE ON "ledger_journals"
  FOR EACH STATEMENT EXECUTE FUNCTION "admin_reject_mutation"();

CREATE FUNCTION "ledger_entries_integrity"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  j RECORD;
  per BOOLEAN;
BEGIN
  IF TG_OP <> 'INSERT' THEN
    RAISE EXCEPTION 'ledger entries are append-only' USING ERRCODE = '55000';
  END IF;
  SELECT * INTO j FROM "ledger_journals" WHERE "id" = NEW."journalId";
  IF NOT FOUND OR j."postingTxid" <> pg_current_xact_id()::text::bigint THEN
    RAISE EXCEPTION 'Ledger entries are added only in the transaction that posts their journal' USING ERRCODE = '55000';
  END IF;
  IF NEW."currency" <> j."currency" THEN
    RAISE EXCEPTION 'A ledger entry has its journal currency (no mixed currencies)' USING ERRCODE = '23514';
  END IF;
  SELECT a."perInvestmentAccount" INTO per FROM "ledger_accounts" a WHERE a."code" = NEW."ledgerAccountCode";
  IF per IS DISTINCT FROM (NEW."investmentAccountId" IS NOT NULL) THEN
    RAISE EXCEPTION 'Ledger account % % an investment account', NEW."ledgerAccountCode", CASE WHEN per THEN 'requires' ELSE 'forbids' END USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "ledger_entries_integrity" BEFORE INSERT OR UPDATE OR DELETE ON "ledger_entries"
  FOR EACH ROW EXECUTE FUNCTION "ledger_entries_integrity"();
CREATE TRIGGER "ledger_entries_no_truncate" BEFORE TRUNCATE ON "ledger_entries"
  FOR EACH STATEMENT EXECUTE FUNCTION "admin_reject_mutation"();

-- At COMMIT: every journal touched has ≥ 2 entries, debits = credits, exactly the lines its posting template allows,
-- and the amounts / account of its source event. Unsupported mappings fail closed.
-- CC-14 rev.: canonical digest of a journal's entries (lineNo|account|direction|amount|investmentAccountId|investmentId,
-- newline-joined in line order, SHA-256 hex). The journal row stores it as "entriesDigest" and its verifier evidence seals
-- it, so the exact lines are bound to the approval that posts them; the commit check recomputes it from the entries.
CREATE FUNCTION "a4a5_entries_digest"(p_journal UUID) RETURNS TEXT LANGUAGE sql STABLE AS $$
  SELECT encode(sha256(convert_to(coalesce(string_agg(concat_ws('|', e."lineNo", e."ledgerAccountCode", e."direction", e."amountMinor",
                       coalesce(e."investmentAccountId"::text, ''), coalesce(e."investmentId"::text, '')), E'\n' ORDER BY e."lineNo"), ''), 'UTF8')), 'hex')
    FROM "ledger_entries" e WHERE e."journalId" = p_journal
$$;
-- The same canonical form for the journal lines of an approved LEDGER_ADJUSTMENT payload (line numbers = array order).
CREATE FUNCTION "a4a5_adjustment_lines_digest"(p_lines JSONB) RETURNS TEXT LANGUAGE sql IMMUTABLE AS $$
  SELECT encode(sha256(convert_to(coalesce(string_agg(concat_ws('|', l.n, l.v ->> 'ledgerAccountCode', l.v ->> 'direction', l.v ->> 'amountMinor', '', ''),
                       E'\n' ORDER BY l.n), ''), 'UTF8')), 'hex')
    FROM jsonb_array_elements(CASE WHEN jsonb_typeof(p_lines) = 'array' THEN p_lines ELSE '[]'::jsonb END) WITH ORDINALITY AS l(v, n)
$$;

CREATE FUNCTION "ledger_journal_check"(p_journal UUID) RETURNS VOID LANGUAGE plpgsql AS $$
DECLARE
  j RECORD;
  n INT; d NUMERIC; c NUMERIC; accts INT;
  shape TEXT;
  acct UUID;
  src_amount BIGINT; src_account UUID; ret BIGINT;
BEGIN
  SELECT * INTO j FROM "ledger_journals" WHERE "id" = p_journal;
  IF NOT FOUND THEN RETURN; END IF;
  SELECT count(*), coalesce(sum("amountMinor") FILTER (WHERE "direction" = 'DEBIT'), 0), coalesce(sum("amountMinor") FILTER (WHERE "direction" = 'CREDIT'), 0),
         count(DISTINCT "investmentAccountId"), max("investmentAccountId"::text)::uuid
    INTO n, d, c, accts, acct FROM "ledger_entries" WHERE "journalId" = p_journal;
  IF n < 2 OR d <> c THEN
    RAISE EXCEPTION 'LEDGER_UNBALANCED: journal % has % entries, debits % and credits %', j."journalReference", n, d, c USING ERRCODE = '23514';
  END IF;
  IF accts > 1 THEN
    RAISE EXCEPTION 'Journal % touches more than one investment account', j."journalReference" USING ERRCODE = '23514';
  END IF;
  IF (SELECT max("lineNo") FROM "ledger_entries" WHERE "journalId" = p_journal) <> n OR "a4a5_entries_digest"(p_journal) <> j."entriesDigest" THEN
    RAISE EXCEPTION 'LEDGER_ENTRIES_MISMATCH: journal % entries differ from its sealed entries digest', j."journalReference" USING ERRCODE = '23514';
  END IF;
  SELECT string_agg("ledgerAccountCode" || ':' || "direction", ',' ORDER BY "ledgerAccountCode", "direction") INTO shape
    FROM "ledger_entries" WHERE "journalId" = p_journal;
  IF j."postingTemplate" = 'REVERSAL' THEN
    IF EXISTS (
         (SELECT "ledgerAccountCode", CASE "direction" WHEN 'DEBIT' THEN 'CREDIT' ELSE 'DEBIT' END, "amountMinor", "investmentAccountId", "investmentId"
            FROM "ledger_entries" WHERE "journalId" = j."reversalOfJournalId"
          EXCEPT ALL
          SELECT "ledgerAccountCode", "direction", "amountMinor", "investmentAccountId", "investmentId" FROM "ledger_entries" WHERE "journalId" = p_journal)
         UNION ALL
         (SELECT "ledgerAccountCode", "direction", "amountMinor", "investmentAccountId", "investmentId" FROM "ledger_entries" WHERE "journalId" = p_journal
          EXCEPT ALL
          SELECT "ledgerAccountCode", CASE "direction" WHEN 'DEBIT' THEN 'CREDIT' ELSE 'DEBIT' END, "amountMinor", "investmentAccountId", "investmentId"
            FROM "ledger_entries" WHERE "journalId" = j."reversalOfJournalId")) THEN
      RAISE EXCEPTION 'LEDGER_ACCOUNT_NOT_ALLOWED: reversal % does not mirror its original exactly', j."journalReference" USING ERRCODE = '23514';
    END IF;
    RETURN;
  END IF;
  IF NOT (
       (j."postingTemplate" = 'DEPOSIT_SETTLED' AND shape = '1010:DEBIT,2010:CREDIT')
    OR (j."postingTemplate" = 'WITHDRAWAL_SETTLED' AND shape = '1010:CREDIT,2010:DEBIT')
    OR (j."postingTemplate" = 'INVESTMENT_BOOKED' AND shape = '2010:DEBIT,2020:CREDIT')
    OR (j."postingTemplate" = 'MATURITY_SETTLED' AND shape IN ('2010:CREDIT,2020:DEBIT', '2010:CREDIT,2020:DEBIT,5010:DEBIT'))
    OR (j."postingTemplate" = 'ADJUSTMENT' AND NOT EXISTS (
          SELECT 1 FROM "ledger_entries" WHERE "journalId" = p_journal AND "ledgerAccountCode" NOT IN ('1010', '2990')))) THEN
    RAISE EXCEPTION 'LEDGER_ACCOUNT_NOT_ALLOWED: journal % lines (%) do not fit template %', j."journalReference", shape, j."postingTemplate" USING ERRCODE = '23514';
  END IF;
  IF j."sourceType" = 'FINANCIAL_TRANSACTION' THEN
    SELECT t."amountMinor", t."investmentAccountId" INTO src_amount, src_account FROM "financial_transactions" t
     WHERE t."id" = j."sourceId" AND t."currency" = j."currency"
       AND j."postingTemplate" = CASE t."type" WHEN 'DEPOSIT' THEN 'DEPOSIT_SETTLED' ELSE 'WITHDRAWAL_SETTLED' END;
    IF src_amount IS NULL OR d <> src_amount OR acct IS DISTINCT FROM src_account THEN
      RAISE EXCEPTION 'Journal % does not match its transaction', j."journalReference" USING ERRCODE = '23514';
    END IF;
  ELSIF j."sourceType" = 'INVESTMENT_BOOKING' THEN
    SELECT i."requestedAmountMinor", i."investmentAccountId" INTO src_amount, src_account FROM "investments" i
     WHERE i."id" = j."sourceId" AND i."currency" = j."currency";
    IF src_amount IS NULL OR d <> src_amount OR acct IS DISTINCT FROM src_account
       OR EXISTS (SELECT 1 FROM "ledger_entries" e WHERE e."journalId" = p_journal AND e."investmentId" IS DISTINCT FROM j."sourceId") THEN
      RAISE EXCEPTION 'Journal % does not match its investment', j."journalReference" USING ERRCODE = '23514';
    END IF;
  ELSIF j."sourceType" = 'MATURITY_SETTLEMENT' THEN
    SELECT m."principalMinor", m."investmentAccountId", m."actualReturnMinor" INTO src_amount, src_account, ret FROM "investment_maturities" m
     WHERE m."id" = j."sourceId" AND m."currency" = j."currency" AND m."settlementJournalId" = j."id";
    IF src_amount IS NULL OR ret IS NULL OR d <> src_amount + ret OR acct IS DISTINCT FROM src_account
       OR NOT EXISTS (SELECT 1 FROM "ledger_entries" e WHERE e."journalId" = p_journal AND e."ledgerAccountCode" = '2020' AND e."amountMinor" = src_amount)
       OR coalesce((SELECT sum(e."amountMinor") FROM "ledger_entries" e WHERE e."journalId" = p_journal AND e."ledgerAccountCode" = '5010'), 0) <> ret THEN
      RAISE EXCEPTION 'Journal % does not match its maturity', j."journalReference" USING ERRCODE = '23514';
    END IF;
  ELSIF j."sourceType" = 'ADJUSTMENT' THEN
    -- The exact approved lines: same accounts, directions, amounts and order as the approved request's payload.
    IF j."sourceId" <> j."approvalRequestId" OR NOT EXISTS (
         SELECT 1 FROM "admin_approval_requests" q
          WHERE q."id" = j."approvalRequestId" AND q."action" = 'LEDGER_ADJUSTMENT' AND q."targetId" = j."currency"::text
            AND "a4a5_adjustment_lines_digest"(q."payload" -> 'journalLines') = j."entriesDigest") THEN
      RAISE EXCEPTION 'LEDGER_ENTRIES_MISMATCH: adjustment % must post exactly the lines of its approved request', j."journalReference" USING ERRCODE = '23514';
    END IF;
  END IF;
END;
$$;
CREATE FUNCTION "ledger_journals_balanced"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM "ledger_journal_check"(NEW."id");
  RETURN NULL;
END;
$$;
CREATE FUNCTION "ledger_entries_balanced"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM "ledger_journal_check"(NEW."journalId");
  RETURN NULL;
END;
$$;
CREATE CONSTRAINT TRIGGER "ledger_journals_balanced" AFTER INSERT ON "ledger_journals"
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION "ledger_journals_balanced"();
CREATE CONSTRAINT TRIGGER "ledger_entries_balanced" AFTER INSERT ON "ledger_entries"
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION "ledger_entries_balanced"();

-- Positions: derived ONLY by these two triggers (SECURITY INVOKER — the A2 privilege VERIFY refuses definer-rights
-- functions in public, CC-09). ledger_positions_guard refuses every write that is not issued by them (trigger depth),
-- so a direct runtime INSERT/UPDATE fails even with the column grant; a4a5_ledger_reconcile() re-derives every
-- position from entries + reservations. Row locks on the position serialize concurrent postings and reservations of
-- one account; the CHECKs refuse negative cash / principal and over-reservation.
CREATE FUNCTION "ledger_apply_entry"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  sign BIGINT := CASE NEW."direction" WHEN 'CREDIT' THEN 1 ELSE -1 END;
BEGIN
  IF NEW."ledgerAccountCode" IN ('2010', '2020') THEN
    -- Zero row first (CHECKs are evaluated on a proposed INSERT row before ON CONFLICT), then a locking UPDATE.
    INSERT INTO "ledger_positions" ("investmentAccountId", "currency") VALUES (NEW."investmentAccountId", NEW."currency")
    ON CONFLICT ("investmentAccountId", "currency") DO NOTHING;
    UPDATE "ledger_positions" SET
      "cashMinor" = "cashMinor" + CASE WHEN NEW."ledgerAccountCode" = '2010' THEN sign * NEW."amountMinor" ELSE 0 END,
      "principalMinor" = "principalMinor" + CASE WHEN NEW."ledgerAccountCode" = '2020' THEN sign * NEW."amountMinor" ELSE 0 END,
      "updatedAt" = clock_timestamp()
     WHERE "investmentAccountId" = NEW."investmentAccountId" AND "currency" = NEW."currency";
  END IF;
  RETURN NULL;
END;
$$;
CREATE TRIGGER "ledger_entries_apply" AFTER INSERT ON "ledger_entries"
  FOR EACH ROW EXECUTE FUNCTION "ledger_apply_entry"();

CREATE FUNCTION "ledger_reservations_integrity"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'reservations cannot be deleted' USING ERRCODE = '55000';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW."status" <> 'ACTIVE' THEN
      RAISE EXCEPTION 'A reservation is created ACTIVE' USING ERRCODE = '23514';
    END IF;
    IF NOT (
         (NEW."sourceType" = 'INVESTMENT' AND EXISTS (
            SELECT 1 FROM "investments" i WHERE i."id" = NEW."sourceId" AND i."status" = 'FUNDING_PENDING' AND i."requestedAmountMinor" = NEW."amountMinor"
               AND i."investmentAccountId" = NEW."investmentAccountId" AND i."currency" = NEW."currency"))
      OR (NEW."sourceType" = 'WITHDRAWAL' AND EXISTS (
            SELECT 1 FROM "financial_transactions" t WHERE t."id" = NEW."sourceId" AND t."type" = 'WITHDRAWAL' AND t."status" = 'DRAFT'
               AND t."amountMinor" = NEW."amountMinor" AND t."investmentAccountId" = NEW."investmentAccountId" AND t."currency" = NEW."currency"))) THEN
      RAISE EXCEPTION 'A reservation covers exactly one investment awaiting funding or one draft withdrawal' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW."id" <> OLD."id" OR NEW."investmentAccountId" <> OLD."investmentAccountId" OR NEW."currency" <> OLD."currency"
     OR NEW."amountMinor" <> OLD."amountMinor" OR NEW."sourceType" <> OLD."sourceType" OR NEW."sourceId" <> OLD."sourceId"
     OR NEW."approvalRequestId" <> OLD."approvalRequestId" OR NEW."createdAt" <> OLD."createdAt"
     OR NOT (OLD."status" = 'ACTIVE' AND NEW."status" IN ('CONSUMED', 'RELEASED')) THEN
    RAISE EXCEPTION 'Reservation % only closes once (ACTIVE -> CONSUMED | RELEASED)', OLD."id" USING ERRCODE = '23514';
  END IF;
  -- CC-10/CC-13: a reservation closes only under the approval that consumes or releases it — INVESTMENT: CONSUMED by
  -- INVESTMENT_BOOK, RELEASED by INVESTMENT_FUNDING_RELEASE; WITHDRAWAL: CONSUMED or RELEASED by TRANSACTION_SETTLE.
  IF NOT EXISTS (
       SELECT 1 FROM "admin_approval_requests" q
        WHERE q."id" = NEW."closeApprovalId" AND q."targetId" = NEW."sourceId"::text AND q."status" = 'APPROVED'
          AND q."action" = CASE
            WHEN NEW."sourceType" = 'INVESTMENT' AND NEW."status" = 'CONSUMED' THEN 'INVESTMENT_BOOK'
            WHEN NEW."sourceType" = 'INVESTMENT' AND NEW."status" = 'RELEASED' THEN 'INVESTMENT_FUNDING_RELEASE'
            ELSE 'TRANSACTION_SETTLE' END) THEN
    RAISE EXCEPTION 'Reservation % closes only under its approved booking, funding release or settlement', OLD."id" USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "ledger_reservations_integrity" BEFORE INSERT OR UPDATE OR DELETE ON "ledger_reservations"
  FOR EACH ROW EXECUTE FUNCTION "ledger_reservations_integrity"();
CREATE TRIGGER "ledger_reservations_no_truncate" BEFORE TRUNCATE ON "ledger_reservations"
  FOR EACH STATEMENT EXECUTE FUNCTION "admin_reject_mutation"();

CREATE FUNCTION "ledger_apply_reservation"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  delta BIGINT;
BEGIN
  IF TG_OP = 'INSERT' THEN
    delta := NEW."amountMinor";
  ELSIF OLD."status" = 'ACTIVE' AND NEW."status" <> 'ACTIVE' THEN
    delta := -NEW."amountMinor";
  ELSE
    RETURN NULL;
  END IF;
  UPDATE "ledger_positions" SET "reservedMinor" = "reservedMinor" + delta, "updatedAt" = clock_timestamp()
   WHERE "investmentAccountId" = NEW."investmentAccountId" AND "currency" = NEW."currency";
  IF NOT FOUND THEN
    RAISE EXCEPTION 'INSUFFICIENT_AVAILABLE_BALANCE: no posted cash to reserve for account %', NEW."investmentAccountId" USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END;
$$;
CREATE TRIGGER "ledger_reservations_apply" AFTER INSERT OR UPDATE ON "ledger_reservations"
  FOR EACH ROW EXECUTE FUNCTION "ledger_apply_reservation"();

CREATE FUNCTION "ledger_positions_guard"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'ledger positions cannot be deleted' USING ERRCODE = '55000';
  END IF;
  IF pg_trigger_depth() < 2 THEN
    RAISE EXCEPTION 'ledger positions change only through posted entries and reservations' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "ledger_positions_guard" BEFORE INSERT OR UPDATE OR DELETE ON "ledger_positions"
  FOR EACH ROW EXECUTE FUNCTION "ledger_positions_guard"();
CREATE TRIGGER "ledger_positions_no_truncate" BEFORE TRUNCATE ON "ledger_positions"
  FOR EACH STATEMENT EXECUTE FUNCTION "admin_reject_mutation"();

CREATE FUNCTION "bank_statement_lines_integrity"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  s RECORD;
BEGIN
  IF TG_OP <> 'INSERT' THEN
    RAISE EXCEPTION 'bank statement lines are immutable' USING ERRCODE = '55000';
  END IF;
  SELECT * INTO s FROM "bank_statements" WHERE "id" = NEW."statementId";
  IF NOT FOUND OR NEW."currency" <> s."currency" OR NEW."lineNo" > s."lineCount" OR NEW."valueDate" NOT BETWEEN s."periodFrom" AND s."periodTo" THEN
    RAISE EXCEPTION 'A statement line belongs to its statement (currency, line count, period)' USING ERRCODE = '23514';
  END IF;
  -- Lines are written only by the transaction that imported (and evidence-sealed) their statement.
  IF s."importTxid" <> pg_current_xact_id()::text::bigint THEN
    RAISE EXCEPTION 'Statement lines are added only in the transaction that imports their statement' USING ERRCODE = '55000';
  END IF;
  IF NEW."duplicateOfLineId" IS NOT NULL AND NOT EXISTS (
       SELECT 1 FROM "bank_statement_lines" o WHERE o."id" = NEW."duplicateOfLineId" AND o."lineFingerprint" = NEW."lineFingerprint" AND o."duplicateOfLineId" IS NULL) THEN
    RAISE EXCEPTION 'A duplicate line points at the first line with the same fingerprint' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "bank_statement_lines_integrity" BEFORE INSERT OR UPDATE OR DELETE ON "bank_statement_lines"
  FOR EACH ROW EXECUTE FUNCTION "bank_statement_lines_integrity"();
CREATE TRIGGER "bank_statement_lines_no_truncate" BEFORE TRUNCATE ON "bank_statement_lines"
  FOR EACH STATEMENT EXECUTE FUNCTION "admin_reject_mutation"();
CREATE TRIGGER "bank_statements_immutable" BEFORE UPDATE OR DELETE ON "bank_statements"
  FOR EACH ROW EXECUTE FUNCTION "admin_reject_mutation"();
CREATE FUNCTION "bank_statements_stamp"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW."importTxid" := pg_current_xact_id()::text::bigint;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "bank_statements_stamp" BEFORE INSERT ON "bank_statements"
  FOR EACH ROW EXECUTE FUNCTION "bank_statements_stamp"();
CREATE TRIGGER "bank_statements_no_truncate" BEFORE TRUNCATE ON "bank_statements"
  FOR EACH STATEMENT EXECUTE FUNCTION "admin_reject_mutation"();

-- CC-18: canonical digest of a statement's stored lines (sealed in the statement's evidence as "linesDigest").
CREATE FUNCTION "a4a5_statement_lines_digest"(p_statement UUID) RETURNS TEXT LANGUAGE sql STABLE AS $$
  SELECT encode(sha256(convert_to(coalesce(string_agg(concat_ws('|', l."lineNo", to_char(l."valueDate", 'YYYY-MM-DD'), l."direction", l."amountMinor", l."currency",
                       l."referenceDigest", l."referenceKeyId", l."referenceMasked", l."lineFingerprint", coalesce(l."duplicateOfLineId"::text, ''),
                       l."initialMatchStatus"), E'\n' ORDER BY l."lineNo"), ''), 'UTF8')), 'hex')
    FROM "bank_statement_lines" l WHERE l."statementId" = p_statement
$$;
-- At COMMIT of the import: exactly lineCount lines numbered 1..n, duplicateLineCount duplicates, the sealed canonical
-- content, and every line covered by exactly one reconciliation item in its initial state.
CREATE FUNCTION "a4a5_statement_check"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  s RECORD;
  n INT; dup INT; mx INT; bad INT;
BEGIN
  SELECT * INTO s FROM "bank_statements" WHERE "id" = NEW."id";
  SELECT count(*), count(*) FILTER (WHERE "duplicateOfLineId" IS NOT NULL), coalesce(max("lineNo"), 0) INTO n, dup, mx
    FROM "bank_statement_lines" WHERE "statementId" = s."id";
  IF n <> s."lineCount" OR mx <> n OR dup <> s."duplicateLineCount" THEN
    RAISE EXCEPTION 'STATEMENT_INCOMPLETE: statement % has % lines (% duplicates), declared % (%)', s."statementReference", n, dup, s."lineCount", s."duplicateLineCount"
      USING ERRCODE = '23514';
  END IF;
  IF "a4a5_statement_lines_digest"(s."id") <> s."linesDigest" THEN
    RAISE EXCEPTION 'STATEMENT_CONTENT_MISMATCH: statement % lines differ from its sealed content digest', s."statementReference" USING ERRCODE = '23514';
  END IF;
  SELECT count(*) INTO bad FROM "bank_statement_lines" l LEFT JOIN "reconciliation_items" r ON r."statementLineId" = l."id"
   WHERE l."statementId" = s."id" AND (r."id" IS NULL OR (r."version" = 1 AND NOT (
         (l."initialMatchStatus" = 'DUPLICATE' AND r."status" = 'EXCEPTION' AND r."mismatchReasonCode" = 'DUPLICATE_STATEMENT_LINE')
      OR (l."initialMatchStatus" <> 'DUPLICATE' AND r."status" = l."initialMatchStatus"))));
  IF bad > 0 THEN
    RAISE EXCEPTION 'STATEMENT_NOT_COVERED: % lines of statement % lack their reconciliation item', bad, s."statementReference" USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END;
$$;
CREATE CONSTRAINT TRIGGER "bank_statements_complete" AFTER INSERT ON "bank_statements"
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION "a4a5_statement_check"();

CREATE FUNCTION "reconciliation_items_integrity"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  l RECORD;
  t RECORD;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'reconciliation items cannot be deleted' USING ERRCODE = '55000';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW."status" NOT IN ('UNMATCHED', 'CANDIDATE', 'EXCEPTION') OR NEW."version" <> 1 THEN
      RAISE EXCEPTION 'A reconciliation item starts UNMATCHED, CANDIDATE or EXCEPTION at version 1' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW."id" <> OLD."id" OR NEW."statementLineId" <> OLD."statementLineId" OR NEW."candidateTransactionId" IS DISTINCT FROM OLD."candidateTransactionId"
     OR NEW."mismatchReasonCode" IS DISTINCT FROM OLD."mismatchReasonCode" OR NEW."createdAt" <> OLD."createdAt" THEN
    RAISE EXCEPTION 'Reconciliation item % identity is immutable', OLD."id" USING ERRCODE = '55000';
  END IF;
  IF NEW."version" <> OLD."version" + 1 OR NOT (
       ((OLD."status" IN ('UNMATCHED', 'CANDIDATE') OR (OLD."status" = 'EXCEPTION' AND OLD."mismatchReasonCode" = 'SETTLEMENT_NOT_POSTED')) AND NEW."status" = 'MATCHED')
    OR (OLD."status" IN ('UNMATCHED', 'CANDIDATE', 'EXCEPTION') AND NEW."status" = 'RESOLVED')) THEN
    RAISE EXCEPTION 'Reconciliation transition % -> % is not allowed', OLD."status", NEW."status" USING ERRCODE = '23514';
  END IF;
  IF NEW."status" = 'MATCHED' THEN
    SELECT * INTO l FROM "bank_statement_lines" WHERE "id" = NEW."statementLineId";
    SELECT ft.*, s."referenceDigest" AS "settledDigest", s."referenceKeyId" AS "settledKeyId" INTO t FROM "financial_transactions" ft
      JOIN "financial_settlements" s ON s."transactionId" = ft."id" AND s."outcome" = 'SETTLED' WHERE ft."id" = NEW."matchedTransactionId";
    IF t."id" IS NULL OR t."status" <> 'POSTED' OR t."amountMinor" <> l."amountMinor" OR t."currency" <> l."currency"
       OR t."settledDigest" <> l."referenceDigest" OR t."settledKeyId" <> l."referenceKeyId" OR l."direction" <> (CASE t."type" WHEN 'DEPOSIT' THEN 'CREDIT' ELSE 'DEBIT' END) THEN
      RAISE EXCEPTION 'RECONCILIATION_MISMATCH: a match needs one POSTED transaction with the same amount, currency, direction and reference' USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "reconciliation_items_integrity" BEFORE INSERT OR UPDATE OR DELETE ON "reconciliation_items"
  FOR EACH ROW EXECUTE FUNCTION "reconciliation_items_integrity"();
CREATE TRIGGER "reconciliation_items_no_truncate" BEFORE TRUNCATE ON "reconciliation_items"
  FOR EACH STATEMENT EXECUTE FUNCTION "admin_reject_mutation"();

-- Independent ledger reconciliation (read-only): positions vs entries/reservations, and journal balance. Empty = consistent.
CREATE FUNCTION "a4a5_ledger_reconcile"() RETURNS TABLE ("finding" TEXT, "subject" TEXT, "detail" TEXT) LANGUAGE sql STABLE AS $$
  WITH e AS (
    SELECT "investmentAccountId" AS a, "currency" AS c,
           sum(CASE WHEN "ledgerAccountCode" = '2010' THEN CASE "direction" WHEN 'CREDIT' THEN "amountMinor" ELSE -"amountMinor" END ELSE 0 END) AS cash,
           sum(CASE WHEN "ledgerAccountCode" = '2020' THEN CASE "direction" WHEN 'CREDIT' THEN "amountMinor" ELSE -"amountMinor" END ELSE 0 END) AS principal
      FROM "ledger_entries" WHERE "investmentAccountId" IS NOT NULL GROUP BY 1, 2),
  r AS (SELECT "investmentAccountId" AS a, "currency" AS c, sum("amountMinor") AS reserved FROM "ledger_reservations" WHERE "status" = 'ACTIVE' GROUP BY 1, 2)
  SELECT 'POSITION_MISMATCH', p."investmentAccountId"::text || '/' || p."currency",
         format('cash %s vs %s, principal %s vs %s, reserved %s vs %s', p."cashMinor", coalesce(e.cash, 0), p."principalMinor", coalesce(e.principal, 0), p."reservedMinor", coalesce(r.reserved, 0))
    FROM "ledger_positions" p LEFT JOIN e ON e.a = p."investmentAccountId" AND e.c = p."currency"
    LEFT JOIN r ON r.a = p."investmentAccountId" AND r.c = p."currency"
   WHERE p."cashMinor" <> coalesce(e.cash, 0) OR p."principalMinor" <> coalesce(e.principal, 0) OR p."reservedMinor" <> coalesce(r.reserved, 0)
  UNION ALL
  SELECT 'POSITION_MISSING', e.a::text || '/' || e.c, 'entries without a position row' FROM e
   WHERE NOT EXISTS (SELECT 1 FROM "ledger_positions" p WHERE p."investmentAccountId" = e.a AND p."currency" = e.c)
  UNION ALL
  SELECT 'JOURNAL_UNBALANCED', j."journalReference", format('%s entries', count(x."id"))
    FROM "ledger_journals" j LEFT JOIN "ledger_entries" x ON x."journalId" = j."id"
   GROUP BY j."id", j."journalReference"
  HAVING count(x."id") < 2 OR coalesce(sum(x."amountMinor") FILTER (WHERE x."direction" = 'DEBIT'), 0) <> coalesce(sum(x."amountMinor") FILTER (WHERE x."direction" = 'CREDIT'), 0)
$$;

-- ── 7. Fail-closed evidence placeholders (replaced by docs/admin/sql/ADMIN_A4A5_AUTHZ_GUARDS.sql) ─────────────────
CREATE FUNCTION "admin_a4a5_authz_guard_pending"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'AUTHZ_GUARD_NOT_INSTALLED: % writes are refused until the key-custody A4/A5 guards are installed (ADMIN_A4A5_AUTHZ_GUARDS.sql)', TG_TABLE_NAME
    USING ERRCODE = '42501';
END;
$$;
CREATE TRIGGER "zz_authz_evidence_guard" BEFORE INSERT OR UPDATE ON "products" FOR EACH ROW EXECUTE FUNCTION "admin_a4a5_authz_guard_pending"();
CREATE TRIGGER "zz_authz_evidence_guard" BEFORE INSERT OR UPDATE ON "product_term_versions" FOR EACH ROW EXECUTE FUNCTION "admin_a4a5_authz_guard_pending"();
CREATE TRIGGER "zz_authz_evidence_guard" BEFORE INSERT OR UPDATE ON "investments" FOR EACH ROW EXECUTE FUNCTION "admin_a4a5_authz_guard_pending"();
CREATE TRIGGER "zz_authz_evidence_guard" BEFORE INSERT OR UPDATE ON "investment_maturities" FOR EACH ROW EXECUTE FUNCTION "admin_a4a5_authz_guard_pending"();
CREATE TRIGGER "zz_authz_evidence_guard" BEFORE INSERT OR UPDATE ON "financial_transactions" FOR EACH ROW EXECUTE FUNCTION "admin_a4a5_authz_guard_pending"();
CREATE TRIGGER "zz_authz_evidence_guard" BEFORE INSERT ON "financial_settlements" FOR EACH ROW EXECUTE FUNCTION "admin_a4a5_authz_guard_pending"();
CREATE TRIGGER "zz_authz_evidence_guard" BEFORE INSERT ON "ledger_journals" FOR EACH ROW EXECUTE FUNCTION "admin_a4a5_authz_guard_pending"();
CREATE TRIGGER "zz_authz_evidence_guard" BEFORE INSERT OR UPDATE ON "ledger_reservations" FOR EACH ROW EXECUTE FUNCTION "admin_a4a5_authz_guard_pending"();
CREATE TRIGGER "zz_authz_evidence_guard" BEFORE UPDATE ON "ledger_currencies" FOR EACH ROW EXECUTE FUNCTION "admin_a4a5_authz_guard_pending"();
CREATE TRIGGER "zz_authz_evidence_guard" BEFORE INSERT ON "bank_statements" FOR EACH ROW EXECUTE FUNCTION "admin_a4a5_authz_guard_pending"();
CREATE TRIGGER "zz_authz_evidence_guard" BEFORE INSERT OR UPDATE ON "reconciliation_items" FOR EACH ROW EXECUTE FUNCTION "admin_a4a5_authz_guard_pending"();

-- ── 8. Generalise the A2 approval engine for the A4/A5 actions (same table, same guards, wider whitelists) ────────
ALTER TABLE "admin_approval_requests" DROP CONSTRAINT "admin_approval_requests_action";
ALTER TABLE "admin_approval_requests" ADD CONSTRAINT "admin_approval_requests_action" CHECK ("action" IN (
  'STAFF_INVITE', 'STAFF_INVITATION_REISSUE', 'STAFF_INVITATION_REVOKE', 'STAFF_SUSPEND', 'STAFF_REINSTATE', 'STAFF_OFFBOARD',
  'STAFF_SESSIONS_REVOKE', 'STAFF_MFA_RESET', 'STAFF_RECOVERY_COMPLETE', 'STAFF_ROLE_GRANT', 'STAFF_ROLE_REVOKE', 'ROLE_DEFINITION_CHANGE',
  'INVESTOR_DEACTIVATE', 'ACCOUNT_ACTIVATE', 'ACCOUNT_AMEND', 'ACCOUNT_SUSPEND', 'ACCOUNT_CLOSE', 'BANK_DETAILS_CHANGE',
  'ACCOUNT_QUARANTINE_RESOLVE',
  'PRODUCT_APPROVE', 'PRODUCT_PUBLISH', 'PRODUCT_DEACTIVATE', 'PRODUCT_TERMS_CHANGE',
  'INVESTMENT_APPROVE', 'INVESTMENT_FUNDING_VERIFY', 'INVESTMENT_FUNDING_RELEASE', 'INVESTMENT_BOOK', 'INVESTMENT_REDEMPTION', 'INVESTMENT_ROLLOVER',
  'MATURITY_SETTLEMENT', 'TRANSACTION_APPROVE', 'TRANSACTION_SETTLE', 'TRANSACTION_REVERSE',
  'RECONCILIATION_MATCH', 'RECONCILIATION_RESOLVE', 'LEDGER_ADJUSTMENT'));
ALTER TABLE "admin_approval_requests" DROP CONSTRAINT "admin_approval_requests_target_type";
ALTER TABLE "admin_approval_requests" ADD CONSTRAINT "admin_approval_requests_target_type" CHECK ("targetType" IN (
  'staff_account', 'staff_role', 'investor_user', 'investment_account', 'account_quarantine',
  'product', 'investment', 'investment_maturity', 'financial_transaction', 'reconciliation_item', 'ledger_currency'));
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
  OR ("action" = 'ACCOUNT_QUARANTINE_RESOLVE' AND "targetType" = 'account_quarantine' AND "targetStaffId" IS NULL)
  OR ("action" IN ('PRODUCT_APPROVE', 'PRODUCT_PUBLISH', 'PRODUCT_DEACTIVATE', 'PRODUCT_TERMS_CHANGE') AND "targetType" = 'product' AND "targetStaffId" IS NULL)
  OR ("action" IN ('INVESTMENT_APPROVE', 'INVESTMENT_FUNDING_VERIFY', 'INVESTMENT_FUNDING_RELEASE', 'INVESTMENT_BOOK', 'INVESTMENT_REDEMPTION', 'INVESTMENT_ROLLOVER')
      AND "targetType" = 'investment' AND "targetStaffId" IS NULL)
  OR ("action" = 'MATURITY_SETTLEMENT' AND "targetType" = 'investment_maturity' AND "targetStaffId" IS NULL)
  OR ("action" IN ('TRANSACTION_APPROVE', 'TRANSACTION_SETTLE', 'TRANSACTION_REVERSE') AND "targetType" = 'financial_transaction' AND "targetStaffId" IS NULL)
  OR ("action" IN ('RECONCILIATION_MATCH', 'RECONCILIATION_RESOLVE') AND "targetType" = 'reconciliation_item' AND "targetStaffId" IS NULL)
  OR ("action" = 'LEDGER_ADJUSTMENT' AND "targetType" = 'ledger_currency' AND "targetStaffId" IS NULL AND "targetId" ~ '^[A-Z]{3}$'));

-- ── 9. Proposed permission keys (POL-09; in no role baseline) and the Super Admin deny-list (27 → 29) ──────────────
INSERT INTO "staff_permissions" ("key", "nonGrantable", "source") VALUES
  ('products.deactivate.request', false, 'a4a5-proposed'),
  ('transactions.settle.request', false, 'a4a5-proposed'),
  ('maturities.settlement.request', false, 'a4a5-proposed');

-- Mirrors SUPER_ADMIN_FORBIDDEN_PERMISSIONS + A4A5_SUPER_ADMIN_FORBIDDEN_ADDITIONS (parity-tested). Existing APPROVED
-- definitions are not re-validated by CREATE OR REPLACE; the reviewed Super Admin baseline holds none of the new keys.
CREATE OR REPLACE FUNCTION "staff_super_admin_forbidden_permissions"() RETURNS text[] LANGUAGE sql IMMUTABLE AS $$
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
    'audit.export.approve', 'reports.export.approve', 'documents.download.approve',
    'transactions.settle.request', 'maturities.settlement.request'
  ]::text[]
$$;
