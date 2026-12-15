-- Phase A4/A5 correction 0.4.0-a4a5 — management investment policies: configurable term versions (redemption / rollover /
-- withholding-tax fields), early FULL / PARTIAL redemption, rollover with recorded consent, withholding tax on interest.
--
-- Forward-only, additive migration number 26. Migrations 1–25 are unchanged (byte-exact). It changes ONLY objects that
-- migration 25 created (A4/A5 tables, CHECKs and integrity functions), never an A1/A2/A3 object, and moves no data:
-- existing rows keep their values (new columns are NULL / conservative defaults; nothing is backfilled or relabelled).
--
--  1. ledger_accounts         — PROPOSED 2310 Withholding tax payable, 4010 Early redemption penalty income (POL-17 PENDING).
--  2. product_term_versions   — interest payment frequency, early / partial redemption terms, rollover options, WHT
--                               policy code; content hash v2 binds them; DPM / NDPM never get redemption / rollover terms.
--  3. investments             — outstanding principal (redeemedPrincipalMinor), REDEEMED / ROLLED_OVER reachable, rollover
--                               origin link; transitions re-checked against the redemption / rollover record.
--  4. investment_maturities   — REDEEMED / ROLLED_OVER closure, tax snapshot (code, rate, taxable, withheld); a PARTIAL
--                               redemption reschedules principal + interest (recomputed by the database formula).
--  5. investment_redemptions  — insert-only quote record; every amount re-derived by CHECKs (exact NUMERIC arithmetic).
--  6. investment_rollovers    — insert-only record with consent evidence bound to the target term content hash.
--  7. ledger_journals         — source types INVESTMENT_REDEMPTION / INVESTMENT_ROLLOVER; templates REDEMPTION_SETTLED /
--                               ROLLOVER_SETTLED; MATURITY_SETTLED gains the tax line; exact line-set check at COMMIT.
--  8. Fail-closed evidence placeholders on the two new tables (replaced by ADMIN_A4A5_AUTHZ_GUARDS.sql).
--
-- Interest = trunc(principal × annualRateBps × days / 3 650 000) (simple, ACT/365, floor; POL-21 approved, POL-03 pending).

-- ── 1. Proposed accounts (reference data is immutable for every role; the migration owner adds rows once) ─────────
ALTER TABLE "ledger_accounts" DISABLE TRIGGER "ledger_accounts_immutable";
INSERT INTO "ledger_accounts" ("code", "name", "class", "normalBalance", "perInvestmentAccount") VALUES
  ('2310', 'Withholding tax payable', 'LIABILITY', 'CREDIT', false),
  ('4010', 'Early redemption penalty income', 'INCOME', 'CREDIT', false);
ALTER TABLE "ledger_accounts" ENABLE TRIGGER "ledger_accounts_immutable";

-- ── 2. Term versions ───────────────────────────────────────────────────────────────────────────────────────────
ALTER TABLE "product_term_versions"
  ADD COLUMN "interestPaymentFrequency"   VARCHAR(12)   NOT NULL DEFAULT 'AT_MATURITY',
  ADD COLUMN "earlyRedemptionAllowed"     BOOLEAN       NOT NULL DEFAULT false,
  ADD COLUMN "earlyRedemptionPenaltyBps"  INTEGER,
  ADD COLUMN "partialRedemptionAllowed"   BOOLEAN       NOT NULL DEFAULT false,
  ADD COLUMN "minRedemptionMinor"         BIGINT,
  ADD COLUMN "minRemainingPrincipalMinor" BIGINT,
  ADD COLUMN "rolloverOptions"            VARCHAR(28)[] NOT NULL DEFAULT ARRAY[]::VARCHAR(28)[],
  ADD COLUMN "withholdingTaxPolicyCode"   VARCHAR(48);
ALTER TABLE "product_term_versions" DROP CONSTRAINT "product_term_versions_policy";
ALTER TABLE "product_term_versions"
  ADD CONSTRAINT "product_term_versions_policy" CHECK ("calculationPolicyCode" IS NULL OR "calculationPolicyCode" IN ('SYNTHETIC_SIMPLE_ACT365_FLOOR', 'SIMPLE_ACT365_FLOOR_V1')),
  ADD CONSTRAINT "product_term_versions_frequency" CHECK ("interestPaymentFrequency" IN ('AT_MATURITY', 'MONTHLY', 'QUARTERLY', 'SEMI_ANNUAL', 'ANNUAL')),
  ADD CONSTRAINT "product_term_versions_early" CHECK ("earlyRedemptionAllowed" = ("earlyRedemptionPenaltyBps" IS NOT NULL)
    AND ("earlyRedemptionPenaltyBps" IS NULL OR "earlyRedemptionPenaltyBps" BETWEEN 0 AND 10000)),
  ADD CONSTRAINT "product_term_versions_partial" CHECK (NOT "partialRedemptionAllowed" OR "earlyRedemptionAllowed"),
  ADD CONSTRAINT "product_term_versions_min_redemption" CHECK ("minRedemptionMinor" IS NULL OR ("partialRedemptionAllowed" AND "minRedemptionMinor" BETWEEN 1 AND 999999999999999)),
  ADD CONSTRAINT "product_term_versions_min_remaining" CHECK ("minRemainingPrincipalMinor" IS NULL OR ("partialRedemptionAllowed" AND "minRemainingPrincipalMinor" BETWEEN 1 AND 999999999999999)),
  ADD CONSTRAINT "product_term_versions_rollover" CHECK (cardinality("rolloverOptions") <= 2
    AND "rolloverOptions" <@ ARRAY['PRINCIPAL_ONLY', 'PRINCIPAL_PLUS_NET_INTEREST']::VARCHAR(28)[] AND array_position("rolloverOptions", NULL) IS NULL),
  ADD CONSTRAINT "product_term_versions_wht" CHECK ("withholdingTaxPolicyCode" IS NULL
    OR "withholdingTaxPolicyCode" IN ('WHT_10PCT_V1', 'SYNTHETIC_WHT_10PCT_GROSS', 'SYNTHETIC_WHT_10PCT_AFTER_PENALTY'));

-- Content hash v2: v1 fields + the policy fields (the service shows it; a rollover consent is bound to it).
CREATE FUNCTION "a4a5_term_content_hash_v2"(p "product_term_versions") RETURNS TEXT LANGUAGE sql IMMUTABLE AS $$
  SELECT encode(sha256(convert_to(concat_ws('|', 'a4a5-terms-v2', p."currency", p."minAmountMinor"::text, coalesce(p."maxAmountMinor"::text, '~'),
    coalesce(p."tenorDays"::text, '~'), coalesce(p."annualRateBps"::text, '~'), coalesce(p."calculationPolicyCode", '~'),
    (SELECT string_agg(e, ',' ORDER BY e) FROM unnest(p."eligibility") e), coalesce(p."effectiveFrom"::text, '~'),
    coalesce(p."termsReference", '~'), p."interestPaymentFrequency", p."earlyRedemptionAllowed"::text,
    coalesce(p."earlyRedemptionPenaltyBps"::text, '~'), p."partialRedemptionAllowed"::text, coalesce(p."minRedemptionMinor"::text, '~'),
    coalesce(p."minRemainingPrincipalMinor"::text, '~'), coalesce((SELECT string_agg(o, ',' ORDER BY o) FROM unnest(p."rolloverOptions") o), '~'),
    coalesce(p."withholdingTaxPolicyCode", '~')), 'UTF8')), 'hex')
