import { Prisma } from '@prisma/client';

/**
 * Phase A8/A9 — synthetic test cleanup ONLY (called first from cleanA3Tables, i.e. inside the identity-verified
 * cleanDatabase / cleanAdminTables transactions on the isolated starfetch_test database). The A8/A9 tables are
 * append-only / delete-refusing by design and reference staff, users and approval requests with RESTRICT, so they are
 * emptied before everything else with every user trigger of the table disabled inside the SAME transaction. Foreign
 * keys stay enforced. Production code paths never disable these triggers.
 */
const A8A9_TABLES_IN_DELETE_ORDER = [
  'report_export_retrievals',
  'report_export_artifacts',
  'report_export_jobs',
  'document_access_grants',
  'support_ticket_events',
  'support_internal_notes',
  'support_messages',
  'support_tickets',
  'admin_setting_versions',
] as const;

export async function cleanA8A9Tables(tx: Prisma.TransactionClient): Promise<void> {
  const present = await tx.$queryRaw<Array<{ ok: boolean }>>`SELECT to_regclass('public.report_export_jobs') IS NOT NULL AS ok`;
  if (!present[0]?.ok) return;
  for (const t of A8A9_TABLES_IN_DELETE_ORDER) await tx.$executeRawUnsafe(`ALTER TABLE "${t}" DISABLE TRIGGER USER`);
  for (const t of A8A9_TABLES_IN_DELETE_ORDER) await tx.$executeRawUnsafe(`DELETE FROM "${t}"`);
  for (const t of A8A9_TABLES_IN_DELETE_ORDER) await tx.$executeRawUnsafe(`ALTER TABLE "${t}" ENABLE TRIGGER USER`);
}
