import nodemailer, { Transporter } from 'nodemailer';
import { classifySmtpAcceptance, classifySmtpError, SmtpOutcome } from './a7-rules';

/**
 * Phase A7 — the narrow e-mail transport used by the notification worker. It reuses the existing SMTP relay settings
 * (SMTP_HOST / SMTP_PORT / SMTP_SECURE / SMTP_USER / SMTP_PASS / SMTP_FROM — the same variables as the verification
 * mail) and adds nothing provider-specific.
 *
 * Transport security (fail closed — an invalid configuration leaves the e-mail channel OFF and the worker refuses):
 *   - TLS is mandatory: SMTP_SECURE=true (implicit TLS, usually 465) or STARTTLS required on the plain port (requireTLS:
 *     the relay must offer STARTTLS or the conversation is aborted BEFORE authentication or any message data).
 *     The only exception is a loopback relay (localhost / 127.0.0.1 / ::1) outside production — a local mail catcher.
 *   - certificates are always verified against the relay host name (rejectUnauthorized true, TLS 1.2+); no setting can
 *     turn that off, and NODE_TLS_REJECT_UNAUTHORIZED=0 makes the configuration invalid;
 *   - in production the relay must be authenticated (SMTP_USER + SMTP_PASS), a valid SMTP_FROM is required and a
 *     loopback relay is refused.
 * Acceptance: ACCEPTED only when the relay explicitly accepted exactly the intended envelope recipient with a 2xx reply
 * (classifySmtpAcceptance); anything ambiguous is UNCERTAIN. ACCEPTED is never DELIVERED: SMTP gives no mailbox-delivery
 * confirmation and no bounce processing is integrated.
 *
 * Nothing in here logs addresses, bodies, host names or credentials (nodemailer logger and debug are off; problems are
 * reported by variable NAME only).
 */
export interface A7OutgoingMail {
  to: string;
  subject: string;
  text: string;
  html: string;
  /** Stable RFC 5322 Message-ID of the delivery (the same on every attempt of one generation). */
  messageId: string;
}

export interface A7MailTransport {
  send(mail: A7OutgoingMail): Promise<SmtpOutcome>;
  close(): void;
}

export interface A7SmtpSettings {
  host: string;
  port: number;
  /** Implicit TLS from the first byte. */
  secure: boolean;
  /** STARTTLS is required when not `secure` (false only for a loopback relay outside production). */
  requireTls: boolean;
  from: string;
  user?: string;
  pass?: string;
  /** Hard ceiling for one SMTP conversation (ms). A timeout after the DATA phase is UNCERTAIN, never retried blindly. */
  timeoutMs: number;
}

export interface A7SmtpConfig {
  /** SMTP_HOST is set (the host itself is never reported anywhere). */
  configured: boolean;
  /** Valid settings, or null when not configured or invalid. */
  settings: A7SmtpSettings | null;
  /** Variable names that make the configuration invalid (never their values). */
  problems: string[];
}

