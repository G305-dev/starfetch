/** Server-only WHT write gate. It never reads, selects or supplies fixture data. */
import {readBackendBase,readReleaseGates,readSigningMaterial} from "./upstream";
import {readPhaseGate} from "./a45-bff";

/** Default-off; even an approved opt-in can never permit production writes. */
export function whtSyntheticWriteAllowed(host:string|null):boolean {
 if (process.env.NODE_ENV !== "development") return false;
 if (process.env.ADMIN_WHT_PREPARE_SYNTHETIC_TEST_ONLY !== "approved-v1") return false;
 if (!readReleaseGates().ok || !readSigningMaterial().ok) return false;
 const gate=readPhaseGate("A5"), backend=readBackendBase();
 if (!gate.enabled || gate.readOnly || !backend.ok) return false;
 return host?.split(":")[0] === "admin.a45.test" && new URL(backend.base).hostname === "127.0.0.1";
}

/** Separate, default-off opt-in for WHT approval/verification writes; never a data source. */
export function whtApprovalSyntheticWriteAllowed(host:string|null):boolean {
 return process.env.ADMIN_WHT_APPROVAL_SYNTHETIC_TEST_ONLY === "approved-v1" && whtSyntheticWriteAllowed(host);
}
