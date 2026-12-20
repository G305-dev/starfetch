/**
 * Phase A7 — pure rules (no Nest, no I/O): template parsing and validation, the strict `{{variable}}` renderer with
 * escaping, the canonical content hash (byte-identical to a7_template_content_hash in migration 20261218090000),
 * audience / variable / schedule / settings parsing, SMTP outcome classification and retry back-off.
 */
import { createHash } from 'node:crypto';
import { HttpStatus } from '@nestjs/common';
import { ADMIN_ERROR, adminError, validationFailed as vf } from '../core/admin-errors';

const validationFailed = (message: string, context?: Record<string, unknown>) =>
  context ? adminError(HttpStatus.BAD_REQUEST, ADMIN_ERROR.VALIDATION_FAILED, message, context) : vf(message);
import {
  A7_LIMITS,
  AUDIENCE_ACCOUNT_STATUSES,
  AUDIENCE_KINDS,
  AudienceKind,
  Channel,
  CHANNELS,
  DEFAULT_SETTINGS,
  MAKER_VARIABLES,
  NotificationSettingsV1,
  SETTINGS_BOUNDS,
  TEMPLATE_VARIABLES,
  TemplateCategory,
  TemplateVariable,
} from './a7.constants';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TOKEN_RE = /\{\{\s*([A-Za-z][A-Za-z0-9]*)\s*\}\}/g;
// Anything that looks like template logic or another templating language is refused (no executable templates).
const FORBIDDEN_SYNTAX_RE = /\{\{\s*[#/^>!&{]|\{%|%\}|\$\{|<%|%>|\{\{\{|\}\}\}/;
// Free links are not allowed in text: the only link is the validated ctaUrl.
const URL_IN_TEXT_RE = /\b(?:https?|ftp|javascript|data|mailto):|\bwww\.[a-z0-9-]+\./i;
// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/;
const HOST_RE = /^(?=.{3,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

export function sha256Hex(s: string): string {
  return createHash('sha256').update(s, 'utf8').digest('hex');
}

/** Length-prefixed field (UTF-8 octets), as a7_lp() in SQL. */
function lp(v: string | null): string {
  return v === null ? '-' : `${Buffer.byteLength(v, 'utf8')}:${v}`;
}

export interface TemplateContent {
  channels: Channel[];
  subject: string | null;
  bodyText: string | null;
  inAppTitle: string;
  inAppBody: string;
  ctaUrl: string | null;
  variables: TemplateVariable[];
}

/** Canonical content hash of a template version (the database derives the same value; it is never client-chosen). */
export function templateContentHash(templateId: string, category: string, versionNo: number, c: TemplateContent): string {
  const fields = [templateId.toLowerCase(), category, String(versionNo), c.channels.join(','), c.subject, c.bodyText, c.inAppTitle, c.inAppBody, c.ctaUrl, c.variables.join(',')];
  return sha256Hex(`starfetch.a7.template.v1\n${fields.map(lp).join('\n')}`);
}

function text(v: unknown, field: string, min: number, max: number, singleLine: boolean): string {
  if (typeof v !== 'string') throw validationFailed(`${field} is required.`);
  const t = v.trim();
  if (t.length < min || t.length > max) throw validationFailed(`${field} must be ${min}–${max} characters.`);
  if (CONTROL_RE.test(t) || (singleLine && /[\r\n]/.test(t))) throw validationFailed(`${field} contains control characters.`);
  return t;
}

/** The variables a text uses; refuses unknown syntax, free links and undeclared variables. */
export function tokensOf(s: string, field: string): Set<string> {
  if (FORBIDDEN_SYNTAX_RE.test(s)) throw validationFailed(`${field} uses unsupported template syntax (only {{variable}} is allowed).`);
  if (URL_IN_TEXT_RE.test(s)) throw validationFailed(`${field} must not contain links; use ctaUrl (an approved HTTPS host).`);
  const out = new Set<string>();
  for (const m of s.matchAll(TOKEN_RE)) out.add(m[1]);
  const stripped = s.replace(TOKEN_RE, '');
  if (/\{\{|\}\}/.test(stripped)) throw validationFailed(`${field} has an unterminated or invalid {{variable}}.`);
  return out;
}

export function validateCtaUrl(v: unknown, allowedHosts: readonly string[]): string | null {
  if (v === undefined || v === null) return null;
  if (typeof v !== 'string' || v.length > A7_LIMITS.ctaUrlMax) throw validationFailed(`ctaUrl must be an HTTPS URL of at most ${A7_LIMITS.ctaUrlMax} characters.`);
  let u: URL;
  try {
    u = new URL(v);
  } catch {
    throw validationFailed('ctaUrl must be an HTTPS URL.');
  }
  if (u.protocol !== 'https:' || u.username || u.password || u.hash || u.port) throw validationFailed('ctaUrl must be a plain HTTPS URL (no credentials, port or fragment).');
  const host = u.hostname.toLowerCase();
  if (!allowedHosts.includes(host)) throw validationFailed('ctaUrl host is not in the approved link hosts (notification settings).', { allowedLinkHosts: [...allowedHosts] });
  if (u.toString() !== v) throw validationFailed('ctaUrl must be given in canonical form.', { canonical: u.toString() });
  return v;
}

/**
 * Template content of a new version. STAFF templates are in-app only. Every {{variable}} used must be declared and
 * every declared variable must be in the catalogue (and used).
 */
export function parseTemplateContent(b: Record<string, unknown>, o: { audience: 'INVESTOR' | 'STAFF'; category: TemplateCategory; allowedHosts: readonly string[] }): TemplateContent {
  if (!Array.isArray(b.channels) || b.channels.length < 1 || b.channels.length > 2) throw validationFailed('channels must list 1–2 of IN_APP, EMAIL.');
  const channels = [...new Set(b.channels as unknown[])].map((c) => {
    if (typeof c !== 'string' || !(CHANNELS as readonly string[]).includes(c)) throw validationFailed('channels must list 1–2 of IN_APP, EMAIL (SMS and PUSH are unsupported).');
    return c as Channel;
  });
  channels.sort((a, b2) => CHANNELS.indexOf(a) - CHANNELS.indexOf(b2));
  if (o.audience === 'STAFF' && (channels.length !== 1 || channels[0] !== 'IN_APP')) throw validationFailed('Staff notifications are in-app only.');
  const email = channels.includes('EMAIL');
  const subject = email ? text(b.subject, 'subject', 3, A7_LIMITS.subjectMax, true) : b.subject === undefined || b.subject === null ? null : text(b.subject, 'subject', 3, A7_LIMITS.subjectMax, true);
  const bodyText = email ? text(b.bodyText, 'bodyText', 1, A7_LIMITS.bodyTextMax, false) : b.bodyText === undefined || b.bodyText === null ? null : text(b.bodyText, 'bodyText', 1, A7_LIMITS.bodyTextMax, false);
  const inAppTitle = text(b.inAppTitle, 'inAppTitle', 3, A7_LIMITS.inAppTitleMax, true);
  const inAppBody = text(b.inAppBody, 'inAppBody', 1, A7_LIMITS.inAppBodyMax, false);
  const ctaUrl = validateCtaUrl(b.ctaUrl, o.allowedHosts);
  if (!Array.isArray(b.variables) || b.variables.length > A7_LIMITS.variablesMax) throw validationFailed(`variables must be an array of at most ${A7_LIMITS.variablesMax} names.`);
  const declared = [...new Set(b.variables as unknown[])].map((v) => {
    if (typeof v !== 'string' || !Object.prototype.hasOwnProperty.call(TEMPLATE_VARIABLES, v)) {
      throw validationFailed(`variables may only use: ${Object.keys(TEMPLATE_VARIABLES).join(', ')}.`);
    }
    return v as TemplateVariable;
  });
  declared.sort();
  const used = new Set<string>();
  for (const [field, s] of [['subject', subject], ['bodyText', bodyText], ['inAppTitle', inAppTitle], ['inAppBody', inAppBody]] as const) {
    if (s) for (const t of tokensOf(s, field)) used.add(t);
  }
  for (const u of used) if (!declared.includes(u as TemplateVariable)) throw validationFailed(`{{${u}}} is not a declared variable.`);
  for (const d of declared) if (!used.has(d)) throw validationFailed(`Declared variable ${d} is not used.`);
  return { channels, subject, bodyText, inAppTitle, inAppBody, ctaUrl, variables: declared };
}

/** Maker-supplied variable values: exactly the template's declared maker variables, plain bounded text, no links. */
export function parseVariables(v: unknown, declared: readonly string[]): Record<string, string> {
  const obj = v === undefined || v === null ? {} : v;
  if (typeof obj !== 'object' || Array.isArray(obj)) throw validationFailed('variables must be an object.');
  const out: Record<string, string> = {};
  for (const name of declared) {
    if (!MAKER_VARIABLES.includes(name as TemplateVariable)) throw validationFailed(`Template variable ${name} is system-supplied; this template cannot be used for a manual send.`);
  }
  for (const [k, val] of Object.entries(obj as Record<string, unknown>)) {
    if (!declared.includes(k)) throw validationFailed(`Unexpected variable ${k}.`);
    const t = text(val, `variables.${k}`, 1, A7_LIMITS.variableValueMax, true);
    if (URL_IN_TEXT_RE.test(t) || /\{\{|\}\}/.test(t)) throw validationFailed(`variables.${k} must be plain text (no links or template syntax).`);
    out[k] = t;
  }
  for (const name of declared) if (out[name] === undefined) throw validationFailed(`variables.${name} is required.`);
  return Object.fromEntries(Object.entries(out).sort(([a], [b]) => (a < b ? -1 : 1)));
}

export type Audience =
  | { kind: 'ALL_INVESTORS' }
  | { kind: 'ACCOUNT_STATUS'; statuses: string[] }
  | { kind: 'ACCOUNTS'; accountIds: string[] }
  | { kind: 'INVESTORS'; userIds: string[] };

/** Bounded audience rules (no address lists, no free filters). Canonical form (sorted, de-duplicated). */
export function parseAudience(v: unknown): Audience {
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw validationFailed('audience must be an object.');
  const a = v as Record<string, unknown>;
  const kind = a.kind;
  if (typeof kind !== 'string' || !(AUDIENCE_KINDS as readonly string[]).includes(kind)) throw validationFailed(`audience.kind must be one of ${AUDIENCE_KINDS.join(', ')}.`);
  const keys = Object.keys(a);
  const only = (allowed: string[]) => {
    for (const k of keys) if (!allowed.includes(k)) throw validationFailed(`Unexpected field ${k} in audience.`);
  };
  const ids = (x: unknown, field: string) => {
    if (!Array.isArray(x) || x.length < 1 || x.length > A7_LIMITS.audienceIdsMax) throw validationFailed(`${field} must list 1–${A7_LIMITS.audienceIdsMax} ids.`);
    return [...new Set(x.map((i) => {
      if (typeof i !== 'string' || !UUID_RE.test(i)) throw validationFailed(`${field} must contain UUIDs.`);
      return i.toLowerCase();
    }))].sort();
  };
  switch (kind as AudienceKind) {
    case 'ALL_INVESTORS':
      only(['kind']);
      return { kind: 'ALL_INVESTORS' };
    case 'ACCOUNT_STATUS': {
      only(['kind', 'statuses']);
      if (!Array.isArray(a.statuses) || a.statuses.length < 1) throw validationFailed('audience.statuses is required.');
      const statuses = [...new Set(a.statuses.map((s) => {
        if (typeof s !== 'string' || !(AUDIENCE_ACCOUNT_STATUSES as readonly string[]).includes(s)) throw validationFailed(`audience.statuses must use ${AUDIENCE_ACCOUNT_STATUSES.join(', ')}.`);
        return s;
      }))].sort();
      return { kind: 'ACCOUNT_STATUS', statuses };
    }
    case 'ACCOUNTS':
      only(['kind', 'accountIds']);
      return { kind: 'ACCOUNTS', accountIds: ids(a.accountIds, 'audience.accountIds') };
    default:
      only(['kind', 'userIds']);
      return { kind: 'INVESTORS', userIds: ids(a.userIds, 'audience.userIds') };
  }
}

export function describeAudience(a: Audience): string {
  switch (a.kind) {
    case 'ALL_INVESTORS':
      return 'Investors (role INVESTOR, not deactivated) who own or co-own at least one ACTIVE investment account.';
    case 'ACCOUNT_STATUS':
      return `Investors (not deactivated) who own or co-own an investment account in status ${a.statuses.join(' or ')}.`;
    case 'ACCOUNTS':
      return `The individual owners / joint members (not deactivated) of ${a.accountIds.length} listed investment account(s). Corporate accounts have no resolvable recipient and are excluded.`;
    default:
      return `${a.userIds.length} listed investor(s) (role INVESTOR, not deactivated).`;
  }
}

/** UTC ISO timestamp, at least 5 minutes ahead and at most 90 days ahead; null = as soon as approved. */
export function parseSchedule(v: unknown, now: Date): Date | null {
  if (v === undefined || v === null) return null;
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?Z$/.test(v)) throw validationFailed('scheduledFor must be a UTC ISO-8601 timestamp ending in Z (display in WAT = UTC+01:00).');
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) throw validationFailed('scheduledFor is not a valid timestamp.');
  if (d.getTime() < now.getTime() + A7_LIMITS.scheduleMinLeadSeconds * 1000) throw validationFailed(`scheduledFor must be at least ${A7_LIMITS.scheduleMinLeadSeconds / 60} minutes ahead.`);
  if (d.getTime() > now.getTime() + A7_LIMITS.scheduleMaxDays * 86_400_000) throw validationFailed(`scheduledFor must be within ${A7_LIMITS.scheduleMaxDays} days.`);
  return new Date(Math.floor(d.getTime()));
}

/** Typed settings (schemaVersion 1). Unknown fields, secrets, provider URLs or address lists are refused. */
export function parseSettings(v: unknown): NotificationSettingsV1 {
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw validationFailed('settings must be an object.');
  const s = v as Record<string, unknown>;
  const allowed = ['schemaVersion', 'allowedLinkHosts', 'eventEmailEnabled', 'emailRetry', 'recipientCap', 'maturityReminderLeadDays'];
  for (const k of Object.keys(s)) if (!allowed.includes(k)) throw validationFailed(`Unexpected setting ${k} (only typed notification settings are configurable).`);
  if (s.schemaVersion !== 1) throw validationFailed('settings.schemaVersion must be 1.');
  const int = (x: unknown, field: string, [lo, hi]: readonly [number, number]) => {
    if (typeof x !== 'number' || !Number.isInteger(x) || x < lo || x > hi) throw validationFailed(`${field} must be an integer ${lo}–${hi}.`);
    return x;
  };
  if (!Array.isArray(s.allowedLinkHosts) || s.allowedLinkHosts.length > SETTINGS_BOUNDS.allowedLinkHostsMax) throw validationFailed(`settings.allowedLinkHosts must list at most ${SETTINGS_BOUNDS.allowedLinkHostsMax} hosts.`);
  const hosts = [...new Set(s.allowedLinkHosts.map((h) => {
    if (typeof h !== 'string' || !HOST_RE.test(h)) throw validationFailed('settings.allowedLinkHosts must contain lower-case DNS host names (no scheme, port or path).');
    return h;
  }))].sort();
  if (typeof s.eventEmailEnabled !== 'boolean') throw validationFailed('settings.eventEmailEnabled must be a boolean.');
  const r = s.emailRetry;
  if (!r || typeof r !== 'object' || Array.isArray(r)) throw validationFailed('settings.emailRetry must be an object.');
  for (const k of Object.keys(r)) if (!['maxAttempts', 'baseDelaySeconds'].includes(k)) throw validationFailed(`Unexpected field ${k} in settings.emailRetry.`);
  const rr = r as Record<string, unknown>;
  // Maturity reminders are not implemented (lead time not approved; carry-forward): only null is accepted, so a stored
  // value can never silently do nothing.
  if (s.maturityReminderLeadDays !== null) throw validationFailed('settings.maturityReminderLeadDays must be null (maturity reminders are not available yet).');
  const lead = null;
  return {
    schemaVersion: 1,
    allowedLinkHosts: hosts,
    eventEmailEnabled: s.eventEmailEnabled,
    emailRetry: { maxAttempts: int(rr.maxAttempts, 'settings.emailRetry.maxAttempts', SETTINGS_BOUNDS.maxAttempts), baseDelaySeconds: int(rr.baseDelaySeconds, 'settings.emailRetry.baseDelaySeconds', SETTINGS_BOUNDS.baseDelaySeconds) },
    recipientCap: int(s.recipientCap, 'settings.recipientCap', SETTINGS_BOUNDS.recipientCap),
    maturityReminderLeadDays: lead,
  };
}

/** Stored settings → typed (defensive: an unreadable stored value falls back to the defaults, never to "more open"). */
export function storedSettings(v: unknown): NotificationSettingsV1 {
  try {
    return parseSettings(v);
  } catch {
    return DEFAULT_SETTINGS;
  }
}

// ── Rendering ───────────────────────────────────────────────────────────────

export function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

/** Substitutes {{variable}} with bound values (plain text). A missing value renders as an empty string (never the raw token). */
export function renderText(s: string, vars: Record<string, unknown>): string {
  return s.replace(TOKEN_RE, (_m, name: string) => {
    const v = vars[name];
    return typeof v === 'string' || typeof v === 'number' ? String(v).replace(/[\r\n]+/g, ' ') : '';
  });
}

/** Escaped HTML e-mail body: paragraphs of escaped text and an optional escaped CTA link. No template HTML exists. */
export function renderEmailHtml(bodyText: string, vars: Record<string, unknown>, ctaUrl: string | null, ctaLabel = 'Open Starfetch'): string {
  const paras = renderText(bodyText, vars)
    .split(/\n{2,}/)
    .map((p) => `<p>${escapeHtml(p).replace(/\n/g, '<br>')}</p>`)
    .join('');
  const cta = ctaUrl ? `<p><a href="${escapeHtml(ctaUrl)}">${escapeHtml(ctaLabel)}</a></p>` : '';
  return `<!doctype html><html><body>${paras}${cta}</body></html>`;
}

/** Stable RFC 5322 Message-ID of an e-mail delivery (assigned before the first attempt; never changes). */
export function emailMessageId(deliveryId: string, generation: number, domain: string): string {
  return `<${deliveryId.toLowerCase()}.${generation}@${domain}>`;
}

/** Exponential back-off with a cap (seconds): base · 2^(attempt-1), at most 6 hours. */
export function backoffSeconds(attempt: number, base: number): number {
  return Math.min(base * 2 ** Math.max(0, attempt - 1), 6 * 3600);
}

export type SmtpOutcome = { kind: 'ACCEPTED' } | { kind: 'TRANSIENT_FAILURE' | 'PERMANENT_FAILURE' | 'UNCERTAIN'; code: string };

/**
 * Classifies a completed hand-over: ACCEPTED only when the relay explicitly accepted exactly the intended envelope
 * recipient (nodemailer `accepted` = [to], `rejected` = []) with a 2xx final reply. Anything else is UNCERTAIN — never
 * reported as accepted and never retried blindly.
 */
export function classifySmtpAcceptance(info: unknown, to: string): SmtpOutcome {
  const i = (info ?? {}) as { accepted?: unknown; rejected?: unknown; response?: unknown };
  const addr = (v: unknown): string | null =>
    typeof v === 'string' ? v.trim().toLowerCase() : v && typeof v === 'object' && typeof (v as { address?: unknown }).address === 'string' ? (v as { address: string }).address.trim().toLowerCase() : null;
  if (!Array.isArray(i.accepted) || !Array.isArray(i.rejected)) return { kind: 'UNCERTAIN', code: 'SMTP_ACCEPTANCE_UNVERIFIED' };
  const target = to.trim().toLowerCase();
  const accepted = i.accepted.map(addr);
  const rejected = i.rejected.map(addr);
  // Refused before DATA for the intended recipient: nothing was handed over for them.
  if (rejected.includes(target) && !accepted.includes(target)) return { kind: 'PERMANENT_FAILURE', code: 'SMTP_RECIPIENT_REJECTED' };
  const response = typeof i.response === 'string' ? i.response : '';
  if (accepted.length === 1 && accepted[0] === target && rejected.length === 0 && /^2[0-9]{2}(?:[ -]|$)/.test(response)) return { kind: 'ACCEPTED' };
  return { kind: 'UNCERTAIN', code: 'SMTP_ACCEPTANCE_UNVERIFIED' };
}

/**
 * Classifies a transport error. Only outcomes where the message provably was NOT handed over are retryable:
 *  - 4xx reply → TRANSIENT (server deferred); 5xx reply → PERMANENT (server refused);
 *  - connection / DNS / TLS / auth failure before the DATA phase → TRANSIENT (nothing was sent);
 *  - anything else (socket loss or timeout during / after DATA, unknown errors) → UNCERTAIN (never retried blindly).
 */
export function classifySmtpError(e: unknown): SmtpOutcome {
  const err = (e ?? {}) as { responseCode?: unknown; code?: unknown; command?: unknown };
  const rc = typeof err.responseCode === 'number' ? err.responseCode : null;
  const code = typeof err.code === 'string' ? err.code : '';
  const command = typeof err.command === 'string' ? err.command.toUpperCase() : '';
  if (rc !== null && rc >= 500 && rc < 600) return { kind: 'PERMANENT_FAILURE', code: `SMTP_${rc}` };
  if (rc !== null && rc >= 400 && rc < 500) return { kind: 'TRANSIENT_FAILURE', code: `SMTP_${rc}` };
  const beforeData = command === '' || command === 'CONN' || command.startsWith('EHLO') || command.startsWith('HELO') || command.startsWith('AUTH') || command.startsWith('STARTTLS') || command.startsWith('MAIL') || command.startsWith('RCPT');
  if (command === 'CONN' && code === 'ETIMEDOUT') return { kind: 'TRANSIENT_FAILURE', code: 'SMTP_CONNECT_TIMEOUT' };
  if (['ECONNECTION', 'EDNS', 'ETLS', 'EAUTH', 'ECONNREFUSED', 'ENOTFOUND'].includes(code) && beforeData) {
    return { kind: 'TRANSIENT_FAILURE', code: `SMTP_${code.replace(/^E/, '') || 'CONNECTION'}` };
  }
  return { kind: 'UNCERTAIN', code: 'SMTP_RESULT_UNKNOWN' };
}