$$;

CREATE OR REPLACE FUNCTION "product_term_versions_integrity"() RETURNS trigger LANGUAGE plpgsql AS $$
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
     AND (NEW."tenorDays" IS NULL OR NEW."annualRateBps" IS NULL OR NEW."calculationPolicyCode" IS NULL OR NEW."withholdingTaxPolicyCode" IS NULL) THEN
    RAISE EXCEPTION 'FIXED_NOTE terms need tenorDays, annualRateBps, calculationPolicyCode and withholdingTaxPolicyCode (TERMS_INCOMPLETE)' USING ERRCODE = '23514';
  END IF;
  -- POL-20: DPM / NDPM are valuation-based; no computed return, redemption or rollover terms.
  IF p."solutionCode" <> 'FIXED_NOTE' AND (NEW."earlyRedemptionAllowed" OR cardinality(NEW."rolloverOptions") > 0 OR NEW."interestPaymentFrequency" <> 'AT_MATURITY') THEN
    RAISE EXCEPTION 'POL-20: % terms carry no redemption, rollover or interest schedule', p."solutionCode" USING ERRCODE = '23514';
  END IF;
  NEW."contentHash" := "a4a5_term_content_hash_v2"(NEW);
  RETURN NEW;
END;
$$;

-- ── 3. Investments ─────────────────────────────────────────────────────────────────────────────────────────────
ALTER TABLE "investments"
  ADD COLUMN "redeemedPrincipalMinor"     BIGINT         NOT NULL DEFAULT 0,
  ADD COLUMN "closedApprovalId"           UUID,
  ADD COLUMN "closedAt"                   TIMESTAMPTZ(3),
  ADD COLUMN "rolledOverFromInvestmentId" UUID;
ALTER TABLE "investments"
  DROP CONSTRAINT "investments_reserved_statuses",
  DROP CONSTRAINT "investments_funded_requires",
  DROP CONSTRAINT "investments_booked_requires",
  DROP CONSTRAINT "investments_booked_nulls";
ALTER TABLE "investments"
  ADD CONSTRAINT "investments_funded_requires" CHECK (("status" IN ('FUNDED', 'FUNDING_RELEASED', 'BOOKED', 'MATURED', 'REDEEMED', 'ROLLED_OVER')) = ("fundingApprovalId" IS NOT NULL)),
  ADD CONSTRAINT "investments_booked_requires" CHECK (("status" IN ('BOOKED', 'MATURED', 'REDEEMED', 'ROLLED_OVER')) = (
    "bookingApprovalId" IS NOT NULL AND "bookedAt" IS NOT NULL AND "amountInvestedMinor" IS NOT NULL AND "startDate" IS NOT NULL AND "maturityDate" IS NOT NULL)),
  ADD CONSTRAINT "investments_booked_nulls" CHECK ("status" IN ('BOOKED', 'MATURED', 'REDEEMED', 'ROLLED_OVER') OR (
    "bookingApprovalId" IS NULL AND "bookedAt" IS NULL AND "amountInvestedMinor" IS NULL AND "startDate" IS NULL AND "maturityDate" IS NULL)),
  ADD CONSTRAINT "investments_redeemed_bounds" CHECK ("redeemedPrincipalMinor" = 0 OR ("amountInvestedMinor" IS NOT NULL AND "redeemedPrincipalMinor" BETWEEN 1 AND "amountInvestedMinor")),
  ADD CONSTRAINT "investments_redeemed_full" CHECK (("status" = 'REDEEMED') = ("amountInvestedMinor" IS NOT NULL AND "redeemedPrincipalMinor" = "amountInvestedMinor")),
  ADD CONSTRAINT "investments_closed_requires" CHECK (("status" IN ('REDEEMED', 'ROLLED_OVER')) = ("closedApprovalId" IS NOT NULL AND "closedAt" IS NOT NULL)),
  ADD CONSTRAINT "investments_rollover_not_self" CHECK ("rolledOverFromInvestmentId" IS DISTINCT FROM "id");
CREATE UNIQUE INDEX "investments_rolledOverFromInvestmentId_key" ON "investments" ("rolledOverFromInvestmentId");
ALTER TABLE "investments"
  ADD CONSTRAINT "investments_closedApprovalId_fkey" FOREIGN KEY ("closedApprovalId") REFERENCES "admin_approval_requests"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "investments_rolledOverFromInvestmentId_fkey" FOREIGN KEY ("rolledOverFromInvestmentId") REFERENCES "investments"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- ── 4. Maturities ──────────────────────────────────────────────────────────────────────────────────────────────
ALTER TABLE "investment_maturities"
  ADD COLUMN "taxableReturnMinor" BIGINT,
  ADD COLUMN "taxWithheldMinor"   BIGINT,
  ADD COLUMN "whtPolicyCode"      VARCHAR(48),
  ADD COLUMN "whtRateBps"         INTEGER;
ALTER TABLE "investment_maturities"
  DROP CONSTRAINT "investment_maturities_status",
  DROP CONSTRAINT "investment_maturities_settled",
  DROP CONSTRAINT "investment_maturities_scheduled_nulls";
ALTER TABLE "investment_maturities"
  ADD CONSTRAINT "investment_maturities_status" CHECK ("status" IN ('SCHEDULED', 'SETTLED', 'REDEEMED', 'ROLLED_OVER')),
  ADD CONSTRAINT "investment_maturities_closed" CHECK (("status" <> 'SCHEDULED') = (
    "settlementJournalId" IS NOT NULL AND "settledAt" IS NOT NULL AND "settlementApprovalId" IS NOT NULL)),
  ADD CONSTRAINT "investment_maturities_actual_when" CHECK (("status" IN ('SETTLED', 'ROLLED_OVER')) = ("actualReturnMinor" IS NOT NULL)),
  ADD CONSTRAINT "investment_maturities_tax_shape" CHECK (
       ("taxableReturnMinor" IS NULL AND "taxWithheldMinor" IS NULL AND "whtRateBps" IS NULL AND "whtPolicyCode" IS NULL)
    OR ("status" IN ('SETTLED', 'ROLLED_OVER') AND "taxableReturnMinor" = "actualReturnMinor" AND "whtPolicyCode" IS NOT NULL
        AND "whtRateBps" BETWEEN 0 AND 10000 AND "taxWithheldMinor" = trunc("taxableReturnMinor"::numeric * "whtRateBps" / 10000)));

