/**
 * Operational closeout — release-policy activation (pure decision logic + one read-only loader).
 *
 * A register entry (A4A5_POLICY_REGISTER) is usable in production only when ALL of these hold:
 *   1. its code status is APPROVED (PENDING / PRINCIPLE_APPROVED / UNSUPPORTED block exactly as before);
 *   2. it is one of the six register-baseline approvals (A4A5_REGISTER_BASELINE_APPROVED), OR
 *   3. this release pins an expected owner decision for it (A4A5_RELEASE_PINS: effective version + approved-value hash)
 *      AND the latest recorded decision in a4a5_release_decisions (owner-written, insert-only, versioned) has exactly that
 *      version and hash AND passes its integrity check (hashes recomputed by the database on every read).
 *
 * Outcomes: no decision → RELEASE_POLICY_NOT_ACTIVE; a newer decision than the pin → RELEASE_POLICY_STALE; an older one or a
 * different value → RELEASE_POLICY_MISMATCH; recomputed hashes differ → RELEASE_DECISION_INTEGRITY; nothing pinned →
 * RELEASE_POLICY_NOT_ACTIVE. Synthetic mode (never production; see a4a5-config.ts) keeps its existing behaviour.
 *
 * Nothing here reads a request body, a header or an environment variable: a client can never declare an approval, and a
 * decision row alone (without the code status and pin of a reviewed release) activates nothing.
 */
import { A4A5_POLICY_REGISTER, A4A5_REGISTER_BASELINE_APPROVED, A4A5_RELEASE_PINS, Blocker, BLOCKERS, PolicyId } from './a4a5.constants';

export interface ReleaseDecision {
  id: string;
  decisionKey: string;
  effectiveVersion: number;
  approvedValueSha256: string;
  approvedValue: unknown;
  intact: boolean;
  approverName: string;
  approverRole: string;
  decidedOn: string;
  scope: string;
  evidenceReference: string;
  evidenceSha256: string;
  contentHash: string;
  supersedesDecisionId: string | null;
  recordedAt: string;
}

/** Latest decision per decisionKey (an empty map = nothing recorded: fail closed). */
export type ReleaseState = ReadonlyMap<string, ReleaseDecision>;
export const EMPTY_RELEASE_STATE: ReleaseState = new Map();

export interface ReleaseInputs {
  register: Readonly<Record<string, { status: string }>>;
  baseline: readonly string[];
  pins: Readonly<Partial<Record<string, { effectiveVersion: number; approvedValueSha256: string }>>>;
}
export const CODE_RELEASE_INPUTS: ReleaseInputs = { register: A4A5_POLICY_REGISTER, baseline: A4A5_REGISTER_BASELINE_APPROVED, pins: A4A5_RELEASE_PINS };

/**
 * The release blocker of ONE register entry in production, or null when it is released. Only meaningful once the code
 * status is APPROVED (the caller reports PENDING / PRINCIPLE / UNSUPPORTED with the existing codes first).
 */
export function releaseBlocker(id: string, state: ReleaseState, inputs: ReleaseInputs = CODE_RELEASE_INPUTS): Blocker | null {
  if (inputs.register[id]?.status !== 'APPROVED') return BLOCKERS.RELEASE_POLICY_NOT_ACTIVE;
  if (inputs.baseline.includes(id)) return null;
  const pin = inputs.pins[id];
  const d = state.get(id);
  if (!pin || !d) return BLOCKERS.RELEASE_POLICY_NOT_ACTIVE;
  if (!d.intact) return BLOCKERS.RELEASE_DECISION_INTEGRITY;
  if (d.effectiveVersion > pin.effectiveVersion) return BLOCKERS.RELEASE_POLICY_STALE;
  if (d.effectiveVersion !== pin.effectiveVersion || d.approvedValueSha256 !== pin.approvedValueSha256) return BLOCKERS.RELEASE_POLICY_MISMATCH;
  return null;
}

