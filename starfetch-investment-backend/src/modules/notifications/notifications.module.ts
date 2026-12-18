import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { InvestorInboxController, InvestorInboxFeatureGuard, InvestorInboxNoStoreGuard } from './investor-inbox.controller';

/** Phase A7: the investor in-app inbox (INVESTOR_INBOX_ENABLED, default OFF). Reads only; nothing is sent from here. */
@Module({
  imports: [AuthModule],
  controllers: [InvestorInboxController],
  providers: [InvestorInboxFeatureGuard, InvestorInboxNoStoreGuard],
})
export class NotificationsModule {}