-- ── 5. Redemptions (insert-only) ───────────────────────────────────────────────────────────────────────────────
CREATE TABLE "investment_redemptions" (
  "id"                     UUID           NOT NULL,
  "redemptionReference"    VARCHAR(24)    NOT NULL,
  "investmentId"           UUID           NOT NULL,
  "investmentAccountId"    UUID           NOT NULL,
  "maturityId"             UUID           NOT NULL,
  "currency"               CHAR(3)        NOT NULL,
  "type"                   VARCHAR(8)     NOT NULL,
  "valueDate"              DATE           NOT NULL,
  "daysElapsed"            INTEGER        NOT NULL,
  "annualRateBps"          INTEGER        NOT NULL,
  "calculationPolicyCode"  VARCHAR(48)    NOT NULL,
  "principalMinor"         BIGINT         NOT NULL,
  "outstandingBeforeMinor" BIGINT         NOT NULL,
  "outstandingAfterMinor"  BIGINT         NOT NULL,
  "accruedInterestMinor"   BIGINT         NOT NULL,
  "penaltyBps"             INTEGER        NOT NULL,
  "penaltyMinor"           BIGINT         NOT NULL,
  "whtPolicyCode"          VARCHAR(48)    NOT NULL,
  "whtRateBps"             INTEGER        NOT NULL,
  "taxableInterestMinor"   BIGINT         NOT NULL,
  "taxWithheldMinor"       BIGINT         NOT NULL,
  "netPayableMinor"        BIGINT         NOT NULL,
  "quoteHash"              CHAR(64)       NOT NULL,
  "investmentVersion"      INTEGER        NOT NULL,
  "maturityVersion"        INTEGER        NOT NULL,
  "approvalRequestId"      UUID           NOT NULL,
  "requestedByStaffId"     UUID           NOT NULL,
  "approvedByStaffId"      UUID           NOT NULL,
  "createdAt"              TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "authzEvidence"          TEXT,
  CONSTRAINT "investment_redemptions_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "investment_redemptions_reference_format" CHECK ("redemptionReference" ~ '^SFR-[0-9A-HJKMNP-TV-Z]{10}$'),
  CONSTRAINT "investment_redemptions_type" CHECK ("type" IN ('FULL', 'PARTIAL') AND ("type" = 'FULL') = ("outstandingAfterMinor" = 0)),
  CONSTRAINT "investment_redemptions_principal" CHECK ("principalMinor" BETWEEN 1 AND 999999999999999
    AND "outstandingBeforeMinor" BETWEEN 1 AND 999999999999999 AND "outstandingAfterMinor" = "outstandingBeforeMinor" - "principalMinor"
    AND "outstandingAfterMinor" >= 0),
  CONSTRAINT "investment_redemptions_rates" CHECK ("daysElapsed" >= 0 AND "annualRateBps" BETWEEN 0 AND 100000 AND "penaltyBps" BETWEEN 0 AND 10000
    AND "whtRateBps" BETWEEN 0 AND 10000),
  CONSTRAINT "investment_redemptions_policy" CHECK ("calculationPolicyCode" IN ('SYNTHETIC_SIMPLE_ACT365_FLOOR', 'SIMPLE_ACT365_FLOOR_V1')),
  -- Exact arithmetic (NUMERIC, no rounding drift): simple ACT/365 interest on the redeemed principal only, floored.
  CONSTRAINT "investment_redemptions_interest" CHECK ("accruedInterestMinor" = trunc("principalMinor"::numeric * "annualRateBps" * "daysElapsed" / 3650000)),
  CONSTRAINT "investment_redemptions_penalty" CHECK ("penaltyMinor" = trunc("accruedInterestMinor"::numeric * "penaltyBps" / 10000)),
  CONSTRAINT "investment_redemptions_taxable" CHECK ("taxableInterestMinor" IN ("accruedInterestMinor", "accruedInterestMinor" - "penaltyMinor")),
  CONSTRAINT "investment_redemptions_tax" CHECK ("taxWithheldMinor" = trunc("taxableInterestMinor"::numeric * "whtRateBps" / 10000)),
  CONSTRAINT "investment_redemptions_net" CHECK ("netPayableMinor" = "principalMinor" + "accruedInterestMinor" - "penaltyMinor" - "taxWithheldMinor"
    AND "netPayableMinor" >= "principalMinor"),
  CONSTRAINT "investment_redemptions_hash" CHECK ("quoteHash" ~ '^[0-9a-f]{64}$'),
  CONSTRAINT "investment_redemptions_independent" CHECK ("requestedByStaffId" <> "approvedByStaffId")
);
CREATE UNIQUE INDEX "investment_redemptions_redemptionReference_key" ON "investment_redemptions" ("redemptionReference");
CREATE UNIQUE INDEX "investment_redemptions_approvalRequestId_key" ON "investment_redemptions" ("approvalRequestId");
CREATE UNIQUE INDEX "investment_redemptions_investmentId_investmentVersion_key" ON "investment_redemptions" ("investmentId", "investmentVersion");
ALTER TABLE "investment_redemptions"
  ADD CONSTRAINT "investment_redemptions_investmentId_fkey" FOREIGN KEY ("investmentId") REFERENCES "investments"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "investment_redemptions_investmentAccountId_fkey" FOREIGN KEY ("investmentAccountId") REFERENCES "investment_accounts"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "investment_redemptions_maturityId_fkey" FOREIGN KEY ("maturityId") REFERENCES "investment_maturities"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "investment_redemptions_currency_fkey" FOREIGN KEY ("currency") REFERENCES "ledger_currencies"("code") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "investment_redemptions_approvalRequestId_fkey" FOREIGN KEY ("approvalRequestId") REFERENCES "admin_approval_requests"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "investment_redemptions_requestedByStaffId_fkey" FOREIGN KEY ("requestedByStaffId") REFERENCES "staff_accounts"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "investment_redemptions_approvedByStaffId_fkey" FOREIGN KEY ("approvedByStaffId") REFERENCES "staff_accounts"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- The record must describe the investment exactly as it stands (locked) and its approved term version.
CREATE FUNCTION "investment_redemptions_integrity"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  i RECORD; t RECORD; m RECORD;
BEGIN
  IF TG_OP <> 'INSERT' THEN
    RAISE EXCEPTION 'investment redemptions are insert-only' USING ERRCODE = '55000';
  END IF;
  SELECT * INTO i FROM "investments" WHERE "id" = NEW."investmentId" FOR UPDATE;
  SELECT * INTO t FROM "product_term_versions" WHERE "id" = i."productTermVersionId";
  SELECT * INTO m FROM "investment_maturities" WHERE "id" = NEW."maturityId" FOR UPDATE;
  IF i."id" IS NULL OR i."status" <> 'BOOKED' OR i."version" <> NEW."investmentVersion" OR i."investmentAccountId" <> NEW."investmentAccountId"
     OR i."currency" <> NEW."currency" OR i."amountInvestedMinor" - i."redeemedPrincipalMinor" <> NEW."outstandingBeforeMinor" THEN
    RAISE EXCEPTION 'Redemption must match its BOOKED investment, version and outstanding principal' USING ERRCODE = '23514';
  END IF;
  IF m."id" IS NULL OR m."investmentId" <> i."id" OR m."status" <> 'SCHEDULED' OR m."version" <> NEW."maturityVersion" OR m."principalMinor" <> NEW."outstandingBeforeMinor" THEN
    RAISE EXCEPTION 'Redemption must match the SCHEDULED maturity of its investment' USING ERRCODE = '23514';
  END IF;
  IF NEW."valueDate" < i."startDate" OR NEW."valueDate" >= i."maturityDate" OR NEW."daysElapsed" <> (NEW."valueDate" - i."startDate") THEN
    RAISE EXCEPTION 'REDEMPTION_AFTER_MATURITY: an early redemption is valued before maturity, from the start date' USING ERRCODE = '23514';
  END IF;
  IF NOT t."earlyRedemptionAllowed" OR NEW."penaltyBps" <> t."earlyRedemptionPenaltyBps" OR NEW."annualRateBps" <> t."annualRateBps"
     OR NEW."calculationPolicyCode" <> t."calculationPolicyCode" OR NEW."whtPolicyCode" IS DISTINCT FROM t."withholdingTaxPolicyCode" THEN
    RAISE EXCEPTION 'Redemption must apply the approved term version of its investment' USING ERRCODE = '23514';
  END IF;
  IF NEW."type" = 'PARTIAL' AND (NOT t."partialRedemptionAllowed"
       OR (t."minRedemptionMinor" IS NOT NULL AND NEW."principalMinor" < t."minRedemptionMinor")
       OR (t."minRemainingPrincipalMinor" IS NOT NULL AND NEW."outstandingAfterMinor" < t."minRemainingPrincipalMinor")) THEN
    RAISE EXCEPTION 'Partial redemption outside the approved term limits' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "investment_redemptions_integrity" BEFORE INSERT OR UPDATE OR DELETE ON "investment_redemptions"
  FOR EACH ROW EXECUTE FUNCTION "investment_redemptions_integrity"();
