/**
 * Phase A7 — notifications, campaigns and the transactional outbox: flags, approval actions, permissions, states,
 * limits, event catalogue and blockers. Every value here is mirrored by migration 20261218090000 (CHECKs / triggers) or
 * by docs/admin/sql/ADMIN_A7_AUTHZ_GUARDS.sql. (The A6/A7 OpenAPI contract is not yet generated — see STATUS_READ_FIRST.md.)
 */

/** Feature flags. Exactly `approved-v1` = on; anything else (including unset) = off. Each is independent. */
export const A7_FLAGS = {
  /** Admin notification templates, manual notifications, settings, channel status and the staff inbox. */
  NOTIFICATIONS: 'ADMIN_NOTIFICATIONS_ENABLED',
  /** Admin campaign drafting / approval / publication (needs NOTIFICATIONS). Does NOT enable marketing delivery. */
  CAMPAIGNS: 'ADMIN_CAMPAIGNS_ENABLED',
  /** Outbox event production from committed domain evidence (approvals, account lifecycle, settlements, statements). */
  EVENTS: 'NOTIFICATION_EVENTS_ENABLED',
  /** The bounded dispatcher (notification worker job). Without it nothing leaves the outbox except in-app rows. */
  DISPATCH: 'NOTIFICATION_DISPATCH_ENABLED',
  /** The e-mail channel (needs SMTP_HOST). Off = in-app only. */
  EMAIL: 'NOTIFICATION_EMAIL_ENABLED',
  /** The investor inbox routes (GET /api/v1/me/notifications ...). Off = the routes answer the generic 404. */
  INVESTOR_INBOX: 'INVESTOR_INBOX_ENABLED',
  /**
   * The separate marketing-delivery gate. Even `approved-v1` keeps marketing delivery BLOCKED while
   * D37_CONSENT_STANDARD_APPROVED is false (code constant + database guard: no GRANTED consent can be recorded).
   */
  MARKETING_DELIVERY: 'MARKETING_DELIVERY_ENABLED',
} as const;
export const A7_ENABLED_VALUE = 'approved-v1';

/**
 * D-37 (marketing consent and unsubscribe standard) is UNRESOLVED. Changing this requires a code release AND a new
 * custody guard (ADMIN_A7_AUTHZ_GUARDS.sql refuses GRANTED consent). It is not configuration.
 */
export const D37_CONSENT_STANDARD_APPROVED = false as const;

export const A7_APPROVAL_ACTIONS = {
  NOTIFICATION_TEMPLATE_APPROVE: { maker: 'notifications.templates.manage', checker: 'notifications.approve', targetType: 'notification_template_version', feature: 'NOTIFICATIONS' },
  NOTIFICATION_SEND: { maker: 'notifications.compose', checker: 'notifications.approve', targetType: 'notification_request', feature: 'NOTIFICATIONS' },
  CAMPAIGN_APPROVE: { maker: 'campaigns.draft', checker: 'campaigns.approve', targetType: 'notification_request', feature: 'CAMPAIGNS' },
  NOTIFICATION_RETRY: { maker: 'notifications.retry.request', checker: 'notifications.approve', targetType: 'notification_delivery', feature: 'NOTIFICATIONS' },
  NOTIFICATION_SETTINGS_CHANGE: { maker: 'notifications.settings.manage', checker: 'settings.change.approve', targetType: 'notification_settings', feature: 'NOTIFICATIONS' },
} as const;
export type A7ApprovalAction = keyof typeof A7_APPROVAL_ACTIONS;
export const A7_APPROVAL_ACTION_NAMES = Object.keys(A7_APPROVAL_ACTIONS) as A7ApprovalAction[];
export const isA7Action = (a: string): a is A7ApprovalAction => Object.prototype.hasOwnProperty.call(A7_APPROVAL_ACTIONS, a);

/** Direct (non-approval) operations and their permissions (existing catalogue keys; no new key is introduced). */
export const A7_PERMISSIONS = {
  read: 'notifications.read',
  templatesManage: 'notifications.templates.manage',
  compose: 'notifications.compose',
  schedule: 'notifications.schedule',
  campaignsRead: 'campaigns.read',
  campaignsDraft: 'campaigns.draft',
  campaignsPublish: 'campaigns.publish',
  settingsManage: 'notifications.settings.manage',
} as const;

/** Step-up operations of direct sensitive transitions (A2 step-up engine, bound to target + version + body digest). */
export const A7_STEP_UP = {
  cancel: { operation: 'notifications.request.cancel', targetType: 'notification_request' },
  publish: { operation: 'campaigns.publish', targetType: 'notification_request' },
  campaignCancel: { operation: 'campaigns.request.cancel', targetType: 'notification_request' },
} as const;

