import { parseA7Config } from './a7-config';
import { fromAddress, messageIdDomain, parseSmtpConfig, smtpSettingsFromEnv, smtpTransportOptions } from './a7-mail-transport';
import { NotificationDispatcher } from './notification-dispatcher';
import {
  backoffSeconds,
  classifySmtpAcceptance,
  classifySmtpError,
  emailMessageId,
  escapeHtml,
  parseAudience,
  parseSchedule,
  parseSettings,
  parseTemplateContent,
  parseVariables,
  renderEmailHtml,
  renderText,
  storedSettings,
  templateContentHash,
  tokensOf,
  validateCtaUrl,
} from './a7-rules';
import { A7_APPROVAL_ACTIONS, A7_ENABLED_VALUE, A7_FLAGS, D37_CONSENT_STANDARD_APPROVED, DEFAULT_SETTINGS, DELIVERY_STATUSES } from './a7.constants';

/** Phase A7 pure rules (AR-xx). No Nest, no database, no network. */
const HOSTS = ['app.starfetch.example'];
const BASE = {
  channels: ['EMAIL', 'IN_APP'],
  subject: 'Update on {{reference}}',
  bodyText: 'Hello. {{headline}}\n\nReference {{reference}}.',
  inAppTitle: 'Update',
  inAppBody: '{{headline}} ({{reference}})',
  variables: ['reference', 'headline'],
};
const NOW = new Date('2026-12-17T09:00:00.000Z');
const SETTINGS = { schemaVersion: 1, allowedLinkHosts: ['app.starfetch.example'], eventEmailEnabled: false, emailRetry: { maxAttempts: 5, baseDelaySeconds: 60 }, recipientCap: 5000, maturityReminderLeadDays: null };

function code(fn: () => unknown): string | undefined {
  try {
    fn();
    return undefined;
  } catch (e) {
    const r = (e as { getResponse?: () => { code?: string } }).getResponse?.();
    return r?.code ?? 'THROWN';
  }
}

