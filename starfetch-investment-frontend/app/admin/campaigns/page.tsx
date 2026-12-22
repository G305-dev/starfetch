import { ProtectedPage } from "@/components/admin/live/ProtectedPage";
import { CampaignManagement } from "@/components/admin/prepared/OperationsSections";
import { PERMISSIONS } from "@/lib/admin-api/contracts";
import { CampaignReadViews } from "@/components/admin/a7/ReadViews";

export const dynamic = "force-dynamic";

/**
 * CampaignManagement.
 *
 * The interface is fully prepared: search, filters, tables, detail panels,
 * forms and confirmation dialogs. The backend contract is not approved, so
 * every action is inert and no record is invented.
 */
export default function Page() {
  return (
    <ProtectedPage permission={PERMISSIONS.campaignsRead}>
      <CampaignReadViews />
      <details className="mt-6"><summary className="cursor-pointer text-sm font-bold">Unconnected workflow preview</summary><p className="my-2 text-xs text-star-muted">The preview below is inert and does not reflect the live campaign data shown above.</p><CampaignManagement contract="not-approved" /></details>
    </ProtectedPage>
  );
}
