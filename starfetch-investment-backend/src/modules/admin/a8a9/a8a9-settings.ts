import { Inject, Injectable } from '@nestjs/common';
import { PrismaService } from '../../../infrastructure/database/prisma.service';
import { AdminConfigService } from '../config/admin-config.service';
import { ADMIN_CLOCK, AdminClock } from '../core/admin-clock';
import { validationFailed } from '../core/admin-errors';
import { A8A9_BLOCKERS, A8A9Blocker, DEFAULT_GENERAL_SETTINGS, DEFAULT_SECURITY_SETTINGS, SECURITY_FLOORS, SETTINGS_BOUNDS, SettingsSection } from './a8a9.constants';
import { Tx } from './a8a9-common';
import { SESSION_LIMITS_CACHE_MS, SessionLimits, SessionLimitsProvider } from './a8a9-session-limits';

export { A8A9_SESSION_LIMITS } from './a8a9-session-limits';

export type GeneralSettingsV1 = { schemaVersion: 1; downloadWindowMinutes: number; exportRetentionHours: number; auditExportMaxRangeDays: number };
export type SecuritySettingsV1 = { schemaVersion: 1; idleTimeoutMinutes: number; absoluteTimeoutHours: number };
export type SectionSettings = GeneralSettingsV1 | SecuritySettingsV1;

const KEYS: Record<SettingsSection, readonly string[]> = {
  general: ['schemaVersion', 'downloadWindowMinutes', 'exportRetentionHours', 'auditExportMaxRangeDays'],
  security: ['schemaVersion', 'idleTimeoutMinutes', 'absoluteTimeoutHours'],
};

export const defaultsOf = (section: SettingsSection): SectionSettings => ({ ...(section === 'general' ? DEFAULT_GENERAL_SETTINGS : DEFAULT_SECURITY_SETTINGS) }) as SectionSettings;

/**
 * Strict typed parse: exact keys (400 on unknown / missing / non-integer), then the floors (422 SETTING_BELOW_FLOOR —
 * a value outside the bounds would weaken a code floor). The database repeats the same check (admin_setting_shape_ok).
 */
export function parseSectionSettings(section: SettingsSection, v: unknown): { settings: SectionSettings; blockers: A8A9Blocker[] } {
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw validationFailed('settings must be an object.');
  const o = v as Record<string, unknown>;
  for (const k of Object.keys(o)) if (!KEYS[section].includes(k)) throw validationFailed(`Unexpected field ${k} in settings.`);
  for (const k of KEYS[section]) if (!Number.isInteger(o[k])) throw validationFailed(`settings.${k} must be an integer.`);
  if (o.schemaVersion !== 1) throw validationFailed('settings.schemaVersion must be 1.');
  const blockers: A8A9Blocker[] = [];
  for (const k of KEYS[section]) {
    if (k === 'schemaVersion') continue;
    const [min, max] = SETTINGS_BOUNDS[k as keyof typeof SETTINGS_BOUNDS];
    if ((o[k] as number) < min || (o[k] as number) > max) blockers.push(A8A9_BLOCKERS.SETTING_BELOW_FLOOR);
  }
  const settings = Object.fromEntries(KEYS[section].map((k) => [k, o[k]])) as SectionSettings;
  return { settings, blockers: [...new Set(blockers)] };
}

export const sameSettings = (a: SectionSettings, b: SectionSettings) => JSON.stringify(Object.entries(a).sort()) === JSON.stringify(Object.entries(b).sort());

export interface CurrentSection {
  versionNo: number;
  settings: SectionSettings;
  approvalRequestId: string | null;
  updatedAt: Date | null;
}

/**
 * Typed, versioned admin settings (A9). Reads are plain; the only writer is the approved SETTINGS_*_CHANGE execution.
 * While ADMIN_SETTINGS_ENABLED is off every consumer gets the code defaults (= the floors) — stored versions are ignored.
 */
@Injectable()
export class A8A9SettingsStore implements SessionLimitsProvider {
  private cached: { at: number; limits: SessionLimits } | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: AdminConfigService,
    @Inject(ADMIN_CLOCK) private readonly clock: AdminClock,
  ) {}

  async current(db: Tx | PrismaService, section: SettingsSection): Promise<CurrentSection> {
    const v = await db.adminSettingVersion.findFirst({ where: { section }, orderBy: { versionNo: 'desc' } });
    if (!v) return { versionNo: 0, settings: defaultsOf(section), approvalRequestId: null, updatedAt: null };
    return { versionNo: v.versionNo, settings: v.settings as unknown as SectionSettings, approvalRequestId: v.approvalRequestId, updatedAt: v.createdAt };
  }

  /** Effective general settings (defaults while A9 is off). */
  async general(db: Tx | PrismaService = this.prisma): Promise<GeneralSettingsV1> {
    if (!this.config.a8a9Enabled('SETTINGS')) return { ...DEFAULT_GENERAL_SETTINGS };
    return (await this.current(db, 'general')).settings as GeneralSettingsV1;
  }

  /** Session limits for StaffSessionService (cached ≤ 30 s; applied at the next sign-in or idle slide). Fails safe to the floors. */
  async limits(): Promise<SessionLimits> {
    const floors: SessionLimits = { idleSeconds: SECURITY_FLOORS.idleTimeoutMinutesMax * 60, absoluteSeconds: SECURITY_FLOORS.absoluteTimeoutHoursMax * 3600 };
    if (!this.config.a8a9Enabled('SETTINGS')) return floors;
    const now = this.clock.now().getTime();
    if (this.cached && now - this.cached.at < SESSION_LIMITS_CACHE_MS) return this.cached.limits;
    let limits = floors;
    try {
      const s = (await this.current(this.prisma, 'security')).settings as SecuritySettingsV1;
      limits = {
        idleSeconds: Math.min(floors.idleSeconds, Math.max(SETTINGS_BOUNDS.idleTimeoutMinutes[0], s.idleTimeoutMinutes) * 60),
        absoluteSeconds: Math.min(floors.absoluteSeconds, Math.max(SETTINGS_BOUNDS.absoluteTimeoutHours[0], s.absoluteTimeoutHours) * 3600),
      };
    } catch {
      limits = floors;
    }
    this.cached = { at: now, limits };
    return limits;
  }

  /** Called by the approving transaction's caller after a security change (this process sees it at once; others ≤ 30 s). */
  invalidate(): void {
    this.cached = null;
  }
}
