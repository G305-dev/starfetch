/** Isolated-development gate for A8/A9 maker step-up; never grants permission. */
import {readBackendBase,readReleaseGates,readSigningMaterial} from './upstream';
export function a89SyntheticMakerAllowed(host:string|null):boolean{
 const b=readBackendBase();return process.env.NODE_ENV==='development'&&process.env.ADMIN_A89_TEST_MAKER_ENABLED==='approved-v1'&&process.env.ADMIN_A4A5_READ_ONLY_ENABLED===undefined&&process.env.ADMIN_STAFF_GOVERNANCE_ENABLED==='approved-v1'&&readReleaseGates().ok&&readSigningMaterial().ok&&b.ok&&new URL(b.base).hostname==='127.0.0.1'&&host?.split(':')[0]==='admin.a45.test';
}
