/**
 * Phase A4/A5 — shared helpers: money (integer minor-unit strings, BigInt only), paging, references, dates, body
 * validation, policy gating, AvailableAction computation and the mapping of database refusals to explicit blockers.
 * Pure functions (no Nest, no I/O) except where a transaction client is passed explicitly.
 */
import { HttpStatus } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { createHash, randomBytes } from 'node:crypto';
import { ADMIN_ERROR, adminError, validationFailed } from '../core/admin-errors';
import { PreconditionFailed } from '../governance/governance-executor';
import {
  A4A5_ACTION_DEPENDENCIES,
  A4A5_APPROVAL_ACTIONS,
  A4A5_ERROR,
  A4A5_LIMITS,
  A4A5_POLICY_REGISTER,
  A4A5_RELEASE_ACTIONS,
  A4A5ApprovalAction,
  Blocker,
  BLOCKERS,
  CALCULATION_POLICIES,
  PolicyId,
  WHT_POLICIES,
} from './a4a5.constants';
import { resolveWht } from './a4a5-interest';
import { EMPTY_RELEASE_STATE, releaseBlocker, ReleaseState, releaseStatusOf } from './a4a5-release-policy';

export type Tx = Prisma.TransactionClient;

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
export const IDEMPOTENCY_RE = /^[A-Za-z0-9_-]{16,64}$/;
export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MINOR_RE = new RegExp(`^(0|[1-9][0-9]{0,${A4A5_LIMITS.amountMaxDigits - 1}})$`);
export const SAFE_REF_RE = /^[A-Za-z0-9][A-Za-z0-9/_.: -]*$/;

export function sha256(s: string): string {
  return createHash('sha256').update(s, 'utf8').digest('hex');
}

/** SF{P|V|T|L|S|R|W}-XXXXXXXXXX (Crockford base32, 50 random bits). Matches the DB CHECKs. */
export function newReference(prefix: 'SFP' | 'SFV' | 'SFT' | 'SFL' | 'SFS' | 'SFR' | 'SFW'): string {
  const b = randomBytes(10);
  let s = '';
  for (let i = 0; i < 10; i += 1) s += CROCKFORD[b[i] & 31];
  return `${prefix}-${s}`;
}

// ── Money ───────────────────────────────────────────────────────────────────

/** Parses an integer minor-unit STRING (no sign, no decimals, ≤15 digits). `positive` refuses "0". */
export function parseMinor(v: unknown, field: string, positive = true): bigint {
  if (typeof v !== 'string' || !MINOR_RE.test(v)) throw validationFailed(`${field} must be an integer minor-unit string (digits only, at most ${A4A5_LIMITS.amountMaxDigits}).`);
  const n = BigInt(v);
  if (positive && n <= 0n) throw validationFailed(`${field} must be greater than zero.`);
  return n;
}

export function minor(v: bigint | number | null | undefined): string | null {
  if (v === null || v === undefined) return null;
  return BigInt(v).toString();
}

/** Claim value of a BIGINT column (≤15 digits: exact as a JSON number). */
export function claimInt(v: bigint | null | undefined): number | null {
  return v === null || v === undefined ? null : Number(v);
}

/** SYNTHETIC_SIMPLE_ACT365_FLOOR: floor(principal × bps × days / (10000 × 365)). BigInt only. */
export function syntheticReturn(principal: bigint, annualRateBps: number, tenorDays: number): bigint {
  return (principal * BigInt(annualRateBps) * BigInt(tenorDays)) / (10000n * 365n);
}

// ── Dates ───────────────────────────────────────────────────────────────────

export function parseDate(v: unknown, field: string): Date {
  if (typeof v !== 'string' || !DATE_RE.test(v)) throw validationFailed(`${field} must be a date (YYYY-MM-DD).`);
  const d = new Date(`${v}T00:00:00.000Z`);
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== v) throw validationFailed(`${field} is not a valid date.`);
  return d;
}

/** A DATE column value (Prisma returns UTC midnight) → 'YYYY-MM-DD'. Also the claim representation of a DATE column. */
export function isoDate(d: Date | null | undefined): string | null {
  return d ? d.toISOString().slice(0, 10) : null;
}

/** The UTC calendar date of an instant (POL-08 synthetic business date). */
export function utcDate(d: Date): Date {
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
}

export function addDays(d: Date, days: number): Date {
  return new Date(d.getTime() + days * 86_400_000);
}

export function isoTs(d: Date | null | undefined): string | null {
  return d ? d.toISOString() : null;
}

// ── Request parsing ─────────────────────────────────────────────────────────