export const TEMPLATE_CATEGORIES = ['TRANSACTIONAL', 'SECURITY', 'INTERNAL', 'MARKETING'] as const;
export type TemplateCategory = (typeof TEMPLATE_CATEGORIES)[number];
export const TEMPLATE_AUDIENCES = ['INVESTOR', 'STAFF'] as const;
export const TEMPLATE_VERSION_STATUSES = ['DRAFT', 'APPROVED', 'SUPERSEDED'] as const;
export const CHANNELS = ['IN_APP', 'EMAIL'] as const;
export type Channel = (typeof CHANNELS)[number];
export const UNSUPPORTED_CHANNELS = ['SMS', 'PUSH'] as const;
export const REQUEST_KINDS = ['MANUAL', 'CAMPAIGN'] as const;
export const REQUEST_STATUSES = ['DRAFT', 'APPROVED', 'SCHEDULED', 'DISPATCHING', 'COMPLETED', 'CANCELLED'] as const;
export type RequestStatus = (typeof REQUEST_STATUSES)[number];
export const CAMPAIGN_OBJECTIVES = ['PRODUCT_AWARENESS', 'EDUCATION', 'SERVICE_UPDATE', 'ENGAGEMENT'] as const;
export const AUDIENCE_KINDS = ['ALL_INVESTORS', 'ACCOUNT_STATUS', 'ACCOUNTS', 'INVESTORS'] as const;
export type AudienceKind = (typeof AUDIENCE_KINDS)[number];
export const AUDIENCE_ACCOUNT_STATUSES = ['PENDING_ACTIVATION', 'ACTIVE', 'RESTRICTED', 'SUSPENDED'] as const;

/** Wire values of delivery states (exact casing). DELIVERED is in-app only: e-mail never goes beyond ACCEPTED. */
export const DELIVERY_STATUSES = ['QUEUED', 'SENDING', 'ACCEPTED', 'DELIVERED', 'READ', 'RETRYING', 'FAILED', 'SUPPRESSED', 'CANCELLED', 'UNCERTAIN'] as const;
export type DeliveryStatus = (typeof DELIVERY_STATUSES)[number];
export const DELIVERY_STATUS_LABELS: Record<DeliveryStatus, string> = {
  QUEUED: 'Queued',
  SENDING: 'Sending',
  ACCEPTED: 'Accepted by mail server (not a delivery confirmation)',
  DELIVERED: 'Delivered to inbox',
  READ: 'Read',
  RETRYING: 'Retry scheduled',
  FAILED: 'Failed',
  SUPPRESSED: 'Suppressed (not eligible at send time)',
  CANCELLED: 'Cancelled',
  UNCERTAIN: 'Outcome unknown (needs review; never retried automatically)',
};
/** Allowed transitions (also enforced by notification_deliveries_integrity). */
export const DELIVERY_TRANSITIONS: Record<DeliveryStatus, readonly DeliveryStatus[]> = {
  QUEUED: ['SENDING', 'DELIVERED', 'SUPPRESSED', 'CANCELLED'],
  SENDING: ['ACCEPTED', 'RETRYING', 'FAILED', 'UNCERTAIN', 'SUPPRESSED'],
  RETRYING: ['SENDING', 'FAILED', 'SUPPRESSED', 'CANCELLED'],
  DELIVERED: ['READ'],
  ACCEPTED: [],
  READ: [],
  FAILED: [],
  SUPPRESSED: [],
  CANCELLED: [],
  UNCERTAIN: [],
};

/**
 * Events produced from committed domain evidence. `source` = the committed fact; recipients are resolved in the same
 * transaction. SUPPORT_REPLY is produced by A8 support responses. Extension points (declared, NOT implemented): REPORT_READY, MATURITY_REMINDER (needs an
 * approved lead time — settings.maturityReminderLeadDays stays null until approved).
 */
