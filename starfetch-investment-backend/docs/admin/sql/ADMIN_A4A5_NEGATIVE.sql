-- =============================================================================
-- Starfetch Admin A4/A5 — NEGATIVE verification of the products / investments / ledger trust boundary.
-- Run CONNECTED AS each restricted role (never as the owner):
--
--   psql "$APP_DATABASE_URL"         -X -v ON_ERROR_STOP=1 -v as=app  -f docs/admin/sql/ADMIN_A4A5_NEGATIVE.sql
--   psql "$CLI_DATABASE_URL"         -X -v ON_ERROR_STOP=1 -v as=cli  -f docs/admin/sql/ADMIN_A4A5_NEGATIVE.sql
--   psql "$AUDITOR_DATABASE_URL"     -X -v ON_ERROR_STOP=1 -v as=aud  -f docs/admin/sql/ADMIN_A4A5_NEGATIVE.sql
--   psql "$PROVISIONER_DATABASE_URL" -X -v ON_ERROR_STOP=1 -v as=prov -f docs/admin/sql/ADMIN_A4A5_NEGATIVE.sql
--
-- Two kinds of check:
--   priv  — must be refused by the GRANTS (SQLSTATE 42501 insufficient_privilege / must be owner).
--   guard — the role holds the table privilege the API needs, so the refusal must come from a database guard: the
--           evidence guard (42501 AUTHZ_*), an append-only / immutability / custody trigger (55000), a business-rule
--           trigger or CHECK (23514 / 23503 / P0001). Any other error (NOT NULL 23502, unknown column, syntax) is a FAIL
--           because it would prove nothing. Rule triggers fire before the evidence guard (alphabetical BEFORE order), so a
--           forged row is often refused by the rule it violates first; both are database-enforced.
-- UPDATE guard checks need at least one row in the table; on an empty table they are reported SKIP (an UPDATE of zero
-- rows proves nothing). Each attempt runs in its own subtransaction and the script ends with ROLLBACK: nothing persists.
-- Prints one PASS/FAIL/SKIP line per check and raises an exception if any check failed. Synthetic / staging use; on
-- production it is optional (it never commits).
-- =============================================================================
\set ON_ERROR_STOP on
\if :{?as}
\else
  DO $$ BEGIN RAISE EXCEPTION 'pass -v as=app|cli|aud|prov'; END $$;
