import { parseSmtpConfig } from './a7-mail-transport';
import { A7_ENABLED_VALUE, A7_FLAGS, D37_CONSENT_STANDARD_APPROVED } from './a7.constants';

/**
 * Phase A7 runtime configuration (read once by AdminConfigService / the notification worker; never throws).
 * Each flag is exactly `approved-v1` = on, anything else = off, and each is independent: turning one on never turns
 * another on. The admin features additionally need the A2 governance flag (decisions go through the Approval Center).
 * Marketing delivery stays BLOCKED while D-37 is unresolved, whatever MARKETING_DELIVERY_ENABLED says.
 */
export interface A7Config {
  notifications: boolean;
  campaigns: boolean;
  events: boolean;
  dispatch: boolean;
  email: boolean;
  investorInbox: boolean;
  marketingRequested: boolean;
  /** Effective marketing gate: requested AND the D-37 consent standard approved (currently never). */
  marketingDelivery: boolean;
  /** SMTP host configured (the host itself is never reported anywhere). */
  smtpConfigured: boolean;
  /** SMTP configured but invalid / insecure (variable names in `problems`); the e-mail channel then stays OFF. */
  smtpInvalid: boolean;
  problems: string[];
}

export function parseA7Config(env: NodeJS.ProcessEnv): A7Config {
  const on = (k: string) => env[k] === A7_ENABLED_VALUE;
  const problems: string[] = [];
  const notifications = on(A7_FLAGS.NOTIFICATIONS);
  const campaignsRequested = on(A7_FLAGS.CAMPAIGNS);
  if (campaignsRequested && !notifications) problems.push(`${A7_FLAGS.CAMPAIGNS} (needs ${A7_FLAGS.NOTIFICATIONS})`);
  const smtp = parseSmtpConfig(env);
  const smtpConfigured = smtp.configured;
  const emailRequested = on(A7_FLAGS.EMAIL);
  if (emailRequested && !smtpConfigured) problems.push(`${A7_FLAGS.EMAIL} (needs SMTP_HOST)`);
  if (emailRequested && smtpConfigured && !smtp.settings) problems.push(`${A7_FLAGS.EMAIL} (invalid SMTP configuration: ${smtp.problems.join(', ')})`);
  const marketingRequested = on(A7_FLAGS.MARKETING_DELIVERY);
  if (marketingRequested && !D37_CONSENT_STANDARD_APPROVED) problems.push(`${A7_FLAGS.MARKETING_DELIVERY} (ignored: D-37 consent standard unresolved)`);
  return {
    notifications,
    campaigns: notifications && campaignsRequested,
    events: on(A7_FLAGS.EVENTS),
    dispatch: on(A7_FLAGS.DISPATCH),
    email: emailRequested && smtp.settings !== null,
    investorInbox: on(A7_FLAGS.INVESTOR_INBOX),
    marketingRequested,
    marketingDelivery: marketingRequested && D37_CONSENT_STANDARD_APPROVED,
    smtpConfigured,
    smtpInvalid: smtpConfigured && smtp.settings === null,
    problems,
  };
}
