import { isSuperAdminSingleActorRequest, SUPER_ADMIN_AUTHORIZATION_MODE } from './super-admin-authority';

describe('SA-FULL-AUTHORITY-V1 actor binding', () => {
  const request = {
    makerStaffId: '11111111-1111-4111-8111-111111111111',
    authorizationMode: SUPER_ADMIN_AUTHORIZATION_MODE.SINGLE_ACTOR,
  };

  it('recognizes only the same maker while the policy is enabled and the active role set includes SUPER_ADMIN', () => {
    expect(isSuperAdminSingleActorRequest(request, request.makerStaffId, ['SUPER_ADMIN'], true)).toBe(true);
    expect(isSuperAdminSingleActorRequest(request, request.makerStaffId, ['OPERATIONS'], true)).toBe(false);
    expect(isSuperAdminSingleActorRequest(request, '22222222-2222-4222-8222-222222222222', ['SUPER_ADMIN'], true)).toBe(false);
    expect(isSuperAdminSingleActorRequest(request, request.makerStaffId, ['SUPER_ADMIN'], false)).toBe(false);
  });

  it('does not treat a standard maker-checker request as a self-approval request', () => {
    expect(isSuperAdminSingleActorRequest({ ...request, authorizationMode: SUPER_ADMIN_AUTHORIZATION_MODE.STANDARD }, request.makerStaffId, ['SUPER_ADMIN'], true)).toBe(false);
  });
});