describe('A7 rules', () => {
  describe('AR-01 template content', () => {
    it('accepts a strict template, sorts channels and variables', () => {
      const c = parseTemplateContent({ ...BASE, ctaUrl: 'https://app.starfetch.example/dashboard' }, { audience: 'INVESTOR', category: 'TRANSACTIONAL', allowedHosts: HOSTS });
      expect(c.channels).toEqual(['IN_APP', 'EMAIL']);
      expect(c.variables).toEqual(['headline', 'reference']);
      expect(c.ctaUrl).toBe('https://app.starfetch.example/dashboard');
    });

    it('refuses template logic, other templating syntax, free links and undeclared / unused variables', () => {
      const p = (o: Record<string, unknown>) => () => parseTemplateContent({ ...BASE, ...o }, { audience: 'INVESTOR', category: 'TRANSACTIONAL', allowedHosts: HOSTS });
      for (const bad of ['{{#if x}}y{{/if}}', '{{{headline}}}', '${headline}', '<% x %>', '{% if %}', 'see https://evil.example', 'www.evil.example', '{{ headline', 'javascript:alert(1)']) {
        expect({ bad, code: code(p({ inAppBody: `${bad} {{headline}} {{reference}}` })) }).toEqual({ bad, code: 'VALIDATION_FAILED' });
      }
      expect(code(p({ inAppBody: '{{headline}} {{reference}} {{amount}}' }))).toBe('VALIDATION_FAILED');
      expect(code(p({ variables: ['reference', 'headline', 'date'] }))).toBe('VALIDATION_FAILED');
      expect(code(p({ variables: ['reference', 'headline', 'password'] }))).toBe('VALIDATION_FAILED');
      expect(code(p({ channels: ['SMS'] }))).toBe('VALIDATION_FAILED');
      expect(code(p({ channels: ['PUSH', 'IN_APP'] }))).toBe('VALIDATION_FAILED');
      expect(code(p({ inAppTitle: 'Line\nbreak' }))).toBe('VALIDATION_FAILED');
      expect(code(p({ subject: undefined }))).toBe('VALIDATION_FAILED'); // e-mail needs a subject
    });

    it('staff templates are in-app only', () => {
      expect(code(() => parseTemplateContent(BASE, { audience: 'STAFF', category: 'INTERNAL', allowedHosts: HOSTS }))).toBe('VALIDATION_FAILED');
      const c = parseTemplateContent({ channels: ['IN_APP'], inAppTitle: 'Review', inAppBody: 'Statement {{statementReference}}', variables: ['statementReference'] }, { audience: 'STAFF', category: 'INTERNAL', allowedHosts: [] });
      expect([c.channels, c.subject, c.bodyText]).toEqual([['IN_APP'], null, null]);
    });

    it('AR-02 CTA links: HTTPS, approved host, canonical, no credentials / port / fragment', () => {
      expect(validateCtaUrl(undefined, HOSTS)).toBeNull();
      expect(validateCtaUrl('https://app.starfetch.example/x?y=1', HOSTS)).toBe('https://app.starfetch.example/x?y=1');
      for (const bad of ['http://app.starfetch.example/', 'https://evil.example/', 'https://u:p@app.starfetch.example/', 'https://app.starfetch.example:8443/', 'https://app.starfetch.example/#x', 'https://APP.starfetch.example/', 'javascript:alert(1)', 'https://app.starfetch.example.evil.example/']) {
        expect({ bad, code: code(() => validateCtaUrl(bad, HOSTS)) }).toEqual({ bad, code: 'VALIDATION_FAILED' });
      }
      expect(code(() => validateCtaUrl('https://app.starfetch.example/', []))).toBe('VALIDATION_FAILED');
    });

    it('AR-03 the content hash is deterministic, length-prefixed and binds every field', () => {
      const c = parseTemplateContent(BASE, { audience: 'INVESTOR', category: 'TRANSACTIONAL', allowedHosts: HOSTS });
      const id = 'A7000000-0000-4000-8000-000000000099';
      const h = templateContentHash(id, 'TRANSACTIONAL', 1, c);
      expect(h).toMatch(/^[0-9a-f]{64}$/);
      expect(templateContentHash(id.toLowerCase(), 'TRANSACTIONAL', 1, c)).toBe(h);
      expect(templateContentHash(id, 'MARKETING', 1, c)).not.toBe(h);
      expect(templateContentHash(id, 'TRANSACTIONAL', 2, c)).not.toBe(h);
      expect(templateContentHash(id, 'TRANSACTIONAL', 1, { ...c, inAppBody: `${c.inAppBody} ` })).not.toBe(h);
      // Length prefixes: moving text between adjacent fields changes the hash.
      expect(templateContentHash(id, 'TRANSACTIONAL', 1, { ...c, inAppTitle: 'Updat', inAppBody: `e${c.inAppBody}` })).not.toBe(h);
      expect(templateContentHash(id, 'TRANSACTIONAL', 1, { ...c, ctaUrl: null })).toBe(h);
    });

    it('tokensOf returns the used variables', () => {
      expect([...tokensOf('A {{headline}} and {{ reference }}', 'x')].sort()).toEqual(['headline', 'reference']);
    });
  });

  describe('AR-04 rendering and escaping', () => {
    it('substitutes bound values only; never leaves raw tokens; strips line breaks from values', () => {
      expect(renderText('Hi {{headline}} / {{missing}}', { headline: 'a\r\nb' })).toBe('Hi a b / ');
      expect(renderText('{{headline}}', { headline: { toString: () => 'x' } })).toBe('');
    });

    it('HTML e-mail escapes every value and the CTA; template text is never HTML', () => {
      const html = renderEmailHtml('Hello {{headline}}\n\nSecond <b>para</b>', { headline: '<script>alert("x")</script>' }, 'https://app.starfetch.example/a?b=1&c="2"');
      expect(html).not.toMatch(/<script|<b>/);
      expect(html).toContain('&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;');
      expect(html).toContain('href="https://app.starfetch.example/a?b=1&amp;c=&quot;2&quot;"');
      expect(escapeHtml(`'&`)).toBe('&#39;&amp;');
    });
  });

  describe('AR-05 maker variables', () => {
    it('exactly the declared maker variables, plain bounded text', () => {
      expect(parseVariables({ reference: 'SFI-1', headline: 'Hello' }, ['headline', 'reference'])).toEqual({ headline: 'Hello', reference: 'SFI-1' });
      expect(code(() => parseVariables({ headline: 'x' }, ['headline', 'reference']))).toBe('VALIDATION_FAILED');
      expect(code(() => parseVariables({ headline: 'x', other: 'y' }, ['headline']))).toBe('VALIDATION_FAILED');
      expect(code(() => parseVariables({ headline: 'see https://evil.example' }, ['headline']))).toBe('VALIDATION_FAILED');
      expect(code(() => parseVariables({ headline: '{{amount}}' }, ['headline']))).toBe('VALIDATION_FAILED');
      expect(code(() => parseVariables({ headline: 'x'.repeat(201) }, ['headline']))).toBe('VALIDATION_FAILED');
      // System variables (amount, accountReference …) cannot be maker-supplied: such templates are event-only.
      expect(code(() => parseVariables({ amount: 'NGN 1' }, ['amount']))).toBe('VALIDATION_FAILED');
    });
  });

  describe('AR-06 audience', () => {
    it('bounded kinds in canonical form; no free filters or addresses', () => {
      expect(parseAudience({ kind: 'ALL_INVESTORS' })).toEqual({ kind: 'ALL_INVESTORS' });
      expect(parseAudience({ kind: 'ACCOUNT_STATUS', statuses: ['SUSPENDED', 'ACTIVE', 'ACTIVE'] })).toEqual({ kind: 'ACCOUNT_STATUS', statuses: ['ACTIVE', 'SUSPENDED'] });
      const a = 'BBBBBBBB-0000-4000-8000-000000000002';
      const b = 'aaaaaaaa-0000-4000-8000-000000000001';
      expect(parseAudience({ kind: 'INVESTORS', userIds: [a, b, a.toLowerCase()] })).toEqual({ kind: 'INVESTORS', userIds: [b, a.toLowerCase()] });
      for (const bad of [null, [], { kind: 'EMAILS', emails: ['x@y.z'] }, { kind: 'ALL_INVESTORS', where: 'x' }, { kind: 'ACCOUNT_STATUS', statuses: ['CLOSED'] }, { kind: 'ACCOUNTS', accountIds: [] }, { kind: 'INVESTORS', userIds: ['x'] }, { kind: 'INVESTORS', userIds: Array.from({ length: 101 }, (_, i) => `aaaaaaaa-0000-4000-8000-${String(i).padStart(12, '0')}`) }]) {
        expect({ bad, code: code(() => parseAudience(bad)) }).toEqual({ bad, code: 'VALIDATION_FAILED' });
      }
    });
  });

  describe('AR-07 schedule (UTC storage; WAT display)', () => {
    it('UTC Z timestamps 5 minutes – 90 days ahead; null = on approval', () => {
      expect(parseSchedule(null, NOW)).toBeNull();
      expect(parseSchedule('2026-12-17T09:05:00Z', NOW)?.toISOString()).toBe('2026-12-17T09:05:00.000Z');
      // 10:05 WAT is 09:05Z; an offset form is refused so the stored instant is never ambiguous.
      expect(code(() => parseSchedule('2026-12-17T10:05:00+01:00', NOW))).toBe('VALIDATION_FAILED');
      expect(code(() => parseSchedule('2026-12-17T09:04:59Z', NOW))).toBe('VALIDATION_FAILED');
      expect(parseSchedule('2027-03-17T09:00:00Z', NOW)?.toISOString()).toBe('2027-03-17T09:00:00.000Z');
      expect(code(() => parseSchedule('2027-03-17T09:00:01Z', NOW))).toBe('VALIDATION_FAILED');
      expect(code(() => parseSchedule('2026-13-01T00:00:00Z', NOW))).toBe('VALIDATION_FAILED');
    });
  });

  describe('AR-08 typed settings', () => {
    it('schemaVersion 1, bounded, no unknown fields; reminders stay unavailable; unreadable stored value → defaults', () => {
      expect(parseSettings(SETTINGS)).toEqual(SETTINGS);
      expect(code(() => parseSettings({ ...SETTINGS, smtpPassword: 'x' }))).toBe('VALIDATION_FAILED');
      expect(code(() => parseSettings({ ...SETTINGS, schemaVersion: 2 }))).toBe('VALIDATION_FAILED');
      expect(code(() => parseSettings({ ...SETTINGS, allowedLinkHosts: ['https://x.example'] }))).toBe('VALIDATION_FAILED');
      expect(code(() => parseSettings({ ...SETTINGS, recipientCap: 0 }))).toBe('VALIDATION_FAILED');
      expect(code(() => parseSettings({ ...SETTINGS, emailRetry: { maxAttempts: 9, baseDelaySeconds: 60 } }))).toBe('VALIDATION_FAILED');
      expect(code(() => parseSettings({ ...SETTINGS, emailRetry: { maxAttempts: 3, baseDelaySeconds: 60, extra: 1 } }))).toBe('VALIDATION_FAILED');
      expect(code(() => parseSettings({ ...SETTINGS, maturityReminderLeadDays: 7 }))).toBe('VALIDATION_FAILED');
      expect(storedSettings({ junk: true })).toEqual(DEFAULT_SETTINGS);
      expect(DEFAULT_SETTINGS.eventEmailEnabled).toBe(false);
      expect(DEFAULT_SETTINGS.allowedLinkHosts).toEqual([]);
    });
  });

  describe('AR-09 SMTP outcomes and retry', () => {
    it('only provable non-hand-overs are retryable; ambiguity is UNCERTAIN; 2xx is ACCEPTED (never DELIVERED)', () => {
      expect(classifySmtpError({ responseCode: 550, command: 'RCPT TO' })).toEqual({ kind: 'PERMANENT_FAILURE', code: 'SMTP_550' });
      expect(classifySmtpError({ responseCode: 451, command: 'DATA' })).toEqual({ kind: 'TRANSIENT_FAILURE', code: 'SMTP_451' });
      expect(classifySmtpError({ code: 'ECONNECTION', command: 'CONN' }).kind).toBe('TRANSIENT_FAILURE');
      expect(classifySmtpError({ code: 'ETIMEDOUT', command: 'CONN' }).kind).toBe('TRANSIENT_FAILURE');
      expect(classifySmtpError({ code: 'ETIMEDOUT', command: 'DATA' })).toEqual({ kind: 'UNCERTAIN', code: 'SMTP_RESULT_UNKNOWN' });
      expect(classifySmtpError({ code: 'ECONNECTION', command: 'DATA' }).kind).toBe('UNCERTAIN');
      expect(classifySmtpError(new Error('???')).kind).toBe('UNCERTAIN');
      expect(classifySmtpError(undefined).kind).toBe('UNCERTAIN');
      expect(DELIVERY_STATUSES).toContain('ACCEPTED');
    });

    it('exponential back-off capped at 6 hours; stable Message-ID per delivery generation', () => {
      expect([1, 2, 3, 4].map((n) => backoffSeconds(n, 60))).toEqual([60, 120, 240, 480]);
      expect(backoffSeconds(30, 3600)).toBe(21600);
      expect(emailMessageId('AAAAAAAA-0000-4000-8000-000000000001', 2, 'starfetch.example')).toBe('<aaaaaaaa-0000-4000-8000-000000000001.2@starfetch.example>');
      expect(messageIdDomain('Starfetch <no-reply@Mail.Starfetch.example>')).toBe('mail.starfetch.example');
      expect(messageIdDomain('nonsense')).toBe('starfetch.local');
    });
  });

  describe('AR-10 configuration fails closed', () => {
    const on = A7_ENABLED_VALUE;
    it('every flag is exactly approved-v1, independent, and nothing is on by default', () => {
      const d = parseA7Config({});
      expect([d.notifications, d.campaigns, d.events, d.dispatch, d.email, d.investorInbox, d.marketingDelivery]).toEqual([false, false, false, false, false, false, false]);
      expect(parseA7Config({ [A7_FLAGS.NOTIFICATIONS]: 'true' }).notifications).toBe(false);
      expect(parseA7Config({ [A7_FLAGS.NOTIFICATIONS]: 'approved-v1 ' }).notifications).toBe(false);
      const c = parseA7Config({ [A7_FLAGS.CAMPAIGNS]: on });
      expect([c.campaigns, c.problems.length > 0]).toEqual([false, true]);
      const e = parseA7Config({ [A7_FLAGS.EMAIL]: on });
      expect([e.email, e.smtpConfigured, e.problems.length > 0]).toEqual([false, false, true]);
      expect(parseA7Config({ [A7_FLAGS.EMAIL]: on, SMTP_HOST: 'smtp.sandbox.invalid' }).email).toBe(true);
      expect(parseA7Config({ [A7_FLAGS.DISPATCH]: on }).email).toBe(false);
    });

    it('D-37: marketing delivery stays blocked whatever MARKETING_DELIVERY_ENABLED says', () => {
      expect(D37_CONSENT_STANDARD_APPROVED).toBe(false);
      const m = parseA7Config({ [A7_FLAGS.MARKETING_DELIVERY]: on, [A7_FLAGS.NOTIFICATIONS]: on, [A7_FLAGS.CAMPAIGNS]: on });
      expect([m.marketingRequested, m.marketingDelivery, m.campaigns]).toEqual([true, false, true]);
    });

    it('SMTP settings never invent a host; the worker reuses the existing SMTP variables; an invalid value fails closed', () => {
      expect(smtpSettingsFromEnv({})).toBeNull();
      expect(smtpSettingsFromEnv({ SMTP_HOST: '  ' })).toBeNull();
      // Closeout: an invalid port is no longer silently replaced by 1025 — the configuration is invalid (names only).
      const bad = parseSmtpConfig({ SMTP_HOST: 'smtp.sandbox.invalid', SMTP_PORT: 'x' });
      expect([bad.configured, bad.settings, bad.problems]).toEqual([true, null, ['SMTP_PORT']]);
      expect(smtpSettingsFromEnv({ SMTP_HOST: 'smtp.sandbox.invalid', SMTP_PORT: '2525' })).toMatchObject({ host: 'smtp.sandbox.invalid', port: 2525, secure: false, requireTls: true });
      expect(parseSmtpConfig({ SMTP_HOST: 'smtp.sandbox.invalid', SMTP_SECURE: 'yes' }).problems).toEqual(['SMTP_SECURE']);
      expect(parseSmtpConfig({ SMTP_HOST: 'smtp.sandbox.invalid', SMTP_USER: 'u' }).problems).toEqual(['SMTP_USER / SMTP_PASS (both or neither)']);
      expect(parseSmtpConfig({ SMTP_HOST: 'bad host!' }).problems).toEqual(['SMTP_HOST']);
      expect(parseSmtpConfig({ SMTP_HOST: 'smtp.sandbox.invalid', SMTP_FROM: 'not an address' }).problems).toEqual(['SMTP_FROM']);
      expect(parseSmtpConfig({ SMTP_HOST: 'smtp.sandbox.invalid', NODE_TLS_REJECT_UNAUTHORIZED: '0' }).problems).toEqual(['NODE_TLS_REJECT_UNAUTHORIZED (certificate verification must stay on)']);
      // Problems never echo a value.
      const secret = parseSmtpConfig({ SMTP_HOST: 'smtp.sandbox.invalid', SMTP_USER: 'synthetic-user', SMTP_PORT: 'sixty' });
      expect(JSON.stringify(secret.problems)).not.toMatch(/synthetic-user|sixty|sandbox/);
      expect([fromAddress('Starfetch <No-Reply@Starfetch.Example>'), fromAddress('a@b.example')]).toEqual(['no-reply@starfetch.example', 'a@b.example']);
    });

    it('SMTP TLS policy: mandatory verified TLS (implicit or required STARTTLS), authenticated in production; loopback plain only outside production', () => {
      const prodBase = { NODE_ENV: 'production', SMTP_HOST: 'smtp.relay.example', SMTP_USER: 'u', SMTP_PASS: 'p', SMTP_FROM: 'Starfetch <no-reply@starfetch.example>' };
      const implicit = smtpSettingsFromEnv({ ...prodBase, SMTP_SECURE: 'true' })!;
      expect([implicit.port, implicit.secure, implicit.requireTls]).toEqual([465, true, false]);
      const starttls = smtpSettingsFromEnv(prodBase)!;
      expect([starttls.port, starttls.secure, starttls.requireTls]).toEqual([587, false, true]);
      for (const s of [implicit, starttls]) {
        const o = smtpTransportOptions(s);
        expect(o.tls).toEqual({ rejectUnauthorized: true, minVersion: 'TLSv1.2', servername: 'smtp.relay.example' });
        expect([o.ignoreTLS, o.logger, o.debug, o.pool, o.secure || o.requireTLS]).toEqual([false, false, false, false, true]);
      }
      expect(parseSmtpConfig({ NODE_ENV: 'production', SMTP_HOST: 'smtp.relay.example', SMTP_FROM: 'a@b.example' }).problems).toEqual(['SMTP_USER / SMTP_PASS (an authenticated relay is required in production)']);
      expect(parseSmtpConfig({ ...prodBase, SMTP_HOST: 'localhost' }).problems).toEqual(['SMTP_HOST (loopback relay refused in production)']);
      expect(parseSmtpConfig({ ...prodBase, SMTP_FROM: undefined }).problems).toEqual(['SMTP_FROM (required in production)']);
      // Outside production only a loopback catcher may be plain; any other relay still requires STARTTLS.
      const local = smtpSettingsFromEnv({ SMTP_HOST: 'localhost' })!;
      expect([local.port, local.requireTls, smtpTransportOptions(local).tls]).toEqual([1025, false, { rejectUnauthorized: true }]);
      expect(smtpSettingsFromEnv({ SMTP_HOST: 'smtp.sandbox.invalid' })!.requireTls).toBe(true);
      // The e-mail channel stays OFF with an invalid relay configuration; MISCONFIGURED is reported by name only.
      const cfg = parseA7Config({ [A7_FLAGS.EMAIL]: on, NODE_ENV: 'production', SMTP_HOST: 'smtp.relay.example' });
      expect([cfg.email, cfg.smtpConfigured, cfg.smtpInvalid]).toEqual([false, true, true]);
      expect(cfg.problems.join(' ')).not.toMatch(/relay\.example/);
    });

    it('SMTP acceptance: ACCEPTED only for an explicit 2xx acceptance of exactly the intended envelope recipient', () => {
      const to = 'Investor@Synthetic.Test';
      expect(classifySmtpAcceptance({ accepted: ['investor@synthetic.test'], rejected: [], response: '250 2.0.0 OK queued' }, to)).toEqual({ kind: 'ACCEPTED' });
      expect(classifySmtpAcceptance({ accepted: [{ address: 'investor@synthetic.test' }], rejected: [], response: '250 OK' }, to)).toEqual({ kind: 'ACCEPTED' });
      const unverified = { kind: 'UNCERTAIN', code: 'SMTP_ACCEPTANCE_UNVERIFIED' };
      expect(classifySmtpAcceptance(undefined, to)).toEqual(unverified);
      expect(classifySmtpAcceptance({ accepted: ['investor@synthetic.test'], rejected: [] }, to)).toEqual(unverified);
      expect(classifySmtpAcceptance({ accepted: ['investor@synthetic.test'], rejected: [], response: '354 go ahead' }, to)).toEqual(unverified);
      expect(classifySmtpAcceptance({ accepted: ['other@synthetic.test'], rejected: [], response: '250 OK' }, to)).toEqual(unverified);
      expect(classifySmtpAcceptance({ accepted: ['investor@synthetic.test', 'x@synthetic.test'], rejected: [], response: '250 OK' }, to)).toEqual(unverified);
      expect(classifySmtpAcceptance({ accepted: [], rejected: [], response: '250 OK' }, to)).toEqual(unverified);
      expect(classifySmtpAcceptance({ accepted: [], rejected: ['investor@synthetic.test'], response: '250 OK' }, to)).toEqual({ kind: 'PERMANENT_FAILURE', code: 'SMTP_RECIPIENT_REJECTED' });
    });

    it('dispatcher refuses a lease that cannot cover one bounded hand-over plus the finishing write', () => {
      const base = { batchSize: 1, leaseSeconds: 120, fanoutPageSize: 10, timeBudgetMs: 60_000, concurrency: 1, maxBatches: 1, emailEnabled: true, marketingDelivery: false, messageIdDomain: 'starfetch.example', workerRunId: 'unit', sendTimeoutMs: 20_000 };
      expect(() => new NotificationDispatcher({} as never, null, base)).not.toThrow();
      expect(() => new NotificationDispatcher({} as never, null, { ...base, leaseSeconds: 29 })).toThrow(/lease must cover/);
      expect(() => new NotificationDispatcher({} as never, null, { ...base, sendTimeoutMs: 0 })).toThrow(/lease must cover/);
    });
  });

  it('AR-11 every A7 decision is maker-checker with distinct maker / checker permissions', () => {
    for (const [action, s] of Object.entries(A7_APPROVAL_ACTIONS)) expect({ action, distinct: (s.maker as string) !== (s.checker as string) }).toEqual({ action, distinct: true });
    expect(Object.keys(A7_APPROVAL_ACTIONS).sort()).toEqual(['CAMPAIGN_APPROVE', 'NOTIFICATION_RETRY', 'NOTIFICATION_SEND', 'NOTIFICATION_SETTINGS_CHANGE', 'NOTIFICATION_TEMPLATE_APPROVE']);
  });
});
