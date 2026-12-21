/**
 * Phases A8 (documents, support, reports / audit exports, dashboard) and A9 (typed settings, readiness) — the FROZEN
 * contract vocabulary. Every value here is read by docs/admin/tools/gen-a8a9-openapi.py (regex, never retyped), checked
 * by admin-a8a9-openapi-parity.spec.ts against the controllers, and mirrored by migration 20261221090000 (CHECKs /
 * triggers) and docs/admin/sql/ADMIN_A8A9_AUTHZ_GUARDS.sql.
 *
 * Nothing here moves money, issues refunds, schedules jobs or sends mail. Every gate defaults OFF.
 */

/** Feature gates. Exactly `approved-v1` = on; anything else (including unset) = off. All need ADMIN_STAFF_GOVERNANCE_ENABLED. */
export const A8A9_FLAGS = {
  /** Document register, inline view (≤ 60 s signed URL) and access history. Also needs a source KYC entitlement binding. */
  DOCUMENTS: 'ADMIN_DOCUMENTS_ENABLED',
  /** Maker-checker download requests and grant redemption (needs DOCUMENTS). */
  DOCUMENT_DOWNLOADS: 'ADMIN_DOCUMENT_DOWNLOADS_ENABLED',
  /** Support ticket read / respond / assign / escalate / internal notes. No refunds. */
  SUPPORT: 'ADMIN_SUPPORT_ENABLED',
  /** D-35 manual intake. Even `approved-v1` stays BLOCKED while D35_SUPPORT_INTAKE_APPROVED is false. */
  SUPPORT_MANUAL_INTAKE: 'ADMIN_SUPPORT_MANUAL_INTAKE_ENABLED',
  /** Report catalogue and approved report exports. */
  REPORTS: 'ADMIN_REPORTS_ENABLED',
  /** Audit-log read, chain verification and approved audit exports. */
  AUDIT_LOGS: 'ADMIN_AUDIT_LOGS_ENABLED',
  /** The bounded export worker (operator-run, `--once`; no scheduler). Without it approved jobs stay QUEUED. */
  EXPORT_WORKER: 'ADMIN_EXPORT_WORKER_ENABLED',
  /** Dashboard summary tiles. */
  DASHBOARD: 'ADMIN_DASHBOARD_ENABLED',
  /** A9 typed, versioned settings and change requests. Off = the code floors apply unchanged. */
  SETTINGS: 'ADMIN_SETTINGS_ENABLED',
} as const;
export type A8A9Feature = keyof typeof A8A9_FLAGS;
export const A8A9_ENABLED_VALUE = 'approved-v1';

/** D-35 (support intake channel) is UNRESOLVED: changing this needs a code release, not configuration. */
export const D35_SUPPORT_INTAKE_APPROVED = false as const;
/** D-34 / D-45 (watermarking, document retention, support categories and SLA) are UNRESOLVED. */
export const D34_WATERMARK_APPROVED = false as const;
export const D45_RETENTION_AND_SLA_APPROVED = false as const;

