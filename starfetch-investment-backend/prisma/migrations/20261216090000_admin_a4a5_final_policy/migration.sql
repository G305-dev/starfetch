-- ═══════════════════════════════════════════════════════════════════════════════════════════════════════════════
-- Phase A4/A5 0.5.0-a4a5 — final commercial-policy correction (migration 27, ADDITIVE).
--
-- Management response DEC-2 (recorded 2026-12-15): actual-days interest with nearest-kobo rounding (ACT/365 default,
-- ACT/360 and leap-year 366 options), monthly / quarterly interest where approved, custom part-principal rollover,
-- withholding tax before the penalty, three distinct people for sensitive money flows. Commercial direction only:
-- production stays blocked by the policy register (PRINCIPLE_APPROVED / PENDING).
--
-- The 24 deployed migrations, migration 25 and migration 26 are unchanged. This migration:
--   1. adds IMMUTABLE exact-arithmetic helpers a4a5_round_minor / a4a5_policy_rounding / a4a5_interest_minor /
--      a4a5_add_months_clamped / a4a5_period_months (NUMERIC integer division: no floating point, no drift);
--   2. widens the calculation-policy, rollover-option and journal CHECKs and replaces every CHECK that hard-coded
--      floor + /365 with the policy-aware helpers (existing rows satisfy them unchanged: the 0.4.0 codes are FLOOR ACT/365);
--   3. adds investment_interest_periods (periodic schedule + settlement) and money_flow_verifications (insert-only
--      independent verifier record), and periodic-paid columns on maturities / rollovers, custom amount on rollovers;
--   4. replaces the maturity / redemption / rollover integrity functions and ledger_journal_check (same triggers);
--   5. adds a trigger on admin_approval_requests: a three-person money action cannot become APPROVED without a
--      verification of the same request version and payload by a third person (no role shortcut, no bypass);
--   6. installs FAIL-CLOSED evidence placeholders on the two new tables (replaced by ADMIN_A4A5_AUTHZ_GUARDS.sql).
-- Rollback: see docs/admin/ADMIN_A4_A5_RUNBOOKS.md (forward-fix preferred; the down script restores m26 objects).
-- ═══════════════════════════════════════════════════════════════════════════════════════════════════════════════

-- ── 1. Exact arithmetic helpers ─────────────────────────────────────────────────────────────────────────────────
-- num / den as an integer: FLOOR, or HALF_UP (nearest; an exact half rounds up). div() is exact integer division.
CREATE FUNCTION "a4a5_round_minor"(p_num NUMERIC, p_den NUMERIC, p_mode TEXT) RETURNS BIGINT LANGUAGE sql IMMUTABLE STRICT AS $$
  SELECT CASE WHEN p_num < 0 OR p_den <= 0 THEN NULL
              WHEN p_mode = 'HALF_UP' THEN div(2 * p_num + p_den, 2 * p_den)::bigint
              ELSE div(p_num, p_den)::bigint END
$$;

-- Rounding mode of a calculation policy code (NULL / 0.4.0 codes = FLOOR; 0.5.0 codes = HALF_UP). Mirrors CALCULATION_POLICIES.
CREATE FUNCTION "a4a5_policy_rounding"(p_code TEXT) RETURNS TEXT LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE WHEN p_code IN ('SIMPLE_ACT365_HALFUP_V2', 'SIMPLE_ACT360_HALFUP_V1', 'SIMPLE_ACT366LEAP_HALFUP_V1') THEN 'HALF_UP' ELSE 'FLOOR' END
$$;

-- Simple interest on p_principal over [p_from, p_to) under a calculation policy (same rule as a4a5-interest.ts interestMinor):
--   ACT_365 days/365 · ACT_360 days/360 · ACT_366_LEAP: split at every 1 January, leap-year days /366, other days /365.
CREATE FUNCTION "a4a5_interest_minor"(p_code TEXT, p_principal BIGINT, p_bps INTEGER, p_from DATE, p_to DATE) RETURNS BIGINT
LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE
  d INTEGER := greatest(p_to - p_from, 0);
  y INTEGER; seg_from DATE; seg_to DATE; d365 INTEGER := 0; d366 INTEGER := 0;
  num NUMERIC; den NUMERIC;
BEGIN
  IF p_principal IS NULL OR p_bps IS NULL OR p_from IS NULL OR p_to IS NULL OR p_principal < 0 OR p_bps < 0 THEN
    RETURN NULL;
  END IF;
  IF p_code = 'SIMPLE_ACT360_HALFUP_V1' THEN
    num := d; den := 360;
  ELSIF p_code = 'SIMPLE_ACT366LEAP_HALFUP_V1' THEN
    IF d > 0 THEN
      FOR y IN extract(year FROM p_from)::int .. extract(year FROM p_to - 1)::int LOOP
        seg_from := greatest(p_from, make_date(y, 1, 1));
        seg_to := least(p_to, make_date(y + 1, 1, 1));
        IF (y % 4 = 0 AND y % 100 <> 0) OR y % 400 = 0 THEN d366 := d366 + (seg_to - seg_from); ELSE d365 := d365 + (seg_to - seg_from); END IF;
      END LOOP;
    END IF;
    num := 366 * d365 + 365 * d366; den := 133590;
  ELSE
    num := d; den := 365;
  END IF;
  RETURN "a4a5_round_minor"(p_principal::numeric * p_bps * num, 10000 * den, "a4a5_policy_rounding"(p_code));
END;
$$;

-- anchor + n months, the day clamped to the month end (PostgreSQL interval arithmetic clamps; always from the ORIGINAL anchor).
CREATE FUNCTION "a4a5_add_months_clamped"(p_anchor DATE, p_months INTEGER) RETURNS DATE LANGUAGE sql IMMUTABLE STRICT AS $$
  SELECT (p_anchor + make_interval(months => p_months))::date
$$;

CREATE FUNCTION "a4a5_period_months"(p_frequency TEXT) RETURNS INTEGER LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE p_frequency WHEN 'MONTHLY' THEN 1 WHEN 'QUARTERLY' THEN 3 ELSE NULL END
$$;

