import { ProtectedPage } from '@/components/admin/live/ProtectedPage';
import { PERMISSIONS } from '@/lib/admin-api/contracts';
import { ReconciliationPage } from '@/components/admin/a5/ReconciliationPage';

/**
 * FINANCE RECONCILIATION — A5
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
      <ReconciliationPage />
    </ProtectedPage>
  );
}
