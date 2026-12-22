import { ProtectedPage } from "@/components/admin/live/ProtectedPage";
import { NotificationCenter } from "@/components/admin/prepared/NotificationCenter";
import { PERMISSIONS } from "@/lib/admin-api/contracts";
import { NotificationReadViews } from "@/components/admin/a7/ReadViews";

export const dynamic = "force-dynamic";

/**
 * NotificationCenter.
 *
 * The interface is fully prepared: search, filters, tables, detail panels,
 * forms and confirmation dialogs. The backend contract is not approved, so
 * every action is inert and no record is invented.
 */
export default function Page() {
  return (
    <ProtectedPage permission={PERMISSIONS.notificationsRead}>
      <NotificationReadViews />
      <details className="mt-6"><summary className="cursor-pointer text-sm font-bold">Unconnected workflow preview</summary><p className="my-2 text-xs text-star-muted">The preview below is inert and does not reflect the live channel data shown above.</p><NotificationCenter contract="not-approved" /></details>
    </ProtectedPage>
  );
}