export function pageOf(q: Record<string, string | undefined>): { page: number; pageSize: number } {
  const page = q.page === undefined ? 1 : Number(q.page);
  const pageSize = q.pageSize === undefined ? A4A5_LIMITS.pageSizeDefault : Number(q.pageSize);
  if (!Number.isInteger(page) || page < 1 || page > 100000) throw validationFailed('page must be a positive integer.');
  if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > A4A5_LIMITS.pageSizeMax) throw validationFailed(`pageSize must be 1–${A4A5_LIMITS.pageSizeMax}.`);
  return { page, pageSize };
}

export function oneOf<T extends string>(v: unknown, allowed: readonly T[], field: string): T {
  if (typeof v !== 'string' || !(allowed as readonly string[]).includes(v)) throw validationFailed(`${field} must be one of ${allowed.join(', ')}.`);
  return v as T;
}

export function uuidOf(v: unknown, field: string): string {
  if (typeof v !== 'string' || !UUID_RE.test(v)) throw validationFailed(`${field} must be a UUID.`);
  return v.toLowerCase();
}

/** Strict object bodies: unknown fields → 400 (contract: additionalProperties false). */
export function onlyKeys(b: Record<string, unknown>, allowed: readonly string[], where = 'body'): void {
  for (const k of Object.keys(b)) if (!allowed.includes(k)) throw validationFailed(`Unexpected field ${k} in ${where}.`);
}

export function objectOf(v: unknown, field: string): Record<string, unknown> {
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw validationFailed(`${field} must be an object.`);
  return v as Record<string, unknown>;
}

export function safeRef(v: unknown, field: string, max: number = A4A5_LIMITS.referenceMax): string {
  if (typeof v !== 'string') throw validationFailed(`${field} is required.`);
  const t = v.trim();
  if (t.length < A4A5_LIMITS.referenceMin || t.length > max || !SAFE_REF_RE.test(t)) {
    throw validationFailed(`${field} must be ${A4A5_LIMITS.referenceMin}–${max} characters (letters, digits, / _ . : - and spaces; starting with a letter or digit).`);
  }
  return t;
}

export function requireIdempotencyKey(key: string | undefined): string {
  if (!key || !IDEMPOTENCY_RE.test(key)) throw adminError(HttpStatus.BAD_REQUEST, ADMIN_ERROR.IDEMPOTENCY_KEY_REQUIRED, 'An Idempotency-Key header (16–64 characters, A–Z a–z 0–9 _ -) is required.');
  return key;
}

export function etag(version: number): string {
  return `"${version}"`;
}

// ── Blockers ────────────────────────────────────────────────────────────────

/** A precondition failure with explicit blocker codes (create → 422 ACTION_BLOCKED; approve → request closed STALE). */
export function blocked(blockers: Blocker[], message = 'This action is blocked.'): PreconditionFailed {
  const list = [...new Set(blockers)];
  return new PreconditionFailed(A4A5_ERROR.ACTION_BLOCKED, HttpStatus.UNPROCESSABLE_ENTITY, message, { blockers: list }, list[0]);
}

/** The same as an HTTP error (direct writes). */
export function blockedError(blockers: Blocker[], message = 'This action is blocked.') {
  const list = [...new Set(blockers)];
  return adminError(HttpStatus.UNPROCESSABLE_ENTITY, A4A5_ERROR.ACTION_BLOCKED, message, { blockers: list });
}

const BLOCKER_CODES = new Set<string>(Object.values(BLOCKERS));

/**
 * A database refusal (integrity trigger, 23514 / 55000) → 422 ACTION_BLOCKED. Messages prefixed with a blocker code map to
 * that code; any other integrity refusal maps to the given fallback (the service re-checked everything under lock, so
 * this only happens on a concurrent change). Anything else is rethrown unchanged.
 */
export function mapDbRefusal(e: unknown, fallback: Blocker): never {
  const msg = e instanceof Error ? e.message : '';
  const meta = e instanceof Prisma.PrismaClientKnownRequestError ? ((e.meta as { code?: string } | undefined)?.code ?? '') : '';
  const integrity = /\b(23514|55000)\b/.test(meta) || /\b(23514|55000)\b/.test(msg) || /check constraint|violates check/i.test(msg);
  if (!integrity) throw e;
  const m = /([A-Z][A-Z_]{3,}):/.exec(msg);
  const code = m && BLOCKER_CODES.has(m[1]) ? (m[1] as Blocker) : fallback;
  throw blockedError([code], 'The database refused this change.');
}