-- ── 2. Term versions: 0.5.0 calculation policies + the custom rollover option ───────────────────────────────────
ALTER TABLE "product_term_versions" DROP CONSTRAINT "product_term_versions_policy", DROP CONSTRAINT "product_term_versions_rollover";
ALTER TABLE "product_term_versions"
  ADD CONSTRAINT "product_term_versions_policy" CHECK ("calculationPolicyCode" IS NULL OR "calculationPolicyCode" IN (
    'SYNTHETIC_SIMPLE_ACT365_FLOOR', 'SIMPLE_ACT365_FLOOR_V1', 'SIMPLE_ACT365_HALFUP_V2', 'SIMPLE_ACT360_HALFUP_V1', 'SIMPLE_ACT366LEAP_HALFUP_V1')),
  ADD CONSTRAINT "product_term_versions_rollover" CHECK (cardinality("rolloverOptions") <= 3
    AND "rolloverOptions" <@ ARRAY['PRINCIPAL_ONLY', 'PRINCIPAL_PLUS_NET_INTEREST', 'CUSTOM_PARTIAL_PRINCIPAL']::VARCHAR(28)[]
    AND array_position("rolloverOptions", NULL) IS NULL);

-- SUPERSEDED policy (POL-03 / DEC-2 #1): a NEW term version (insert, or a draft edit) may not select SIMPLE_ACT365_FLOOR_V1.
-- Rows that already carry it (booked / approved) are never rewritten. SEMI_ANNUAL / ANNUAL are never approved.
CREATE FUNCTION "product_term_versions_policy_050"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."calculationPolicyCode" = 'SIMPLE_ACT365_FLOOR_V1'
     AND (TG_OP = 'INSERT' OR OLD."calculationPolicyCode" IS DISTINCT FROM NEW."calculationPolicyCode") THEN
    RAISE EXCEPTION 'CALCULATION_POLICY_SUPERSEDED: SIMPLE_ACT365_FLOOR_V1 is not selectable for a new term version' USING ERRCODE = '23514';
  END IF;
  IF NEW."status" = 'APPROVED' AND NEW."interestPaymentFrequency" IN ('SEMI_ANNUAL', 'ANNUAL') THEN
    RAISE EXCEPTION 'INTEREST_FREQUENCY_NOT_SUPPORTED: % interest is not approved', NEW."interestPaymentFrequency" USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "product_term_versions_policy_050" BEFORE INSERT OR UPDATE ON "product_term_versions"
  FOR EACH ROW EXECUTE FUNCTION "product_term_versions_policy_050"();

-- ── 3. Interest periods (MONTHLY / QUARTERLY terms; DEC-2 #1, POL-19) ──────────────────────────────────────────
-- One row per INTERIM period (ends strictly before maturity), created by the booking (or the approved rollover) that
-- booked the investment. Figures are fixed only at settlement (cumulative-difference method on the outstanding principal),
-- by an approved INTEREST_PAYMENT_SETTLEMENT with its INTEREST_PAYMENT journal. Rows are never deleted.
CREATE TABLE "investment_interest_periods" (
  "id"                    UUID           NOT NULL,
  "investmentId"          UUID           NOT NULL,
  "investmentAccountId"   UUID           NOT NULL,
  "currency"              CHAR(3)        NOT NULL,
  "sequence"              INTEGER        NOT NULL,
  "periodStart"           DATE           NOT NULL,
  "periodEnd"             DATE           NOT NULL,
  "calculationPolicyCode" VARCHAR(48)    NOT NULL,
  "status"                VARCHAR(12)    NOT NULL DEFAULT 'SCHEDULED',
  "principalMinor"        BIGINT,
  "cumulativeGrossMinor"  BIGINT,
  "priorGrossMinor"       BIGINT,
  "grossInterestMinor"    BIGINT,
  "whtPolicyCode"         VARCHAR(48),
  "whtRateBps"            INTEGER,
  "cumulativeTaxMinor"    BIGINT,
  "priorTaxMinor"         BIGINT,
  "taxWithheldMinor"      BIGINT,
  "settlementJournalId"   UUID,
  "settlementApprovalId"  UUID,
  "settledAt"             TIMESTAMPTZ(3),
  "scheduleApprovalId"    UUID           NOT NULL,
  "version"               INTEGER        NOT NULL DEFAULT 1,
  "createdAt"             TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt"             TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "authzEvidence"         TEXT,
  CONSTRAINT "investment_interest_periods_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "investment_interest_periods_status" CHECK ("status" IN ('SCHEDULED', 'SETTLED')),
  CONSTRAINT "investment_interest_periods_dates" CHECK ("sequence" BETWEEN 1 AND 1200 AND "periodEnd" > "periodStart"),
  CONSTRAINT "investment_interest_periods_policy" CHECK ("calculationPolicyCode" IN (
    'SYNTHETIC_SIMPLE_ACT365_FLOOR', 'SIMPLE_ACT365_FLOOR_V1', 'SIMPLE_ACT365_HALFUP_V2', 'SIMPLE_ACT360_HALFUP_V1', 'SIMPLE_ACT366LEAP_HALFUP_V1')),
  CONSTRAINT "investment_interest_periods_scheduled_nulls" CHECK ("status" <> 'SCHEDULED' OR (
    "principalMinor" IS NULL AND "cumulativeGrossMinor" IS NULL AND "priorGrossMinor" IS NULL AND "grossInterestMinor" IS NULL
    AND "whtPolicyCode" IS NULL AND "whtRateBps" IS NULL AND "cumulativeTaxMinor" IS NULL AND "priorTaxMinor" IS NULL AND "taxWithheldMinor" IS NULL
    AND "settlementJournalId" IS NULL AND "settlementApprovalId" IS NULL AND "settledAt" IS NULL AND "version" = 1)),
  CONSTRAINT "investment_interest_periods_settled" CHECK ("status" <> 'SETTLED' OR (
    "principalMinor" BETWEEN 1 AND 999999999999999 AND "whtPolicyCode" IS NOT NULL AND "whtRateBps" BETWEEN 0 AND 10000
    AND "priorGrossMinor" >= 0 AND "priorTaxMinor" >= 0
    AND "cumulativeGrossMinor" >= "priorGrossMinor" -- the exact value is checked by the integrity trigger (needs the investment rate / start date)
    AND "grossInterestMinor" = "cumulativeGrossMinor" - "priorGrossMinor" AND "grossInterestMinor" >= 0
    AND "cumulativeTaxMinor" = "a4a5_round_minor"("cumulativeGrossMinor"::numeric * "whtRateBps", 10000, "a4a5_policy_rounding"("calculationPolicyCode"))
    AND "taxWithheldMinor" = "cumulativeTaxMinor" - "priorTaxMinor" AND "taxWithheldMinor" BETWEEN 0 AND "grossInterestMinor"
    AND "settlementJournalId" IS NOT NULL AND "settlementApprovalId" IS NOT NULL AND "settledAt" IS NOT NULL AND "version" = 2))
);
CREATE UNIQUE INDEX "investment_interest_periods_investmentId_sequence_key" ON "investment_interest_periods" ("investmentId", "sequence");
CREATE UNIQUE INDEX "investment_interest_periods_settlementApprovalId_key" ON "investment_interest_periods" ("settlementApprovalId");
CREATE UNIQUE INDEX "investment_interest_periods_settlementJournalId_key" ON "investment_interest_periods" ("settlementJournalId");
CREATE INDEX "investment_interest_periods_due_idx" ON "investment_interest_periods" ("status", "periodEnd");
ALTER TABLE "investment_interest_periods"
  ADD CONSTRAINT "investment_interest_periods_investmentId_fkey" FOREIGN KEY ("investmentId") REFERENCES "investments"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "investment_interest_periods_investmentAccountId_fkey" FOREIGN KEY ("investmentAccountId") REFERENCES "investment_accounts"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "investment_interest_periods_currency_fkey" FOREIGN KEY ("currency") REFERENCES "ledger_currencies"("code") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "investment_interest_periods_settlementJournalId_fkey" FOREIGN KEY ("settlementJournalId") REFERENCES "ledger_journals"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "investment_interest_periods_settlementApprovalId_fkey" FOREIGN KEY ("settlementApprovalId") REFERENCES "admin_approval_requests"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "investment_interest_periods_scheduleApprovalId_fkey" FOREIGN KEY ("scheduleApprovalId") REFERENCES "admin_approval_requests"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

CREATE FUNCTION "investment_interest_periods_integrity"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  i RECORD; t RECORD; mo INTEGER; principal BIGINT; prior_g BIGINT; prior_t BIGINT;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'interest periods cannot be deleted' USING ERRCODE = '55000';
  END IF;
  SELECT * INTO i FROM "investments" WHERE "id" = NEW."investmentId" FOR UPDATE;
  SELECT * INTO t FROM "product_term_versions" WHERE "id" = i."productTermVersionId";
  mo := "a4a5_period_months"(t."interestPaymentFrequency");
  IF TG_OP = 'INSERT' THEN
    -- Scheduled by the approval that booked the investment (booking, or the approved rollover that created it), on the
    -- exact calendar of its approved term version: end_k = start + k·m months (clamped), strictly before maturity.
    IF i."id" IS NULL OR i."status" <> 'BOOKED' OR i."bookingApprovalId" IS DISTINCT FROM NEW."scheduleApprovalId" OR mo IS NULL
       OR NEW."status" <> 'SCHEDULED' OR NEW."investmentAccountId" <> i."investmentAccountId" OR NEW."currency" <> i."currency"
       OR NEW."calculationPolicyCode" IS DISTINCT FROM t."calculationPolicyCode"
       OR NEW."periodEnd" <> "a4a5_add_months_clamped"(i."startDate", NEW."sequence" * mo)
       OR NEW."periodStart" <> "a4a5_add_months_clamped"(i."startDate", (NEW."sequence" - 1) * mo)
       OR NEW."periodEnd" >= i."maturityDate" THEN
      RAISE EXCEPTION 'An interest period is scheduled only by the booking of its investment, on its approved calendar' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW."id" <> OLD."id" OR NEW."investmentId" <> OLD."investmentId" OR NEW."investmentAccountId" <> OLD."investmentAccountId"
     OR NEW."currency" <> OLD."currency" OR NEW."sequence" <> OLD."sequence" OR NEW."periodStart" <> OLD."periodStart" OR NEW."periodEnd" <> OLD."periodEnd"
     OR NEW."calculationPolicyCode" <> OLD."calculationPolicyCode" OR NEW."scheduleApprovalId" <> OLD."scheduleApprovalId" OR NEW."createdAt" <> OLD."createdAt" THEN
    RAISE EXCEPTION 'Interest period % schedule is immutable', OLD."id" USING ERRCODE = '55000';
  END IF;
  IF OLD."status" <> 'SCHEDULED' OR NEW."status" <> 'SETTLED' OR NEW."version" <> OLD."version" + 1 THEN
    RAISE EXCEPTION 'Interest period % settles once (SCHEDULED → SETTLED, version + 1)', OLD."id" USING ERRCODE = '23514';
  END IF;
  -- Settlement: due (application clock of the approval), in order, on the outstanding principal, cumulative-difference figures.
  principal := i."amountInvestedMinor" - i."redeemedPrincipalMinor";
  SELECT coalesce(sum(p."grossInterestMinor"), 0), coalesce(sum(p."taxWithheldMinor"), 0) INTO prior_g, prior_t
    FROM "investment_interest_periods" p WHERE p."investmentId" = NEW."investmentId" AND p."sequence" < NEW."sequence" AND p."status" = 'SETTLED';
  IF i."status" <> 'BOOKED' OR NEW."settledAt"::date < NEW."periodEnd"
     OR EXISTS (SELECT 1 FROM "investment_interest_periods" p WHERE p."investmentId" = NEW."investmentId" AND p."sequence" < NEW."sequence" AND p."status" <> 'SETTLED')
     OR NEW."principalMinor" <> principal OR NEW."priorGrossMinor" <> prior_g OR NEW."priorTaxMinor" <> prior_t
     OR NEW."cumulativeGrossMinor" <> "a4a5_interest_minor"(NEW."calculationPolicyCode", principal, t."annualRateBps", i."startDate", NEW."periodEnd")
     OR NEW."whtPolicyCode" IS DISTINCT FROM t."withholdingTaxPolicyCode" THEN
    RAISE EXCEPTION 'INTEREST_PERIOD_NOT_DUE: interest period % settles when due, in order, at its computed figures', OLD."id" USING ERRCODE = '23514';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM "ledger_journals" j WHERE j."id" = NEW."settlementJournalId" AND j."sourceType" = 'INTEREST_PAYMENT'
                   AND j."sourceId" = NEW."id" AND j."approvalRequestId" = NEW."settlementApprovalId") THEN
    RAISE EXCEPTION 'Interest period % settles only with its INTEREST_PAYMENT journal', OLD."id" USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "investment_interest_periods_integrity" BEFORE INSERT OR UPDATE OR DELETE ON "investment_interest_periods"
  FOR EACH ROW EXECUTE FUNCTION "investment_interest_periods_integrity"();
CREATE TRIGGER "investment_interest_periods_no_truncate" BEFORE TRUNCATE ON "investment_interest_periods"
  FOR EACH STATEMENT EXECUTE FUNCTION "admin_reject_mutation"();

-- ── 3b. Maturities and rollovers: periodic interest already credited; custom rollover amount ─────────────────────
ALTER TABLE "investment_maturities"
  ADD COLUMN "periodicInterestPaidMinor" BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN "periodicTaxPaidMinor"      BIGINT NOT NULL DEFAULT 0;
ALTER TABLE "investment_maturities" DROP CONSTRAINT "investment_maturities_tax_shape";
ALTER TABLE "investment_maturities"
  ADD CONSTRAINT "investment_maturities_tax_shape" CHECK (
       ("taxableReturnMinor" IS NULL AND "taxWithheldMinor" IS NULL AND "whtRateBps" IS NULL AND "whtPolicyCode" IS NULL)
    OR ("status" IN ('SETTLED', 'ROLLED_OVER') AND "taxableReturnMinor" = "actualReturnMinor" AND "whtPolicyCode" IS NOT NULL
        AND "whtRateBps" BETWEEN 0 AND 10000
        AND "taxWithheldMinor" = "a4a5_round_minor"("taxableReturnMinor"::numeric * "whtRateBps", 10000, "a4a5_policy_rounding"("calculationPolicyCode")))),
  ADD CONSTRAINT "investment_maturities_periodic_paid" CHECK ("periodicInterestPaidMinor" >= 0 AND "periodicTaxPaidMinor" BETWEEN 0 AND "periodicInterestPaidMinor"
    AND ("status" IN ('SETTLED', 'ROLLED_OVER') OR ("periodicInterestPaidMinor" = 0 AND "periodicTaxPaidMinor" = 0))
    AND ("periodicInterestPaidMinor" = 0 OR "periodicInterestPaidMinor" <= "actualReturnMinor")
    AND ("periodicTaxPaidMinor" = 0 OR "periodicTaxPaidMinor" <= "taxWithheldMinor"));

ALTER TABLE "investment_rollovers"
  ADD COLUMN "calculationPolicyCode"     VARCHAR(48),
  ADD COLUMN "rolloverPrincipalMinor"    BIGINT,
  ADD COLUMN "periodicInterestPaidMinor" BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN "periodicTaxPaidMinor"      BIGINT NOT NULL DEFAULT 0;
ALTER TABLE "investment_rollovers" DROP CONSTRAINT "investment_rollovers_option", DROP CONSTRAINT "investment_rollovers_amounts", DROP CONSTRAINT "investment_rollovers_split";
ALTER TABLE "investment_rollovers"
  ADD CONSTRAINT "investment_rollovers_option" CHECK ("option" IN ('PRINCIPAL_ONLY', 'PRINCIPAL_PLUS_NET_INTEREST', 'CUSTOM_PARTIAL_PRINCIPAL')
    AND ("option" = 'CUSTOM_PARTIAL_PRINCIPAL') = ("rolloverPrincipalMinor" IS NOT NULL)),
  ADD CONSTRAINT "investment_rollovers_policy" CHECK ("calculationPolicyCode" IS NULL OR "calculationPolicyCode" IN (
    'SYNTHETIC_SIMPLE_ACT365_FLOOR', 'SIMPLE_ACT365_FLOOR_V1', 'SIMPLE_ACT365_HALFUP_V2', 'SIMPLE_ACT360_HALFUP_V1', 'SIMPLE_ACT366LEAP_HALFUP_V1')),
  -- Life-time figures: tax = round(gross × rate) under the source policy rounding (NULL = 0.4.0 rows = FLOOR).
  ADD CONSTRAINT "investment_rollovers_amounts" CHECK ("sourcePrincipalMinor" BETWEEN 1 AND 999999999999999 AND "grossInterestMinor" >= 0
    AND "whtRateBps" BETWEEN 0 AND 10000 AND "taxableInterestMinor" = "grossInterestMinor"
    AND "taxWithheldMinor" = "a4a5_round_minor"("taxableInterestMinor"::numeric * "whtRateBps", 10000, "a4a5_policy_rounding"("calculationPolicyCode"))
    AND "taxWithheldMinor" <= "grossInterestMinor"
    AND "periodicInterestPaidMinor" BETWEEN 0 AND "grossInterestMinor" AND "periodicTaxPaidMinor" BETWEEN 0 AND "taxWithheldMinor"
    AND "taxWithheldMinor" - "periodicTaxPaidMinor" <= "grossInterestMinor" - "periodicInterestPaidMinor"),
  -- Split of what this rollover settles (life-time − periodic already credited): new principal + investor cash.
  ADD CONSTRAINT "investment_rollovers_split" CHECK (
    "newPrincipalMinor" = CASE "option" WHEN 'PRINCIPAL_ONLY' THEN "sourcePrincipalMinor"
                                        WHEN 'PRINCIPAL_PLUS_NET_INTEREST' THEN "sourcePrincipalMinor" + ("grossInterestMinor" - "periodicInterestPaidMinor") - ("taxWithheldMinor" - "periodicTaxPaidMinor")
                                        ELSE "rolloverPrincipalMinor" END
    AND ("rolloverPrincipalMinor" IS NULL OR "rolloverPrincipalMinor" BETWEEN 1 AND "sourcePrincipalMinor")
    AND "cashCreditMinor" = "sourcePrincipalMinor" + ("grossInterestMinor" - "periodicInterestPaidMinor") - ("taxWithheldMinor" - "periodicTaxPaidMinor") - "newPrincipalMinor"
    AND "newPrincipalMinor" BETWEEN 1 AND 999999999999999 AND "cashCreditMinor" >= 0);

-- ── 3c. Redemptions: policy-aware arithmetic; WHT on gross interest before the penalty for 0.5.0 policies ──────────
ALTER TABLE "investment_redemptions"
  DROP CONSTRAINT "investment_redemptions_policy", DROP CONSTRAINT "investment_redemptions_interest", DROP CONSTRAINT "investment_redemptions_penalty",
  DROP CONSTRAINT "investment_redemptions_taxable", DROP CONSTRAINT "investment_redemptions_tax";
ALTER TABLE "investment_redemptions"
  ADD CONSTRAINT "investment_redemptions_policy" CHECK ("calculationPolicyCode" IN (
    'SYNTHETIC_SIMPLE_ACT365_FLOOR', 'SIMPLE_ACT365_FLOOR_V1', 'SIMPLE_ACT365_HALFUP_V2', 'SIMPLE_ACT360_HALFUP_V1', 'SIMPLE_ACT366LEAP_HALFUP_V1')),
  ADD CONSTRAINT "investment_redemptions_interest" CHECK ("accruedInterestMinor" = "a4a5_interest_minor"("calculationPolicyCode", "principalMinor", "annualRateBps",
                                                                                                    "valueDate" - "daysElapsed", "valueDate")),
  ADD CONSTRAINT "investment_redemptions_penalty" CHECK ("penaltyMinor" = "a4a5_round_minor"("accruedInterestMinor"::numeric * "penaltyBps", 10000, "a4a5_policy_rounding"("calculationPolicyCode"))),
  -- The base is chosen by the WHT policy resolution (DEC-2 #3: gross interest before the penalty for WHT_10PCT_V1).
  ADD CONSTRAINT "investment_redemptions_taxable" CHECK ("taxableInterestMinor" IN ("accruedInterestMinor", "accruedInterestMinor" - "penaltyMinor")),
  ADD CONSTRAINT "investment_redemptions_tax" CHECK ("taxWithheldMinor" = "a4a5_round_minor"("taxableInterestMinor"::numeric * "whtRateBps", 10000, "a4a5_policy_rounding"("calculationPolicyCode")));

-- ── 4. Maturity integrity (replaces m26; same trigger): policy-aware reschedule, periodic interest already credited ──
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
       OR NEW."currency" <> i."currency" OR NEW."principalMinor" <> i."requestedAmountMinor" OR NEW."taxWithheldMinor" IS NOT NULL
       OR NEW."periodicInterestPaidMinor" <> 0 OR NEW."periodicTaxPaidMinor" <> 0 THEN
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
       OR NEW."expectedReturnMinor" IS DISTINCT FROM "a4a5_interest_minor"(t."calculationPolicyCode", NEW."principalMinor", t."annualRateBps", i."startDate", i."maturityDate")
       OR NEW."periodicInterestPaidMinor" <> 0 OR NEW."periodicTaxPaidMinor" <> 0 THEN
      RAISE EXCEPTION 'Maturity % is rescheduled only by a partial redemption, with interest recomputed on the remaining principal', OLD."id" USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW."principalMinor" <> OLD."principalMinor" OR NEW."expectedReturnMinor" IS DISTINCT FROM OLD."expectedReturnMinor" THEN
    RAISE EXCEPTION 'Maturity % principal and interest are fixed when it closes', OLD."id" USING ERRCODE = '55000';
  END IF;
  -- 0.5.0: a maturity closes by settlement / rollover only after every interim interest period is SETTLED, recording exactly
  -- the periodic interest and tax already credited (the closing journal posts only the remainder: nothing is paid twice).
  IF NEW."status" IN ('SETTLED', 'ROLLED_OVER') AND (
       EXISTS (SELECT 1 FROM "investment_interest_periods" p WHERE p."investmentId" = NEW."investmentId" AND p."status" <> 'SETTLED')
       OR NEW."periodicInterestPaidMinor" <> coalesce((SELECT sum(p."grossInterestMinor") FROM "investment_interest_periods" p WHERE p."investmentId" = NEW."investmentId"), 0)
       OR NEW."periodicTaxPaidMinor" <> coalesce((SELECT sum(p."taxWithheldMinor") FROM "investment_interest_periods" p WHERE p."investmentId" = NEW."investmentId"), 0)) THEN
    RAISE EXCEPTION 'INTEREST_PERIOD_UNPAID: maturity % closes only after every interim interest period, recording what they paid', OLD."id" USING ERRCODE = '23514';
  END IF;
  IF NEW."status" = 'REDEEMED' AND (NEW."periodicInterestPaidMinor" <> 0 OR NEW."periodicTaxPaidMinor" <> 0) THEN
    RAISE EXCEPTION 'Maturity % is REDEEMED without periodic interest (POL-25)', OLD."id" USING ERRCODE = '23514';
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
       OR NEW."whtPolicyCode" IS DISTINCT FROM r."whtPolicyCode" OR NEW."periodicInterestPaidMinor" <> r."periodicInterestPaidMinor"
       OR NEW."periodicTaxPaidMinor" <> r."periodicTaxPaidMinor" OR NOT EXISTS (
         SELECT 1 FROM "ledger_journals" j WHERE j."id" = NEW."settlementJournalId" AND j."sourceType" = 'INVESTMENT_ROLLOVER' AND j."sourceId" = r."id") THEN
      RAISE EXCEPTION 'Maturity % is ROLLED_OVER only by its approved rollover and journal', OLD."id" USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

-- ── 5. Redemption integrity (replaces m26; same trigger) ──
CREATE OR REPLACE FUNCTION "investment_redemptions_integrity"() RETURNS trigger LANGUAGE plpgsql AS $$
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
  -- POL-25 (PENDING): the penalty on periodic interest already paid is undecided → no redemption after a paid period.
  IF EXISTS (SELECT 1 FROM "investment_interest_periods" p WHERE p."investmentId" = i."id" AND p."status" = 'SETTLED') THEN
    RAISE EXCEPTION 'PAID_INTEREST_PENALTY_POLICY_PENDING: investment % has periodic interest paid', i."id" USING ERRCODE = '23514';
  END IF;
  IF NEW."type" = 'PARTIAL' AND (NOT t."partialRedemptionAllowed"
       OR (t."minRedemptionMinor" IS NOT NULL AND NEW."principalMinor" < t."minRedemptionMinor")
       OR (t."minRemainingPrincipalMinor" IS NOT NULL AND NEW."outstandingAfterMinor" < t."minRemainingPrincipalMinor")) THEN
    RAISE EXCEPTION 'Partial redemption outside the approved term limits' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

-- ── 6. Rollover integrity (replaces m26; same trigger) ──
CREATE OR REPLACE FUNCTION "investment_rollovers_integrity"() RETURNS trigger LANGUAGE plpgsql AS $$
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
  IF NOT (NEW."option" = ANY (st."rolloverOptions")) OR NEW."whtPolicyCode" IS DISTINCT FROM st."withholdingTaxPolicyCode"
     OR NEW."calculationPolicyCode" IS DISTINCT FROM st."calculationPolicyCode" THEN
    RAISE EXCEPTION 'ROLLOVER_OPTION_NOT_ALLOWED: the source term version does not offer %', NEW."option" USING ERRCODE = '23514';
  END IF;
  IF n."id" IS NULL OR n."rolledOverFromInvestmentId" IS DISTINCT FROM s."id" OR n."status" <> 'BOOKED' OR n."requestedAmountMinor" <> NEW."newPrincipalMinor"
     OR n."productTermVersionId" <> NEW."targetTermVersionId" OR n."investmentAccountId" <> s."investmentAccountId" OR n."currency" <> s."currency"
     OR n."bookingApprovalId" <> NEW."approvalRequestId" THEN
    RAISE EXCEPTION 'Rollover must link the new BOOKED investment it created' USING ERRCODE = '23514';
  END IF;
  -- 0.5.0: every interim interest period is settled first, and the record carries exactly what they paid.
  IF EXISTS (SELECT 1 FROM "investment_interest_periods" p WHERE p."investmentId" = s."id" AND p."status" <> 'SETTLED')
     OR NEW."periodicInterestPaidMinor" <> coalesce((SELECT sum(p."grossInterestMinor") FROM "investment_interest_periods" p WHERE p."investmentId" = s."id"), 0)
     OR NEW."periodicTaxPaidMinor" <> coalesce((SELECT sum(p."taxWithheldMinor") FROM "investment_interest_periods" p WHERE p."investmentId" = s."id"), 0) THEN
    RAISE EXCEPTION 'INTEREST_PERIOD_UNPAID: rollover of % needs every interim interest period settled', s."id" USING ERRCODE = '23514';
  END IF;
  -- DEC-2 #2: a custom rolled-over principal stays within the target term limits.
  IF NEW."option" = 'CUSTOM_PARTIAL_PRINCIPAL' AND (NEW."rolloverPrincipalMinor" < tt."minAmountMinor"
       OR (tt."maxAmountMinor" IS NOT NULL AND NEW."rolloverPrincipalMinor" > tt."maxAmountMinor")) THEN
    RAISE EXCEPTION 'ROLLOVER_AMOUNT_INVALID: custom rollover principal outside the target term limits' USING ERRCODE = '23514';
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

-- ── 8. Journal check (replaces m26): periodic remainder on maturity / rollover, INTEREST_PAYMENT lines ──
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
    OR j."postingTemplate" IN ('MATURITY_SETTLED', 'REDEMPTION_SETTLED', 'ROLLOVER_SETTLED', 'INTEREST_PAYMENT_SETTLED')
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
         jsonb_build_object('a', '5010', 'd', 'DEBIT', 'm', m."actualReturnMinor" - m."periodicInterestPaidMinor", 'ia', NULL, 'i', m."investmentId"),
         jsonb_build_object('a', '2310', 'd', 'CREDIT', 'm', coalesce(m."taxWithheldMinor", 0) - m."periodicTaxPaidMinor", 'ia', NULL, 'i', m."investmentId"),
         jsonb_build_object('a', '2010', 'd', 'CREDIT', 'm', m."principalMinor" + (m."actualReturnMinor" - m."periodicInterestPaidMinor")
                                                               - (coalesce(m."taxWithheldMinor", 0) - m."periodicTaxPaidMinor"), 'ia', m."investmentAccountId", 'i', m."investmentId"))) THEN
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
         jsonb_build_object('a', '5010', 'd', 'DEBIT', 'm', x."grossInterestMinor" - x."periodicInterestPaidMinor", 'ia', NULL, 'i', x."sourceInvestmentId"),
         jsonb_build_object('a', '2310', 'd', 'CREDIT', 'm', x."taxWithheldMinor" - x."periodicTaxPaidMinor", 'ia', NULL, 'i', x."sourceInvestmentId"),
         jsonb_build_object('a', '2020', 'd', 'CREDIT', 'm', x."newPrincipalMinor", 'ia', x."investmentAccountId", 'i', x."newInvestmentId"),
         jsonb_build_object('a', '2010', 'd', 'CREDIT', 'm', x."cashCreditMinor", 'ia', x."investmentAccountId", 'i', x."sourceInvestmentId"))) THEN
      RAISE EXCEPTION 'Journal % does not match its rollover', j."journalReference" USING ERRCODE = '23514';
    END IF;
  ELSIF j."sourceType" = 'INTEREST_PAYMENT' THEN
    -- 0.5.0: DR 5010 period gross interest, CR 2310 period tax, CR 2010 net (investor cash only; never a bank payment).
    SELECT * INTO x FROM "investment_interest_periods" WHERE "id" = j."sourceId" AND "currency" = j."currency" AND "settlementJournalId" = j."id"
                                                       AND "settlementApprovalId" = j."approvalRequestId";
    IF x."id" IS NULL OR x."grossInterestMinor" IS NULL OR NOT "a4a5_journal_lines_equal"(p_journal, jsonb_build_array(
         jsonb_build_object('a', '5010', 'd', 'DEBIT', 'm', x."grossInterestMinor", 'ia', NULL, 'i', x."investmentId"),
         jsonb_build_object('a', '2310', 'd', 'CREDIT', 'm', x."taxWithheldMinor", 'ia', NULL, 'i', x."investmentId"),
         jsonb_build_object('a', '2010', 'd', 'CREDIT', 'm', x."grossInterestMinor" - x."taxWithheldMinor", 'ia', x."investmentAccountId", 'i', x."investmentId"))) THEN
      RAISE EXCEPTION 'Journal % does not match its interest period', j."journalReference" USING ERRCODE = '23514';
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

