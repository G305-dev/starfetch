import type { Metadata } from "next";
import { ProtectedPage } from "@/components/admin/live/ProtectedPage";
import { PersonalSecurityLive } from "@/components/admin/live/PersonalSecurityLive";
import { StaffSecurity } from "@/components/admin/prepared/StaffSecurity";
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
 *     password change is not a "section".
 *
 * `ProtectedPage` is rendered without a permission argument: a verified staff
 * session is required, portfolio authority is not.
 *
 * ---------------------------------------------------------------------------
 * PHASE A1 — TWO SURFACES, ONE PAGE
 * ---------------------------------------------------------------------------
 * `PersonalSecurityLive` is the live Phase A1 surface. It calls the implemented
 * operations directly through the BFF: session history, secure logout, factor
 * metadata, remaining recovery codes, regeneration, authenticator rotation and
 * factor revocation, each of the last four behind a fresh step-up.
 *
 * `StaffSecurity` is Emmanuel's original page and is rendered UNCHANGED below it.
 * Nothing about it was redesigned, re-worded or removed — its panels are the
 * design reference the live surface is built to match. It stays because it
 * documents the full intended workflow, including states the backend does not
 * yet implement, and because deleting a page to make room for an integration
 * would be a redesign by subtraction.
 *
 * The live surface is placed FIRST because it is the one that works. An operator
 * must not have to scroll past an "integration pending" banner to reach their
 * actual security controls.
 */
export default async function Page() {
  return (
    <ProtectedPage>
      <div className="space-y-6">
        <SessionBoundSecurity />
        <div className="border-t border-star-200 pt-6">
          <StaffSecurity contract="not-approved" />
        </div>
      </div>
    </ProtectedPage>
  );
}

/**
 * The live surface needs the verified session (for `staffId`, `accountVersion` and
 * the expiry timestamps), and `ProtectedPage` has already fetched it. Re-reading
 * it here rather than threading it through the wrapper keeps `ProtectedPage`'s
 * signature untouched, and `getSession` is a server-side call to the backend, not
 * a second browser request.
 */
async function SessionBoundSecurity() {
  // PASSIVE, deliberately: `ProtectedPage` above has already signed a navigation for
  // this same render. A second navigation read would extend the idle window twice per
  // page view, so the inner read is classified for what it is — a supporting read.
  const session = await getSession("passive");
  if (!session) return null;
  return <PersonalSecurityLive session={toClientSessionView(session)} />;
}