const LOOPBACK = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);
const HOST_RE = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$|^\[?::1\]?$|^\d{1,3}(\.\d{1,3}){3}$/i;
const FROM_RE = /^(?:[^<>\r\n]{0,100}<)?[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{3,100}>?$/;

/** Parses and validates the SMTP variables. Never throws; never echoes a value. */
export function parseSmtpConfig(env: NodeJS.ProcessEnv): A7SmtpConfig {
  const host = env.SMTP_HOST?.trim().toLowerCase();
  if (!host) return { configured: false, settings: null, problems: [] };
  const problems: string[] = [];
  const production = env.NODE_ENV === 'production';
  if (!HOST_RE.test(host)) problems.push('SMTP_HOST');
  const loopback = LOOPBACK.has(host);
  if (production && loopback) problems.push('SMTP_HOST (loopback relay refused in production)');
  const rawSecure = env.SMTP_SECURE?.trim();
  if (rawSecure !== undefined && rawSecure !== '' && rawSecure !== 'true' && rawSecure !== 'false') problems.push('SMTP_SECURE');
  const secure = rawSecure === 'true';
  const rawPort = env.SMTP_PORT?.trim();
  let port: number;
  if (rawPort === undefined || rawPort === '') {
    port = secure ? 465 : production || !loopback ? 587 : 1025;
  } else if (/^[0-9]{1,5}$/.test(rawPort) && Number(rawPort) >= 1 && Number(rawPort) <= 65535) {
    port = Number(rawPort);
  } else {
    port = 0;
    problems.push('SMTP_PORT');
  }
  const user = env.SMTP_USER?.trim() || undefined;
  const pass = env.SMTP_PASS || undefined;
  if (Boolean(user) !== Boolean(pass)) problems.push('SMTP_USER / SMTP_PASS (both or neither)');
  if (production && !user) problems.push('SMTP_USER / SMTP_PASS (an authenticated relay is required in production)');
  const rawFrom = env.SMTP_FROM?.trim();
  if (rawFrom !== undefined && rawFrom !== '' && !FROM_RE.test(rawFrom)) problems.push('SMTP_FROM');
  if (production && !rawFrom) problems.push('SMTP_FROM (required in production)');
  if (env.NODE_TLS_REJECT_UNAUTHORIZED === '0') problems.push('NODE_TLS_REJECT_UNAUTHORIZED (certificate verification must stay on)');
  const requireTls = !secure && (production || !loopback);
  if (problems.length > 0) return { configured: true, settings: null, problems };
  return {
    configured: true,
    settings: { host, port, secure, requireTls, from: rawFrom || 'Starfetch <no-reply@starfetch.local>', user, pass, timeoutMs: 20_000 },
    problems: [],
  };
}

/** Valid settings or null (not configured / invalid). */
export function smtpSettingsFromEnv(env: NodeJS.ProcessEnv): A7SmtpSettings | null {
  return parseSmtpConfig(env).settings;
}

/** The domain part used for Message-IDs (from SMTP_FROM; falls back to starfetch.local). Never the relay host. */
export function messageIdDomain(from: string): string {
  const m = /@([a-z0-9.-]{3,100})>?\s*$/i.exec(from.trim());
  return (m?.[1] ?? 'starfetch.local').toLowerCase();
}

/** The bare sender address of SMTP_FROM ("Name <a@b>" or "a@b"). */
export function fromAddress(from: string): string {
  const m = /<([^<>\s]+)>\s*$/.exec(from.trim());
  return (m?.[1] ?? from.trim()).toLowerCase();
}

/** The nodemailer options for validated settings (exported for unit tests of the TLS policy). */
export function smtpTransportOptions(s: A7SmtpSettings) {
  const tlsOn = s.secure || s.requireTls;
  return {
    host: s.host,
    port: s.port,
    secure: s.secure,
    requireTLS: s.requireTls,
    ignoreTLS: false,
    // Certificate verification is never optional; TLS 1.2+ and SNI = the relay host.
    tls: tlsOn ? { rejectUnauthorized: true, minVersion: 'TLSv1.2' as const, servername: s.host } : { rejectUnauthorized: true },
    auth: s.user ? { user: s.user, pass: s.pass } : undefined,
    pool: false,
    connectionTimeout: Math.min(10_000, s.timeoutMs),
    greetingTimeout: Math.min(10_000, s.timeoutMs),
    socketTimeout: s.timeoutMs,
    logger: false,
    debug: false,
    disableFileAccess: true,
    disableUrlAccess: true,
  };
}

export class SmtpA7MailTransport implements A7MailTransport {
  private readonly transporter: Transporter;

  constructor(private readonly s: A7SmtpSettings) {
    this.transporter = nodemailer.createTransport(smtpTransportOptions(s));
  }

  async send(mail: A7OutgoingMail): Promise<SmtpOutcome> {
    try {
      const info: unknown = await this.transporter.sendMail({
        from: this.s.from,
        to: mail.to,
        // The envelope is exactly the intended recipient (never derived from headers).
        envelope: { from: fromAddress(this.s.from), to: [mail.to] },
        subject: mail.subject,
        text: mail.text,
        html: mail.html,
        messageId: mail.messageId,
      });
      return classifySmtpAcceptance(info, mail.to);
    } catch (e) {
      return classifySmtpError(e);
    }
  }

  close(): void {
    this.transporter.close();
  }
}