-- ── 9. Journals: INTEREST_PAYMENT / INTEREST_PAYMENT_SETTLED (DR 5010 / CR 2310 / CR 2010) ───────────────────────
ALTER TABLE "ledger_journals" DROP CONSTRAINT "ledger_journals_source", DROP CONSTRAINT "ledger_journals_template";
ALTER TABLE "ledger_journals"
  ADD CONSTRAINT "ledger_journals_source" CHECK ("sourceType" IN ('FINANCIAL_TRANSACTION', 'INVESTMENT_BOOKING', 'MATURITY_SETTLEMENT', 'REVERSAL', 'ADJUSTMENT',
                                                                  'INVESTMENT_REDEMPTION', 'INVESTMENT_ROLLOVER', 'INTEREST_PAYMENT')),
  ADD CONSTRAINT "ledger_journals_template" CHECK (
       ("sourceType" = 'FINANCIAL_TRANSACTION' AND "postingTemplate" IN ('DEPOSIT_SETTLED', 'WITHDRAWAL_SETTLED'))
    OR ("sourceType" = 'INVESTMENT_BOOKING' AND "postingTemplate" = 'INVESTMENT_BOOKED')
    OR ("sourceType" = 'MATURITY_SETTLEMENT' AND "postingTemplate" = 'MATURITY_SETTLED')
    OR ("sourceType" = 'REVERSAL' AND "postingTemplate" = 'REVERSAL')
    OR ("sourceType" = 'ADJUSTMENT' AND "postingTemplate" = 'ADJUSTMENT')
    OR ("sourceType" = 'INVESTMENT_REDEMPTION' AND "postingTemplate" = 'REDEMPTION_SETTLED')
    OR ("sourceType" = 'INVESTMENT_ROLLOVER' AND "postingTemplate" = 'ROLLOVER_SETTLED')
    OR ("sourceType" = 'INTEREST_PAYMENT' AND "postingTemplate" = 'INTEREST_PAYMENT_SETTLED'));

