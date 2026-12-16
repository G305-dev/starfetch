"use client";

import { A3Section, Facts } from "@/components/admin/a3/A3UI";
import { useA3Resource } from "@/components/admin/a3/useA3";
import { useViewerPermissions } from "@/components/admin/live/ViewerPermissions";
import { PERMISSIONS } from "@/lib/admin-api/contracts";
import type { AccountDetail } from "@/lib/admin-api/a3-contracts";
import { A45_UUID } from "@/lib/admin-api/operations-a45";

// Resolve only the account named by the link. Do not load bank details or scan registry pages.
export function LinkedAccount({ accountId }: { accountId: string }) {
  const permissions = useViewerPermissions();
  const allowed =
    permissions.includes(PERMISSIONS.investors) && permissions.includes(PERMISSIONS.accountsRead);
  const valid = A45_UUID.test(accountId);
  const account = useA3Resource<AccountDetail>(allowed && valid ? "/accounts/" + accountId : null);
  const row = account.value;
  const matches =
    row &&
    row.accountId === accountId &&
    typeof row.accountReference === "string" &&
    row.accountReference.trim().length > 0 &&
    row.accountReference.length <= 100 &&
    [row.accountType, row.status].every((x) => typeof x === "string" && /^[A-Z][A-Z_]{0,49}$/.test(x)) &&
    typeof row.currency === "string" &&
    /^[A-Z]{3}$/.test(row.currency);
  return (
    <A3Section
      title="Investment account"
      actions={
        <a className="text-sm underline" href="/admin/users">
          All investors
        </a>
      }
    >
      {!allowed || account.error?.httpStatus === 403 ? (
        <p role="alert">You do not have access to this account.</p>
      ) : !valid ? (
        <p role="alert">Invalid account link.</p>
      ) : account.status === "loading" ? (
        <p role="status">Loading account…</p>
      ) : account.status !== "ready" || !matches ? (
        <p role="alert">The linked account could not be verified.</p>
      ) : (
        <Facts
          rows={[
            ["Account reference", row.accountReference],
            ["Account ID", row.accountId],
            ["Account type", row.accountType],
            ["Status", row.status],
            ["Currency", row.currency],
          ]}
        />
      )}
    </A3Section>
  );
}
