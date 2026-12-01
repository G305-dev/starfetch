"use client";

/**
 * STAFF PASSWORD RESET — request and completion.
 *
 * TWO HONESTY RULES DRIVE THIS FILE.
 *
 *  1. THE REQUEST NEVER PROMISES AN EMAIL.
 *     The A1 backend's email provider is disabled. `POST /auth/password/reset/request`
 *     returns 202 `{accepted:true}` for EVERY address, which is deliberate: the
 *     response must not reveal whether an address belongs to a staff account.
 *     So the acknowledgement is generic, identical in both cases, and says
 *     delivery is not yet enabled rather than "check your inbox".
 *
 *  2. COMPLETION NEEDS A SIX-DIGIT CODE.
 *     `POST /auth/password/reset/complete` takes `{resetToken, newPassword, code}`
 *     where `code` is a TOTP from the staff member's authenticator. This is not
 *     an optional extra: a reset that only needed a token would turn a leaked
 *     link into account takeover for anyone who intercepted it.
 *
 * THE TOKEN COMES FROM THE FRAGMENT, NEVER THE QUERY, for the same reasons as the
 * invitation page — plus one more: a reset token is strictly more powerful than
 * an invitation token.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { AlertTriangle, CheckCircle2, KeyRound, LoaderCircle, Mail } from "lucide-react";

import { button, input } from "@/components/admin/live/UI";
import { Card, SectionHeading } from "@/components/admin/prepared/UI";
import { completePasswordReset, requestPasswordReset } from "@/lib/admin-api/auth-client";
import {
  RESET_REQUEST_ACKNOWLEDGEMENT,
  readTokenFromFragment,
  stripTokenFromUrl,
} from "@/lib/admin-api/policy";

// ─────────────────────────────────────────────────────────────── the request

export function AdminPasswordResetRequest() {
  const [email, setEmail] = useState("");
  const [busy, setBusy] = useState(false);
  const [acknowledged, setAcknowledged] = useState(false);
  const [error, setError] = useState("");

  const submit = useCallback(async () => {
    // A shape check only. A malformed address cannot be a staff account, and
    // sending it would waste a rate-limit slot.
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) {
      setError("Enter the address you use for Starfetch staff access.");
      return;
    }
    setError("");
    setBusy(true);
    const result = await requestPasswordReset(email.trim());
    setBusy(false);
    if (!result.ok) {
      setError(result.message);
      return;
    }
    setAcknowledged(true);
  }, [email]);

  return (
    <div className="mx-auto w-full max-w-md px-4 py-10">
      <Card>
        <SectionHeading
          title="Reset a staff password"
          description="Staff passwords are reset by requesting it here and confirming with your authenticator."
        />

        {acknowledged ? (
          <div role="status" className="mt-4 flex items-start gap-2 rounded-lg border border-star-200 bg-star-50 p-3">
            <CheckCircle2 size={15} aria-hidden="true" className="mt-0.5 shrink-0 text-star-900" />
            <p className="text-[11px] font-bold leading-4 text-star-900">{RESET_REQUEST_ACKNOWLEDGEMENT}</p>
          </div>
        ) : (
          <>
            {error && (
              <p role="alert" className="mt-3 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-[11px] font-bold text-red-800">
                {error}
              </p>
            )}
            <label className="mt-4 block text-xs font-bold text-star-900">
              Staff email address
              <input
                className={input + " mt-1"}
                type="email"
                autoComplete="username"
                value={email}
                onChange={(event) => setEmail(event.target.value)}
              />
            </label>
            <button type="button" className={button + " mt-4 w-full"} disabled={busy} onClick={() => void submit()}>
              {busy ? <LoaderCircle size={14} className="animate-spin" aria-hidden="true" /> : <Mail size={14} aria-hidden="true" />}
              Request a reset
            </button>
            <p className="mt-2 text-[11px] leading-4 text-star-muted">
              You will not receive an email: staff email delivery is not enabled yet. A Super Admin completes the reset
              with you.
            </p>
          </>
        )}
      </Card>
    </div>
  );
}

// ────────────────────────────────────────────────────────────── completion

export function AdminPasswordResetComplete() {
  const router = useRouter();
  const [phase, setPhase] = useState<"reading" | "ready" | "missing" | "done">("reading");
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const tokenRef = useRef<string | null>(null);

  useEffect(() => {
    const token = readTokenFromFragment(window.location.hash, "reset");
    if (!token) {
      setPhase("missing");
      return;
    }
    tokenRef.current = token;
    // Strip before any request goes out, so the token is not in the address bar
    // while the reset is being attempted.
    stripTokenFromUrl("reset");
    setPhase("ready");
  }, []);

  const submit = useCallback(async () => {
    const token = tokenRef.current;
    if (!token) return;
    if (password.length < 12) {
      setError("Choose a password of at least 12 characters.");
      return;
    }
    if (password !== confirm) {
      setError("The two passwords do not match.");
      return;
    }
    if (!/^\d{6}$/.test(code)) {
      setError("Enter the six-digit code from your authenticator.");
      return;
    }
    setError("");
    setBusy(true);
    const result = await completePasswordReset(token, password, code);
    setBusy(false);
    // Clear the credentials from memory regardless of the outcome.
    setPassword("");
    setConfirm("");
    setCode("");
    if (!result.ok) {
      setError(result.message);
      return;
    }
    setPhase("done");
    router.replace("/admin/login");
  }, [password, confirm, code, router]);

  return (
    <div className="mx-auto w-full max-w-md px-4 py-10">
      <Card>
        <SectionHeading
          title="Choose a new password"
          description="Your authenticator is required. A reset link alone is not enough to change a staff password."
        />

        {phase === "missing" && (
          <div role="alert" className="mt-4 flex items-start gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2">
            <AlertTriangle size={15} aria-hidden="true" className="mt-0.5 shrink-0 text-amber-800" />
            <p className="text-[11px] font-bold leading-4 text-amber-900">
              This page needs a complete reset link. Ask the Super Admin working with you to send it again.
            </p>
          </div>
        )}

        {phase === "done" && (
          <p role="status" className="mt-4 flex items-start gap-2 rounded-lg border border-star-200 bg-star-50 p-3 text-[11px] font-bold leading-4 text-star-900">
            <CheckCircle2 size={15} aria-hidden="true" className="mt-0.5 shrink-0" />
            Your password has been changed. Sign in with the new password and your authenticator.
          </p>
        )}

        {phase === "ready" && (
          <>
            {error && (
              <p role="alert" className="mt-3 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-[11px] font-bold text-red-800">
                {error}
              </p>
            )}
            <div className="mt-4 space-y-3">
              <label className="block text-xs font-bold text-star-900">
                New password
                <input
                  className={input + " mt-1"}
                  type="password"
                  autoComplete="new-password"
                  minLength={12}
                  value={password}
                  onChange={(event) => setPassword(event.target.value)}
                />
              </label>
              <label className="block text-xs font-bold text-star-900">
                Repeat the new password
                <input
                  className={input + " mt-1"}
                  type="password"
                  autoComplete="new-password"
                  minLength={12}
                  value={confirm}
                  onChange={(event) => setConfirm(event.target.value)}
                />
              </label>
              <label className="block text-xs font-bold text-star-900">
                Six-digit code from your authenticator
                <input
                  className={input + " mt-1"}
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  maxLength={6}
                  value={code}
                  onChange={(event) => setCode(event.target.value.replace(/\D/g, "").slice(0, 6))}
                  placeholder="000000"
                />
              </label>
            </div>
            <button type="button" className={button + " mt-4 w-full"} disabled={busy} onClick={() => void submit()}>
              {busy ? <LoaderCircle size={14} className="animate-spin" aria-hidden="true" /> : <KeyRound size={14} aria-hidden="true" />}
              Change the password
            </button>
          </>
        )}
      </Card>
    </div>
  );
}
