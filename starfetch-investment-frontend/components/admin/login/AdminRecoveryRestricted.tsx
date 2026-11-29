"use client";

/**
 * RECOVERY SECURITY REVIEW — the terminal screen for a valid recovery code.
 *
 * This screen exists because the correct outcome of a valid recovery code is NOT a
 * sign-in. The backend restricts the account, revokes every session and clears all
 * three cookies, then answers 403 `RECOVERY_SECURITY_REVIEW_REQUIRED`.
 *
 * Three properties are deliberate, and each replaces a specific failure:
 *
 *   1. **No retry control.** The obvious "try again" affordance would send a
 *      staff member back to the code form, where the next code they enter also
 *      succeeds, also restricts, and burns another code — until the account locks.
 *      There is no button on this screen that submits a code.
 *
 *   2. **No navigation away.** There is no dashboard link and no "continue". A
 *      redirect here would be a bypass by another name. The only control returns
 *      to the sign-in page, which will refuse them until a Super Admin clears the
 *      restriction.
 *
 *   3. **No auto-dismiss.** The state does not clear on a timer, so a staff member
 *      who looks away does not return to a blank login form with no explanation.
 *
 * The wording is fixed by the specification and is asserted by the policy suite.
 */

import { AlertTriangle, ArrowLeft, ShieldAlert } from "lucide-react";
import { secondary } from "@/components/admin/live/UI";
import { RECOVERY_REVIEW_MESSAGE } from "@/lib/admin-api/policy";

export function AdminRecoveryRestricted({ onReturnToSignIn }: { onReturnToSignIn: () => void }) {
  return (
    <div className="w-full max-w-md" role="alert" aria-live="assertive">
      <div className="mb-4 flex items-center gap-2">
        <span className="flex h-9 w-9 items-center justify-center rounded-lg bg-amber-50 text-amber-700 ring-1 ring-amber-200">
          <ShieldAlert size={18} aria-hidden="true" />
        </span>
        <div>
          <h1 className="text-lg font-extrabold text-star-900">Security review required</h1>
          <p className="text-[11px] text-star-muted">Your account has been restricted.</p>
        </div>
      </div>

      <div className="rounded-lg border border-amber-200 bg-amber-50 p-4">
        <p className="flex items-start gap-2 text-xs font-bold leading-5 text-amber-900">
          <AlertTriangle size={15} aria-hidden="true" className="mt-0.5 shrink-0" />
          <span>{RECOVERY_REVIEW_MESSAGE}</span>
        </p>
      </div>

      <dl className="mt-3 grid gap-2 rounded-lg border border-[#e7ece7] bg-white p-3 text-[11px]">
        <div className="flex justify-between gap-3">
          <dt className="text-star-muted">Sign-in</dt>
          <dd className="font-bold text-star-900">Not permitted</dd>
        </div>
        <div className="flex justify-between gap-3">
          <dt className="text-star-muted">Active sessions</dt>
          <dd className="font-bold text-star-900">All revoked</dd>
        </div>
        <div className="flex justify-between gap-3">
          <dt className="text-star-muted">Next step</dt>
          <dd className="font-bold text-star-900">A Super Admin must review</dd>
        </div>
      </dl>

      <p className="mt-3 text-[11px] leading-4 text-star-muted">
        Do not try another recovery code — each attempt restricts the account again and uses one up. Contact a
        Super Admin to have the restriction lifted.
      </p>

      <button type="button" className={`${secondary} mt-4 w-full`} onClick={onReturnToSignIn}>
        <ArrowLeft size={14} aria-hidden="true" />
        Return to sign in
      </button>
    </div>
  );
}
