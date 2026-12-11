import {ProtectedPage} from '@/components/admin/live/ProtectedPage';
import {PERMISSIONS} from '@/lib/admin-api/contracts';
import {PortfoliosPage} from '@/components/admin/a3/PortfoliosPage';

/**
 * PORTFOLIOS — READ-ONLY.
 *
 * Replaces the prepared `/admin/portfolios` scaffold with the real A3 read surface.
 * There is no write control anywhere in this section: the contract exposes two GETs
 * and nothing else, and the page states that limitation rather than hiding it.
 *
 * The `/portfolios/by-solution` endpoint the prepared page referenced does not exist
 * on the A3 contract (it answered 404) and has been removed from the gateway
 * allow-list in this change set, so no code path can call it.
 */
export const dynamic = 'force-dynamic';

export default function Page() {
  return (
    <ProtectedPage permission={PERMISSIONS.portfolios}>
      <PortfoliosPage />
    </ProtectedPage>
  );
}