export const EVENT_TYPES = {
  APPROVAL_REQUESTED: { audience: 'STAFF', source: 'A2 approval request created (eligible independent checkers)' },
  APPROVAL_DECIDED: { audience: 'STAFF', source: 'A2 approval request approved or rejected (the maker)' },
  RECONCILIATION_EXCEPTIONS: { audience: 'STAFF', source: 'Bank statement imported with unmatched lines (finance.reconcile holders)' },
  ACCOUNT_ACTIVATED: { audience: 'INVESTOR', source: 'ACCOUNT_ACTIVATE approval executed' },
  ACCOUNT_SUSPENDED: { audience: 'INVESTOR', source: 'ACCOUNT_SUSPEND approval executed' },
  ACCOUNT_CLOSED: { audience: 'INVESTOR', source: 'ACCOUNT_CLOSE approval executed' },
  BANK_DETAILS_CHANGED: { audience: 'INVESTOR', source: 'BANK_DETAILS_CHANGE approval executed' },
  DEPOSIT_POSTED: { audience: 'INVESTOR', source: 'TRANSACTION_SETTLE (DEPOSIT) approval executed: journal posted' },
  WITHDRAWAL_PAID: { audience: 'INVESTOR', source: 'TRANSACTION_SETTLE (WITHDRAWAL) approval executed: journal posted' },
  INVESTMENT_BOOKED: { audience: 'INVESTOR', source: 'INVESTMENT_BOOK approval executed: journal posted' },
  MATURITY_SETTLED: { audience: 'INVESTOR', source: 'MATURITY_SETTLEMENT approval executed: journal posted' },
  REDEMPTION_SETTLED: { audience: 'INVESTOR', source: 'INVESTMENT_REDEMPTION approval executed: journal posted' },
  ROLLOVER_SETTLED: { audience: 'INVESTOR', source: 'INVESTMENT_ROLLOVER approval executed' },
  INTEREST_PAID: { audience: 'INVESTOR', source: 'INTEREST_PAYMENT_SETTLEMENT approval executed: journal posted' },
  SUPPORT_REPLY: { audience: 'INVESTOR', source: 'A8 staff support response committed (the ticket investor; needs an approved SUPPORT_REPLY template)' },
} as const;
export type EventType = keyof typeof EVENT_TYPES;
export const DECLARED_EXTENSION_EVENTS = ['REPORT_READY', 'MATURITY_REMINDER'] as const;

/** Approved actions → the investor event they produce (only when the execution actually committed the fact). */
export const ACTION_EVENTS: Partial<Record<string, EventType>> = {
  ACCOUNT_ACTIVATE: 'ACCOUNT_ACTIVATED',
  ACCOUNT_SUSPEND: 'ACCOUNT_SUSPENDED',
  ACCOUNT_CLOSE: 'ACCOUNT_CLOSED',
  BANK_DETAILS_CHANGE: 'BANK_DETAILS_CHANGED',
  INVESTMENT_BOOK: 'INVESTMENT_BOOKED',
  MATURITY_SETTLEMENT: 'MATURITY_SETTLED',
  INVESTMENT_REDEMPTION: 'REDEMPTION_SETTLED',
  INVESTMENT_ROLLOVER: 'ROLLOVER_SETTLED',
  INTEREST_PAYMENT_SETTLEMENT: 'INTEREST_PAID',
  // TRANSACTION_SETTLE → DEPOSIT_POSTED / WITHDRAWAL_PAID by transaction type (a7-outbox.service.ts)
};

/**
 * Allowed template variables (strict catalogue). Values are plain text, bounded and escaped on render. Never: OTPs,
 * passwords, tokens, bank account numbers, identity numbers, e-mail addresses or free URLs.
 */
export const TEMPLATE_VARIABLES = {
  accountReference: 'Investment account reference (SFA-…)',
  reference: 'Business reference (investment / transaction / statement)',
  amount: 'Formatted amount with currency (e.g. NGN 1,000.00)',
  actionLabel: 'Approval action label',
  decision: 'approved | rejected',
  statementReference: 'Bank statement reference',
  exceptionCount: 'Number of statement lines needing review',
  productName: 'Published product name (campaigns)',
  date: 'A calendar date (YYYY-MM-DD, WAT)',
  headline: 'Short free text supplied by the maker (manual notices / campaigns)',
} as const;
export type TemplateVariable = keyof typeof TEMPLATE_VARIABLES;
/** Variables a maker may set on a manual notification / campaign (system variables come from the event). */
export const MAKER_VARIABLES: readonly TemplateVariable[] = ['headline', 'date', 'productName', 'reference'];

export const A7_LIMITS = {
  pageSizeDefault: 25,
  pageSizeMax: 100,
  nameMin: 3,
  nameMax: 120,
  subjectMax: 200,
  bodyTextMax: 5000,
  inAppTitleMax: 120,
  inAppBodyMax: 1000,
  ctaUrlMax: 500,
  variablesMax: 20,
  variableValueMax: 200,
  purposeMin: 8,
  purposeMax: 500,
  audienceIdsMax: 100,
  scheduleMinLeadSeconds: 300,
  scheduleMaxDays: 90,
  fanoutPageSize: 500,
  claimBatchMax: 50,
  leaseSeconds: 120,
  defaultWorkerBudgetMs: 50_000,
  eventRecipientsMax: 50,
  inboxPageSizeMax: 50,
} as const;