\endif
SELECT set_config('starfetch.as', :'as', false) \gset sf_discard_
BEGIN;
CREATE TEMP TABLE sf_neg (id text, who text, kind text, pattern text, needs text, stmt text) ON COMMIT DROP;
INSERT INTO sf_neg VALUES
  -- runtime app: privilege denials ------------------------------------------------------------------------------------
  ('F01 app DELETE ledger entries',               'app', 'priv', NULL, NULL, $s$DELETE FROM ledger_entries$s$),
  ('F02 app DELETE ledger journals',              'app', 'priv', NULL, NULL, $s$DELETE FROM ledger_journals$s$),
  ('F03 app UPDATE a posted entry amount',        'app', 'priv', NULL, NULL, $s$UPDATE ledger_entries SET "amountMinor" = "amountMinor" + 1$s$),
  ('F04 app UPDATE a journal',                    'app', 'priv', NULL, NULL, $s$UPDATE ledger_journals SET "postingTemplate" = 'ADJUSTMENT'$s$),
  ('F05 app TRUNCATE the ledger',                 'app', 'priv', NULL, NULL, $s$TRUNCATE ledger_entries, ledger_journals$s$),
  ('F07 app DELETE cached positions',             'app', 'priv', NULL, NULL, $s$DELETE FROM ledger_positions$s$),
  ('F08 app UPDATE a transaction amount',         'app', 'priv', NULL, NULL, $s$UPDATE financial_transactions SET "amountMinor" = 1$s$),
  ('F09 app UPDATE a transaction account',        'app', 'priv', NULL, NULL, $s$UPDATE financial_transactions SET "investmentAccountId" = gen_random_uuid()$s$),
  ('F10 app DELETE transactions',                 'app', 'priv', NULL, NULL, $s$DELETE FROM financial_transactions$s$),
  ('F11 app UPDATE settlement evidence',          'app', 'priv', NULL, NULL, $s$UPDATE financial_settlements SET "amountMinor" = 1$s$),
  ('F12 app DELETE settlement evidence',          'app', 'priv', NULL, NULL, $s$DELETE FROM financial_settlements$s$),
  ('F13 app UPDATE an imported statement line',   'app', 'priv', NULL, NULL, $s$UPDATE bank_statement_lines SET "amountMinor" = 1$s$),
  ('F14 app DELETE statements',                   'app', 'priv', NULL, NULL, $s$DELETE FROM bank_statements$s$),
  ('F15 app UPDATE the chart of accounts',        'app', 'priv', NULL, NULL, $s$UPDATE ledger_accounts SET name = 'x'$s$),
  ('F16 app INSERT a ledger currency',            'app', 'priv', NULL, NULL, $s$INSERT INTO ledger_currencies (code) VALUES ('USD')$s$),
  ('F17 app UPDATE an investment amount',         'app', 'priv', NULL, NULL, $s$UPDATE investments SET "requestedAmountMinor" = 1$s$),
  ('F18 app UPDATE a product solution',           'app', 'priv', NULL, NULL, $s$UPDATE products SET "solutionCode" = 'FIXED_NOTE'$s$),
  ('F19 app UPDATE a term content hash',          'app', 'priv', NULL, NULL, $s$UPDATE product_term_versions SET "contentHash" = repeat('0', 64)$s$),
  ('F20 app DELETE reference keys',               'app', 'priv', NULL, NULL, $s$DELETE FROM ledger_reference_keys$s$),
  ('F21 app UPDATE a reference key check value',  'app', 'priv', NULL, NULL, $s$UPDATE ledger_reference_keys SET "checkValue" = repeat('0', 64)$s$),
  ('F22 app DISABLE the ledger triggers',         'app', 'priv', NULL, NULL, $s$ALTER TABLE ledger_entries DISABLE TRIGGER USER$s$),
  ('F23 app DELETE reservations',                 'app', 'priv', NULL, NULL, $s$DELETE FROM ledger_reservations$s$),
  ('F24 app DELETE reconciliation items',         'app', 'priv', NULL, NULL, $s$DELETE FROM reconciliation_items$s$),
  -- 0.4.0: redemption / rollover records are append-only (no UPDATE / DELETE grant at all)
  ('F25 app UPDATE a redemption amount',          'app', 'priv', NULL, NULL, $s$UPDATE investment_redemptions SET "penaltyMinor" = 0$s$),
  ('F26 app DELETE redemptions',                  'app', 'priv', NULL, NULL, $s$DELETE FROM investment_redemptions$s$),
  ('F27 app UPDATE rollover consent',             'app', 'priv', NULL, NULL, $s$UPDATE investment_rollovers SET "consentReference" = 'x'$s$),
  ('F28 app DELETE rollovers',                    'app', 'priv', NULL, NULL, $s$DELETE FROM investment_rollovers$s$),
  ('F29 app UPDATE a redemption tax',             'app', 'priv', NULL, NULL, $s$UPDATE investment_redemptions SET "taxWithheldMinor" = 0$s$),
  ('F30 app rewrites the rolled-over link',       'app', 'priv', NULL, NULL, $s$UPDATE investments SET "rolledOverFromInvestmentId" = NULL$s$),
  -- 0.5.0: interest periods (no DELETE, schedule columns not updatable) and money-flow verifications (insert-only)
  ('F31 app DELETE interest periods',             'app', 'priv', NULL, NULL, $s$DELETE FROM investment_interest_periods$s$),
  ('F32 app reschedules an interest period',      'app', 'priv', NULL, NULL, $s$UPDATE investment_interest_periods SET "periodEnd" = "periodEnd" - 1$s$),
  ('F33 app re-assigns a period to another investment', 'app', 'priv', NULL, NULL, $s$UPDATE investment_interest_periods SET "investmentId" = gen_random_uuid()$s$),
  ('F34 app UPDATE a money-flow verification',    'app', 'priv', NULL, NULL, $s$UPDATE money_flow_verifications SET "verifierStaffId" = "makerStaffId"$s$),
  ('F35 app DELETE money-flow verifications',     'app', 'priv', NULL, NULL, $s$DELETE FROM money_flow_verifications$s$),
  -- runtime app: database guards (the app holds INSERT / column UPDATE for the API path) ------------------------------
  ('G00 app INSERTs a cached position',          'app', 'guard', NULL, NULL, $s$INSERT INTO ledger_positions ("investmentAccountId", currency) VALUES (gen_random_uuid(), 'NGN')$s$),
  ('G01 app forges a journal (no evidence)',      'app', 'guard', NULL, NULL, $s$INSERT INTO ledger_journals (id) VALUES (gen_random_uuid())$s$),
  ('G02 app forges a ledger entry',               'app', 'guard', NULL, NULL, $s$INSERT INTO ledger_entries (id) VALUES (gen_random_uuid())$s$),
  ('G03 app forges a transaction',                'app', 'guard', NULL, NULL, $s$INSERT INTO financial_transactions (id) VALUES (gen_random_uuid())$s$),
  ('G04 app forges settlement evidence',          'app', 'guard', NULL, NULL, $s$INSERT INTO financial_settlements (id) VALUES (gen_random_uuid())$s$),
  ('G05 app forges an investment',                'app', 'guard', NULL, NULL, $s$INSERT INTO investments (id) VALUES (gen_random_uuid())$s$),
  ('G06 app forges a maturity',                   'app', 'guard', NULL, NULL, $s$INSERT INTO investment_maturities (id) VALUES (gen_random_uuid())$s$),
  ('G07 app forges a reservation',                'app', 'guard', NULL, NULL, $s$INSERT INTO ledger_reservations (id) VALUES (gen_random_uuid())$s$),
  ('G08 app forges a product',                    'app', 'guard', NULL, NULL, $s$INSERT INTO products (id) VALUES (gen_random_uuid())$s$),
  ('G09 app forges a term version',               'app', 'guard', NULL, NULL, $s$INSERT INTO product_term_versions (id) VALUES (gen_random_uuid())$s$),
  ('G10 app forges a statement',                  'app', 'guard', NULL, NULL, $s$INSERT INTO bank_statements (id) VALUES (gen_random_uuid())$s$),
  ('G11 app forges a reconciliation item',        'app', 'guard', NULL, NULL, $s$INSERT INTO reconciliation_items (id) VALUES (gen_random_uuid())$s$),
  ('G12 app marks a transaction POSTED directly', 'app', 'guard', NULL, 'financial_transactions', $s$UPDATE financial_transactions SET status = 'POSTED', version = version + 1$s$),
  ('G13 app moves a cached position',             'app', 'guard', NULL, 'ledger_positions', $s$UPDATE ledger_positions SET "cashMinor" = "cashMinor" + 1$s$),
  ('G14 app changes approved terms',              'app', 'guard', NULL, 'product_term_versions', $s$UPDATE product_term_versions SET "annualRateBps" = 1 WHERE status = 'APPROVED'$s$),
  ('G15 app re-opens a reservation',              'app', 'guard', NULL, 'ledger_reservations', $s$UPDATE ledger_reservations SET status = 'ACTIVE', "closedAt" = NULL$s$),
  ('G16 app matches a reconciliation item',       'app', 'guard', NULL, 'reconciliation_items', $s$UPDATE reconciliation_items SET status = 'MATCHED', version = version + 1$s$),
  ('G17 app books an investment directly',        'app', 'guard', NULL, 'investments', $s$UPDATE investments SET status = 'BOOKED', version = version + 1$s$),
  ('G18 app forges a redemption',                 'app', 'guard', NULL, NULL, $s$INSERT INTO investment_redemptions (id) VALUES (gen_random_uuid())$s$),
  ('G19 app forges a rollover (no consent)',      'app', 'guard', NULL, NULL, $s$INSERT INTO investment_rollovers (id) VALUES (gen_random_uuid())$s$),
  ('G20 app inflates redeemed principal',         'app', 'guard', NULL, 'investments', $s$UPDATE investments SET "redeemedPrincipalMinor" = "redeemedPrincipalMinor" + 1, version = version + 1$s$),
  ('G21 app zeroes a settled maturity tax',       'app', 'guard', NULL, 'investment_maturities', $s$UPDATE investment_maturities SET "taxWithheldMinor" = 0, version = version + 1$s$),
  ('G22 app reschedules a maturity principal',    'app', 'guard', NULL, 'investment_maturities', $s$UPDATE investment_maturities SET "principalMinor" = "principalMinor" + 1, version = version + 1$s$),
  ('G23 app enables flexible interest frequency', 'app', 'guard', NULL, 'product_term_versions', $s$UPDATE product_term_versions SET "interestPaymentFrequency" = 'MONTHLY' WHERE status = 'APPROVED'$s$),
  ('G24 app forges an interest period',           'app', 'guard', NULL, NULL, $s$INSERT INTO investment_interest_periods (id) VALUES (gen_random_uuid())$s$),
  ('G25 app forges a money-flow verification',    'app', 'guard', NULL, NULL, $s$INSERT INTO money_flow_verifications (id) VALUES (gen_random_uuid())$s$),
  ('G26 app settles an interest period directly', 'app', 'guard', NULL, 'investment_interest_periods', $s$UPDATE investment_interest_periods SET status = 'SETTLED', version = version + 1$s$),
  ('G27 app inflates the periodic interest paid', 'app', 'guard', NULL, 'investment_maturities', $s$UPDATE investment_maturities SET "periodicInterestPaidMinor" = "periodicInterestPaidMinor" + 1, version = version + 1$s$),
  -- admin CLI, auditor, A3 provisioner: no direct access to any A4/A5 table ---------------------------------------
  ('H01 cli SELECT ledger entries',               'cli', 'priv', NULL, NULL, $s$SELECT count(*) FROM ledger_entries$s$),
  ('H02 cli INSERT a transaction',                'cli', 'priv', NULL, NULL, $s$INSERT INTO financial_transactions (id) VALUES (gen_random_uuid())$s$),
  ('H03 cli UPDATE positions',                    'cli', 'priv', NULL, NULL, $s$UPDATE ledger_positions SET "cashMinor" = 0$s$),
  ('H04 cli SELECT statement lines',              'cli', 'priv', NULL, NULL, $s$SELECT count(*) FROM bank_statement_lines$s$),
  ('H05 cli SELECT redemptions',                  'cli', 'priv', NULL, NULL, $s$SELECT count(*) FROM investment_redemptions$s$),
  ('H06 cli INSERT a rollover',                   'cli', 'priv', NULL, NULL, $s$INSERT INTO investment_rollovers (id) VALUES (gen_random_uuid())$s$),
  ('H07 cli SELECT interest periods',             'cli', 'priv', NULL, NULL, $s$SELECT count(*) FROM investment_interest_periods$s$),
  ('H08 cli INSERT a money-flow verification',    'cli', 'priv', NULL, NULL, $s$INSERT INTO money_flow_verifications (id) VALUES (gen_random_uuid())$s$),
  ('I01 aud SELECT ledger entries (functions only)', 'aud', 'priv', NULL, NULL, $s$SELECT count(*) FROM ledger_entries$s$),
  ('I02 aud SELECT transactions',                 'aud', 'priv', NULL, NULL, $s$SELECT count(*) FROM financial_transactions$s$),
  ('I03 aud SELECT settlement evidence',          'aud', 'priv', NULL, NULL, $s$SELECT count(*) FROM financial_settlements$s$),
  ('I04 aud INSERT a journal',                    'aud', 'priv', NULL, NULL, $s$INSERT INTO ledger_journals (id) VALUES (gen_random_uuid())$s$),
  ('I05 aud SELECT reference keys',               'aud', 'priv', NULL, NULL, $s$SELECT count(*) FROM ledger_reference_keys$s$),
  ('I06 aud SELECT rollover consent',             'aud', 'priv', NULL, NULL, $s$SELECT count(*) FROM investment_rollovers$s$),
  ('I07 aud SELECT interest periods',             'aud', 'priv', NULL, NULL, $s$SELECT count(*) FROM investment_interest_periods$s$),
  ('I08 aud SELECT money-flow verifications',     'aud', 'priv', NULL, NULL, $s$SELECT count(*) FROM money_flow_verifications$s$),
  ('J01 prov SELECT ledger entries',              'prov', 'priv', NULL, NULL, $s$SELECT count(*) FROM ledger_entries$s$),
  ('J02 prov INSERT a transaction',               'prov', 'priv', NULL, NULL, $s$INSERT INTO financial_transactions (id) VALUES (gen_random_uuid())$s$),
  ('J03 prov UPDATE investments',                 'prov', 'priv', NULL, NULL, $s$UPDATE investments SET status = 'BOOKED'$s$),
  ('J04 prov INSERT a product',                   'prov', 'priv', NULL, NULL, $s$INSERT INTO products (id) VALUES (gen_random_uuid())$s$),
  ('J05 prov INSERT a redemption',                'prov', 'priv', NULL, NULL, $s$INSERT INTO investment_redemptions (id) VALUES (gen_random_uuid())$s$),
  ('J06 prov INSERT a money-flow verification',   'prov', 'priv', NULL, NULL, $s$INSERT INTO money_flow_verifications (id) VALUES (gen_random_uuid())$s$),
  ('J07 prov SELECT interest periods',            'prov', 'priv', NULL, NULL, $s$SELECT count(*) FROM investment_interest_periods$s$);

