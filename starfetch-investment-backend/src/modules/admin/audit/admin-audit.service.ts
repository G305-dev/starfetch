import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../../infrastructure/database/prisma.service';

export type AuditActorKind = 'STAFF' | 'SYSTEM' | 'CLI' | 'BFF';
export type AuditOutcome = 'SUCCESS' | 'DENIED' | 'FAILED';

export interface AdminAuditInput {
  actorKind: AuditActorKind;
  actorStaffId?: string | null;
  sessionId?: string | null;
  action: string;
  targetType?: string | null;
  targetId?: string | null;
  outcome: AuditOutcome;
  reasonCode?: string | null;
  requestId?: string | null;
  ipClassHash?: string | null;
  details?: Record<string, unknown>;
}

type Tx = Prisma.TransactionClient | PrismaService;

/** Keys whose values must never reach the audit log, whatever the caller passes. */
const SECRET_KEY_RE = /pass(word)?|secret|token|otpauth|cookie|signature|pin|code|nonce|hash|key|authorization/i;

export function redactAuditDetails(details: unknown, depth = 0): unknown {
  if (depth > 4) return '[truncated]';
  if (Array.isArray(details)) return details.slice(0, 20).map((d) => redactAuditDetails(d, depth + 1));
  if (details && typeof details === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(details as Record<string, unknown>)) {
      out[k] = SECRET_KEY_RE.test(k) ? '[redacted]' : redactAuditDetails(v, depth + 1);
    }
    return out;
  }
  if (typeof details === 'string') return details.length > 200 ? `${details.slice(0, 200)}…` : details;
  if (typeof details === 'bigint') return details.toString();
  return details;
}

/**
 * Append-only, hash-chained admin audit (A1 item 15).
 *
 * The chain (sequence, prevHash, eventHash) is computed by the
 * `admin_audit_events_chain` BEFORE INSERT trigger under a transaction-scoped
 * advisory lock, so concurrent writers are serialised and the sequence is
 * gap-free in commit order. UPDATE/DELETE/TRUNCATE raise SQLSTATE 55000.
 *
 * `record(tx, …)` MUST be called with the same transaction client as the
 * mutation it describes: if the audit insert fails, the mutation rolls back.
 * This is tamper-EVIDENT for application paths; it is not tamper-proof against
 * the database owner (who can disable triggers). See the security test report.
 */
@Injectable()
export class AdminAuditService {
  private readonly logger = new Logger('AdminAudit');

  constructor(private readonly prisma: PrismaService) {}

  async record(tx: Tx, input: AdminAuditInput): Promise<void> {
    await tx.adminAuditEvent.create({
      data: {
        actorKind: input.actorKind,
        actorStaffId: input.actorStaffId ?? null,
        sessionId: input.sessionId ?? null,
        action: input.action,
        targetType: input.targetType ?? null,
        targetId: input.targetId ?? null,
        outcome: input.outcome,
        reasonCode: input.reasonCode ?? null,
        requestId: input.requestId ?? null,
        ipClassHash: input.ipClassHash ?? null,
        details: input.details ? (redactAuditDetails(input.details) as Prisma.InputJsonValue) : Prisma.JsonNull,
      },
    });
  }

  /**
   * For denial events that describe no mutation (failed logins, bad codes).
   * A failure to write is logged and swallowed because there is no mutation to
   * abort; the denial itself still happens.
   */
  async recordDenial(input: AdminAuditInput): Promise<void> {
    try {
      await this.record(this.prisma, input);
    } catch {
      this.logger.error(`Audit write failed for denial ${input.action}.`);
    }
  }

  /** Recomputes the chain in SQL. Returns the first broken sequence, or null when intact. */
  async verifyChain(): Promise<bigint | null> {
    const rows = await this.prisma.$queryRaw<Array<{ broken: bigint | null }>>`
      SELECT admin_audit_chain_first_break() AS broken`;
    return rows[0]?.broken ?? null;
  }
}
