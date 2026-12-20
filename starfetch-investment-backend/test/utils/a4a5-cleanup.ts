import { Prisma } from '@prisma/client';

/**
 * Phase A4/A5 — synthetic test cleanup ONLY (called from cleanA3Tables, i.e. inside the identity-verified
 * cleanDatabase / cleanAdminTables transactions on the isolated starfetch_test database). The A4/A5 tables are
 * append-only / delete-refusing by design and reference A3 accounts, staff and approval requests with RESTRICT, so they
 * are emptied first with every user trigger of the table disabled inside the SAME transaction (ALTER TABLE takes an
 * ACCESS EXCLUSIVE lock). Foreign keys stay enforced (internal triggers are not disabled). The seeded reference data
 * (ledger_accounts, ledger_currencies rows) is kept; the currency adjustment version is reset to its seed state.
 * Production code paths never disable these triggers.
 */
const A4A5_TABLES_IN_DELETE_ORDER = [
  // Operational closeout (migration 30): batches reference statement lines, journals and release decisions.
  'wht_remittance_allocations',
  'wht_remittance_batches',
  'a4a5_release_decisions',
  'reconciliation_items',
  'financial_settlements',
  'bank_statement_lines',
  'bank_statements',
  'ledger_entries',
  'ledger_positions',
  'ledger_reservations',
  'money_flow_verifications',
  'investment_interest_periods',
  'investment_redemptions',
  'investment_rollovers',
  'investment_maturities',
  'financial_transactions',
  'ledger_journals',
  'investments',
  'product_term_versions',
  'products',
  'ledger_reference_keys',
] as const;

export async function cleanA4A5Tables(tx: Prisma.TransactionClient): Promise<void> {
  const present = await tx.$queryRaw<Array<{ ok: boolean }>>`SELECT to_regclass('public.ledger_journals') IS NOT NULL AS ok`;
  if (!present[0]?.ok) return;
  // 0.5.0 tables (migration 27) only when present (pre-27 databases in upgrade rehearsals).
  const m27 = await tx.$queryRaw<Array<{ ok: boolean }>>`SELECT to_regclass('public.money_flow_verifications') IS NOT NULL AS ok`;
  const m30 = await tx.$queryRaw<Array<{ ok: boolean }>>`SELECT to_regclass('public.wht_remittance_batches') IS NOT NULL AS ok`;
  const M30_TABLES: readonly string[] = ['wht_remittance_allocations', 'wht_remittance_batches', 'a4a5_release_decisions'];
  const tables = A4A5_TABLES_IN_DELETE_ORDER.filter((t) => (m27[0]?.ok || (t !== 'money_flow_verifications' && t !== 'investment_interest_periods')) && (m30[0]?.ok || !M30_TABLES.includes(t)));
  const all = [...tables, 'ledger_currencies'];
  for (const t of all) await tx.$executeRawUnsafe(`ALTER TABLE "${t}" DISABLE TRIGGER USER`);
  // products ↔ product_term_versions reference each other (publishedTermVersionId): break the cycle first.
  await tx.$executeRawUnsafe(`UPDATE "products" SET "status" = 'DEACTIVATED', "deactivatedAt" = COALESCE("deactivatedAt", now()), "publishedTermVersionId" = NULL WHERE "publishedTermVersionId" IS NOT NULL`);
  await tx.$executeRawUnsafe(`UPDATE "ledger_currencies" SET "adjustmentVersion" = 0, "lastAdjustmentApprovalId" = NULL, "authzEvidence" = NULL`);
  // Self references (RESTRICT is checked per row): the referencing rows go first.
  await tx.$executeRawUnsafe(`DELETE FROM "reconciliation_items"`);
  await tx.$executeRawUnsafe(`DELETE FROM "financial_settlements"`);
  await tx.$executeRawUnsafe(`DELETE FROM "bank_statement_lines" WHERE "duplicateOfLineId" IS NOT NULL`);
  for (const t of tables) {
    if (t === 'ledger_journals') await tx.$executeRawUnsafe(`DELETE FROM "ledger_journals" WHERE "reversalOfJournalId" IS NOT NULL`);
    // Release decisions supersede each other (RESTRICT): newest first along each chain.
    if (t === 'a4a5_release_decisions') {
      for (let n = 0; n < 1000; n += 1) {
        const left = await tx.$executeRawUnsafe(
          `DELETE FROM "a4a5_release_decisions" d WHERE NOT EXISTS (SELECT 1 FROM "a4a5_release_decisions" c WHERE c."supersedesDecisionId" = d."id") AND d."supersedesDecisionId" IS NOT NULL`,
        );
        if (left === 0) break;
      }
    }
    // 0.4.0: a rolled-over investment's successor references it (newest first along the chain).
    if (t === 'investments') {
      for (let n = 0; n < 1000; n += 1) {
        const left = await tx.$executeRawUnsafe(
          `DELETE FROM "investments" i WHERE NOT EXISTS (SELECT 1 FROM "investments" c WHERE c."rolledOverFromInvestmentId" = i."id") AND i."rolledOverFromInvestmentId" IS NOT NULL`,
        );
        if (left === 0) break;
      }
    }
    await tx.$executeRawUnsafe(`DELETE FROM "${t}"`);
  }
  for (const t of all) await tx.$executeRawUnsafe(`ALTER TABLE "${t}" ENABLE TRIGGER USER`);
}
