import { Injectable } from '@nestjs/common';
import { Holding, Prisma, Transaction } from '@prisma/client';
import { PrismaService } from '../../infrastructure/database/prisma.service';
import { TransactionsQueryDto } from './dto/transactions-query.dto';

/** Contract shape (Phase 2D) — stored values only, never market logic. */
export interface HoldingView {
  id: string;
  instrumentLabel: string;
  quantity: string | null;
  valueMinor: number;
  currency: string;
  asOf: string;
  isDemo: false; // no demo/fake data exists in the system
}

export interface PortfolioView {
  currency: string;
  totalValueMinor: number;
  holdingCount: number;
  /** Stays null until an APPROVED return/cost-basis calculation exists. */
  totalReturnMinor: null;
  holdings: HoldingView[];
}

export interface TransactionView {
  id: string;
  type: string;
  status: string;
  amountMinor: number;
  currency: string;
  description: string | null;
  occurredAt: string;
}

export const PORTFOLIO_CURRENCY = 'NGN';

// Reused by Joint reads (Phase 3B Step 3) so row serialization stays byte-identical.
export function toHoldingView(h: Holding): HoldingView {
  return {
    id: h.id,
    instrumentLabel: h.instrumentLabel,
    quantity: h.quantity === null ? null : h.quantity.toString(), // Decimal → string
    valueMinor: Number(h.valueMinor),
    currency: h.currency,
    asOf: h.asOf.toISOString(),
    isDemo: false,
  };
}

export function toTransactionView(t: Transaction): TransactionView {
  return {
    id: t.id,
    type: t.type,
    status: t.status,
    amountMinor: Number(t.amountMinor),
    currency: t.currency,
    description: t.description,
    occurredAt: t.occurredAt.toISOString(),
  };
}

/**
 * Investor dashboard reads (Phase 2D). Ownership comes EXCLUSIVELY from the
 * authenticated principal. A missing Portfolio row is a NORMAL state for new
 * investors — we return a real empty dashboard, never seeded/fake records.
 * totalValueMinor aggregates STORED holding values only; no market valuation,
 * rates, yields, fees, performance or returns logic exists here.
 */
@Injectable()
export class DashboardService {
  constructor(private readonly prisma: PrismaService) {}

  async getPortfolio(userId: string): Promise<PortfolioView> {
    const portfolio = await this.prisma.portfolio.findUnique({
      where: { userId },
      include: { holdings: { orderBy: { asOf: 'desc' } } },
    });

    // Phase A4/A5 (D-15): BOOKED investments of the linked A3 account, projected at read time from the committed
    // ledger state (book value = booked principal; no valuation). Legacy holdings stay untouched.
    const booked = portfolio?.investmentAccountId ? await this.bookedHoldings(portfolio.investmentAccountId) : [];
    if (!portfolio || (portfolio.holdings.length === 0 && booked.length === 0)) {
      return {
        currency: PORTFOLIO_CURRENCY,
        totalValueMinor: 0,
        holdingCount: 0,
        totalReturnMinor: null,
        holdings: (portfolio?.holdings ?? []).map(toHoldingView),
      };
    }

    const legacy = portfolio.holdings.map(toHoldingView);
    const holdings = booked.length ? [...legacy, ...booked].sort((a, b) => (a.asOf < b.asOf ? 1 : a.asOf > b.asOf ? -1 : 0)) : legacy;
    const total = portfolio.holdings.reduce((sum, h) => sum + h.valueMinor, BigInt(0)) + booked.reduce((sum, h) => sum + BigInt(h.valueMinor), BigInt(0));
    return {
      currency: PORTFOLIO_CURRENCY,
      totalValueMinor: Number(total),
      holdingCount: holdings.length,
      totalReturnMinor: null,
      holdings,
    };
  }

