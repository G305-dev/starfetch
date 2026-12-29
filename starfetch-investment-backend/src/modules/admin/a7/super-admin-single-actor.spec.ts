import { A7Approvals } from './a7.handler';
import { SUPER_ADMIN_AUTHORIZATION_MODE } from '../governance/super-admin-authority';

const SA = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';

function handler(enabled = true) {
  return new A7Approvals(
    {} as never,
    { superAdminFullAuthorityEnabled: enabled } as never,
    {} as never,
    {} as never,
  );
}

function tx(overrides: Record<string, unknown> = {}) {
  return {
    staffRoleAssignment: { findMany: jest.fn().mockResolvedValue([{ roleKey: 'SUPER_ADMIN' }]) },
    notificationTemplateVersion: { findUnique: jest.fn().mockResolvedValue({ createdByStaffId: SA }) },
    notificationRequest: { findUnique: jest.fn().mockResolvedValue({ createdByStaffId: SA, currentVersionId: '33333333-3333-4333-8333-333333333333' }) },
    notificationRequestVersion: { findUnique: jest.fn().mockResolvedValue({ createdByStaffId: SA }) },
    ...overrides,
  } as never;
}

describe('SA-FULL-AUTHORITY-V1 A7 author, approval and execution actor binding', () => {
  it('allows the same active Super Admin to approve their own template version only in the approved single-actor mode', async () => {
    const a7 = handler();
    const db = tx();
    const req = {
      authorizationMode: SUPER_ADMIN_AUTHORIZATION_MODE.SINGLE_ACTOR,
      makerStaffId: SA,
      action: 'NOTIFICATION_TEMPLATE_APPROVE',
      targetId: '44444444-4444-4444-8444-444444444444',
    };
    await expect(a7.checkerBlock(db, req as never, SA)).resolves.toBeNull();
    expect((db as any).notificationTemplateVersion.findUnique).toHaveBeenCalledWith({ where: { id: req.targetId }, select: { createdByStaffId: true } });
  });

  it('refuses a non-Super-Admin, wrong maker, release-gate-off actor or different A7 author in single-actor mode', async () => {
    const req = {
      authorizationMode: SUPER_ADMIN_AUTHORIZATION_MODE.SINGLE_ACTOR,
      makerStaffId: SA,
      action: 'NOTIFICATION_TEMPLATE_APPROVE',
      targetId: '44444444-4444-4444-8444-444444444444',
    };
    await expect(handler().checkerBlock(tx(), req as never, OTHER)).resolves.toBe('SUPER_ADMIN_SINGLE_ACTOR_REQUIRED');
    await expect(handler(false).checkerBlock(tx(), req as never, SA)).resolves.toBe('SUPER_ADMIN_SINGLE_ACTOR_REQUIRED');
    const db = tx({ notificationTemplateVersion: { findUnique: jest.fn().mockResolvedValue({ createdByStaffId: OTHER }) } });
    await expect(handler().checkerBlock(db, req as never, SA)).resolves.toBe('SUPER_ADMIN_SINGLE_ACTOR_INITIATOR_MISMATCH');
  });

  it('binds campaign/manual-notification creator and immutable current-version creator to the same request maker', async () => {
    const req = {
      authorizationMode: SUPER_ADMIN_AUTHORIZATION_MODE.SINGLE_ACTOR,
      makerStaffId: SA,
      action: 'CAMPAIGN_APPROVE',
      targetId: '55555555-5555-4555-8555-555555555555',
    };
    await expect(handler().checkerBlock(tx(), req as never, SA)).resolves.toBeNull();
    const db = tx({ notificationRequest: { findUnique: jest.fn().mockResolvedValue({ createdByStaffId: OTHER, currentVersionId: '33333333-3333-4333-8333-333333333333' }) } });
    await expect(handler().checkerBlock(db, req as never, SA)).resolves.toBe('SUPER_ADMIN_SINGLE_ACTOR_INITIATOR_MISMATCH');
    const versionDb = tx({ notificationRequestVersion: { findUnique: jest.fn().mockResolvedValue({ createdByStaffId: OTHER }) } });
    await expect(handler().checkerBlock(versionDb, req as never, SA)).resolves.toBe('SUPER_ADMIN_SINGLE_ACTOR_INITIATOR_MISMATCH');
  });

  it('retains author separation for STANDARD requests', async () => {
    const req = {
      authorizationMode: SUPER_ADMIN_AUTHORIZATION_MODE.STANDARD,
      makerStaffId: SA,
      action: 'NOTIFICATION_TEMPLATE_APPROVE',
      targetId: '44444444-4444-4444-8444-444444444444',
    };
    const authorDb = tx({ notificationTemplateVersion: { findUnique: jest.fn().mockResolvedValue({ createdByStaffId: SA }) } });
    await expect(handler().checkerBlock(authorDb, req as never, SA)).resolves.toBe('INDEPENDENT_ACTOR_REQUIRED');
    const otherDb = tx({ notificationTemplateVersion: { findUnique: jest.fn().mockResolvedValue({ createdByStaffId: OTHER }) } });
    await expect(handler().checkerBlock(otherDb, req as never, SA)).resolves.toBeNull();
  });
});
