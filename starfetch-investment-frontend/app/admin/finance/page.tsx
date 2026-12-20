import { readPhaseGate } from "@/lib/admin-api/a45-bff";
import { ProtectedPage } from '@/components/admin/live/ProtectedPage';
import { PERMISSIONS } from '@/lib/admin-api/contracts';
import { FinanceOverviewPage } from '@/components/admin/a5/FinanceOverviewPage';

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

export default function Page() {
  return (
    <ProtectedPage permission={PERMISSIONS.financeRead}>
      {readPhaseGate("A5").readOnly && (
        <div role="status" className="mb-4 rounded-lg border border-amber-200 bg-amber-50 p-4 text-sm text-amber-900">
          Read-only inspection. Financial changes and approval requests are disabled. Records shown are those recorded in A4/A5, not verified opening positions or a complete historical ledger.
        </div>
      )}
      <FinanceOverviewPage />
    </ProtectedPage>
  );
}
