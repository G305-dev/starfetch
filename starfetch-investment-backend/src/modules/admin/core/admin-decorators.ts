import { SetMetadata } from '@nestjs/common';

export const ADMIN_CREDENTIAL = 'admin:credential';
export const ADMIN_CSRF = 'admin:csrf';
export const ADMIN_PERMISSION = 'admin:permission';
export const ADMIN_SELF_SERVICE = 'admin:self-service';
export const ADMIN_PRE_SESSION = 'admin:pre-session';
export const ADMIN_IDLE_POLICY = 'admin:idle-policy';

export type AdminCredentialKind = 'none' | 'challenge' | 'session';

/** Which credential a route accepts. Exactly one kind per route. */
export const AdminCredential = (kind: AdminCredentialKind) => SetMetadata(ADMIN_CREDENTIAL, kind);

/** Requires a backend-issued X-CSRF-Token bound to the presented credential. */
export const AdminCsrf = () => SetMetadata(ADMIN_CSRF, true);

/** Business route: requires this permission (deny by default). */
export const RequirePermission = (key: string) => SetMetadata(ADMIN_PERMISSION, key);

/** Personal security route (own MFA, sessions, logout): session required, no permission. */
export const StaffSelfService = () => SetMetadata(ADMIN_SELF_SERVICE, true);

/** Pre-session route (login, invitation, reset, MFA challenge): no session, no permission. */
export const PreSession = () => SetMetadata(ADMIN_PRE_SESSION, true);

/**
 * Idle-window policy for session routes:
 * - 'navigation-only': only the signed `navigation` activity slides the window (GET /auth/session).
 * - 'active-unless-passive': anything but `passive` slides it (default for session routes).
 */
export const IdlePolicy = (policy: 'navigation-only' | 'active-unless-passive') => SetMetadata(ADMIN_IDLE_POLICY, policy);
