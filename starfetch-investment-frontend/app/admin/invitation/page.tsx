import type { Metadata } from "next";
import { AdminLoginHeader } from "@/components/admin/login/AdminLoginHeader";
import { AdminInvitationAccept } from "@/components/admin/login/AdminInvitationAccept";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Staff Invitation | Starfetch Investment Limited",
  robots: { index: false, follow: false },
  // A token in the fragment is never sent to a server, but a `Referrer-Policy`
  // that withholds the URL from any cross-origin request is the second layer:
  // nothing this page loads can leak the address bar to a third party.
  referrer: "no-referrer",
};

/**
 * STAFF INVITATION ACCEPTANCE.
 *
 * Public by design: an invited staff member has no session yet, so this cannot
 * sit behind `ProtectedPage`. It is on the ADMIN hostname only — `ADMIN_ONLY_PREFIXES`
 * in `lib/admin/host-policy.ts` contains `/admin`, so the public host refuses it
 * with the same 404 as every other staff route.
 *
 * The page deliberately renders no data server-side. The invitation token lives
 * in the URL FRAGMENT, which browsers never transmit, so the server cannot see it
 * and must not try. Everything that needs the token happens in the browser.
 */
export default function Page() {
  return (
    <main className="min-h-screen bg-[#f1f6f2] text-star-900">
      <AdminLoginHeader />
      <AdminInvitationAccept />
    </main>
  );
}
