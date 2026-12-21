import { Prisma } from '@prisma/client';
import { cleanA4A5Tables } from './a4a5-cleanup';
import { cleanA7Tables } from './a7-cleanup';
import { cleanA8A9Tables } from './a8a9-cleanup';

/**
 * Phase A3 — synthetic test cleanup ONLY (called from the identity-verified cleanDatabase / cleanAdminTables
 * transactions on the isolated starfetch_test database). The A3 tables are append-only / delete-refusing by design and
 * reference users, portfolios and approval requests with RESTRICT, so they are emptied first, with their integrity
 * triggers disabled inside the SAME transaction (ALTER TABLE takes an ACCESS EXCLUSIVE lock; nothing can slip past).
 * Production code paths never disable these triggers.
 */
const A3_GUARDS: ReadonlyArray<readonly [string, string]> = [
  ['investment_accounts', 'investment_accounts_integrity'],
  ['investment_accounts', 'investment_accounts_no_truncate'],
  ['investment_account_quarantine', 'investment_account_quarantine_integrity'],
  ['investment_account_backfill_runs', 'investment_account_backfill_runs_integrity'],
  ['investor_deactivations', 'investor_deactivations_integrity'],
  ['bank_account_records', 'bank_account_records_integrity'],
  ['portfolios', 'portfolios_account_link_integrity'],
  ['portfolios', 'zz_authz_evidence_guard'],
];

export async function cleanA3Tables(tx: Prisma.TransactionClient): Promise<void> {
  const present = await tx.$queryRaw<Array<{ ok: boolean }>>`SELECT to_regclass('public.investment_accounts') IS NOT NULL AS ok`;
  if (!present[0]?.ok) return;
  // Phase A7 rows reference users, staff, approvals and products (RESTRICT): emptied before everything else.
  await cleanA8A9Tables(tx);
  await cleanA7Tables(tx);
  // Phase A4/A5 rows reference A3 accounts and bank records (RESTRICT): emptied first.
  await cleanA4A5Tables(tx);
  for (const [table, trigger] of A3_GUARDS) await tx.$executeRawUnsafe(`ALTER TABLE "${table}" DISABLE TRIGGER "${trigger}"`);
  await tx.$executeRawUnsafe(`UPDATE "portfolios" SET "investmentAccountId" = NULL, "authzEvidence" = NULL WHERE "investmentAccountId" IS NOT NULL OR "authzEvidence" IS NOT NULL`);
  await tx.$executeRawUnsafe(`DELETE FROM "bank_account_records"`);
  await tx.$executeRawUnsafe(`DELETE FROM "investment_account_quarantine"`);
  await tx.$executeRawUnsafe(`DELETE FROM "investor_deactivations"`);
  await tx.$executeRawUnsafe(`DELETE FROM "investment_accounts"`);
  await tx.$executeRawUnsafe(`DELETE FROM "investment_account_backfill_runs"`);
  for (const [table, trigger] of A3_GUARDS) await tx.$executeRawUnsafe(`ALTER TABLE "${table}" ENABLE TRIGGER "${trigger}"`);
}
