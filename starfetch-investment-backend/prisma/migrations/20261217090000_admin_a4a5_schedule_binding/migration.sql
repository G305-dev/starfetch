-- Phase A4/A5 0.5.1 erratum — additive migration 28 (migrations 1–27 are unchanged; 27 was published in 0.5.0).
--
-- Closes acceptance finding 2a: the maturity schedule recorded when an investment is booked, or when a rollover creates
-- its new investment, was not bound by the database to the immutable term version. With otherwise valid evidence and a
-- matching journal, a wrong expectedReturnMinor (NULL or one kobo off), a different calculationPolicyCode, or a
-- self-consistent but shifted start / due date could have been recorded, and the maturity UPDATE guard would then have
-- kept the wrong figures. This migration adds two narrow BEFORE triggers that recompute the schedule from
--   * the immutable product term version (tenorDays, annualRateBps, calculationPolicyCode),
--   * the approval that books it (its executedAt — the application clock of the approving transaction), and
--   * for a rollover, the rollover record (valueDate) and the new investment (startDate / maturityDate / bookedAt),
-- using a4a5_interest_minor() (migration 27; same rule as a4a5-interest.ts: ACT/365, ACT/360, ACT/366-leap split at
-- 1 January; HALF_UP for the 0.5.0 codes, FLOOR for NULL / the 0.4.0 codes — identical to the legacy synthetic rule).
-- The interest-period schedule of a periodic product is not changed: the maturity's expectedReturnMinor stays the
-- life-time interest of the term (the periods track what was paid; the PARTIAL reschedule path of migration 27 already
-- recomputes it with the same function).
--
-- Order of evaluation (BEFORE triggers fire alphabetically): investment_maturities_integrity → *_terms_binding →
-- zz_authz_evidence_guard; investments_integrity → investments_terms_binding → zz_authz_evidence_guard. Both triggers
-- read only investments, investment_maturities, investment_rollovers, product_term_versions and admin_approval_requests,
-- and only for an INSERT of a maturity or a FUNDED → BOOKED transition — paths written by the application role alone.
-- No CLI / auditor path (A2 emergency recovery, monitor, reconcile) reaches them. No grant is changed.

CREATE FUNCTION "investment_maturities_terms_binding"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  i RECORD;
  t RECORD;
  r RECORD;
  executed TIMESTAMPTZ(3);
  start_date DATE;
BEGIN
  IF TG_OP <> 'INSERT' THEN
    RETURN NEW;
  END IF;
  SELECT * INTO i FROM "investments" WHERE "id" = NEW."investmentId";
  -- Only the two creation paths that migration 27 admits (its integrity trigger refuses every other one first).
  IF i."id" IS NULL OR NOT (i."status" = 'FUNDED' OR (i."status" = 'BOOKED' AND i."rolledOverFromInvestmentId" IS NOT NULL)) THEN
    RETURN NEW;
  END IF;
  SELECT * INTO t FROM "product_term_versions" WHERE "id" = i."productTermVersionId";
  SELECT ar."executedAt" INTO executed FROM "admin_approval_requests" ar
   WHERE ar."id" = NEW."scheduleApprovalId" AND ar."status" = 'APPROVED';
  IF t."id" IS NULL OR t."tenorDays" IS NULL OR t."annualRateBps" IS NULL OR executed IS NULL THEN
    RAISE EXCEPTION 'SCHEDULE_TERMS_MISMATCH: maturity of % needs its term tenor / rate and an executed scheduling approval', i."id"
      USING ERRCODE = '23514';
  END IF;
  -- The schedule starts on the UTC date of the approving transaction (booking: utcDate(now); rollover: quote valueDate).
  start_date := (executed AT TIME ZONE 'UTC')::date;
  IF i."status" = 'BOOKED' THEN
    SELECT * INTO r FROM "investment_rollovers" WHERE "newInvestmentId" = i."id" AND "approvalRequestId" = NEW."scheduleApprovalId";
    IF r."id" IS NULL OR r."valueDate" <> start_date OR i."startDate" IS DISTINCT FROM start_date
       OR i."bookedAt" IS DISTINCT FROM executed OR i."maturityDate" IS DISTINCT FROM start_date + t."tenorDays" THEN
      RAISE EXCEPTION 'SCHEDULE_TERMS_MISMATCH: rolled-over investment % starts on the rollover value date, the approval date (expected %)', i."id", start_date
        USING ERRCODE = '23514';
    END IF;
  END IF;
  IF NEW."dueDate" <> start_date + t."tenorDays"
     OR NEW."calculationPolicyCode" IS DISTINCT FROM t."calculationPolicyCode"
     OR NEW."expectedReturnMinor" IS DISTINCT FROM
        "a4a5_interest_minor"(t."calculationPolicyCode", NEW."principalMinor", t."annualRateBps", start_date, start_date + t."tenorDays") THEN
    RAISE EXCEPTION 'SCHEDULE_TERMS_MISMATCH: maturity of % must record the term policy, due date and expected return (due %, policy %, expected %)',
      i."id", start_date + t."tenorDays", coalesce(t."calculationPolicyCode", 'NULL (legacy floor)'),
      "a4a5_interest_minor"(t."calculationPolicyCode", NEW."principalMinor", t."annualRateBps", start_date, start_date + t."tenorDays")
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "investment_maturities_terms_binding" BEFORE INSERT ON "investment_maturities"
  FOR EACH ROW EXECUTE FUNCTION "investment_maturities_terms_binding"();

CREATE FUNCTION "investments_terms_binding"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  t RECORD;
  m RECORD;
  executed TIMESTAMPTZ(3);
BEGIN
  IF TG_OP <> 'UPDATE' THEN
    RETURN NEW;
  END IF;
  IF NEW."status" = 'BOOKED' AND OLD."status" = 'FUNDED' THEN
    SELECT * INTO t FROM "product_term_versions" WHERE "id" = NEW."productTermVersionId";
    SELECT ar."executedAt" INTO executed FROM "admin_approval_requests" ar
     WHERE ar."id" = NEW."bookingApprovalId" AND ar."status" = 'APPROVED' AND ar."action" = 'INVESTMENT_BOOK';
    SELECT * INTO m FROM "investment_maturities" WHERE "investmentId" = NEW."id";
    IF t."id" IS NULL OR t."tenorDays" IS NULL OR executed IS NULL OR m."id" IS NULL
       OR NEW."bookedAt" IS DISTINCT FROM executed
       OR NEW."startDate" IS DISTINCT FROM (executed AT TIME ZONE 'UTC')::date
       OR NEW."maturityDate" IS DISTINCT FROM NEW."startDate" + t."tenorDays"
       OR m."scheduleApprovalId" <> NEW."bookingApprovalId" OR m."principalMinor" <> NEW."amountInvestedMinor"
       OR m."dueDate" <> NEW."maturityDate" OR m."calculationPolicyCode" IS DISTINCT FROM t."calculationPolicyCode"
       OR m."expectedReturnMinor" IS DISTINCT FROM
          "a4a5_interest_minor"(t."calculationPolicyCode", m."principalMinor", t."annualRateBps", NEW."startDate", NEW."maturityDate") THEN
      RAISE EXCEPTION 'SCHEDULE_TERMS_MISMATCH: investment % is BOOKED on the booking approval date, for the term tenor, with its schedule (start %)',
        NEW."id", (executed AT TIME ZONE 'UTC')::date
        USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "investments_terms_binding" BEFORE UPDATE ON "investments"
  FOR EACH ROW EXECUTE FUNCTION "investments_terms_binding"();