/** Route table (relative to /api/v1/admin). [method, path, permission, feature]. The parity spec checks every controller. */
export const A8A9_ROUTES = [
  ['GET', 'documents', 'documents.read', 'DOCUMENTS'],
  ['GET', 'documents/:documentId', 'documents.read', 'DOCUMENTS'],
  ['POST', 'documents/:documentId/view', 'documents.view', 'DOCUMENTS'],
  ['GET', 'documents/:documentId/access-history', 'documents.access-history.read', 'DOCUMENTS'],
  ['POST', 'documents/:documentId/download-requests', 'documents.read', 'DOCUMENT_DOWNLOADS'],
  ['POST', 'documents/:documentId/download-grants/:grantId/redeem', 'documents.download.request', 'DOCUMENT_DOWNLOADS'],
  ['GET', 'support/tickets', 'support.read', 'SUPPORT'],
  ['GET', 'support/tickets/:ticketId', 'support.read', 'SUPPORT'],
  ['POST', 'support/tickets/:ticketId/responses', 'support.respond', 'SUPPORT'],
  ['POST', 'support/tickets/:ticketId/assign', 'support.assign', 'SUPPORT'],
  ['POST', 'support/tickets/:ticketId/escalate', 'support.escalate', 'SUPPORT'],
  ['GET', 'support/tickets/:ticketId/internal-notes', 'support.internal-notes.read', 'SUPPORT'],
  ['POST', 'support/tickets/:ticketId/internal-notes', 'support.internal-notes.write', 'SUPPORT'],
  ['POST', 'support/manual-intake', 'support.respond', 'SUPPORT_MANUAL_INTAKE'],
  ['GET', 'reports/catalogue', 'reports.read', 'REPORTS'],
  ['POST', 'reports/exports', 'reports.read', 'REPORTS'],
  ['GET', 'reports/exports/:exportId', 'reports.read', 'REPORTS'],
  ['POST', 'reports/exports/:exportId/retrievals', 'reports.export.request', 'REPORTS'],
  ['GET', 'audit-logs', 'audit.read', 'AUDIT_LOGS'],
  ['GET', 'audit-logs/verify', 'audit.read', 'AUDIT_LOGS'],
  ['POST', 'audit-logs/exports', 'audit.read', 'AUDIT_LOGS'],
  ['GET', 'audit-logs/exports/:exportId', 'audit.read', 'AUDIT_LOGS'],
  ['POST', 'audit-logs/exports/:exportId/retrievals', 'audit.export.request', 'AUDIT_LOGS'],
  ['GET', 'dashboard/summary', 'admin.dashboard.read', 'DASHBOARD'],
  ['GET', 'settings', 'settings.read', 'SETTINGS'],
  ['GET', 'settings/integration-status', 'settings.integration.read', 'SETTINGS'],
  ['POST', 'settings/change-requests', 'settings.read', 'SETTINGS'],
] as const;

/**
 * Maker-checker actions (A2 Approval Center; same table, same guards). The maker route permission is the read key; the
 * engine then requires `maker`. Every new-target action uses a CLIENT-GENERATED UUID target with version 0 (the row is
 * created by the approving transaction), so one pending request never blocks another person's request.
 */
export const A8A9_APPROVAL_ACTIONS = {
  DOCUMENT_DOWNLOAD: { maker: 'documents.download.request', checker: 'documents.download.approve', targetType: 'document_download_request', feature: 'DOCUMENT_DOWNLOADS' },
  REPORT_EXPORT: { maker: 'reports.export.request', checker: 'reports.export.approve', targetType: 'report_export_job', feature: 'REPORTS' },
  AUDIT_EXPORT: { maker: 'audit.export.request', checker: 'audit.export.approve', targetType: 'report_export_job', feature: 'AUDIT_LOGS' },
  SETTINGS_GENERAL_CHANGE: { maker: 'settings.general.manage', checker: 'settings.change.approve', targetType: 'admin_settings', feature: 'SETTINGS' },
  SETTINGS_SECURITY_CHANGE: { maker: 'settings.security.manage', checker: 'settings.change.approve', targetType: 'admin_settings', feature: 'SETTINGS' },
} as const;
export type A8A9ApprovalAction = keyof typeof A8A9_APPROVAL_ACTIONS;
export const A8A9_APPROVAL_ACTION_NAMES = Object.keys(A8A9_APPROVAL_ACTIONS) as A8A9ApprovalAction[];
export const isA8A9Action = (a: string): a is A8A9ApprovalAction => Object.prototype.hasOwnProperty.call(A8A9_APPROVAL_ACTIONS, a);
/** Settings approvals additionally need a DIFFERENT, ACTIVE Super Admin (checker block SUPER_ADMIN_CHECKER_REQUIRED). */
export const SUPER_ADMIN_CHECKED_ACTIONS = ['SETTINGS_GENERAL_CHANGE', 'SETTINGS_SECURITY_CHANGE'] as const;

