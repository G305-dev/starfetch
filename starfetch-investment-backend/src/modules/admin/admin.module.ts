import { Module } from '@nestjs/common';
import { Redis } from '@upstash/redis';
import { PasswordService } from '../auth/services/password.service';
import { AdminAuditService } from './audit/admin-audit.service';
import { AdminAuthController } from './auth/admin-auth.controller';
import { StaffAccountFlowsService } from './auth/services/staff-account-flows.service';
import { StaffAuthService } from './auth/services/staff-auth.service';
import { StaffChallengeService } from './auth/services/staff-challenge.service';
import { ADMIN_STAFF_MAILER, DisabledStaffMailer } from './auth/services/staff-mailer';
import { StaffMfaManagementService } from './auth/services/staff-mfa-management.service';
import { StaffMfaService } from './auth/services/staff-mfa.service';
import { StaffSessionService } from './auth/services/staff-session.service';
import { StaffStepUpService } from './auth/services/staff-step-up.service';
import { AdminConfigService } from './config/admin-config.service';
import { AuthzEvidenceService } from './authz/authz-evidence.service';
import { AdminAuthorizationGuard, AdminCsrfGuard, StaffCredentialGuard } from './core/admin-access.guards';
import { ADMIN_CLOCK, systemClock } from './core/admin-clock';
import { AdminCryptoService } from './core/admin-crypto.service';
import { AdminNonceStore } from './core/nonce-store.service';
import { AdminServiceAuthGuard } from './core/service-auth.guard';
import { ADMIN_REDIS_CLIENT, AdminRateLimiter } from './rate-limit/admin-rate-limiter.service';
import { PermissionResolver } from './rbac/permission.resolver';
import { AdminGovernanceController, GovernanceFeatureGuard } from './governance/admin-governance.controller';
import { ApprovalService } from './governance/approval.service';
import { SecurityMonitorService } from './governance/security-monitor.service';
import { StaffGovernanceService } from './governance/staff-governance.service';
import { AdminInvestorAccountsController, InvestorAccountsFeatureGuard } from './investor-accounts/admin-investor-accounts.controller';
import { A3_BANK_SOURCE, KmsBankSourceReader } from './investor-accounts/bank-source.reader';
import { InvestorAccountApprovals } from './investor-accounts/investor-accounts.handler';
import { InvestorAccountsService } from './investor-accounts/investor-accounts.service';
import { AdminA4A5OperationalController, AdminFinanceController, AdminProductsInvestmentsController, FinancialLedgerFeatureGuard, ProductsInvestmentsFeatureGuard } from './a4a5/admin-a4a5.controllers';
import { A4A5Approvals } from './a4a5/a4a5.handler';
import { FinanceService } from './a4a5/finance.service';
import { A4A5OperationalService } from './a4a5/a4a5-operational.service';
import { ProductsInvestmentsService } from './a4a5/products-investments.service';
import { A6FinanceReadsService } from './a6/a6-finance-reads.service';
import { A6_CONTROLLERS } from './a6/admin-a6.controllers';
import { A7Approvals } from './a7/a7.handler';
import { A7NotificationsService } from './a7/a7-notifications.service';
import { AdminCampaignsController, AdminNotificationsController, CampaignsFeatureGuard, NotificationsFeatureGuard } from './a7/admin-a7.controllers';
import { NotificationOutboxService } from './a7/notification-outbox.service';
import { A8A9_CONTROLLERS } from './a8a9/admin-a8a9.controllers';
import { A8A9Approvals } from './a8a9/a8a9.handler';
import { A8A9_FEATURE_GUARDS } from './a8a9/a8a9-common';
import { A8A9DashboardSettingsService } from './a8a9/a8a9-dashboard-settings.service';
import {
  A8A9_DOCUMENT_ENTITLEMENT,
  A8A9_DOCUMENT_URL_SIGNER,
  DocumentSource,
  NotIntegratedDocumentEntitlement,
  UnconfiguredDocumentUrlSigner,
} from './a8a9/a8a9-documents.source';
import { A8DocumentsService } from './a8a9/a8a9-documents.service';
import { A8ExportsService } from './a8a9/a8a9-exports.service';
import { A8A9_SESSION_LIMITS, A8A9SettingsStore } from './a8a9/a8a9-settings';
import { A8SupportService } from './a8a9/a8a9-support.service';

