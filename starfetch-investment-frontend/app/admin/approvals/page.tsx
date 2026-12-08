import { ProtectedPage } from "@/components/admin/live/ProtectedPage";
import { ApprovalCenterLive } from "@/components/admin/a2/ApprovalCenterLive";
import { PERMISSIONS } from "@/lib/admin-api/contracts";
import { getSession } from "@/lib/admin-api/server";

export const dynamic = "force-dynamic";

/**
 * Approval Center — PHASE A2, LIVE.
 *
 * The live surface (`ApprovalCenterLive`) lists and decides the real approval
 * requests: filtered by status, action, ownership and — the A2-IR addition —
 * `decisionMode`, so maker–checker requests and independent authorizations can be
 * told apart at a glance.
 *
 * Decisions are driven by `viewer.canApprove` / `canReject` / `canCancel`. That is
 * not politeness: the backend refuses a self-approval or an affected-party
 * approval and AUDITS the attempt, so the button is not rendered at all and the
 * `blockedReason` explains why in the handoff's own words.
 *
 * A request with `decisionMode: INDEPENDENT_AUTHORIZATION` is shown as
 * "Independently authorized by <authorizer>", with `checker: null` stated as a
 * fact, and offers no approve/reject/cancel. It is never presented as a second
 * approver, because it is not one.
 *
 * `actorStaffId` comes from the verified session. It is used only to label the
 * viewer's own requests; the backend, not this value, decides eligibility.
 *
 * The original prepared screen is no longer rendered on this page. One section, one
 * interface — see the note in the staff page for why.
 */
export default async function Page() {
  const session = await getSession("passive");
  return (
    <ProtectedPage permission={PERMISSIONS.approvalsRead}>
      <div className="space-y-8">
        <ApprovalCenterLive actorStaffId={session?.staffId ?? ""} />
      </div>
    </ProtectedPage>
  );
}
