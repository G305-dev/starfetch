import { ProtectedPage } from "@/components/admin/live/ProtectedPage";
import { StaffPermissionsLive } from "@/components/admin/a2/StaffPermissionsLive";
import { PERMISSIONS } from "@/lib/admin-api/contracts";
import { getSession } from "@/lib/admin-api/server";

export const dynamic = "force-dynamic";

/**
 * Staff & Permissions — PHASE A2, LIVE.
 *
 * ONE screen, not two.
 *
 * `StaffPermissionsLive` is the whole of this section: the directory, the record
 * with its `availableActions`, the maker requests (each behind a real governance
 * step-up), the role catalogue and role-definition changes, and the independent
 * recovery authorization.
 *
 * The original prepared screen used to be rendered below it as a "reference only"
 * block. That has been removed. Two interfaces on one page — one live and one
 * inert — is not a reference, it is a compete; an operator had to work out which
 * of the two was real, and the page said two different things about what the
 * backend does. The original components remain in the source tree; they are simply
 * not rendered here.
 *
 * Gating: `staff.read` via `ProtectedPage`, then, per action, the deployment
 * capability (`capabilities.actions[ACTION].request`) AND the record's own
 * `availableActions[ACTION].state`. The backend re-authorizes every operation
 * regardless; neither of those checks is treated as authority.
 */
export default async function Page() {
  const session = await getSession("passive");
  return (
    <ProtectedPage permission={PERMISSIONS.staffRead}>
      <div className="space-y-8">
        <StaffPermissionsLive />
      </div>
    </ProtectedPage>
  );
}