/** New catalogue keys (proposed; seeded in staff_permissions with source a8a9-proposed; in NO role baseline; never auto-granted). */
export const A8A9_PROPOSED_PERMISSION_KEYS = ['support.internal-notes.write'] as const;

/** View and redemption need no step-up (A0: no ⓢ); they re-check permission + source entitlement + grant at every call. */

export const DOCUMENT_FAMILIES = ['INDIVIDUAL_KYC', 'VERIFICATION', 'CORPORATE_KYC'] as const;
export type DocumentFamily = (typeof DOCUMENT_FAMILIES)[number];
/** Opaque document id on the wire: <prefix>_<uuid>. */
export const DOCUMENT_ID_PREFIXES = { INDIVIDUAL_KYC: 'ind', VERIFICATION: 'ver', CORPORATE_KYC: 'corp' } as const;
export const DOCUMENT_AVAILABILITY = ['AVAILABLE', 'SCAN_PENDING', 'SCAN_REJECTED', 'DELETED', 'UNKNOWN'] as const;
export const ACCESS_GRANT_KINDS = ['VIEW', 'DOWNLOAD'] as const;
/** Access history states. URL_ISSUED is NOT proof of retrieval (the object store is not asked whether it was fetched). */
export const ACCESS_GRANT_STATES = ['URL_ISSUED', 'AWAITING_REDEMPTION', 'EXPIRED_UNREDEEMED'] as const;

export const SUPPORT_TICKET_STATUSES = ['OPEN', 'AWAITING_INVESTOR', 'ESCALATED', 'RESOLVED', 'CLOSED'] as const;
export type SupportTicketStatus = (typeof SUPPORT_TICKET_STATUSES)[number];
export const SUPPORT_RESPONSE_STATUSES = ['AWAITING_INVESTOR', 'RESOLVED'] as const;
export const SUPPORT_ESCALATION_LEVELS = ['TIER_2', 'COMPLIANCE'] as const;
export const SUPPORT_EVENT_ACTIONS = ['RESPONDED', 'ASSIGNED', 'UNASSIGNED', 'ESCALATED', 'NOTE_ADDED'] as const;
/** D-45: no approved category list or SLA — categories are reported as null (UNCATEGORISED), SLA as UNKNOWN. */
export const SUPPORT_SLA_STATUS = 'UNKNOWN' as const;

export const EXPORT_KINDS = ['REPORT', 'AUDIT'] as const;
export const EXPORT_JOB_STATUSES = ['QUEUED', 'RUNNING', 'READY', 'FAILED', 'EXPIRED'] as const;
export type ExportJobStatus = (typeof EXPORT_JOB_STATUSES)[number];
export const EXPORT_FAILURE_CODES = ['SOURCE_QUERY_FAILED', 'ROW_LIMIT_EXCEEDED', 'SIZE_LIMIT_EXCEEDED', 'ATTEMPTS_EXHAUSTED'] as const;

/**
 * Report catalogue (allowlisted columns; bounded; never duplicates A6 finance reads — no balances, journals or WHT).
 * sourcePermission is required IN ADDITION to reports.read / reports.export.request. Amounts are never exported here.
 */