  /** D-15 holdings: BOOKED investments (id = investment id, valueMinor = booked principal, quantity null, asOf = booking). */
  private async bookedHoldings(investmentAccountId: string): Promise<HoldingView[]> {
    const rows = await this.prisma.investment.findMany({
      where: { investmentAccountId, status: 'BOOKED', currency: PORTFOLIO_CURRENCY },
      orderBy: [{ bookedAt: 'desc' }, { id: 'desc' }],
      select: { id: true, productId: true, amountInvestedMinor: true, currency: true, bookedAt: true },
    });
    if (!rows.length) return [];
    const products = await this.prisma.product.findMany({ where: { id: { in: [...new Set(rows.map((r) => r.productId))] } }, select: { id: true, name: true } });
    const name = new Map(products.map((p) => [p.id, p.name]));
    return rows
      .filter((r) => r.amountInvestedMinor !== null && r.bookedAt !== null)
      .map((r) => ({
        id: r.id,
        instrumentLabel: name.get(r.productId) ?? 'Investment',
        quantity: null,
        valueMinor: Number(r.amountInvestedMinor),
        currency: r.currency,
        asOf: r.bookedAt!.toISOString(),
        isDemo: false as const,
      }));
  }

  async getTransactions(
    userId: string,
    query: TransactionsQueryDto,
  ): Promise<{ data: TransactionView[]; meta: { page: number; pageSize: number; total: number } }> {
    const { page, pageSize } = query;
    const portfolio = await this.prisma.portfolio.findUnique({
      where: { userId },
      select: { id: true, investmentAccountId: true },
    });

    if (!portfolio) {
      return { data: [], meta: { page, pageSize, total: 0 } };
    }

    if (portfolio.investmentAccountId) {
      // Phase A4/A5 (D-15): POSTED / REVERSED deposits and withdrawals of the linked A3 account, merged with the legacy
      // rows in one `occurredAt desc, id desc` order and total (read time; drafts, pending and failed never shown).
      const acct = portfolio.investmentAccountId;
      const ledgerWhere = Prisma.sql`ft."investmentAccountId" = ${acct}::uuid AND ft."status" IN ('POSTED', 'REVERSED') AND ft."occurredAt" IS NOT NULL`;
      const [counts, merged] = await Promise.all([
        this.prisma.$queryRaw<Array<{ legacy: bigint; ledger: bigint }>>`
          SELECT (SELECT count(*) FROM "transactions" WHERE "portfolioId" = ${portfolio.id}::uuid) AS legacy,
                 (SELECT count(*) FROM "financial_transactions" ft WHERE ${ledgerWhere}) AS ledger`,
        this.prisma.$queryRaw<Array<{ id: string; type: string; status: string; amountMinor: bigint; currency: string; description: string | null; occurredAt: Date }>>`
          SELECT x.* FROM (
            SELECT t."id", t."type", t."status", t."amountMinor", t."currency", t."description", t."occurredAt"
              FROM "transactions" t WHERE t."portfolioId" = ${portfolio.id}::uuid
            UNION ALL
            SELECT ft."id", ft."type", ft."status", CASE ft."type" WHEN 'DEPOSIT' THEN ft."amountMinor" ELSE -ft."amountMinor" END,
                   ft."currency"::text, NULL::text, (ft."occurredAt" AT TIME ZONE 'UTC')::timestamp(3)
              FROM "financial_transactions" ft WHERE ${ledgerWhere}
          ) x ORDER BY x."occurredAt" DESC, x."id" DESC LIMIT ${pageSize} OFFSET ${(page - 1) * pageSize}`,
      ]);
      const total = Number(counts[0]?.legacy ?? 0) + Number(counts[0]?.ledger ?? 0);
      return {
        data: merged.map((t) => ({
          id: t.id,
          type: t.type,
          status: t.status,
          amountMinor: Number(t.amountMinor),
          currency: t.currency,
          description: t.description,
          occurredAt: t.occurredAt.toISOString(),
        })),
        meta: { page, pageSize, total },
      };
    }

    const where = { portfolioId: portfolio.id };
    const [total, rows] = await Promise.all([
      this.prisma.transaction.count({ where }),
      this.prisma.transaction.findMany({
        where,
        orderBy: [{ occurredAt: 'desc' }, { id: 'desc' }],
        skip: (page - 1) * pageSize,
        take: pageSize,
      }),
    ]);

    return { data: rows.map(toTransactionView), meta: { page, pageSize, total } };
  }
}
