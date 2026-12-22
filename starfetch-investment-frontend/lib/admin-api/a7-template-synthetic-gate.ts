/** Default-off, isolated development gate for template writes and step-up. */
import {readBackendBase,readReleaseGates,readSigningMaterial} from "./upstream";
export function a7TemplateSyntheticWriteAllowed(host:string|null):boolean {
 const backend=readBackendBase();return process.env.ADMIN_A4A5_READ_ONLY_ENABLED===undefined&&process.env.NODE_ENV==="development"&&process.env.ADMIN_A7_TEST_WRITES_ENABLED==="approved-v1"&&process.env.ADMIN_STAFF_GOVERNANCE_ENABLED==="approved-v1"&&process.env.ADMIN_NOTIFICATIONS_ENABLED==="approved-v1"&&readReleaseGates().ok&&readSigningMaterial().ok&&backend.ok&&new URL(backend.base).hostname==="127.0.0.1"&&host?.split(":")[0]==="admin.a45.test";
}
