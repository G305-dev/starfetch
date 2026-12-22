import { readPhaseGate } from "@/lib/admin-api/a45-bff";
import { ProtectedPage } from '@/components/admin/live/ProtectedPage';
import { PERMISSIONS } from '@/lib/admin-api/contracts';
import { MaturitiesPage } from '@/components/admin/a4/MaturitiesPage';
import { ObligationsPanel } from '@/components/admin/a6/FinanceReads';

/**
 * MATURITIES — A4
 *
 * Server wrapper only. All behaviour lives in the component, which talks to the same-origin
 * admin gateway — a browser never calls the backend directly.
 *
 * Route preservation: this replaces the prepared scaffold for `/maturities` with the A4
 * surface. Nothing is removed from `OperationsSections.tsx`; the other prepared sections it
 * serves are untouched, and the preservation gate still passes.
 *
 * The permission gate is the contract's READ permission for this resource. It is not authority
 * to act: every button inside is driven by the service's own `availableActions`.
 */
export const dynamic = 'force-dynamic';

export default function Page() {
  return (
    <ProtectedPage permission={PERMISSIONS.maturitiesRead}>
      {readPhaseGate("A4").readOnly && (
        <div role="status" className="mb-4 rounded-lg border border-amber-200 bg-amber-50 p-4 text-sm text-amber-900">
          Read-only inspection. Financial changes and approval requests are disabled. Records shown are those recorded in A4/A5, not verified opening positions or a complete historical ledger.
        </div>
      )}
      <MaturitiesPage />
      <ObligationsPanel />
    </ProtectedPage>
  );
}
