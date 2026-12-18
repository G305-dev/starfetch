import { Prisma } from '@prisma/client';

/**
 * Phase A7 — synthetic test cleanup ONLY (called first from cleanA3Tables, i.e. inside the identity-verified
 * cleanDatabase / cleanAdminTables transactions on the isolated starfetch_test database). The notification tables are
 * append-only / delete-refusing by design and reference users, staff, approval requests and products with RESTRICT, so
 * they are emptied before everything else, with every user trigger of the table disabled inside the SAME transaction
 * (ALTER TABLE takes an ACCESS EXCLUSIVE lock). Foreign keys stay enforced. The migration-seeded system templates
 * (a7000000-0000-4000-8000-…) and their seeded DRAFT v1 versions (a7000000-0000-4000-8001-…) are kept and reset to the
 * seed state. Production code paths never disable these triggers.
 */
const A7_TABLES_IN_DELETE_ORDER = [
  'marketing_consent_events',
  'notification_delivery_attempts',
  'notification_deliveries',
  'notification_messages',
  'notification_events',
  'notification_settings_versions',
  'notification_request_versions',
  'notification_requests',
] as const;
const SEEDED_TEMPLATE = `"id"::text LIKE 'a7000000-0000-4000-8000-%'`;
const SEEDED_VERSION = `"id"::text LIKE 'a7000000-0000-4000-8001-%'`;

export async function cleanA7Tables(tx: Prisma.TransactionClient): Promise<void> {
  const present = await tx.$queryRaw<Array<{ ok: boolean }>>`SELECT to_regclass('public.notification_deliveries') IS NOT NULL AS ok`;
  if (!present[0]?.ok) return;
  const all = [...A7_TABLES_IN_DELETE_ORDER, 'notification_template_versions', 'notification_templates'];
  for (const t of all) await tx.$executeRawUnsafe(`ALTER TABLE "${t}" DISABLE TRIGGER USER`);
  // Retry generations reference their predecessor (RESTRICT): attempts first, then delete leaf deliveries until none remain.
  await tx.$executeRawUnsafe(`DELETE FROM "notification_delivery_attempts"`);
  for (let i = 0; i < 64; i += 1) {
    const n = await tx.$executeRawUnsafe(
      `DELETE FROM "notification_deliveries" d WHERE d."retryOfDeliveryId" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "notification_deliveries" x WHERE x."retryOfDeliveryId" = d."id")`,
    );
    if (n === 0) break;
  }
  // requests ↔ request versions reference each other: break the cycle first.
  await tx.$executeRawUnsafe(`UPDATE "notification_requests" SET "currentVersionId" = NULL, "approvedVersionId" = NULL`);
  for (const t of A7_TABLES_IN_DELETE_ORDER) await tx.$executeRawUnsafe(`DELETE FROM "${t}"`);
  await tx.$executeRawUnsafe(`UPDATE "notification_templates" SET "activeVersionId" = NULL`);
  await tx.$executeRawUnsafe(`DELETE FROM "notification_template_versions" WHERE NOT (${SEEDED_VERSION})`);
  await tx.$executeRawUnsafe(`DELETE FROM "notification_templates" WHERE NOT (${SEEDED_TEMPLATE})`);
  await tx.$executeRawUnsafe(
    `UPDATE "notification_template_versions" SET "status" = 'DRAFT', "approvalRequestId" = NULL, "approvedByStaffId" = NULL, "approvedAt" = NULL, "createdByStaffId" = NULL, "authzEvidence" = NULL`,
  );
  await tx.$executeRawUnsafe(`UPDATE "notification_templates" SET "status" = 'ACTIVE', "version" = 1, "createdByStaffId" = NULL, "authzEvidence" = NULL`);
  for (const t of all) await tx.$executeRawUnsafe(`ALTER TABLE "${t}" ENABLE TRIGGER USER`);
}
