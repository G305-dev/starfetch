/**
 * Phase A7 — audience resolution (server-side only; the client never supplies addresses). Used for the preview count
 * (staff), the approval precheck (cap) and the dispatcher fan-out (keyset pages by user id). Eligibility is evaluated
 * at the moment of the query: role INVESTOR and not deactivated; account-based rules use the individual owner or the
 * joint members (corporate accounts have no resolvable person and are excluded). Only columns granted to the
 * notification worker are read (ADMIN_A7_WORKER_PRIVILEGES.sql).
 */
import { Prisma } from '@prisma/client';
import { Audience } from './a7-rules';

type Db = { $queryRaw: Prisma.TransactionClient['$queryRaw'] };

function audienceSql(a: Audience): Prisma.Sql {
  const owners = Prisma.sql`
    SELECT a."id" AS account_id, a."status" AS status,
           CASE WHEN a."ownerKind" = 'INDIVIDUAL' THEN a."ownerUserId" ELSE m."userId" END AS user_id
      FROM "investment_accounts" a
      LEFT JOIN "joint_account_members" m ON a."ownerKind" = 'JOINT' AND m."jointAccountId" = a."ownerJointAccountId"
     WHERE a."ownerKind" IN ('INDIVIDUAL', 'JOINT')`;
  let base: Prisma.Sql;
  switch (a.kind) {
    case 'ALL_INVESTORS':
      base = Prisma.sql`SELECT o.user_id FROM (${owners}) o WHERE o.status = 'ACTIVE'`;
      break;
    case 'ACCOUNT_STATUS':
      base = Prisma.sql`SELECT o.user_id FROM (${owners}) o WHERE o.status IN (${Prisma.join(a.statuses)})`;
      break;
    case 'ACCOUNTS':
      base = Prisma.sql`SELECT o.user_id FROM (${owners}) o WHERE o.account_id IN (${Prisma.join(a.accountIds.map((id) => Prisma.sql`${id}::uuid`))})`;
      break;
    default:
      base = Prisma.sql`SELECT u0."id" AS user_id FROM "users" u0 WHERE u0."id" IN (${Prisma.join(a.userIds.map((id) => Prisma.sql`${id}::uuid`))})`;
  }
  return Prisma.sql`
    SELECT DISTINCT u."id" AS id FROM (${base}) b JOIN "users" u ON u."id" = b.user_id
     WHERE u."role" = 'INVESTOR' AND NOT EXISTS (SELECT 1 FROM "investor_deactivations" d WHERE d."userId" = u."id")`;
}

/** Number of eligible recipients now. */
export async function countAudience(db: Db, a: Audience): Promise<number> {
  const rows = await db.$queryRaw<Array<{ n: bigint }>>`SELECT count(*)::bigint AS n FROM (${audienceSql(a)}) r`;
  return Number(rows[0]?.n ?? 0n);
}

/** One keyset page of eligible recipient ids (ascending), strictly after `after`. */
export async function audiencePage(db: Db, a: Audience, after: string | null, limit: number): Promise<string[]> {
  const cursor = after ? Prisma.sql`WHERE r.id > ${after}::uuid` : Prisma.empty;
  const rows = await db.$queryRaw<Array<{ id: string }>>`SELECT r.id::text AS id FROM (${audienceSql(a)}) r ${cursor} ORDER BY r.id LIMIT ${limit}`;
  return rows.map((r) => r.id);
}
