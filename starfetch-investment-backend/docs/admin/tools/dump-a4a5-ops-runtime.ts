/**
 * Writes docs/admin/tools/a4a5_ops_runtime_snapshot.json: the runtime answer of GET /finance/release-policy for a database
 * with NO recorded release decision, in PRODUCTION mode and in synthetic-test-only mode (entries + actions; `asOf` omitted).
 * gen-a4a5-fixtures.py builds the getReleasePolicy fixtures from it, and a4a5-operational.spec.ts fails if the snapshot no
 * longer equals the runtime (so the fixture cannot drift from the code).
 *
 *     node_modules/.bin/ts-node-transpile-only docs/admin/tools/dump-a4a5-ops-runtime.ts
 */
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { EMPTY_RELEASE_STATE } from '../../../src/modules/admin/a4a5/a4a5-release-policy';
import { releasePolicyView } from '../../../src/modules/admin/a4a5/a4a5-common';

const out = { production: releasePolicyView(EMPTY_RELEASE_STATE, false), synthetic: releasePolicyView(EMPTY_RELEASE_STATE, true) };
writeFileSync(join(__dirname, 'a4a5_ops_runtime_snapshot.json'), JSON.stringify(out, null, 1) + '\n');
console.log(`entries ${out.production.entries.length}, actions ${out.production.actions.length}`);
