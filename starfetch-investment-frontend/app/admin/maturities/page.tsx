import { ProtectedPage } from '@/components/admin/live/ProtectedPage';
import { PERMISSIONS } from '@/lib/admin-api/contracts';
import { MaturitiesPage } from '@/components/admin/a4/MaturitiesPage';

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
      <MaturitiesPage />
    </ProtectedPage>
  );
}