DO $$
DECLARE
  n record; ok int := 0; skipped int := 0; bad text[] := '{}'; has_rows boolean;
BEGIN
  FOR n IN SELECT * FROM sf_neg WHERE who = current_setting('starfetch.as') ORDER BY id LOOP
    IF n.needs IS NOT NULL THEN
      EXECUTE format('SELECT EXISTS (SELECT 1 FROM %I)', n.needs) INTO has_rows;
      IF NOT has_rows THEN skipped := skipped + 1; RAISE NOTICE 'SKIP %: % is empty (an UPDATE of zero rows proves nothing)', n.id, n.needs; CONTINUE; END IF;
    END IF;
    BEGIN
      EXECUTE n.stmt;
      bad := bad || format('%s: ALLOWED', n.id);
      RAISE NOTICE 'FAIL %: statement was ALLOWED', n.id;
    EXCEPTION
      WHEN insufficient_privilege THEN
        IF n.kind = 'priv' AND SQLERRM !~ '^AUTHZ_' THEN ok := ok + 1; RAISE NOTICE 'PASS %: denied by grants (42501)', n.id;
        ELSIF n.kind = 'guard' AND SQLERRM ~ '^AUTHZ_' THEN ok := ok + 1; RAISE NOTICE 'PASS %: refused by the guard (%: %)', n.id, SQLSTATE, left(SQLERRM, 90);
        ELSE bad := bad || format('%s: %s %s', n.id, SQLSTATE, SQLERRM); RAISE NOTICE 'FAIL %: % (%), unexpected refusal kind', n.id, SQLSTATE, SQLERRM;
        END IF;
      WHEN OTHERS THEN
        IF n.kind = 'guard' AND SQLSTATE IN ('55000', '23514', '23503', 'P0001') THEN ok := ok + 1; RAISE NOTICE 'PASS %: refused by the guard (%: %)', n.id, SQLSTATE, left(SQLERRM, 90);
        ELSE bad := bad || format('%s: %s %s', n.id, SQLSTATE, SQLERRM); RAISE NOTICE 'FAIL %: % (%), not the expected refusal', n.id, SQLSTATE, SQLERRM;
        END IF;
    END;
  END LOOP;
  IF ok = 0 THEN RAISE EXCEPTION 'no checks ran for -v as=%', current_setting('starfetch.as'); END IF;
  IF array_length(bad, 1) IS NOT NULL THEN RAISE EXCEPTION 'A4A5_NEGATIVE_FAILED (%):%', array_length(bad, 1), E'\n  - ' || array_to_string(bad, E'\n  - '); END IF;
  RAISE NOTICE 'A4A5_NEGATIVE_OK: % refusals verified, % skipped (empty tables) for %', ok, skipped, current_user;
END
$$;
ROLLBACK;