-- ── 10. Approval engine: INTEREST_PAYMENT_SETTLEMENT on investment_interest_period ───────────────────────────────
ALTER TABLE "admin_approval_requests" DROP CONSTRAINT "admin_approval_requests_action";
ALTER TABLE "admin_approval_requests" ADD CONSTRAINT "admin_approval_requests_action" CHECK ("action" IN (
  'STAFF_INVITE', 'STAFF_INVITATION_REISSUE', 'STAFF_INVITATION_REVOKE', 'STAFF_SUSPEND', 'STAFF_REINSTATE', 'STAFF_OFFBOARD',
  'STAFF_SESSIONS_REVOKE', 'STAFF_MFA_RESET', 'STAFF_RECOVERY_COMPLETE', 'STAFF_ROLE_GRANT', 'STAFF_ROLE_REVOKE', 'ROLE_DEFINITION_CHANGE',
  'INVESTOR_DEACTIVATE', 'ACCOUNT_ACTIVATE', 'ACCOUNT_AMEND', 'ACCOUNT_SUSPEND', 'ACCOUNT_CLOSE', 'BANK_DETAILS_CHANGE',
  'ACCOUNT_QUARANTINE_RESOLVE',
  'PRODUCT_APPROVE', 'PRODUCT_PUBLISH', 'PRODUCT_DEACTIVATE', 'PRODUCT_TERMS_CHANGE',
  'INVESTMENT_APPROVE', 'INVESTMENT_FUNDING_VERIFY', 'INVESTMENT_FUNDING_RELEASE', 'INVESTMENT_BOOK', 'INVESTMENT_REDEMPTION', 'INVESTMENT_ROLLOVER',
  'MATURITY_SETTLEMENT', 'INTEREST_PAYMENT_SETTLEMENT', 'TRANSACTION_APPROVE', 'TRANSACTION_SETTLE', 'TRANSACTION_REVERSE',
  'RECONCILIATION_MATCH', 'RECONCILIATION_RESOLVE', 'LEDGER_ADJUSTMENT'));