CREATE TRIGGER "investment_redemptions_no_truncate" BEFORE TRUNCATE ON "investment_redemptions"
  FOR EACH STATEMENT EXECUTE FUNCTION "admin_reject_mutation"();

-- ── 6. Rollovers (insert-only) ─────────────────────────────────────────────────────────────────────────────────
CREATE TABLE "investment_rollovers" (
  "id"                       UUID           NOT NULL,
  "sourceInvestmentId"       UUID           NOT NULL,
  "sourceInvestmentVersion"  INTEGER        NOT NULL,
  "sourceMaturityId"         UUID           NOT NULL,
  "newInvestmentId"          UUID           NOT NULL,
  "targetTermVersionId"      UUID           NOT NULL,
  "investmentAccountId"      UUID           NOT NULL,
  "currency"                 CHAR(3)        NOT NULL,
  "option"                   VARCHAR(28)    NOT NULL,
  "valueDate"                DATE           NOT NULL,
  "sourcePrincipalMinor"     BIGINT         NOT NULL,
  "grossInterestMinor"       BIGINT         NOT NULL,
  "whtPolicyCode"            VARCHAR(48)    NOT NULL,
  "whtRateBps"               INTEGER        NOT NULL,
  "taxableInterestMinor"     BIGINT         NOT NULL,
  "taxWithheldMinor"         BIGINT         NOT NULL,
  "newPrincipalMinor"        BIGINT         NOT NULL,
  "cashCreditMinor"          BIGINT         NOT NULL,
  "consentMethod"            VARCHAR(24)    NOT NULL,
  "consentReference"         VARCHAR(64)    NOT NULL,
  "consentedAt"              TIMESTAMPTZ(3) NOT NULL,
  "consentTermsHash"         CHAR(64)       NOT NULL,
  "consentCapturedByStaffId" UUID           NOT NULL,
  "consentVerifiedByStaffId" UUID           NOT NULL,
  "quoteHash"                CHAR(64)       NOT NULL,
  "approvalRequestId"        UUID           NOT NULL,
  "createdAt"                TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "authzEvidence"            TEXT,
  CONSTRAINT "investment_rollovers_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "investment_rollovers_option" CHECK ("option" IN ('PRINCIPAL_ONLY', 'PRINCIPAL_PLUS_NET_INTEREST')),
  CONSTRAINT "investment_rollovers_consent_method" CHECK ("consentMethod" IN ('SIGNED_INSTRUCTION', 'RECORDED_CALL', 'REGISTERED_EMAIL', 'INVESTOR_PORTAL')),
  CONSTRAINT "investment_rollovers_consent_reference" CHECK ("consentReference" ~ '^[A-Za-z0-9][A-Za-z0-9/_.: -]{2,63}$'),
  CONSTRAINT "investment_rollovers_consent_hash" CHECK ("consentTermsHash" ~ '^[0-9a-f]{64}$' AND "quoteHash" ~ '^[0-9a-f]{64}$'),
  CONSTRAINT "investment_rollovers_independent" CHECK ("consentCapturedByStaffId" <> "consentVerifiedByStaffId"),
  CONSTRAINT "investment_rollovers_amounts" CHECK ("sourcePrincipalMinor" BETWEEN 1 AND 999999999999999 AND "grossInterestMinor" >= 0
    AND "whtRateBps" BETWEEN 0 AND 10000 AND "taxableInterestMinor" = "grossInterestMinor"
    AND "taxWithheldMinor" = trunc("taxableInterestMinor"::numeric * "whtRateBps" / 10000) AND "taxWithheldMinor" <= "grossInterestMinor"),
  CONSTRAINT "investment_rollovers_split" CHECK (
    "newPrincipalMinor" = "sourcePrincipalMinor" + CASE "option" WHEN 'PRINCIPAL_ONLY' THEN 0 ELSE "grossInterestMinor" - "taxWithheldMinor" END
    AND "cashCreditMinor" = "sourcePrincipalMinor" + "grossInterestMinor" - "taxWithheldMinor" - "newPrincipalMinor"
    AND "newPrincipalMinor" BETWEEN 1 AND 999999999999999 AND "cashCreditMinor" >= 0),
  CONSTRAINT "investment_rollovers_not_self" CHECK ("newInvestmentId" <> "sourceInvestmentId")
);
CREATE UNIQUE INDEX "investment_rollovers_sourceInvestmentId_key" ON "investment_rollovers" ("sourceInvestmentId");
CREATE UNIQUE INDEX "investment_rollovers_newInvestmentId_key" ON "investment_rollovers" ("newInvestmentId");
CREATE UNIQUE INDEX "investment_rollovers_approvalRequestId_key" ON "investment_rollovers" ("approvalRequestId");
ALTER TABLE "investment_rollovers"
  ADD CONSTRAINT "investment_rollovers_sourceInvestmentId_fkey" FOREIGN KEY ("sourceInvestmentId") REFERENCES "investments"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "investment_rollovers_newInvestmentId_fkey" FOREIGN KEY ("newInvestmentId") REFERENCES "investments"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "investment_rollovers_sourceMaturityId_fkey" FOREIGN KEY ("sourceMaturityId") REFERENCES "investment_maturities"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "investment_rollovers_targetTermVersionId_fkey" FOREIGN KEY ("targetTermVersionId") REFERENCES "product_term_versions"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "investment_rollovers_investmentAccountId_fkey" FOREIGN KEY ("investmentAccountId") REFERENCES "investment_accounts"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "investment_rollovers_currency_fkey" FOREIGN KEY ("currency") REFERENCES "ledger_currencies"("code") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "investment_rollovers_consentCapturedByStaffId_fkey" FOREIGN KEY ("consentCapturedByStaffId") REFERENCES "staff_accounts"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "investment_rollovers_consentVerifiedByStaffId_fkey" FOREIGN KEY ("consentVerifiedByStaffId") REFERENCES "staff_accounts"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "investment_rollovers_approvalRequestId_fkey" FOREIGN KEY ("approvalRequestId") REFERENCES "admin_approval_requests"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

