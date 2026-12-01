import type { Metadata } from "next";
import { AdminLoginHeader } from "@/components/admin/login/AdminLoginHeader";
import { AdminPasswordResetComplete } from "@/components/admin/login/AdminPasswordReset";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Set a New Staff Password | Starfetch Investment Limited",
  robots: { index: false, follow: false },
  referrer: "no-referrer",
};

/**
 * STAFF PASSWORD RESET — COMPLETION.
 *
 * A separate route from the request page so the reset token never shares an
 * address with the "request" form's state. The token arrives in the FRAGMENT and
 * is therefore invisible to this server, which is the point.
 */
export default function Page() {
  return (
    <main className="min-h-screen bg-[#f1f6f2] text-star-900">
      <AdminLoginHeader />
      <AdminPasswordResetComplete />
    </main>
  );
}