ALTER TABLE "admin_approval_requests" DROP CONSTRAINT "admin_approval_requests_target_type";
ALTER TABLE "admin_approval_requests" ADD CONSTRAINT "admin_approval_requests_target_type" CHECK ("targetType" IN (
  'staff_account', 'staff_role', 'investor_user', 'investment_account', 'account_quarantine',
  'product', 'investment', 'investment_maturity', 'investment_interest_period', 'financial_transaction', 'reconciliation_item', 'ledger_currency'));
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
  OR ("action" = 'INTEREST_PAYMENT_SETTLEMENT' AND "targetType" = 'investment_interest_period' AND "targetStaffId" IS NULL)
  OR ("action" IN ('TRANSACTION_APPROVE', 'TRANSACTION_SETTLE', 'TRANSACTION_REVERSE') AND "targetType" = 'financial_transaction' AND "targetStaffId" IS NULL)
  OR ("action" IN ('RECONCILIATION_MATCH', 'RECONCILIATION_RESOLVE') AND "targetType" = 'reconciliation_item' AND "targetStaffId" IS NULL)
  OR ("action" = 'LEDGER_ADJUSTMENT' AND "targetType" = 'ledger_currency' AND "targetStaffId" IS NULL AND "targetId" ~ '^[A-Z]{3}$'));