/**
 * Admin backend foundation (Phase A1), staff governance (Phase A2), investor & account management (Phase A3) and
 * products / investments / financial ledger (Phases A4/A5), finance read models (Phase A6) and notifications (Phase A7).
 *
 * Self-contained: it registers NO global guard, pipe, filter or interceptor,
 * and nothing here runs for investor routes. With the default flags
 * (ADMIN_API_ENABLED unset / ADMIN_API_RELEASE_APPROVED unset) every
 * /api/v1/admin/* request is answered by AdminServiceAuthGuard with the
 * byte-identical unknown-route 404 and no database or Redis call is made.
 */
@Module({
  controllers: [AdminAuthController, AdminGovernanceController, AdminInvestorAccountsController, AdminProductsInvestmentsController, AdminFinanceController, AdminA4A5OperationalController, ...A6_CONTROLLERS, AdminNotificationsController, AdminCampaignsController, ...A8A9_CONTROLLERS],
  providers: [
    AdminConfigService,
    AuthzEvidenceService,
    { provide: ADMIN_CLOCK, useValue: systemClock },
    {
      provide: ADMIN_REDIS_CLIENT,
      inject: [AdminConfigService],
      useFactory: (config: AdminConfigService) => {
        const rt = config.runtime;
        if (rt.state !== 'enabled') return undefined;
        // Dedicated admin Upstash credentials (never the corporate/market-data ones).
        // Constructing the client does not connect.
        return new Redis({
          url: rt.redisRestUrl,
          token: rt.redisRestToken,
          retry: false,
          enableTelemetry: false,
          automaticDeserialization: false,
          signal: () => AbortSignal.timeout(1_500),
        });
      },
    },
    { provide: ADMIN_STAFF_MAILER, useClass: DisabledStaffMailer },
    PasswordService,
    AdminCryptoService,
    AdminNonceStore,
    AdminRateLimiter,
    AdminAuditService,
    PermissionResolver,
    AdminServiceAuthGuard,
    StaffCredentialGuard,
    AdminCsrfGuard,
    AdminAuthorizationGuard,
    StaffChallengeService,
    StaffMfaService,
    StaffSessionService,
    StaffAuthService,
    StaffStepUpService,
    StaffMfaManagementService,
    StaffAccountFlowsService,
    // Phase A2: staff governance (feature-flagged, ADMIN_STAFF_GOVERNANCE_ENABLED).
    GovernanceFeatureGuard,
    ApprovalService,
    StaffGovernanceService,
    SecurityMonitorService,
    // Phase A3: investor & account management, read-only portfolios (feature-flagged, ADMIN_INVESTOR_ACCOUNTS_ENABLED).
    InvestorAccountsFeatureGuard,
    { provide: A3_BANK_SOURCE, useClass: KmsBankSourceReader },
    InvestorAccountApprovals,
    InvestorAccountsService,
    // Phase A4/A5: products & investments, financial ledger (feature-flagged, both default OFF).
    ProductsInvestmentsFeatureGuard,
    FinancialLedgerFeatureGuard,
    A4A5Approvals,
    ProductsInvestmentsService,
    FinanceService,
    A4A5OperationalService,
    // Phase A6: finance read models over the A4/A5 ledger (behind the A4/A5 flags; no second ledger).
    A6FinanceReadsService,
    // Phase A7: notifications / campaigns / outbox (feature-flagged, all default OFF; marketing delivery blocked by D-37).
    NotificationOutboxService,
    NotificationsFeatureGuard,
    CampaignsFeatureGuard,
    A7Approvals,
    A7NotificationsService,
    // Phases A8/A9: documents, support, exports, dashboard, typed settings (all default OFF). The document ports are the
    // production bindings: source entitlement NOT integrated (DenyAll → empty register) and storage NOT configured (503).
    ...Object.values(A8A9_FEATURE_GUARDS),
    { provide: A8A9_DOCUMENT_ENTITLEMENT, useClass: NotIntegratedDocumentEntitlement },
    { provide: A8A9_DOCUMENT_URL_SIGNER, useClass: UnconfiguredDocumentUrlSigner },
    DocumentSource,
    A8A9SettingsStore,
    { provide: A8A9_SESSION_LIMITS, useExisting: A8A9SettingsStore },
    A8A9Approvals,
    A8DocumentsService,
    A8SupportService,
    A8ExportsService,
    A8A9DashboardSettingsService,
  ],
})
export class AdminModule {}
