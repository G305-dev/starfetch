import {ProtectedPage} from '@/components/admin/live/ProtectedPage';
import {getSession} from '@/lib/admin-api/server';
import {PERMISSIONS} from '@/lib/admin-api/contracts';
import {LinkedAccount} from '@/components/admin/a4/LinkedAccount';
import {InvestorsPage} from '@/components/admin/a3/InvestorsPage';

/**
 * INVESTORS — the Phase A3 replacement for the prepared Users surface.
 *
 * WHAT CHANGED AND WHY
 * --------------------
 * The A2 admin shipped `/admin/users` as a prepared, non-live scaffold. Phase A3
 * supplies the real Investor & Accounts contract (13 operations), and this page now
 * renders it live: the investor registry, the investor detail, and the account panel
 * underneath it (lifecycle, bank details, verification).
 *
 * THE PERMISSION IS `investors`, UNCHANGED. The sidebar, route and permission are
 * the ones A2 already had — the brief forbids adding a section, so A3 fills an
 * existing one rather than introducing a new one. The backend re-checks
 * `investors.read` on every gateway call regardless of what is rendered here.
 *
 * `getSession("passive")` — the read is deliberately passive. `ProtectedPage`
 * already performed the navigation-classified `getSession("navigation")` that owns
 * the idle-window decision, so a second classification here must not count the same
 * page load twice.
 */
export const dynamic = 'force-dynamic';

export default async function Page({searchParams}: {
  searchParams: Promise<{accountId?: string | string[]}>;
}) {
  const {accountId} = await searchParams;
  const session = await getSession('passive');
  return (
    <ProtectedPage permission={PERMISSIONS.investors}>
      {session && (accountId === undefined
        ? <InvestorsPage />
        : <LinkedAccount accountId={typeof accountId === 'string' ? accountId : ''} />)}
    </ProtectedPage>
  );
}
