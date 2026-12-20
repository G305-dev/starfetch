/**
 * A4/A5 operational closeout: prints the catalogue block embedded in scripts/ops/Verify-StarfetchGovernanceReadOnly.ps1
 * (between the BEGIN/END-CATALOGUE-JSON markers). src/modules/admin/ops/ops-readonly-script.spec.ts fails if they drift.
 * Usage: npx ts-node scripts/ops-catalogue-json.ts
 */
import { opsCatalogue } from '../src/modules/admin/ops/ops-catalogue';

process.stdout.write(JSON.stringify(opsCatalogue()) + '\n');