CREATE FUNCTION "investment_rollovers_integrity"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  s RECORD; st RECORD; m RECORD; n RECORD; tt RECORD;
BEGIN
  IF TG_OP <> 'INSERT' THEN
    RAISE EXCEPTION 'investment rollovers are insert-only' USING ERRCODE = '55000';
  END IF;
  SELECT * INTO s FROM "investments" WHERE "id" = NEW."sourceInvestmentId" FOR UPDATE;
  SELECT * INTO st FROM "product_term_versions" WHERE "id" = s."productTermVersionId";
  SELECT * INTO m FROM "investment_maturities" WHERE "id" = NEW."sourceMaturityId" FOR UPDATE;
  SELECT * INTO n FROM "investments" WHERE "id" = NEW."newInvestmentId";
  SELECT * INTO tt FROM "product_term_versions" WHERE "id" = NEW."targetTermVersionId";
  IF s."id" IS NULL OR s."status" <> 'BOOKED' OR s."version" <> NEW."sourceInvestmentVersion" OR s."investmentAccountId" <> NEW."investmentAccountId"
     OR s."currency" <> NEW."currency" OR s."amountInvestedMinor" - s."redeemedPrincipalMinor" <> NEW."sourcePrincipalMinor" THEN
    RAISE EXCEPTION 'Rollover must match its BOOKED source investment, version and outstanding principal' USING ERRCODE = '23514';
  END IF;
  IF m."id" IS NULL OR m."investmentId" <> s."id" OR m."status" <> 'SCHEDULED' OR m."principalMinor" <> NEW."sourcePrincipalMinor"
     OR m."expectedReturnMinor" IS DISTINCT FROM NEW."grossInterestMinor" OR m."dueDate" > NEW."valueDate" THEN
    RAISE EXCEPTION 'MATURITY_NOT_DUE: a rollover settles the due SCHEDULED maturity of its source at its computed interest' USING ERRCODE = '23514';
  END IF;
  IF NOT (NEW."option" = ANY (st."rolloverOptions")) OR NEW."whtPolicyCode" IS DISTINCT FROM st."withholdingTaxPolicyCode" THEN
    RAISE EXCEPTION 'ROLLOVER_OPTION_NOT_ALLOWED: the source term version does not offer %', NEW."option" USING ERRCODE = '23514';
  END IF;
  IF n."id" IS NULL OR n."rolledOverFromInvestmentId" IS DISTINCT FROM s."id" OR n."status" <> 'BOOKED' OR n."requestedAmountMinor" <> NEW."newPrincipalMinor"
     OR n."productTermVersionId" <> NEW."targetTermVersionId" OR n."investmentAccountId" <> s."investmentAccountId" OR n."currency" <> s."currency"
     OR n."bookingApprovalId" <> NEW."approvalRequestId" THEN
    RAISE EXCEPTION 'Rollover must link the new BOOKED investment it created' USING ERRCODE = '23514';
  END IF;
  IF tt."id" IS NULL OR tt."contentHash" <> NEW."consentTermsHash" THEN
    RAISE EXCEPTION 'ROLLOVER_TERMS_MISMATCH: consent is bound to the exact target term content' USING ERRCODE = '23514';
  END IF;
  -- Clock-consistent with the application: consent precedes the maker's request (its createdAt is the application clock)
  -- and follows the booking of the source investment.
  IF NEW."consentedAt" < s."bookedAt" OR NOT EXISTS (
       SELECT 1 FROM "admin_approval_requests" ar WHERE ar."id" = NEW."approvalRequestId" AND NEW."consentedAt" <= ar."createdAt") THEN
    RAISE EXCEPTION 'ROLLOVER_CONSENT_INVALID: consent must be recorded after booking and before the rollover request' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "investment_rollovers_integrity" BEFORE INSERT OR UPDATE OR DELETE ON "investment_rollovers"
  FOR EACH ROW EXECUTE FUNCTION "investment_rollovers_integrity"();
CREATE TRIGGER "investment_rollovers_no_truncate" BEFORE TRUNCATE ON "investment_rollovers"
  FOR EACH STATEMENT EXECUTE FUNCTION "admin_reject_mutation"();

