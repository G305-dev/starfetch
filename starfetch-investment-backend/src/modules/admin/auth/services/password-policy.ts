import { ADMIN_POLICY } from '../../admin.constants';

/**
 * Staff password policy (A0 §4, PROPOSED — security sign-off D-44):
 * 12–256 characters, no composition rules, must not contain the email
 * local-part, and must not be in the bundled list below. This list is a small
 * static deny-list of very common passwords; it is NOT a breach corpus and is
 * not presented as one. No external or paid API is called.
 */
const COMMON = new Set(
  [
    'password1234', 'password12345', 'password123456', 'passwordpassword', '123456789012', '1234567890123',
    'qwertyuiop12', 'qwertyuiopas', 'qwerty123456', 'iloveyou1234', 'administrator', 'admin1234567',
    'letmein12345', 'welcome12345', 'welcome123456', 'changeme1234', 'starfetch123', 'starfetch1234',
    'starfetchadmin', 'starfetchinvest', 'abcdefghijkl', 'abc123456789', '111111111111', '000000000000',
    'aaaaaaaaaaaa', 'football1234', 'baseball1234', 'superman1234', 'trustno11234', 'monkey123456',
    'dragon123456', 'sunshine1234', 'princess1234', 'p@ssw0rd1234', 'passw0rd1234', 'zaq12wsxcde3',
    '1q2w3e4r5t6y', 'qazwsxedcrfv', 'nigeria12345', 'lagos1234567',
  ].map((p) => p.toLowerCase()),
);

export type PasswordPolicyResult = { ok: true } | { ok: false; reason: string };

export function checkStaffPassword(password: string, email: string): PasswordPolicyResult {
  if (typeof password !== 'string') return { ok: false, reason: 'Password is required.' };
  const length = [...password].length;
  if (length < ADMIN_POLICY.passwordMinLength) return { ok: false, reason: 'Use at least 12 characters.' };
  if (length > ADMIN_POLICY.passwordMaxLength) return { ok: false, reason: 'Use at most 256 characters.' };
  const local = email.trim().toLowerCase().split('@')[0] ?? '';
  if (local.length >= 3 && password.toLowerCase().includes(local)) {
    return { ok: false, reason: 'The password must not contain your email name.' };
  }
  if (COMMON.has(password.toLowerCase())) return { ok: false, reason: 'This password is too common.' };
  return { ok: true };
}