/** Unique violation (23505 / P2002) detection. */
export function isUniqueViolation(e: unknown, needle?: string): boolean {
  const msg = e instanceof Error ? e.message : '';
  const p2002 = e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002';
  const raw = /\b23505\b|duplicate key value violates unique constraint/.test(msg);
  if (!p2002 && !raw) return false;
  if (!needle) return true;
  const target = e instanceof Prisma.PrismaClientKnownRequestError ? JSON.stringify(e.meta ?? {}) : '';
  return msg.includes(needle) || target.includes(needle);
}

// ── Policy gating (register + dependencies) ─────────────────────────────────

function policyBlocker(id: PolicyId, synthetic: boolean, release: ReleaseState): Blocker | null {
  const p = A4A5_POLICY_REGISTER[id];
  if (p.status === 'UNSUPPORTED') return BLOCKERS.POLICY_NOT_CONFIGURED;
  // PRINCIPLE_APPROVED (commercial principle approved, detail + production authorization pending) blocks production like PENDING.
  if ((p.status === 'PENDING' || p.status === 'PRINCIPLE_APPROVED') && !synthetic) return id === 'POL-09' ? BLOCKERS.PERMISSION_NOT_APPROVED : BLOCKERS.POLICY_NOT_CONFIGURED;
  // Operational closeout: an APPROVED entry is usable in production only with its recorded, pinned owner release decision
  // (a4a5-release-policy.ts). Register-baseline approvals keep their recorded source.
  if (!synthetic) return releaseBlocker(id, release);
  return null;
}

/** Actions that move or bind money (feature A5 / A4_A5 with at least one register dependency). */
export function isMoneyAction(action: string): boolean {
  const spec = (A4A5_APPROVAL_ACTIONS as Record<string, { feature: string; policies: readonly string[] }>)[action];
  return !!spec && spec.feature !== 'A4' && spec.policies.length > 0;
}

/**
 * Register blockers of an action + those of the downstream actions needed to consume or release what it reserves (CC-13),
 * so a production policy gap can never strand investor cash. `release` = the recorded owner release decisions (latest per
 * key); omitted = none recorded, which blocks every non-baseline APPROVED entry in production (fail closed). Production
 * money actions whose own policies are all released additionally need the POL-13 opening position recorded and released
 * (OPENING_STATE_NOT_RECORDED). Synthetic mode is unchanged.
 */
export function policyBlockers(action: A4A5ApprovalAction, synthetic: boolean, release: ReleaseState = EMPTY_RELEASE_STATE): Blocker[] {
  const out = new Set<Blocker>();
  const add = (a: string) => {
    const spec = (A4A5_APPROVAL_ACTIONS as Record<string, { policies: readonly string[] }>)[a];
    for (const id of spec?.policies ?? []) {
      const b = policyBlocker(id as PolicyId, synthetic, release);
      if (b) out.add(b);
    }
  };
  add(action);
  for (const d of A4A5_ACTION_DEPENDENCIES[action] ?? []) add(d);
  if (!synthetic && out.size === 0 && isMoneyAction(action) && policyBlocker('POL-13', false, release) !== null) out.add(BLOCKERS.OPENING_STATE_NOT_RECORDED);
  return [...out];
}

/** A term version's calculation policy is usable only when it is not SYNTHETIC_TEST_ONLY, or in synthetic mode. */
export function calculationPolicyBlockers(code: string | null, synthetic: boolean): Blocker[] {
  if (code === null) return [];
  const p = (CALCULATION_POLICIES as Record<string, { status: string }>)[code];
  if (!p) return [BLOCKERS.POLICY_NOT_CONFIGURED];
  return p.status === 'SYNTHETIC_TEST_ONLY' && !synthetic ? [BLOCKERS.POLICY_NOT_CONFIGURED] : [];
}

/** Status of a withholding-tax policy code as published to clients (CONFIRMED | PENDING_CONFIRMATION | SYNTHETIC_TEST_ONLY). */
export function whtPolicyStatus(code: string | null): string | null {
  if (code === null) return null;
  const p = (WHT_POLICIES as unknown as Record<string, { status: string }>)[code];
  return p ? p.status : null;
}

/**
 * Blockers of applying a withholding-tax policy (maturity / redemption / rollover). Production: only a CONFIRMED policy
 * (base, applicability, timing, remittance all confirmed) is usable — WHT_10PCT_V1 answers TAX_POLICY_NOT_CONFIRMED.
 * A FIXED_NOTE term without a code is also unconfirmed in production (legacy synthetic rows only).
 */