-- ── 11. Independent money-flow verification (DEC-2 #6 design; POL-24): initiator → verifier → approver ───────────
-- Insert-only. One verification per approval request, bound to the request's action, version and payload hash; the
-- verifier is a third person (≠ maker here; ≠ checker at approval, below). Nothing in it moves money.
CREATE TABLE "money_flow_verifications" (
  "id"                 UUID           NOT NULL,
  "approvalRequestId"  UUID           NOT NULL,
  "action"             VARCHAR(40)    NOT NULL,
  "requestVersion"     INTEGER        NOT NULL,
  "requestPayloadHash" CHAR(64)       NOT NULL,
  "makerStaffId"       UUID           NOT NULL,
  "verifierStaffId"    UUID           NOT NULL,
  "verifierSessionId"  UUID           NOT NULL,
  "reason"             TEXT           NOT NULL,
  "verifiedAt"         TIMESTAMPTZ(3) NOT NULL,
  "createdAt"          TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "authzEvidence"      TEXT,
  CONSTRAINT "money_flow_verifications_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "money_flow_verifications_action" CHECK ("action" IN ('INVESTMENT_REDEMPTION', 'INVESTMENT_ROLLOVER', 'MATURITY_SETTLEMENT',
                                                                   'INTEREST_PAYMENT_SETTLEMENT', 'TRANSACTION_REVERSE', 'LEDGER_ADJUSTMENT')),
  CONSTRAINT "money_flow_verifications_hash" CHECK ("requestPayloadHash" ~ '^[0-9a-f]{64}$'),
  CONSTRAINT "money_flow_verifications_reason" CHECK (char_length("reason") BETWEEN 8 AND 2000),
  CONSTRAINT "money_flow_verifications_independent" CHECK ("verifierStaffId" <> "makerStaffId")
);
CREATE UNIQUE INDEX "money_flow_verifications_approvalRequestId_key" ON "money_flow_verifications" ("approvalRequestId");
CREATE INDEX "money_flow_verifications_verifierStaffId_idx" ON "money_flow_verifications" ("verifierStaffId");
ALTER TABLE "money_flow_verifications"
  ADD CONSTRAINT "money_flow_verifications_approvalRequestId_fkey" FOREIGN KEY ("approvalRequestId") REFERENCES "admin_approval_requests"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "money_flow_verifications_makerStaffId_fkey" FOREIGN KEY ("makerStaffId") REFERENCES "staff_accounts"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "money_flow_verifications_verifierStaffId_fkey" FOREIGN KEY ("verifierStaffId") REFERENCES "staff_accounts"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "money_flow_verifications_verifierSessionId_fkey" FOREIGN KEY ("verifierSessionId") REFERENCES "staff_sessions"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

