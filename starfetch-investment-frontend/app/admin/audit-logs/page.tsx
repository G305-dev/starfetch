import {Audit89} from "@/components/admin/a89/ReadPanels";
import { ProtectedPage } from "@/components/admin/live/ProtectedPage";
import { AuditSecurityLive } from "@/components/admin/a2/AuditSecurityLive";
import { PERMISSIONS } from "@/lib/admin-api/contracts";

export const dynamic = "force-dynamic";

/**
 * Audit Logs & Security Monitoring — PHASE A2, LIVE.
 *
 * The live surface is the ORGANISATION-WIDE view: the eight security-event
 * categories, the outcome filter, a date range, and the summary counters including
 * `auditChain` integrity. It is gated by `security.monitor.read` in the backend.
 *
 * Personal Security is NOT here and is unchanged: `/admin/security` remains the A1
 * self-service surface for a staff member's own authenticator, recovery codes and
 * sessions. That page needs a session and no portfolio permission, deliberately, so
 * the people who most need to enrol a second factor can reach it.
 *
 * `AuditSecurity` below is the original prepared screen, rendered unchanged as a
 * reference and still inert (`contract="not-approved"`).
 *
 * The page gate remains `audit.read`, which is the permission the prepared section
 * always used. The live queries themselves need `security.monitor.read`; a staff
 * member holding one but not the other sees the backend's own 403 rather than a
 * frontend guess about which permission the request needs.
 */
export default function Page() {
  return (
    <ProtectedPage permission={PERMISSIONS.audit}>
      <div className="space-y-8">
        <Audit89 testMakerEnabled={process.env.NODE_ENV === "development" && process.env.ADMIN_A89_TEST_MAKER_ENABLED === "approved-v1"} testRetrievalEnabled={process.env.NODE_ENV === "development" && process.env.ADMIN_A89_TEST_CSV_RETRIEVAL_ENABLED === "approved-v1"} />
        <AuditSecurityLive />
      </div>
    </ProtectedPage>
  );
}
