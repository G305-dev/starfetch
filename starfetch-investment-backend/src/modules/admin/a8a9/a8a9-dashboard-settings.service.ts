import { Inject, Injectable } from '@nestjs/common';
import { PrismaService } from '../../../infrastructure/database/prisma.service';
import { AdminConfigService } from '../config/admin-config.service';
import { ADMIN_CLOCK, AdminClock } from '../core/admin-clock';
import { validationFailed } from '../core/admin-errors';
import { ApprovalService, GovernanceCall, requireReason } from '../governance/approval.service';
import { PermissionResolver } from '../rbac/permission.resolver';
import { A8A9_LIMITS, A8A9Feature, DASHBOARD_TILES, SECURITY_FLOORS, SETTINGS_SECTIONS, SettingsSection } from './a8a9.constants';
import { a8a9BlockedError, etagOf, isoTs, makerAvailable, oneOf } from './a8a9-common';
import { DocumentSource } from './a8a9-documents.source';
import { A8A9SettingsStore, parseSectionSettings, sameSettings } from './a8a9-settings';

type TileKey = (typeof DASHBOARD_TILES)[number][0];
type Tile = { key: TileKey; status: 'AVAILABLE' | 'UNAVAILABLE' | 'UNKNOWN'; value: string | null; unit: 'COUNT'; currency: null; asOf: string | null; reason: string | null };

const TIMEOUT = Symbol('timeout');

/**
 * Phase A8 dashboard (8 tiles, exact counts or an honest UNAVAILABLE / UNKNOWN — never a fake 0) and A9 typed settings
 * (read, integration status, maker requests). financialPositions is always NOT_RELEASED (no A6 / WHT / opening data).
 */
