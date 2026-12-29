import { ApprovalService } from './approval.service';
import { INDEPENDENT_RECOVERY } from './governance.constants';
import { SUPER_ADMIN_AUTHORIZATION_MODE } from './super-admin-authority';

const STAFF_ID = '11111111-1111-4111-8111-111111111111';

function setup() {
  const prisma = {
    adminApprovalRequest: {
      count: jest.fn().mockResolvedValue(0),
      findMany: jest.fn().mockResolvedValue([]),
    },
  };
  const resolver = { resolve: jest.fn().mockResolvedValue({ permissions: [], roles: [] }) };
  const service = new ApprovalService(
    prisma as never,
    resolver as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
  );
  jest.spyOn(service, 'expireDue').mockResolvedValue(0);
  return { service, prisma };
}

describe('ApprovalService decisionMode list filters', () => {
  const base = { page: 1, pageSize: 20 };

  it('selects only explicitly recorded single-actor requests', async () => {
    const { service, prisma } = setup();
    await service.list(STAFF_ID, { ...base, decisionMode: 'SUPER_ADMIN_SINGLE_ACTOR' });
    expect(prisma.adminApprovalRequest.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { authorizationMode: SUPER_ADMIN_AUTHORIZATION_MODE.SINGLE_ACTOR },
    }));
  });

  it('keeps standard maker-checker requests distinct from single-actor and independent recovery requests', async () => {
    const { service, prisma } = setup();
    await service.list(STAFF_ID, { ...base, decisionMode: 'MAKER_CHECKER' });
    expect(prisma.adminApprovalRequest.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: {
        authorizationMode: SUPER_ADMIN_AUTHORIZATION_MODE.STANDARD,
        OR: [{ checkerKind: null }, { checkerKind: { not: INDEPENDENT_RECOVERY.checkerKind } }],
      },
    }));
  });

  it('keeps A2-IR independent recovery authorizations on their own filter', async () => {
    const { service, prisma } = setup();
    await service.list(STAFF_ID, { ...base, decisionMode: 'INDEPENDENT_AUTHORIZATION' });
    expect(prisma.adminApprovalRequest.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { checkerKind: INDEPENDENT_RECOVERY.checkerKind },
    }));
  });
});
