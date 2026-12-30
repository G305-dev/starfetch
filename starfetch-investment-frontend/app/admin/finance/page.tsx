import { readPhaseGate } from "@/lib/admin-api/a45-bff";
import { whtSyntheticWriteAllowed } from "@/lib/admin-api/wht-synthetic-gate";
import { headers } from "next/headers";
import { ProtectedPage } from '@/components/admin/live/ProtectedPage';
import { PERMISSIONS } from '@/lib/admin-api/contracts';
import { FinanceOverviewPage } from '@/components/admin/a5/FinanceOverviewPage';
import { TrialLedgerPanel, AccountLedgerPanel } from '@/components/admin/a6/FinanceReads';
import { ReleasePolicyPanel, OpeningReadinessPanel, CashPositionPanel, WhtReadPanel } from '@/components/admin/a45ops/OperationalReads';

/**
 * FINANCE OVERVIEW — A5
 *
 * Server wrapper. `/finance/ledger`, `/finance/statements` and `/finance/reconciliation` are NEW
 * sub-routes under the existing `/admin/finance` section — added, not moved, so the section's
 * entry page and every other admin route keep working.
 *
 * Gated on `finance.read`. Settlement, reconciliation and adjustment authority come from the
 * service's per-action state, not from this permission.
 */
export const dynamic = 'force-dynamic';

export default async function Page() {
  const syntheticEnabled = whtSyntheticWriteAllowed((await headers()).get("host"));
  return (
    <ProtectedPage permission={PERMISSIONS.financeRead}>
      {readPhaseGate("A5").readOnly && (
        <div role="status" className="mb-4 rounded-lg border border-amber-200 bg-amber-50 p-4 text-sm text-amber-900">
          Read-only inspection. Financial changes and approval requests are disabled. Records shown are those recorded in A4/A5, not verified opening positions or a complete historical ledger.
        </div>
      )}
      <FinanceOverviewPage />
      <TrialLedgerPanel />
      <AccountLedgerPanel />
      <ReleasePolicyPanel />
      <OpeningReadinessPanel />
      <CashPositionPanel />
      <WhtReadPanel inspection={!!readPhaseGate("A5").readOnly} syntheticEnabled={syntheticEnabled} />
    </ProtectedPage>
  );
}