-- ── 3b / 4b. Investment and maturity integrity (replaces migration 25's functions; same triggers) ───────────────
CREATE OR REPLACE FUNCTION "investments_integrity"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  t RECORD;
  s RECORD;
  r RECORD;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'investments rows cannot be deleted' USING ERRCODE = '55000';
  END IF;
  IF TG_OP = 'INSERT' THEN
    SELECT tv.*, p."status" AS "productStatus", p."publishedTermVersionId", p."solutionCode" INTO t
      FROM "product_term_versions" tv JOIN "products" p ON p."id" = tv."productId" WHERE tv."id" = NEW."productTermVersionId" FOR SHARE OF p;
    IF NOT FOUND OR t."productId" <> NEW."productId" OR t."productStatus" <> 'PUBLISHED' OR t."publishedTermVersionId" <> NEW."productTermVersionId"
       OR t."currency" <> NEW."currency" OR NEW."requestedAmountMinor" < t."minAmountMinor"
       OR (t."maxAmountMinor" IS NOT NULL AND NEW."requestedAmountMinor" > t."maxAmountMinor") THEN
      RAISE EXCEPTION 'An instruction must use the currently published term version of a PUBLISHED product, its currency and limits' USING ERRCODE = '23514';
    END IF;
    IF NOT "a4a5_account_transactable"(NEW."investmentAccountId", NEW."currency") THEN
      RAISE EXCEPTION 'Investment account % cannot invest (not ACTIVE, JOINT, deactivated owner or currency)', NEW."investmentAccountId" USING ERRCODE = '23514';
    END IF;
    IF NEW."version" <> 1 OR NEW."redeemedPrincipalMinor" <> 0 OR NEW."closedApprovalId" IS NOT NULL THEN
      RAISE EXCEPTION 'An investment is created at version 1 with nothing redeemed' USING ERRCODE = '23514';
    END IF;
    IF NEW."status" = 'DRAFT' AND NEW."rolledOverFromInvestmentId" IS NULL THEN
      RETURN NEW;
    END IF;
    -- The NEW investment of an approved rollover: BOOKED at creation, same account / currency as its BOOKED source, a
    -- FIXED_NOTE published term version, one approval id for approval / funding / booking (the rollover request).
    SELECT * INTO s FROM "investments" WHERE "id" = NEW."rolledOverFromInvestmentId" FOR UPDATE;
    IF NEW."status" <> 'BOOKED' OR s."id" IS NULL OR s."status" <> 'BOOKED' OR s."investmentAccountId" <> NEW."investmentAccountId"
       OR s."currency" <> NEW."currency" OR t."solutionCode" <> 'FIXED_NOTE'
       OR NEW."approvalRequestId" IS DISTINCT FROM NEW."bookingApprovalId" OR NEW."fundingApprovalId" IS DISTINCT FROM NEW."bookingApprovalId"
       OR NEW."maturityDate" <> NEW."startDate" + t."tenorDays" THEN
      RAISE EXCEPTION 'An investment is created DRAFT, or BOOKED only as the new investment of an approved rollover' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW."id" <> OLD."id" OR NEW."investmentReference" <> OLD."investmentReference" OR NEW."investmentAccountId" <> OLD."investmentAccountId"
     OR NEW."productId" <> OLD."productId" OR NEW."productTermVersionId" <> OLD."productTermVersionId"
     OR NEW."requestedAmountMinor" <> OLD."requestedAmountMinor" OR NEW."currency" <> OLD."currency"
     OR NEW."createdByStaffId" <> OLD."createdByStaffId" OR NEW."createdAt" <> OLD."createdAt"
     OR NEW."rolledOverFromInvestmentId" IS DISTINCT FROM OLD."rolledOverFromInvestmentId" THEN
    RAISE EXCEPTION 'Investment % identity, account, product, terms and amount are immutable', OLD."id" USING ERRCODE = '55000';
  END IF;
  IF NEW."version" <> OLD."version" + 1 THEN
    RAISE EXCEPTION 'Investment % changes move its version by exactly one', OLD."id" USING ERRCODE = '55000';
  END IF;
  IF NOT ((OLD."status" = 'DRAFT' AND NEW."status" = 'FUNDING_PENDING') OR (OLD."status" = 'FUNDING_PENDING' AND NEW."status" = 'FUNDED')
       OR (OLD."status" = 'FUNDED' AND NEW."status" IN ('BOOKED', 'FUNDING_RELEASED'))
       OR (OLD."status" = 'BOOKED' AND NEW."status" IN ('MATURED', 'REDEEMED', 'ROLLED_OVER'))
       OR (OLD."status" = 'BOOKED' AND NEW."status" = 'BOOKED' AND NEW."redeemedPrincipalMinor" > OLD."redeemedPrincipalMinor")) THEN
    RAISE EXCEPTION 'Investment transition % -> % is not allowed', OLD."status", NEW."status" USING ERRCODE = '23514';
  END IF;
  IF NEW."redeemedPrincipalMinor" <> OLD."redeemedPrincipalMinor" OR NEW."status" = 'REDEEMED' THEN
    -- Outstanding principal moves only with the redemption record of exactly this version (one per version).
    SELECT * INTO r FROM "investment_redemptions" x WHERE x."investmentId" = NEW."id" AND x."investmentVersion" = OLD."version";
    IF r."id" IS NULL OR NEW."redeemedPrincipalMinor" <> OLD."redeemedPrincipalMinor" + r."principalMinor"
       OR r."outstandingAfterMinor" <> NEW."amountInvestedMinor" - NEW."redeemedPrincipalMinor"
       OR (r."type" = 'FULL') <> (NEW."status" = 'REDEEMED')
       OR (NEW."status" = 'REDEEMED' AND NEW."closedApprovalId" <> r."approvalRequestId")
       OR NOT EXISTS (SELECT 1 FROM "investment_maturities" m WHERE m."id" = r."maturityId" AND m."version" = r."maturityVersion" + 1
                        AND m."status" = CASE r."type" WHEN 'FULL' THEN 'REDEEMED' ELSE 'SCHEDULED' END) THEN
      RAISE EXCEPTION 'Investment % principal changes only with its redemption record and rescheduled maturity', NEW."id" USING ERRCODE = '23514';
    END IF;
  END IF;
  IF NEW."status" IN ('FUNDING_PENDING', 'FUNDED', 'BOOKED') AND NEW."status" <> OLD."status" AND NOT "a4a5_account_transactable"(NEW."investmentAccountId", NEW."currency") THEN
    RAISE EXCEPTION 'Investment account % is not transactable', NEW."investmentAccountId" USING ERRCODE = '23514';
  END IF;
  -- D-08 / CC-16: approval, funding and booking all require the product to be PUBLISHED at exactly the instruction's term
  -- version (product row locked FOR SHARE). A booked investment keeps its terms afterwards (redemption / maturity).
  IF NEW."status" IN ('FUNDING_PENDING', 'FUNDED', 'BOOKED') AND NEW."status" <> OLD."status" THEN
    PERFORM 1 FROM "products" p WHERE p."id" = NEW."productId" AND p."status" = 'PUBLISHED' AND p."publishedTermVersionId" = NEW."productTermVersionId" FOR SHARE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'PRODUCT_TERMS_CHANGED: investment % needs its product PUBLISHED at the same term version', NEW."id" USING ERRCODE = '23514';
    END IF;
  END IF;
  IF NEW."status" = 'FUNDED' AND NOT EXISTS (
       SELECT 1 FROM "ledger_reservations" lr WHERE lr."sourceType" = 'INVESTMENT' AND lr."sourceId" = NEW."id" AND lr."status" = 'ACTIVE'
          AND lr."amountMinor" = NEW."requestedAmountMinor" AND lr."approvalRequestId" = NEW."fundingApprovalId") THEN
    RAISE EXCEPTION 'Investment % is FUNDED only with its ACTIVE reservation of posted cash', NEW."id" USING ERRCODE = '23514';
  END IF;
  IF NEW."status" = 'BOOKED' AND OLD."status" = 'FUNDED' AND NOT (
       EXISTS (SELECT 1 FROM "ledger_reservations" lr WHERE lr."sourceType" = 'INVESTMENT' AND lr."sourceId" = NEW."id" AND lr."status" = 'CONSUMED'
                  AND lr."closeApprovalId" = NEW."bookingApprovalId")
       AND EXISTS (SELECT 1 FROM "ledger_journals" j WHERE j."sourceType" = 'INVESTMENT_BOOKING' AND j."sourceId" = NEW."id"
                  AND j."approvalRequestId" = NEW."bookingApprovalId")
       AND EXISTS (SELECT 1 FROM "investment_maturities" m WHERE m."investmentId" = NEW."id" AND m."dueDate" = NEW."maturityDate")) THEN
    RAISE EXCEPTION 'Investment % is BOOKED only with its consumed reservation, booking journal and maturity', NEW."id" USING ERRCODE = '23514';
  END IF;
  IF NEW."status" = 'FUNDING_RELEASED' AND NOT EXISTS (
       SELECT 1 FROM "ledger_reservations" lr WHERE lr."sourceType" = 'INVESTMENT' AND lr."sourceId" = NEW."id" AND lr."status" = 'RELEASED'
          AND lr."closeApprovalId" = NEW."releaseApprovalId") THEN
    RAISE EXCEPTION 'Investment % is FUNDING_RELEASED only with its reservation released by the same approval', NEW."id" USING ERRCODE = '23514';
  END IF;
  IF NEW."status" = 'MATURED' AND NOT EXISTS (
       SELECT 1 FROM "investment_maturities" m WHERE m."investmentId" = NEW."id" AND m."status" = 'SETTLED' AND m."settlementApprovalId" = NEW."maturityApprovalId") THEN
    RAISE EXCEPTION 'Investment % is MATURED only after its maturity settlement', NEW."id" USING ERRCODE = '23514';
  END IF;
  IF NEW."status" = 'ROLLED_OVER' AND NOT (
       EXISTS (SELECT 1 FROM "investment_rollovers" x WHERE x."sourceInvestmentId" = NEW."id" AND x."approvalRequestId" = NEW."closedApprovalId"
                  AND x."sourceInvestmentVersion" = OLD."version")
       AND EXISTS (SELECT 1 FROM "investment_maturities" m WHERE m."investmentId" = NEW."id" AND m."status" = 'ROLLED_OVER' AND m."settlementApprovalId" = NEW."closedApprovalId")) THEN
    RAISE EXCEPTION 'Investment % is ROLLED_OVER only with its rollover record and rolled-over maturity', NEW."id" USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION "investment_maturities_integrity"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  i RECORD;
  t RECORD;
  r RECORD;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'investment maturities cannot be deleted' USING ERRCODE = '55000';
  END IF;
  SELECT * INTO i FROM "investments" WHERE "id" = NEW."investmentId";
  IF TG_OP = 'INSERT' THEN
    IF NEW."status" <> 'SCHEDULED' OR NEW."version" <> 1 OR i."id" IS NULL OR NEW."investmentAccountId" <> i."investmentAccountId"
       OR NEW."currency" <> i."currency" OR NEW."principalMinor" <> i."requestedAmountMinor" OR NEW."taxWithheldMinor" IS NOT NULL THEN
      RAISE EXCEPTION 'A maturity is scheduled SCHEDULED v1 for the principal of its investment' USING ERRCODE = '23514';
    END IF;
    IF i."status" = 'FUNDED' AND EXISTS (SELECT 1 FROM "ledger_journals" j WHERE j."sourceType" = 'INVESTMENT_BOOKING' AND j."sourceId" = NEW."investmentId"
                                            AND j."approvalRequestId" = NEW."scheduleApprovalId") THEN
      RETURN NEW;
    END IF;
    IF i."status" = 'BOOKED' AND i."rolledOverFromInvestmentId" IS NOT NULL AND NEW."dueDate" = i."maturityDate" AND EXISTS (
         SELECT 1 FROM "investment_rollovers" x WHERE x."newInvestmentId" = NEW."investmentId" AND x."approvalRequestId" = NEW."scheduleApprovalId") THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'A maturity is scheduled only by the booking of its FUNDED investment or by its approved rollover' USING ERRCODE = '23514';
  END IF;
  IF NEW."id" <> OLD."id" OR NEW."investmentId" <> OLD."investmentId" OR NEW."investmentAccountId" <> OLD."investmentAccountId"
     OR NEW."currency" <> OLD."currency" OR NEW."dueDate" <> OLD."dueDate"
     OR NEW."calculationPolicyCode" IS DISTINCT FROM OLD."calculationPolicyCode"
     OR NEW."scheduleApprovalId" <> OLD."scheduleApprovalId" OR NEW."createdAt" <> OLD."createdAt" THEN
    RAISE EXCEPTION 'Maturity % schedule is immutable', OLD."id" USING ERRCODE = '55000';
  END IF;
  IF OLD."status" <> 'SCHEDULED' OR NEW."version" <> OLD."version" + 1 THEN
    RAISE EXCEPTION 'Maturity % is closed, or a change did not move its version by one', OLD."id" USING ERRCODE = '23514';
  END IF;
  IF NEW."status" = 'SCHEDULED' THEN
    -- PARTIAL redemption: the remaining principal keeps its terms; interest for the full tenor is recomputed on it.
    SELECT * INTO t FROM "product_term_versions" WHERE "id" = i."productTermVersionId";
    SELECT * INTO r FROM "investment_redemptions" x WHERE x."maturityId" = NEW."id" AND x."maturityVersion" = OLD."version" AND x."type" = 'PARTIAL';
    IF r."id" IS NULL OR NEW."principalMinor" <> r."outstandingAfterMinor" OR OLD."expectedReturnMinor" IS NULL
       OR NEW."expectedReturnMinor" IS DISTINCT FROM trunc(NEW."principalMinor"::numeric * t."annualRateBps" * t."tenorDays" / 3650000)::bigint THEN
      RAISE EXCEPTION 'Maturity % is rescheduled only by a partial redemption, with interest recomputed on the remaining principal', OLD."id" USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW."principalMinor" <> OLD."principalMinor" OR NEW."expectedReturnMinor" IS DISTINCT FROM OLD."expectedReturnMinor" THEN
    RAISE EXCEPTION 'Maturity % principal and interest are fixed when it closes', OLD."id" USING ERRCODE = '55000';
  END IF;
  IF NEW."status" = 'SETTLED' THEN
    IF NEW."expectedReturnMinor" IS NULL OR NEW."actualReturnMinor" <> NEW."expectedReturnMinor" OR NOT EXISTS (
         SELECT 1 FROM "ledger_journals" j WHERE j."id" = NEW."settlementJournalId" AND j."sourceType" = 'MATURITY_SETTLEMENT'
            AND j."sourceId" = NEW."id" AND j."approvalRequestId" = NEW."settlementApprovalId") THEN
      RAISE EXCEPTION 'Maturity % settles only with its computed return and its settlement journal', OLD."id" USING ERRCODE = '23514';
    END IF;
  ELSIF NEW."status" = 'REDEEMED' THEN
    SELECT * INTO r FROM "investment_redemptions" x WHERE x."maturityId" = NEW."id" AND x."maturityVersion" = OLD."version" AND x."type" = 'FULL';
    IF r."id" IS NULL OR r."approvalRequestId" <> NEW."settlementApprovalId" OR NOT EXISTS (
         SELECT 1 FROM "ledger_journals" j WHERE j."id" = NEW."settlementJournalId" AND j."sourceType" = 'INVESTMENT_REDEMPTION' AND j."sourceId" = r."id") THEN
      RAISE EXCEPTION 'Maturity % is REDEEMED only by the full redemption of its investment', OLD."id" USING ERRCODE = '23514';
    END IF;
  ELSE
    SELECT * INTO r FROM "investment_rollovers" x WHERE x."sourceMaturityId" = NEW."id" AND x."approvalRequestId" = NEW."settlementApprovalId";
    IF r."id" IS NULL OR NEW."actualReturnMinor" <> NEW."expectedReturnMinor" OR NEW."taxWithheldMinor" IS DISTINCT FROM r."taxWithheldMinor"
       OR NEW."whtPolicyCode" IS DISTINCT FROM r."whtPolicyCode" OR NOT EXISTS (
         SELECT 1 FROM "ledger_journals" j WHERE j."id" = NEW."settlementJournalId" AND j."sourceType" = 'INVESTMENT_ROLLOVER' AND j."sourceId" = r."id") THEN
      RAISE EXCEPTION 'Maturity % is ROLLED_OVER only by its approved rollover and journal', OLD."id" USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

-- ── 7. Journals ────────────────────────────────────────────────────────────────────────────────────────────────
ALTER TABLE "ledger_journals" DROP CONSTRAINT "ledger_journals_source", DROP CONSTRAINT "ledger_journals_template";
ALTER TABLE "ledger_journals"
  ADD CONSTRAINT "ledger_journals_source" CHECK ("sourceType" IN ('FINANCIAL_TRANSACTION', 'INVESTMENT_BOOKING', 'MATURITY_SETTLEMENT', 'REVERSAL', 'ADJUSTMENT',
                                                                  'INVESTMENT_REDEMPTION', 'INVESTMENT_ROLLOVER')),
  ADD CONSTRAINT "ledger_journals_template" CHECK (
       ("sourceType" = 'FINANCIAL_TRANSACTION' AND "postingTemplate" IN ('DEPOSIT_SETTLED', 'WITHDRAWAL_SETTLED'))
    OR ("sourceType" = 'INVESTMENT_BOOKING' AND "postingTemplate" = 'INVESTMENT_BOOKED')
    OR ("sourceType" = 'MATURITY_SETTLEMENT' AND "postingTemplate" = 'MATURITY_SETTLED')
    OR ("sourceType" = 'REVERSAL' AND "postingTemplate" = 'REVERSAL')
    OR ("sourceType" = 'ADJUSTMENT' AND "postingTemplate" = 'ADJUSTMENT')
    OR ("sourceType" = 'INVESTMENT_REDEMPTION' AND "postingTemplate" = 'REDEMPTION_SETTLED')
    OR ("sourceType" = 'INVESTMENT_ROLLOVER' AND "postingTemplate" = 'ROLLOVER_SETTLED'));

-- Exact line set of a journal (account, direction, amount, investment account, investment), order-insensitive, both ways.
CREATE FUNCTION "a4a5_journal_lines_equal"(p_journal UUID, p_expected JSONB) RETURNS BOOLEAN LANGUAGE sql STABLE AS $$
  SELECT NOT EXISTS (
    (SELECT e."ledgerAccountCode"::text, e."direction"::text, e."amountMinor", e."investmentAccountId", e."investmentId" FROM "ledger_entries" e WHERE e."journalId" = p_journal
     EXCEPT ALL
     SELECT x ->> 'a', x ->> 'd', (x ->> 'm')::bigint, (x ->> 'ia')::uuid, (x ->> 'i')::uuid FROM jsonb_array_elements(p_expected) x WHERE (x ->> 'm')::bigint > 0)
    UNION ALL
    (SELECT x ->> 'a', x ->> 'd', (x ->> 'm')::bigint, (x ->> 'ia')::uuid, (x ->> 'i')::uuid FROM jsonb_array_elements(p_expected) x WHERE (x ->> 'm')::bigint > 0
     EXCEPT ALL
     SELECT e."ledgerAccountCode"::text, e."direction"::text, e."amountMinor", e."investmentAccountId", e."investmentId" FROM "ledger_entries" e WHERE e."journalId" = p_journal))
$$;

CREATE OR REPLACE FUNCTION "ledger_journal_check"(p_journal UUID) RETURNS VOID LANGUAGE plpgsql AS $$
DECLARE
  j RECORD;
  n INT; d NUMERIC; c NUMERIC; accts INT;
  shape TEXT;
  acct UUID;
  src_amount BIGINT; src_account UUID;
  m RECORD; r RECORD; x RECORD;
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
    OR j."postingTemplate" IN ('MATURITY_SETTLED', 'REDEMPTION_SETTLED', 'ROLLOVER_SETTLED')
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
    -- DR 2020 principal, DR 5010 interest, CR 2310 tax, CR 2010 principal + interest − tax (zero lines omitted).
    SELECT * INTO m FROM "investment_maturities" WHERE "id" = j."sourceId" AND "currency" = j."currency" AND "settlementJournalId" = j."id";
    IF m."id" IS NULL OR m."actualReturnMinor" IS NULL OR NOT "a4a5_journal_lines_equal"(p_journal, jsonb_build_array(
         jsonb_build_object('a', '2020', 'd', 'DEBIT', 'm', m."principalMinor", 'ia', m."investmentAccountId", 'i', m."investmentId"),
         jsonb_build_object('a', '5010', 'd', 'DEBIT', 'm', m."actualReturnMinor", 'ia', NULL, 'i', m."investmentId"),
         jsonb_build_object('a', '2310', 'd', 'CREDIT', 'm', coalesce(m."taxWithheldMinor", 0), 'ia', NULL, 'i', m."investmentId"),
         jsonb_build_object('a', '2010', 'd', 'CREDIT', 'm', m."principalMinor" + m."actualReturnMinor" - coalesce(m."taxWithheldMinor", 0), 'ia', m."investmentAccountId", 'i', m."investmentId"))) THEN
      RAISE EXCEPTION 'Journal % does not match its maturity', j."journalReference" USING ERRCODE = '23514';
    END IF;
  ELSIF j."sourceType" = 'INVESTMENT_REDEMPTION' THEN
    SELECT * INTO r FROM "investment_redemptions" WHERE "id" = j."sourceId" AND "currency" = j."currency" AND "approvalRequestId" = j."approvalRequestId";
    IF r."id" IS NULL OR NOT "a4a5_journal_lines_equal"(p_journal, jsonb_build_array(
         jsonb_build_object('a', '2020', 'd', 'DEBIT', 'm', r."principalMinor", 'ia', r."investmentAccountId", 'i', r."investmentId"),
         jsonb_build_object('a', '5010', 'd', 'DEBIT', 'm', r."accruedInterestMinor", 'ia', NULL, 'i', r."investmentId"),
         jsonb_build_object('a', '4010', 'd', 'CREDIT', 'm', r."penaltyMinor", 'ia', NULL, 'i', r."investmentId"),
         jsonb_build_object('a', '2310', 'd', 'CREDIT', 'm', r."taxWithheldMinor", 'ia', NULL, 'i', r."investmentId"),
         jsonb_build_object('a', '2010', 'd', 'CREDIT', 'm', r."netPayableMinor", 'ia', r."investmentAccountId", 'i', r."investmentId"))) THEN
      RAISE EXCEPTION 'Journal % does not match its redemption', j."journalReference" USING ERRCODE = '23514';
    END IF;
  ELSIF j."sourceType" = 'INVESTMENT_ROLLOVER' THEN
    SELECT * INTO x FROM "investment_rollovers" WHERE "id" = j."sourceId" AND "currency" = j."currency" AND "approvalRequestId" = j."approvalRequestId";
    IF x."id" IS NULL OR NOT "a4a5_journal_lines_equal"(p_journal, jsonb_build_array(
         jsonb_build_object('a', '2020', 'd', 'DEBIT', 'm', x."sourcePrincipalMinor", 'ia', x."investmentAccountId", 'i', x."sourceInvestmentId"),
         jsonb_build_object('a', '5010', 'd', 'DEBIT', 'm', x."grossInterestMinor", 'ia', NULL, 'i', x."sourceInvestmentId"),
         jsonb_build_object('a', '2310', 'd', 'CREDIT', 'm', x."taxWithheldMinor", 'ia', NULL, 'i', x."sourceInvestmentId"),
         jsonb_build_object('a', '2020', 'd', 'CREDIT', 'm', x."newPrincipalMinor", 'ia', x."investmentAccountId", 'i', x."newInvestmentId"),
         jsonb_build_object('a', '2010', 'd', 'CREDIT', 'm', x."cashCreditMinor", 'ia', x."investmentAccountId", 'i', x."sourceInvestmentId"))) THEN
      RAISE EXCEPTION 'Journal % does not match its rollover', j."journalReference" USING ERRCODE = '23514';
    END IF;
  ELSIF j."sourceType" = 'ADJUSTMENT' THEN
    IF j."sourceId" <> j."approvalRequestId" OR NOT EXISTS (
         SELECT 1 FROM "admin_approval_requests" q
          WHERE q."id" = j."approvalRequestId" AND q."action" = 'LEDGER_ADJUSTMENT' AND q."targetId" = j."currency"::text
            AND "a4a5_adjustment_lines_digest"(q."payload" -> 'journalLines') = j."entriesDigest") THEN
      RAISE EXCEPTION 'LEDGER_ENTRIES_MISMATCH: adjustment % must post exactly the lines of its approved request', j."journalReference" USING ERRCODE = '23514';
    END IF;
  END IF;
END;
$$;

-- ── 8. Fail-closed evidence placeholders (replaced by docs/admin/sql/ADMIN_A4A5_AUTHZ_GUARDS.sql) ─────────────────
CREATE TRIGGER "zz_authz_evidence_guard" BEFORE INSERT ON "investment_redemptions" FOR EACH ROW EXECUTE FUNCTION "admin_a4a5_authz_guard_pending"();
CREATE TRIGGER "zz_authz_evidence_guard" BEFORE INSERT ON "investment_rollovers" FOR EACH ROW EXECUTE FUNCTION "admin_a4a5_authz_guard_pending"();