export function taxBlockers(code: string | null, synthetic: boolean): Blocker[] {
  if (code === null) return synthetic ? [] : [BLOCKERS.TAX_POLICY_NOT_CONFIRMED];
  const r = resolveWht(code, synthetic);
  if (!r) return [BLOCKERS.POLICY_NOT_CONFIGURED];
  return r.status === 'UNCONFIRMED' ? [BLOCKERS.TAX_POLICY_NOT_CONFIRMED] : [];
}

/**
 * Published status of a calculation policy: SYNTHETIC_TEST_ONLY | SUPERSEDED | PRINCIPLE_APPROVED (management principle,
 * POL-03 detail pending — blocked in production) | APPROVED (only once POL-03 is APPROVED in the register).
 */
export function calculationPolicyStatus(code: string | null): 'SYNTHETIC_TEST_ONLY' | 'SUPERSEDED' | 'PRINCIPLE_APPROVED' | 'APPROVED' | null {
  if (code === null) return null;
  const p = (CALCULATION_POLICIES as Record<string, { status: string }>)[code];
  if (!p) return null;
  if (p.status === 'SYNTHETIC_TEST_ONLY' || p.status === 'SUPERSEDED') return p.status;
  return (A4A5_POLICY_REGISTER['POL-03'].status as string) === 'APPROVED' ? 'APPROVED' : 'PRINCIPLE_APPROVED';
}

/** A NEW term version (draft / terms change) may not record a superseded calculation policy. */
export function newTermCalculationBlockers(code: string | null): Blocker[] {
  if (code === null) return [];
  const p = (CALCULATION_POLICIES as Record<string, { status: string }>)[code];
  return p?.status === 'SUPERSEDED' ? [BLOCKERS.CALCULATION_POLICY_SUPERSEDED] : [];
}

// ── AvailableAction ─────────────────────────────────────────────────────────

export type ActionState = 'AVAILABLE' | 'DENIED' | 'BLOCKED' | 'PENDING_APPROVAL' | 'UNAVAILABLE';
export interface AvailableAction {
  state: ActionState;
  requiredPermission?: string;
  checkerPermission?: string;
  approvalRequestId?: string;
  blockers: Blocker[];
}

/** Precedence: UNAVAILABLE > PENDING_APPROVAL > DENIED > BLOCKED > AVAILABLE (contract AvailableAction). */
export function availableAction(
  action: A4A5ApprovalAction,
  o: { enabled: boolean; perms: readonly string[]; blockers: Blocker[]; pending: Array<{ id: string; action: string }>; applicable?: boolean },
): AvailableAction {
  const spec = A4A5_APPROVAL_ACTIONS[action];
  const base = { requiredPermission: spec.maker, checkerPermission: spec.checker };
  if (!o.enabled) return { ...base, state: 'UNAVAILABLE', blockers: [BLOCKERS.FEATURE_DEPENDENCY_UNAVAILABLE] };
  if (o.applicable === false) return { ...base, state: 'UNAVAILABLE', blockers: [] };
  const p = o.pending.find((r) => r.action === action);
  if (p) return { ...base, state: 'PENDING_APPROVAL', approvalRequestId: p.id, blockers: [] };
  if (!o.perms.includes(spec.maker)) return { ...base, state: 'DENIED', blockers: [] };
  const list = [...new Set(o.blockers)];
  if (list.length) return { ...base, state: 'BLOCKED', blockers: list };
  return { ...base, state: 'AVAILABLE', blockers: [] };
}

export function stepUpBinding(action: string, targetType: string, targetId: string, targetVersion: number) {
  return { operation: `governance.request.${action}`, targetType, targetId, targetVersion };
}

/**
 * GET /finance/release-policy body without `asOf` (pure: register + pins + the loaded decision state). Also used by
 * docs/admin/tools/dump-a4a5-ops-runtime.ts to snapshot the contract fixture.
 */
export function releasePolicyView(state: ReleaseState, synthetic: boolean) {
  return {
    mode: synthetic ? ('SYNTHETIC_TEST_ONLY' as const) : ('PRODUCTION' as const),
    decisionRecord: 'a4a5_release_decisions (owner-written, insert-only, versioned; integrity recomputed on every read)',
    entries: Object.keys(A4A5_POLICY_REGISTER).map((id) => releaseStatusOf(id, state, synthetic)),
    actions: (Object.keys(A4A5_APPROVAL_ACTIONS) as A4A5ApprovalAction[]).map((a) => ({
      action: a,
      policies: A4A5_APPROVAL_ACTIONS[a].policies,
      dependsOn: A4A5_ACTION_DEPENDENCIES[a] ?? [],
      releasedBy: A4A5_RELEASE_ACTIONS[a] ?? [],
      blockers: policyBlockers(a, synthetic, state),
    })),
  };
}
