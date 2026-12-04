import { Injectable } from '@nestjs/common';
import { AdminConfigService } from '../config/admin-config.service';
import { AuthzEvidenceSealer, ClaimValue, EvidenceTable } from './authz-evidence';

/**
 * Nest wrapper around {@link AuthzEvidenceSealer} for the enabled admin runtime. Only code that has itself completed
 * the corresponding verification (password + TOTP, step-up TOTP, maker/checker checks, executor preconditions) may
 * call `seal` — the database cannot tell who called it, only that the key holder did. See authz-evidence.ts.
 */
@Injectable()
export class AuthzEvidenceService {
  private sealer?: AuthzEvidenceSealer;

  constructor(private readonly config: AdminConfigService) {}

  private get s(): AuthzEvidenceSealer {
    if (!this.sealer) {
      const { authzEvidenceKeyId, authzEvidenceKey } = this.config.secrets();
      this.sealer = new AuthzEvidenceSealer(authzEvidenceKeyId, authzEvidenceKey);
    }
    return this.sealer;
  }

  seal(table: EvidenceTable, op: 'I' | 'U', id: string, claims: Record<string, ClaimValue>, extra?: Record<string, string>): string {
    return this.s.seal(table, op, id, claims, extra);
  }

  /** The plain sealer, for helpers that are shared with the operator CLI (which has no Nest container). */
  get plain(): AuthzEvidenceSealer {
    return this.s;
  }
}