/** Typed, versioned notification settings (schemaVersion 1). Defaults apply until an approved settings version exists. */
export interface NotificationSettingsV1 {
  schemaVersion: 1;
  /** HTTPS hosts a template CTA link may point to. Empty = no links. */
  allowedLinkHosts: string[];
  /** Whether event notices also produce an e-mail delivery (the e-mail channel must be available too). */
  eventEmailEnabled: boolean;
  emailRetry: { maxAttempts: number; baseDelaySeconds: number };
  /** Audience cap of one manual notification / campaign (checked at submission and approval). */
  recipientCap: number;
  /** null = maturity reminders OFF (no guessed reminder timing). */
  maturityReminderLeadDays: number | null;
}
export const DEFAULT_SETTINGS: NotificationSettingsV1 = {
  schemaVersion: 1,
  allowedLinkHosts: [],
  eventEmailEnabled: false,
  emailRetry: { maxAttempts: 5, baseDelaySeconds: 60 },
  recipientCap: 5000,
  maturityReminderLeadDays: null,
};
export const SETTINGS_BOUNDS = {
  allowedLinkHostsMax: 10,
  maxAttempts: [1, 8] as const,
  baseDelaySeconds: [30, 3600] as const,
  recipientCap: [1, 50000] as const,
  maturityReminderLeadDays: [1, 60] as const,
} as const;

export const A7_BLOCKERS = {
  FEATURE_DEPENDENCY_UNAVAILABLE: 'FEATURE_DEPENDENCY_UNAVAILABLE',
  TEMPLATE_VERSION_NOT_DRAFT: 'TEMPLATE_VERSION_NOT_DRAFT',
  TEMPLATE_VERSION_NOT_APPROVED: 'TEMPLATE_VERSION_NOT_APPROVED',
  TEMPLATE_RETIRED: 'TEMPLATE_RETIRED',
  TEMPLATE_CATEGORY_MISMATCH: 'TEMPLATE_CATEGORY_MISMATCH',
  REQUEST_NOT_DRAFT: 'REQUEST_NOT_DRAFT',
  REQUEST_NOT_APPROVED: 'REQUEST_NOT_APPROVED',
  REQUEST_NOT_CANCELLABLE: 'REQUEST_NOT_CANCELLABLE',
  REQUEST_VERSION_MISSING: 'REQUEST_VERSION_MISSING',
  BINDING_CHANGED: 'BINDING_CHANGED',
  SCHEDULE_IN_PAST: 'SCHEDULE_IN_PAST',
  AUDIENCE_EMPTY: 'AUDIENCE_EMPTY',
  AUDIENCE_EXCEEDS_CAP: 'AUDIENCE_EXCEEDS_CAP',
  CHANNEL_UNAVAILABLE: 'CHANNEL_UNAVAILABLE',
  MARKETING_DELIVERY_BLOCKED: 'MARKETING_DELIVERY_BLOCKED',
  PRODUCT_REFERENCE_INVALID: 'PRODUCT_REFERENCE_INVALID',
  DELIVERY_NOT_RETRYABLE: 'DELIVERY_NOT_RETRYABLE',
  SETTINGS_VERSION_CHANGED: 'SETTINGS_VERSION_CHANGED',
  PUBLISHER_NOT_INDEPENDENT: 'PUBLISHER_NOT_INDEPENDENT',
} as const;
export type A7Blocker = (typeof A7_BLOCKERS)[keyof typeof A7_BLOCKERS];

/** Audit actions written by A7 (all through the existing hash-chained audit). */
export const A7_AUDIT = {
  TEMPLATE_CREATED: 'NOTIFICATION_TEMPLATE_CREATED',
  TEMPLATE_VERSION_DRAFTED: 'NOTIFICATION_TEMPLATE_VERSION_DRAFTED',
  TEMPLATE_VERSION_APPROVED: 'NOTIFICATION_TEMPLATE_VERSION_APPROVED',
  REQUEST_CREATED: 'NOTIFICATION_REQUEST_CREATED',
  REQUEST_UPDATED: 'NOTIFICATION_REQUEST_UPDATED',
  REQUEST_APPROVED: 'NOTIFICATION_REQUEST_APPROVED',
  REQUEST_CANCELLED: 'NOTIFICATION_REQUEST_CANCELLED',
  CAMPAIGN_PUBLISHED: 'CAMPAIGN_PUBLISHED',
  RETRY_QUEUED: 'NOTIFICATION_RETRY_QUEUED',
  SETTINGS_CHANGED: 'NOTIFICATION_SETTINGS_CHANGED',
} as const;
export const A7_AUDIT_ACTIONS = Object.values(A7_AUDIT);
