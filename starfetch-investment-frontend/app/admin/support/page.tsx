import {Support89} from "@/components/admin/a89/ReadPanels";
import { ProtectedPage } from "@/components/admin/live/ProtectedPage";
import { SupportComplaints } from "@/components/admin/prepared/OperationsSections";
import { PERMISSIONS } from "@/lib/admin-api/contracts";

export const dynamic = "force-dynamic";

/**
 * SupportComplaints.
 *
 * The interface is fully prepared: search, filters, tables, detail panels,
 * forms and confirmation dialogs. The backend contract is not approved, so
 * every action is inert and no record is invented.
 */
export default function Page() {
  return (
    <ProtectedPage permission={PERMISSIONS.supportRead}>
      <div className="space-y-5"><Support89 testWritesEnabled={process.env.NODE_ENV === "development" && process.env.ADMIN_A89_TEST_SUPPORT_WRITES_ENABLED === "approved-v1"}/><details><summary>Unconnected workflow preview</summary><SupportComplaints contract="not-approved" /></details></div>
    </ProtectedPage>
  );
}
