"use client";

/**
 * MFA ENROLMENT during sign-in — the `MFA_ENROLMENT_REQUIRED` branch.
 *
 * The order is fixed by the backend and is the security property:
 *
 *   1. `mfa/enrol` requires the 8-digit ENROLMENT PIN and returns the provisioning
 *      URI (and the PIN is not echoed back).
 *   2. `mfa/enrol/confirm` requires a 6-digit TOTP code and returns the recovery
 *      codes ONCE.
 *   3. Confirmation does NOT create a session. The staff member is returned to the
 *      challenge and must sign in with the NEXT code, because the code used to
 *      confirm cannot be replayed (`lastUsedStep`).
 *
 * The UI says step 3 out loud, because a staff member who expects to land in the
 * dashboard and is instead asked for another code will otherwise assume something
 * broke and retry the same code — which fails, by design.
 */

import { useState, type FormEvent } from "react";
import { ArrowLeft, KeyRound, ShieldCheck } from "lucide-react";
import { button, input } from "@/components/admin/live/UI";
import { beginEnrolment, confirmEnrolment, type EnrolmentView } from "@/lib/admin-api/auth-client";
import { AdminQrCode, AdminRecoveryCodesOnce } from "./AdminQrCode";
import { ErrorNotice } from "@/components/admin/live/UI";

type Stage = "pin" | "scan" | "codes";

export function AdminMfaEnrolment({
  onFinished,
  onCancel,
}: {
  /** Called once the recovery codes have been acknowledged. NOT a sign-in. */
  onFinished: () => void;
  onCancel: () => void;
}) {
  const [stage, setStage] = useState<Stage>("pin");
  const [pin, setPin] = useState("");
  const [code, setCode] = useState("");
  const [provisioning, setProvisioning] = useState<EnrolmentView | null>(null);
  const [codes, setCodes] = useState<string[]>([]);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  async function submitPin(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!/^\d{8}$/.test(pin)) {
      setError("Your enrolment PIN is the eight-digit number in your invitation.");
      return;
    }
    setError("");
    setBusy(true);
    try {
      const result = await beginEnrolment(pin);
      if (!result.ok) {
        // The PIN is the only thing that can be wrong here, and a wrong PIN is
        // counted by the backend (5 attempts). The message does not say how many
        // attempts remain, because the backend does not disclose that at this stage.
        setError(
          result.code === "ENROLMENT_PIN_INVALID"
            ? "That enrolment PIN is not correct. Check the PIN in your invitation."
            : result.message,
        );
        return;
      }
      // The PIN has done its job; drop it from component state.
      setPin("");
      setProvisioning(result.data);
      setStage("scan");
    } catch {
      setError("The admin service is unreachable. No changes were made.");
    } finally {
      setBusy(false);
    }
  }

  async function submitCode(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!provisioning) return;
    if (!/^\d{6}$/.test(code)) {
      setError("Enter the six-digit code from your authenticator app.");
      return;
    }
    setError("");
    setBusy(true);
    try {
      const result = await confirmEnrolment(provisioning.enrolmentId, code);
      if (!result.ok) {
        setError(
          result.code === "MFA_INVALID_CODE"
            ? "That code was not accepted. Wait for your authenticator to show the next code and try again."
            : result.message,
        );
        return;
      }
      const issued = result.data?.recoveryCodes;
      if (!Array.isArray(issued) || issued.length === 0) {
        setError("Enrolment was confirmed but no recovery codes were returned. Contact a Super Admin before signing in.");
        return;
      }
      setCode("");
      setCodes(issued);
      setStage("codes");
    } catch {
      setError("The admin service is unreachable. Enrolment was not confirmed.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="w-full max-w-md">
      <div className="mb-4 flex items-center gap-2">
        <span className="flex h-9 w-9 items-center justify-center rounded-lg bg-star-50 text-star-700 ring-1 ring-star-200">
          <ShieldCheck size={18} aria-hidden="true" />
        </span>
        <div>
          <h1 className="text-lg font-extrabold text-star-900">Set up a second factor</h1>
          <p className="text-[11px] text-star-muted">Required before a staff session can be issued.</p>
        </div>
      </div>

      {error && <ErrorNotice error={error} />}

      {stage === "pin" && (
        <form onSubmit={submitPin} className="space-y-3">
          <p className="rounded-lg border border-star-200 bg-star-50 p-3 text-[11px] leading-4 text-star-900">
            Your password was accepted, but your account has no second factor yet. Enter the eight-digit enrolment
            PIN from your invitation to begin.
          </p>
          <label className="block">
            <span className="text-[11px] font-bold text-star-900">Eight-digit enrolment PIN</span>
            <input
              className={`${input} mt-1 font-mono tracking-[0.3em]`}
              value={pin}
              onChange={(event) => setPin(event.target.value.replace(/\D/g, "").slice(0, 8))}
              inputMode="numeric"
              autoComplete="one-time-code"
              placeholder="••••••••"
              aria-describedby="pin-help"
              disabled={busy}
            />
            <span id="pin-help" className="mt-1 block text-[10px] text-star-muted">
              This is in the invitation message a Super Admin gave you. It is not your password.
            </span>
          </label>
          <button type="submit" disabled={busy || pin.length !== 8} className={`${button} w-full`}>
            <KeyRound size={15} aria-hidden="true" />
            {busy ? "Checking…" : "Continue"}
          </button>
          <button type="button" onClick={onCancel} className="flex w-full items-center justify-center gap-1.5 py-2 text-[11px] font-bold text-star-muted hover:text-star-900">
            <ArrowLeft size={13} aria-hidden="true" /> Back to sign in
          </button>
        </form>
      )}

      {stage === "scan" && provisioning && (
        <form onSubmit={submitCode} className="space-y-4">
          <AdminQrCode
            otpauthUri={provisioning.otpauthUri}
            issuer={provisioning.issuer}
            accountLabel={provisioning.accountLabel}
          />
          <label className="block">
            <span className="text-[11px] font-bold text-star-900">Six-digit code from your authenticator</span>
            <input
              className={`${input} mt-1 font-mono tracking-[0.3em]`}
              value={code}
              onChange={(event) => setCode(event.target.value.replace(/\D/g, "").slice(0, 6))}
              inputMode="numeric"
              autoComplete="one-time-code"
              placeholder="••••••"
              disabled={busy}
            />
          </label>
          <button type="submit" disabled={busy || code.length !== 6} className={`${button} w-full`}>
            {busy ? "Confirming…" : "Confirm and show recovery codes"}
          </button>
        </form>
      )}

      {stage === "codes" && (
        <div className="space-y-3">
          <AdminRecoveryCodesOnce
            codes={codes}
            onAcknowledge={onFinished}
            continueLabel="Continue to sign in"
          />
          <p className="rounded-lg border border-star-200 bg-[#f6f9f4] p-3 text-[11px] leading-4 text-star-muted">
            <strong className="font-extrabold text-star-900">You are not signed in yet.</strong> Your second factor is
            now active. Sign in with the NEXT code your authenticator shows — the code you just used cannot be reused.
          </p>
        </div>
      )}
    </div>
  );
}
