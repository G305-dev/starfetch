import { ExecutionContext, HttpException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { UserRole } from '@prisma/client';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { ROLES_KEY } from '../../common/guards/roles.decorator';
import { RolesGuard } from '../../common/guards/roles.guard';
import { AccessTokenGuard } from '../auth/guards/access-token.guard';
import { InvestorInboxController, InvestorInboxNoStoreGuard } from './investor-inbox.controller';

/** Phase A7 closeout: the investor inbox is INVESTOR-only (RolesGuard after AccessTokenGuard), denials generic. */
describe('InvestorInboxController role gate', () => {
  const ctx = (role: unknown): ExecutionContext =>
    ({
      getHandler: () => InvestorInboxController.prototype.list ?? (() => undefined),
      getClass: () => InvestorInboxController,
      switchToHttp: () => ({ getRequest: () => ({ principal: role === undefined ? undefined : { role } }) }),
    }) as unknown as ExecutionContext;
  const guard = new RolesGuard(new Reflector());

  it('declares @Roles(INVESTOR) on the controller and runs no-store → AccessTokenGuard → RolesGuard in that order', () => {
    expect(Reflect.getMetadata(ROLES_KEY, InvestorInboxController)).toEqual([UserRole.INVESTOR]);
    const guards = Reflect.getMetadata(GUARDS_METADATA, InvestorInboxController) as unknown[];
    const at = (g: unknown) => guards.indexOf(g);
    expect(at(InvestorInboxNoStoreGuard)).toBeGreaterThanOrEqual(0);
    expect(at(InvestorInboxNoStoreGuard)).toBeLessThan(at(AccessTokenGuard));
    expect(at(AccessTokenGuard)).toBeLessThan(at(RolesGuard));
  });

  it('admits an INVESTOR principal', () => {
    expect(guard.canActivate(ctx(UserRole.INVESTOR))).toBe(true);
  });

  it.each([[UserRole.STAFF], [UserRole.ADMIN], ['SUPER_ADMIN'], [undefined]])('refuses role %p with a generic 403 (no role disclosed)', (role) => {
    let err: unknown;
    try {
      guard.canActivate(ctx(role));
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(HttpException);
    expect((err as HttpException).getStatus()).toBe(403);
    expect(JSON.stringify((err as HttpException).getResponse())).not.toMatch(/INVESTOR|STAFF|ADMIN|role/i);
  });
});
