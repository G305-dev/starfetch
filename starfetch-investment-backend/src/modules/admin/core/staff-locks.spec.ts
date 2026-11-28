import { HttpException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { ADMIN_ADVISORY_LOCKS, asConflict, isRecoveryRestricted, isTransactionConflict } from './staff-locks';

const known = (code: string, meta?: Record<string, unknown>) =>
  new Prisma.PrismaClientKnownRequestError('synthetic', { code, clientVersion: 'test', meta });

describe('staff-locks (H-01 … H-04)', () => {
  it('classifies serialization failures, deadlocks and lock-not-available as transaction conflicts — and nothing else', () => {
    expect(isTransactionConflict(known('P2034'))).toBe(true);
    expect(isTransactionConflict(known('P2010', { code: '40001' }))).toBe(true);
    expect(isTransactionConflict(known('P2010', { code: '40P01' }))).toBe(true);
    expect(isTransactionConflict(new Error('Raw query failed. Code: `40P01`. Message: `ERROR: deadlock detected`'))).toBe(true);
    expect(isTransactionConflict(new Error('could not serialize access due to concurrent update'))).toBe(true);
    expect(isTransactionConflict(known('P2002'))).toBe(false);
    expect(isTransactionConflict(known('P2010', { code: '23514' }))).toBe(false);
    expect(isTransactionConflict(new Error('connection refused'))).toBe(false);
    expect(isTransactionConflict('40001 as a bare string')).toBe(false);
  });

  it('asConflict maps a conflict to 409 CONFLICT (no internals) and rethrows anything else unchanged', () => {
    let mapped: unknown;
    try {
      asConflict(known('P2034'));
    } catch (e) {
      mapped = e;
    }
    expect(mapped).toBeInstanceOf(HttpException);
    const ex = mapped as HttpException;
    expect(ex.getStatus()).toBe(409);
    expect(JSON.stringify(ex.getResponse())).toContain('CONFLICT');
    expect(JSON.stringify(ex.getResponse())).not.toMatch(/P2034|40001|deadlock|serialize/i);

    const other = known('P2002');
    expect(() => asConflict(other)).toThrow(other);
  });

  it('recovery restriction is keyed on recoveryReviewRequiredAt; advisory lock names are stable', () => {
    expect(isRecoveryRestricted({ recoveryReviewRequiredAt: null })).toBe(false);
    expect(isRecoveryRestricted({ recoveryReviewRequiredAt: new Date(0) })).toBe(true);
    expect(ADMIN_ADVISORY_LOCKS).toEqual({
      bootstrap: 'starfetch.admin.bootstrap',
      roleDefinitions: 'starfetch.admin.role-definitions',
    });
  });
});