CREATE FUNCTION "money_flow_verifications_integrity"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  q RECORD;
BEGIN
  IF TG_OP <> 'INSERT' THEN
    RAISE EXCEPTION 'money-flow verifications are insert-only' USING ERRCODE = '55000';
  END IF;
  SELECT * INTO q FROM "admin_approval_requests" WHERE "id" = NEW."approvalRequestId" FOR UPDATE;
  IF q."id" IS NULL OR q."status" <> 'PENDING' OR q."action" <> NEW."action" OR q."version" <> NEW."requestVersion"
     OR q."payloadHash" <> NEW."requestPayloadHash" OR q."makerStaffId" IS DISTINCT FROM NEW."makerStaffId" THEN
    RAISE EXCEPTION 'APPROVAL_REQUEST_STALE: a verification binds the current version and payload of a PENDING request' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "money_flow_verifications_integrity" BEFORE INSERT OR UPDATE OR DELETE ON "money_flow_verifications"
  FOR EACH ROW EXECUTE FUNCTION "money_flow_verifications_integrity"();
CREATE TRIGGER "money_flow_verifications_no_truncate" BEFORE TRUNCATE ON "money_flow_verifications"
  FOR EACH STATEMENT EXECUTE FUNCTION "admin_reject_mutation"();

-- A three-person money action becomes APPROVED only with a verification of exactly the approved version and payload by a
-- person who is neither the maker nor the approving checker. No role, emergency or authority-key path bypasses it.
CREATE FUNCTION "admin_approval_requests_three_person"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  -- Two nested IFs on purpose: PostgreSQL checks table privileges for a whole expression before evaluating it, so the
  -- verification lookup must only be reached for the six money-flow actions. Approvals of every other action (incl. the
  -- A2 authority-key / emergency-recovery path under the CLI role, which has no access to money_flow_verifications)
  -- never touch the table.
  IF NEW."status" = 'APPROVED' AND OLD."status" IS DISTINCT FROM 'APPROVED' AND NEW."action" IN (
       'INVESTMENT_REDEMPTION', 'INVESTMENT_ROLLOVER', 'MATURITY_SETTLEMENT', 'INTEREST_PAYMENT_SETTLEMENT', 'TRANSACTION_REVERSE', 'LEDGER_ADJUSTMENT') THEN
    IF NOT EXISTS (SELECT 1 FROM "money_flow_verifications" v
                    WHERE v."approvalRequestId" = NEW."id" AND v."action" = NEW."action" AND v."requestVersion" = OLD."version"
                      AND v."requestPayloadHash" = NEW."payloadHash" AND v."makerStaffId" IS NOT DISTINCT FROM NEW."makerStaffId"
                      AND NEW."checkerStaffId" IS NOT NULL AND v."verifierStaffId" <> NEW."checkerStaffId") THEN
      RAISE EXCEPTION 'INDEPENDENT_VERIFICATION_REQUIRED: % needs a verification by a third person before approval', NEW."action" USING ERRCODE = '42501';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "admin_approval_requests_three_person" BEFORE UPDATE ON "admin_approval_requests"
  FOR EACH ROW EXECUTE FUNCTION "admin_approval_requests_three_person"();

-- ── 12. Proposed permission key money-flows.verify (POL-09; in no role baseline) and the Super Admin deny-list (29 → 30) ──
INSERT INTO "staff_permissions" ("key", "nonGrantable", "source") VALUES ('money-flows.verify', false, 'a4a5-proposed');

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
    'transactions.settle.request', 'maturities.settlement.request', 'money-flows.verify'
  ]::text[]
$$;

-- ── 13. Fail-closed evidence placeholders (replaced by docs/admin/sql/ADMIN_A4A5_AUTHZ_GUARDS.sql) ─────────────────
CREATE TRIGGER "zz_authz_evidence_guard" BEFORE INSERT OR UPDATE ON "investment_interest_periods" FOR EACH ROW EXECUTE FUNCTION "admin_a4a5_authz_guard_pending"();
CREATE TRIGGER "zz_authz_evidence_guard" BEFORE INSERT ON "money_flow_verifications" FOR EACH ROW EXECUTE FUNCTION "admin_a4a5_authz_guard_pending"();
