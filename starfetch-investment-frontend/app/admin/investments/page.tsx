import {ProtectedPage} from '@/components/admin/live/ProtectedPage';
import {getSession} from '@/lib/admin-api/server';
import {PERMISSIONS} from '@/lib/admin-api/contracts';
import {InvestmentPage} from '@/components/admin/live/InvestmentPage';
export const dynamic='force-dynamic';
export default async function Page(){const session=await getSession("passive"/*the wrapper classifies the page load; this read must not double-count it*/);return <ProtectedPage permission={PERMISSIONS.investments}>{session&&<InvestmentPage session={session}/>}</ProtectedPage>;}
