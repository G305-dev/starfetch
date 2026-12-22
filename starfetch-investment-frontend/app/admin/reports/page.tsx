import {Reports89} from "@/components/admin/a89/ReadPanels";
import { ProtectedPage } from "@/components/admin/live/ProtectedPage";
import { ReportsStatements } from "@/components/admin/prepared/OperationsSections";
import { PERMISSIONS } from "@/lib/admin-api/contracts";

export const dynamic = "force-dynamic";

/**
 * ReportsStatements.
 *
 * The interface is fully prepared: search, filters, tables, detail panels,
 * forms and confirmation dialogs. The backend contract is not approved, so
 * every action is inert and no record is invented.
 */
export default function Page() {
  return (
    <ProtectedPage permission={PERMISSIONS.reportsRead}>
      <div className="space-y-5"><Reports89 testMakerEnabled={process.env.NODE_ENV === "development" && process.env.ADMIN_A89_TEST_MAKER_ENABLED === "approved-v1"} testRetrievalEnabled={process.env.NODE_ENV === "development" && process.env.ADMIN_A89_TEST_CSV_RETRIEVAL_ENABLED === "approved-v1"}/><details><summary>Unconnected workflow preview</summary><ReportsStatements contract="not-approved" /></details></div>
    </ProtectedPage>
  );
}
