import type { Metadata } from "next";
import { ProtectedPage } from "@/components/admin/live/ProtectedPage";
import { PersonalSecurityLive } from "@/components/admin/live/PersonalSecurityLive";
import { getSession } from "@/lib/admin-api/server";
import { toClientSessionView } from "@/lib/admin-api/session-a1";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "My Security | Starfetch Admin Portal",
  description: "Your own second factor, recovery codes and staff session.",
  robots: { index: false, follow: false },
};

/**
 * MY SECURITY — a staff member's own MFA and session controls.
 *
 * Deliberately NOT under `/admin/staff`, and deliberately NOT permission-gated.
 *
 * Two separate corrections are answered by this route existing at all:
 *
 *  1. `/admin/staff` requires `staff.read`. A staff member without it could not
 *     reach their own enrolment, recovery codes or reauthentication — exactly the
 *     people who most need them.
 *  2. It is not a nineteenth section. It is not in the sidebar taxonomy, not in
 *     the 18-section inventory, and not counted by the consolidation check. It is
 *     an account-level concern reachable from the account footer, the same way a
 *     password change is not "a section".
 *
 * `ProtectedPage` is rendered without a permission argument: a verified staff
 * session is required, portfolio authority is not.
 *
 * ---------------------------------------------------------------------------
 * PHASE A3 — THE OBSOLETE SCAFFOLD IS REMOVED
 * ---------------------------------------------------------------------------
 * Until this phase the page rendered TWO surfaces: `PersonalSecurityLive` (the
 * working Phase A1 self-service UI) and, beneath it, Emmanuel's original
 * `StaffSecurity` prepared screen.
 *
 * The stated reason for keeping the second was that it "documents the full intended
 * workflow". In production it did something worse: it presented a SECOND, INERT
 * ENROLMENT WIZARD — "Choose a method → Scan → Verify → Recovery codes" — directly
 * under a panel that had already told the operator their real factors and their real
 * remaining recovery codes. A staff member scrolling past the live panel reached a
 * wizard that looked like the next step and could not complete, with disabled
 * controls and a contract-pending banner that reads as a temporary outage. That is
 * the "duplicates obsolete A1 placeholder enrollment wizard underneath live security
 * panel" defect from the 9 December production review, and it is a security-screen
 * failure: it is exactly where an operator goes when they are locked out and least
 * able to reason about which of two panels is real.
 *
 * SO: the page now renders ONE surface, the live one. Nothing about authentication
 * changed — mandatory MFA, the step-up bridge, factor rotation, recovery-code
 * regeneration, session history and secure logout are all still here, all still
 * enforced by the backend, and the real enrolment path (`rotateTotp`) is part of the
 * live panel.
 *
 * `components/admin/prepared/StaffSecurity.tsx` is NOT deleted. Superseded is not
 * the same as deleted, the file remains the design reference, and every prepared
 * component must stay on disk (asserted by the preservation suite). It is simply no
 * longer rendered as a second live-looking surface.
 */
export default async function Page() {
  return (
    <ProtectedPage>
      <div className="space-y-6">
        <SessionBoundSecurity />
      </div>
    </ProtectedPage>
  );
}

/**
 * The live surface needs the verified session (for `staffId`, `accountVersion` and
 * the expiry timestamps), and `ProtectedPage` has already fetched it. Re-reading it
 * here rather than threading it through the wrapper keeps `ProtectedPage`'s
 * signature untouched, and `getSession` is a server-side call to the backend, not a
 * second browser request.
 */
async function SessionBoundSecurity() {
  // PASSIVE, deliberately: `ProtectedPage` above has already signed a navigation for
  // this same render. A second navigation read would extend the idle window twice per
  // page view, so the inner read is classified for what it is — a supporting read.
  const session = await getSession("passive");
  if (!session) return null;
  return <PersonalSecurityLive session={toClientSessionView(session)} />;
}
