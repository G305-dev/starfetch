import type { Metadata } from "next";
import { AdminLoginHeader } from "@/components/admin/login/AdminLoginHeader";
import { AdminPasswordResetRequest } from "@/components/admin/login/AdminPasswordReset";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Staff Password Reset | Starfetch Investment Limited",
  robots: { index: false, follow: false },
  referrer: "no-referrer",
};

/**
 * STAFF PASSWORD RESET — REQUEST.
 *
 * Public by design: this is what a staff member uses when they cannot sign in.
 * Admin hostname only, via `ADMIN_ONLY_PREFIXES`.
 */
export default function Page() {
  return (
    <main className="min-h-screen bg-[#f1f6f2] text-star-900">
      <AdminLoginHeader />
      <AdminPasswordResetRequest />
    </main>
  );
}