/** Published activation status of every register entry (GET /finance/release-policy; read-only). */
export function releaseStatusOf(id: PolicyId | string, state: ReleaseState, synthetic: boolean, inputs: ReleaseInputs = CODE_RELEASE_INPUTS) {
  const status = inputs.register[id]?.status ?? 'UNKNOWN';
  const d = state.get(id) ?? null;
  let activation: 'ACTIVE' | 'BASELINE_APPROVED' | 'SYNTHETIC_TEST_ONLY' | 'BLOCKED';
  let blocker: Blocker | null = null;
  if (status === 'UNSUPPORTED') {
    activation = 'BLOCKED';
    blocker = BLOCKERS.POLICY_NOT_CONFIGURED;
  } else if (status !== 'APPROVED') {
    activation = synthetic ? 'SYNTHETIC_TEST_ONLY' : 'BLOCKED';
    blocker = synthetic ? null : id === 'POL-09' ? BLOCKERS.PERMISSION_NOT_APPROVED : BLOCKERS.POLICY_NOT_CONFIGURED;
  } else if (inputs.baseline.includes(id)) {
    activation = 'BASELINE_APPROVED';
  } else {
    blocker = releaseBlocker(id, state, inputs);
    activation = blocker ? (synthetic ? 'SYNTHETIC_TEST_ONLY' : 'BLOCKED') : 'ACTIVE';
    if (synthetic) blocker = null;
  }
  return {
    policyId: id,
    registerStatus: status,
    activation,
    blocker,
    expected: inputs.pins[id] ?? null,
    recordedDecision: d
      ? {
          decisionId: d.id,
          effectiveVersion: d.effectiveVersion,
          approvedValueSha256: d.approvedValueSha256,
          approverName: d.approverName,
          approverRole: d.approverRole,
          decidedOn: d.decidedOn,
          scope: d.scope,
          evidenceReference: d.evidenceReference,
          intact: d.intact,
        }
      : null,
  };
}

type Db = { $queryRaw<T = unknown>(query: TemplateStringsArray, ...values: unknown[]): Promise<T> };

/**
 * Latest decision per key, with the integrity check recomputed by the database (a4a5_release_value_sha256 /
 * a4a5_release_content_hash). Read-only. A database without migration 30 (relation missing) yields the empty state, which
 * blocks every non-baseline policy (fail closed).
 */
export async function loadReleaseState(db: Db): Promise<ReleaseState> {
  try {
    const rows = await db.$queryRaw<
      Array<{
        id: string;
        decisionKey: string;
        effectiveVersion: number;
        approvedValueSha256: string;
        approvedValue: unknown;
        intact: boolean;
        approverName: string;
        approverRole: string;
        decidedOn: string;
        scope: string;
        evidenceReference: string;
        evidenceSha256: string;
        contentHash: string;
        supersedesDecisionId: string | null;
        recordedAt: Date;
      }>
    >`
      SELECT DISTINCT ON (d."decisionKey") d."id"::text AS "id", d."decisionKey", d."effectiveVersion", d."approvedValueSha256", d."approvedValue",
             (d."approvedValueSha256" = "a4a5_release_value_sha256"(d."approvedValue") AND d."contentHash" = "a4a5_release_content_hash"(d)) AS "intact",
             d."approverName", d."approverRole", to_char(d."decidedOn", 'YYYY-MM-DD') AS "decidedOn", d."scope", d."evidenceReference",
             d."evidenceSha256", d."contentHash", d."supersedesDecisionId"::text AS "supersedesDecisionId", d."recordedAt"
        FROM "a4a5_release_decisions" d
       ORDER BY d."decisionKey", d."effectiveVersion" DESC`;
    return new Map(rows.map((r) => [r.decisionKey, { ...r, intact: r.intact === true, recordedAt: r.recordedAt.toISOString() }]));
  } catch (e) {
    if (/42P01|a4a5_release_decisions" does not exist|relation .* does not exist/.test(e instanceof Error ? e.message : String(e))) return EMPTY_RELEASE_STATE;
    throw e;
  }
}
