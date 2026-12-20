import { ProtectedPage } from '@/components/admin/live/ProtectedPage';
import { PERMISSIONS } from '@/lib/admin-api/contracts';
import { TransactionsPage } from '@/components/admin/a5/TransactionsPage';

import { getSession } from "@/lib/admin-api/server";
import { readPhaseGate } from "@/lib/admin-api/a45-bff";
import { TransactionsPage as OriginalPage } from "@/components/admin/live/TransactionsPage";

export const dynamic = 'force-dynamic';

export default async function Page() {
  // Preserve the baseline page while the new surface is disabled. Never fall back on a request error.
  if (!readPhaseGate("A5").enabled) {
    const session = await getSession("passive");
    return <ProtectedPage permission={PERMISSIONS.transactions}>{session && <OriginalPage session={session}/>}</ProtectedPage>;
  }
  return (
    <ProtectedPage permission={PERMISSIONS.transactions}>
      {readPhaseGate("A5").readOnly && (
        <div role="status" className="mb-4 rounded-lg border border-amber-200 bg-amber-50 p-4 text-sm text-amber-900">
          Read-only inspection. Financial changes and approval requests are disabled. Records shown are those recorded in A4/A5, not verified opening positions or a complete historical ledger.
        </div>
      )}
      <TransactionsPage />
    </ProtectedPage>
  );
}