export const REPORT_CATALOGUE = {
  STAFF_DIRECTORY: { sourcePermission: 'staff.read', columns: ['staffId', 'status', 'roles', 'mfaActive', 'createdAt', 'lastLoginAt'], maxRows: 5000 },
  APPROVAL_REQUESTS: { sourcePermission: 'approvals.read', columns: ['approvalRequestId', 'action', 'targetType', 'status', 'makerStaffId', 'checkerStaffId', 'createdAt', 'decidedAt'], maxRows: 20000 },
  INVESTMENT_ACCOUNT_REGISTER: { sourcePermission: 'accounts.read', columns: ['accountReference', 'status', 'ownerKind', 'currency', 'activatedAt', 'closedAt'], maxRows: 20000 },
  NOTIFICATION_DELIVERY_SUMMARY: { sourcePermission: 'notifications.read', columns: ['day', 'channel', 'status', 'count'], maxRows: 5000 },
} as const;
export type ReportKey = keyof typeof REPORT_CATALOGUE;
/** Audit export: allowlisted columns only (no details, hashes, IP classes, request ids). */
export const AUDIT_EXPORT_COLUMNS = ['sequence', 'occurredAt', 'actorKind', 'actorStaffId', 'action', 'targetType', 'targetId', 'outcome', 'reasonCode'] as const;

export const A8A9_LIMITS = {
  pageSizeDefault: 25,
  pageSizeMax: 100,
  searchMin: 3,
  searchPerMinute: 60,
  signedUrlSecondsMax: 60,
  downloadWindowMinutesMax: 15,
  supportBodyMax: 4000,
  supportNoteMax: 4000,
  exportRangeDaysMax: 31,
  exportRowsMax: 50000,
  exportBytesMax: 5242880,
  exportAttemptsMax: 3,
  exportLeaseSeconds: 300,
  exportRetrievalsMax: 3,
  dashboardQueryTimeoutMs: 2000,
} as const;

/** Dashboard tiles: [key, source permission, feature]. Unbuilt / gated tiles answer UNAVAILABLE, never 0. */
export const DASHBOARD_TILES = [
  ['pendingApprovals', 'approvals.read', 'GOVERNANCE'],
  ['activeStaff', 'staff.read', 'GOVERNANCE'],
  ['securityEvents24h', 'security.monitor.read', 'GOVERNANCE'],
  ['investmentAccountsActive', 'accounts.read', 'INVESTOR_ACCOUNTS'],
  ['openSupportTickets', 'support.read', 'SUPPORT'],
  ['downloadRequestsPending', 'documents.read', 'DOCUMENT_DOWNLOADS'],
  ['exportJobsQueued', 'reports.read', 'REPORTS'],
  ['financialPositions', 'finance.read', 'FINANCE_RELEASE'],
] as const;
export const TILE_STATUSES = ['AVAILABLE', 'UNAVAILABLE', 'UNKNOWN'] as const;
export const TILE_REASONS = ['FEATURE_OFF', 'PERMISSION_REQUIRED', 'NOT_RELEASED', 'QUERY_TIMEOUT', 'SOURCE_ERROR'] as const;

/** A9 typed settings. Only settings the code ENFORCES are advertised. Floors are hard limits (DB CHECK + code). */
export const SETTINGS_SECTIONS = ['general', 'security'] as const;
export type SettingsSection = (typeof SETTINGS_SECTIONS)[number];
export const SETTINGS_BOUNDS = {
  downloadWindowMinutes: [1, 15] as const,
  exportRetentionHours: [1, 72] as const,
  auditExportMaxRangeDays: [1, 31] as const,
  idleTimeoutMinutes: [5, 15] as const,
  absoluteTimeoutHours: [1, 8] as const,
} as const;
export const DEFAULT_GENERAL_SETTINGS = { schemaVersion: 1, downloadWindowMinutes: 10, exportRetentionHours: 24, auditExportMaxRangeDays: 31 } as const;
export const DEFAULT_SECURITY_SETTINGS = { schemaVersion: 1, idleTimeoutMinutes: 15, absoluteTimeoutHours: 8 } as const;
/** Read-only floors (never changeable through settings). */
export const SECURITY_FLOORS = { mfaRequired: true, idleTimeoutMinutesMax: 15, absoluteTimeoutHoursMax: 8, maxConcurrentSessions: 1 } as const;
export const INTEGRATION_STATUS_VALUES = ['CONFIGURED', 'NOT_CONFIGURED', 'DISABLED', 'MISCONFIGURED', 'NOT_INTEGRATED'] as const;
export const INTEGRATIONS = ['documentStorage', 'exportStorage', 'exportWorker', 'email', 'kycStaffEntitlement', 'supportIntake'] as const;