@Injectable()
export class A8A9DashboardSettingsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly config: AdminConfigService,
    private readonly resolver: PermissionResolver,
    private readonly approvals: ApprovalService,
    private readonly settings: A8A9SettingsStore,
    private readonly documents: DocumentSource,
    @Inject(ADMIN_CLOCK) private readonly clock: AdminClock,
  ) {}

  // ── Dashboard ───────────────────────────────────────────────────────────

  private featureOn(feature: string): boolean {
    if (feature === 'GOVERNANCE') return this.config.governanceEnabled;
    if (feature === 'INVESTOR_ACCOUNTS') return this.config.governanceEnabled && this.config.investorAccountsEnabled;
    if (feature === 'FINANCE_RELEASE') return false;
    return this.config.a8a9Enabled(feature as A8A9Feature);
  }

  private count(key: TileKey, now: Date): Promise<number> {
    switch (key) {
      case 'pendingApprovals':
        return this.prisma.adminApprovalRequest.count({ where: { status: 'PENDING' } });
      case 'activeStaff':
        return this.prisma.staffAccount.count({ where: { status: 'ACTIVE' } });
      case 'securityEvents24h':
        // Denied / failed admin audit events in the last 24 h (the A2 security signal; no IPs, no details).
        return this.prisma.adminAuditEvent.count({ where: { outcome: { in: ['DENIED', 'FAILED'] }, occurredAt: { gte: new Date(now.getTime() - 86_400_000) } } });
      case 'investmentAccountsActive':
        return this.prisma.investmentAccount.count({ where: { status: 'ACTIVE' } });
      case 'openSupportTickets':
        return this.prisma.supportTicket.count({ where: { status: { in: ['OPEN', 'AWAITING_INVESTOR', 'ESCALATED'] } } });
      case 'downloadRequestsPending':
        return this.prisma.adminApprovalRequest.count({ where: { action: 'DOCUMENT_DOWNLOAD', status: 'PENDING' } });
      case 'exportJobsQueued':
        return this.prisma.reportExportJob.count({ where: { status: { in: ['QUEUED', 'RUNNING'] } } });
      default:
        return Promise.reject(new Error('NOT_RELEASED'));
    }
  }

  async dashboard(staffId: string) {
    const now = this.clock.now();
    const perms = (await this.resolver.resolve(staffId)).permissions;
    const tiles = await Promise.all(
      DASHBOARD_TILES.map(async ([key, permission, feature]): Promise<Tile> => {
        const base = { key, unit: 'COUNT' as const, currency: null, value: null, asOf: null };
        if (key === 'financialPositions') return { ...base, status: 'UNAVAILABLE', reason: 'NOT_RELEASED' };
        if (!this.featureOn(feature)) return { ...base, status: 'UNAVAILABLE', reason: 'FEATURE_OFF' };
        if (!perms.includes(permission)) return { ...base, status: 'UNAVAILABLE', reason: 'PERMISSION_REQUIRED' };
        let timer: NodeJS.Timeout | undefined;
        try {
          const r = await Promise.race([
            this.count(key, now),
            new Promise<typeof TIMEOUT>((resolve) => {
              timer = setTimeout(() => resolve(TIMEOUT), A8A9_LIMITS.dashboardQueryTimeoutMs);
            }),
          ]);
          if (r === TIMEOUT) return { ...base, status: 'UNKNOWN', reason: 'QUERY_TIMEOUT' };
          return { ...base, status: 'AVAILABLE', value: String(r), asOf: now.toISOString(), reason: null };
        } catch {
          return { ...base, status: 'UNKNOWN', reason: 'SOURCE_ERROR' };
        } finally {
          if (timer) clearTimeout(timer);
        }
      }),
    );
    return { generatedAt: now.toISOString(), tiles };
  }

  // ── Settings ────────────────────────────────────────────────────────────

  private async pendingFor(section: SettingsSection): Promise<string | null> {
    const r = await this.prisma.adminApprovalRequest.findFirst({
      where: { action: section === 'general' ? 'SETTINGS_GENERAL_CHANGE' : 'SETTINGS_SECURITY_CHANGE', status: 'PENDING' },
      select: { id: true },
    });
    return r?.id ?? null;
  }

  async view(staffId: string) {
    const perms = (await this.resolver.resolve(staffId)).permissions;
    const enabled = this.config.a8a9Enabled('SETTINGS');
    const out: Record<string, unknown> = {};
    const actions: Record<string, unknown> = {};
    for (const section of SETTINGS_SECTIONS) {
      const cur = await this.settings.current(this.prisma, section);
      const pending = await this.pendingFor(section);
      out[section] = { versionNo: cur.versionNo, etag: etagOf(cur.versionNo), settings: cur.settings, approvalRequestId: cur.approvalRequestId, updatedAt: isoTs(cur.updatedAt), pendingApprovalRequestId: pending };
      actions[section === 'general' ? 'changeGeneral' : 'changeSecurity'] = makerAvailable(section === 'general' ? 'SETTINGS_GENERAL_CHANGE' : 'SETTINGS_SECURITY_CHANGE', {
        enabled,
        perms,
        pendingId: pending,
        targetId: section,
        targetVersion: cur.versionNo,
      });
    }
    return { general: out.general, security: out.security, floors: { ...SECURITY_FLOORS }, availableActions: actions };
  }

  /** Integration states only — no hosts, ports, user names, buckets or secrets. */
  integrationStatus() {
    const a7 = this.config.a7;
    return {
      items: {
        documentStorage: this.documents.signer.configured ? 'CONFIGURED' : 'NOT_CONFIGURED',
        // Export files live in report_export_artifacts (database), purged after expiry: nothing external to configure.
        exportStorage: 'CONFIGURED',
        exportWorker: this.config.a8a9Enabled('EXPORT_WORKER') ? 'CONFIGURED' : 'DISABLED',
        email: a7.email ? 'CONFIGURED' : a7.smtpInvalid ? 'MISCONFIGURED' : a7.smtpConfigured ? 'DISABLED' : 'NOT_CONFIGURED',
        kycStaffEntitlement: this.documents.entitlement.integrated ? 'CONFIGURED' : 'NOT_INTEGRATED',
        supportIntake: 'NOT_INTEGRATED',
      },
      checkedAt: this.clock.now().toISOString(),
    };
  }

  /** POST /settings/change-requests (202). The complete typed section; floors and "unchanged" are explicit 422 blockers. */
  async requestChange(call: GovernanceCall, b: Record<string, unknown>) {
    for (const k of Object.keys(b)) if (!['section', 'settings', 'reason'].includes(k)) throw validationFailed(`Unexpected field ${k}.`);
    const section = oneOf(typeof b.section === 'string' ? b.section : '?', SETTINGS_SECTIONS, 'section')!;
    const parsed = parseSectionSettings(section, b.settings);
    const reason = requireReason(b.reason);
    if (parsed.blockers.length) throw a8a9BlockedError(parsed.blockers, 'A value is outside the allowed range (it would weaken a code floor).');
    const cur = await this.settings.current(this.prisma, section);
    if (sameSettings(parsed.settings, cur.settings)) throw a8a9BlockedError(['SETTINGS_UNCHANGED'], 'These settings are identical to the current version.');
    return this.approvals.createTargeted(call, {
      action: section === 'general' ? 'SETTINGS_GENERAL_CHANGE' : 'SETTINGS_SECURITY_CHANGE',
      targetId: section,
      payload: { section, settings: parsed.settings, makerStaffId: call.session.staffId },
      reason,
    });
  }
}
