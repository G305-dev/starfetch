import { createHmac, randomBytes } from 'node:crypto';
import { sha256Hex } from '../crypto/tokens';

/**
 * A2-FAS — verifier evidence for security-critical admin rows (the authorization boundary).
 *
 * WHY: the runtime database role (`starfetch_app`) must be able to write staff sessions, step-up grants, approval
 * decisions, role assignments, password hashes and authenticator activations, because the application does those
 * things. Before FAS the database accepted any such row written with that role, so a leaked runtime DB credential
 * could fabricate "MFA was verified" and "a second person approved" (WS TB-02 / TB-03).
 *
 * WHAT: every such write now carries `authzEvidence`, an HMAC-SHA256 over a claim describing the exact row values,
 * computed with the ADMIN AUTHZ EVIDENCE KEY. The key is held by the verifier (the backend's auth/governance code that
 * has just checked the password/TOTP/step-up/approval) and by the database key-custody role `starfetch_authz` in the
 * `admin_authz` schema. The runtime DB role has NO access to that schema. Guard triggers (SECURITY DEFINER, owned by
 * `starfetch_authz`) recompute the HMAC, compare the claim with the row being written, and record the evidence in an
 * append-only ledger whose UNIQUE(mac) makes each evidence string single-use (replay protection).
 *
 * SCOPE OF THE GUARANTEE (stated precisely in docs/admin/ADMIN_A2_AUTHZ_BOUNDARY.md):
 *   - leaked runtime DB credential alone            → cannot create any of these rows / transitions (enforced by PG);
 *   - compromise of the backend process (it holds the key, like it holds the MFA keyring) → NOT prevented; every
 *     write it makes is still recorded in the ledger, which the runtime role cannot rewrite (detection + forensics).
 *
 * Format: `v1.<kid>.<base64url(claim JSON)>.<hex HMAC>`. The database verifies the exact signed bytes; it never
 * re-serialises JSON, so no canonicalisation is needed. Claim values:
 *   - strings / numbers / booleans / null / string arrays / JSON objects compared with the row's jsonb value;
 *   - timestamps as epoch milliseconds (`ts()`), compared after the trigger converts the column;
 *   - secrets-at-rest (password hash) as SHA-256 hex digests (`digest()`), so the ledger never stores them.
 */
export const AUTHZ_EVIDENCE_DOMAIN = 'starfetch:admin:authz-evidence:v1';

/** A JSON object claim (Phase A3: frozen jsonb findings such as quarantine details), compared with jsonb equality. */
export type ClaimJson = string | number | boolean | null | ClaimJson[] | { [key: string]: ClaimJson };
export type ClaimValue = string | number | boolean | null | string[] | { [key: string]: ClaimJson };

export type EvidenceTable =
  | 'staff_sessions'
  | 'staff_step_up_grants'
  | 'admin_approval_requests'
  | 'staff_role_assignments'
  | 'staff_role_approvals'
  | 'staff_accounts'
  | 'staff_mfa_factors'
  | 'staff_password_resets'
  | 'staff_auth_challenges'
  // Phase A3 (ADMIN_A3_AUTHZ_GUARDS.sql)
  | 'investment_account_backfill_runs'
  | 'investment_accounts'
  | 'investment_account_quarantine'
  | 'investor_deactivations'
  | 'bank_account_records'
  | 'portfolios'
  // Phase A4/A5 (ADMIN_A4A5_AUTHZ_GUARDS.sql)
  | 'products'
  | 'product_term_versions'
  | 'investments'
  | 'investment_maturities'
  | 'investment_redemptions'
  | 'investment_rollovers'
  | 'investment_interest_periods'
  | 'money_flow_verifications'
  | 'financial_transactions'
  | 'financial_settlements'
  | 'ledger_journals'
  | 'ledger_reservations'
  | 'ledger_currencies'
  | 'bank_statements'
  | 'reconciliation_items'
  // Phase A7 (ADMIN_A7_AUTHZ_GUARDS.sql)
  | 'notification_templates'
  | 'notification_template_versions'
  | 'notification_requests'
  | 'notification_request_versions'
  | 'notification_settings_versions'
  | 'notification_events'
  // Operational closeout, migration 30 (ADMIN_A4A5_AUTHZ_GUARDS.sql 1g6)
  | 'wht_remittance_batches'
  // Phase A8/A9, migration 31 (ADMIN_A8A9_AUTHZ_GUARDS.sql)
  | 'document_access_grants'
  | 'support_tickets'
  | 'support_messages'
  | 'support_internal_notes'
  | 'support_ticket_events'
  | 'report_export_jobs'
  | 'report_export_retrievals'
  | 'admin_setting_versions';

export interface EvidenceClaim {
  v: 1;
  t: EvidenceTable;
  op: 'I' | 'U';
  id: string;
  /** Issued-at (epoch ms, wall clock). The database refuses evidence older than 5 minutes or >30 s in the future. */
  iat: number;
  /** 128-bit nonce: two otherwise identical transitions never share a MAC (the ledger refuses a reused MAC). */
  n: string;
  c: Record<string, ClaimValue>;
  /** Non-column bindings the guard re-checks (e.g. the consumed checker step-up grant). */
  x?: Record<string, string>;
}

const KID_RE = /^[A-Za-z0-9._-]{1,64}$/;

export class AuthzEvidenceSealer {
  constructor(
    private readonly kid: string,
    private readonly key: Buffer,
  ) {
    if (!KID_RE.test(kid)) throw new Error('authz evidence key id is invalid');
    if (!Buffer.isBuffer(key) || key.length < 32) throw new Error('authz evidence key must be at least 32 bytes');
  }

  get keyId(): string {
    return this.kid;
  }

  /** Builds the evidence string for one row write. `id` must be the row's primary key exactly as stored. */
  seal(table: EvidenceTable, op: 'I' | 'U', id: string, claims: Record<string, ClaimValue>, extra?: Record<string, string>): string {
    const claim: EvidenceClaim = { v: 1, t: table, op, id, iat: Date.now(), n: randomBytes(16).toString('base64url'), c: claims };
    if (extra && Object.keys(extra).length > 0) claim.x = extra;
    const bytes = Buffer.from(JSON.stringify(claim), 'utf8');
    return `v1.${this.kid}.${bytes.toString('base64url')}.${AuthzEvidenceSealer.mac(this.key, bytes)}`;
  }

  static mac(key: Buffer, claimBytes: Buffer): string {
    return createHmac('sha256', key).update(AUTHZ_EVIDENCE_DOMAIN, 'utf8').update(Buffer.from([0])).update(claimBytes).digest('hex');
  }

  /** Parses an evidence string (no verification). Used by tests and the reconciliation report. */
  static parse(evidence: string): { kid: string; claim: EvidenceClaim; mac: string; bytes: Buffer } | null {
    const parts = evidence.split('.');
    if (parts.length !== 4 || parts[0] !== 'v1' || !KID_RE.test(parts[1]) || !/^[0-9a-f]{64}$/.test(parts[3])) return null;
    try {
      const bytes = Buffer.from(parts[2], 'base64url');
      return { kid: parts[1], claim: JSON.parse(bytes.toString('utf8')) as EvidenceClaim, mac: parts[3], bytes };
    } catch {
      return null;
    }
  }
}

/** Epoch milliseconds — the claim representation of a timestamptz(3) column. */
export function ts(d: Date | null | undefined): number | null {
  return d ? d.getTime() : null;
}

/** SHA-256 hex digest — the claim representation of a secret-at-rest column (password hash). */
export function digest(v: string | null | undefined): string | null {
  return v === null || v === undefined ? null : sha256Hex(v);
}