export const A8A9_BLOCKERS = {
  FEATURE_OFF: 'FEATURE_OFF',
  SOURCE_ENTITLEMENT_NOT_INTEGRATED: 'SOURCE_ENTITLEMENT_NOT_INTEGRATED',
  DOCUMENT_STORAGE_UNAVAILABLE: 'DOCUMENT_STORAGE_UNAVAILABLE',
  DOCUMENT_NOT_AVAILABLE: 'DOCUMENT_NOT_AVAILABLE',
  WATERMARK_NOT_APPROVED: 'WATERMARK_NOT_APPROVED',
  GRANT_EXPIRED: 'GRANT_EXPIRED',
  GRANT_ALREADY_REDEEMED: 'GRANT_ALREADY_REDEEMED',
  NOT_GRANTEE: 'NOT_GRANTEE',
  TICKET_CLOSED: 'TICKET_CLOSED',
  D35_INTAKE_NOT_APPROVED: 'D35_INTAKE_NOT_APPROVED',
  EXPORT_NOT_READY: 'EXPORT_NOT_READY',
  EXPORT_EXPIRED: 'EXPORT_EXPIRED',
  RETRIEVALS_EXHAUSTED: 'RETRIEVALS_EXHAUSTED',
  SOURCE_PERMISSION_REQUIRED: 'SOURCE_PERMISSION_REQUIRED',
  RANGE_TOO_LARGE: 'RANGE_TOO_LARGE',
  SUPER_ADMIN_CHECKER_REQUIRED: 'SUPER_ADMIN_CHECKER_REQUIRED',
  APPROVAL_REVIEW_UNAVAILABLE: 'APPROVAL_REVIEW_UNAVAILABLE',
  SETTING_BELOW_FLOOR: 'SETTING_BELOW_FLOOR',
  SETTINGS_UNCHANGED: 'SETTINGS_UNCHANGED',
} as const;
export type A8A9Blocker = keyof typeof A8A9_BLOCKERS;

export const A8A9_AUDIT = {
  DOCUMENT_VIEW_GRANTED: 'DOCUMENT_VIEW_GRANTED',
  DOCUMENT_ACCESS_DENIED: 'DOCUMENT_ACCESS_DENIED',
  DOCUMENT_DOWNLOAD_APPROVED: 'DOCUMENT_DOWNLOAD_APPROVED',
  DOCUMENT_DOWNLOAD_URL_ISSUED: 'DOCUMENT_DOWNLOAD_URL_ISSUED',
  SUPPORT_RESPONSE_SENT: 'SUPPORT_RESPONSE_SENT',
  SUPPORT_TICKET_ASSIGNED: 'SUPPORT_TICKET_ASSIGNED',
  SUPPORT_TICKET_ESCALATED: 'SUPPORT_TICKET_ESCALATED',
  SUPPORT_INTERNAL_NOTE_ADDED: 'SUPPORT_INTERNAL_NOTE_ADDED',
  REPORT_EXPORT_APPROVED: 'REPORT_EXPORT_APPROVED',
  AUDIT_EXPORT_APPROVED: 'AUDIT_EXPORT_APPROVED',
  EXPORT_JOB_COMPLETED: 'EXPORT_JOB_COMPLETED',
  EXPORT_JOB_FAILED: 'EXPORT_JOB_FAILED',
  EXPORT_RETRIEVED: 'EXPORT_RETRIEVED',
  SETTINGS_CHANGED: 'SETTINGS_CHANGED',
} as const;
export const A8A9_AUDIT_ACTIONS = Object.values(A8A9_AUDIT);
