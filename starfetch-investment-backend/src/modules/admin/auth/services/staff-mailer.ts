/**
 * Staff mail port. A1 sends NO real email: the default implementation is
 * disabled and reports `accepted: false`. Tests bind a synthetic in-memory
 * mailer. Acceptance by a transport is never reported as "delivered".
 *
 * Invariant (A1 item 10): an invitation token and its enrolment PIN are never
 * placed in the same message. The port has no method that carries a PIN.
 */
export const ADMIN_STAFF_MAILER = Symbol('ADMIN_STAFF_MAILER');

export interface StaffMailer {
  readonly enabled: boolean;
  sendPasswordReset(input: { to: string; displayName: string; resetToken: string; expiresAt: Date }): Promise<{ accepted: boolean }>;
}

export class DisabledStaffMailer implements StaffMailer {
  readonly enabled = false;
  async sendPasswordReset(): Promise<{ accepted: boolean }> {
    return { accepted: false };
  }
}
