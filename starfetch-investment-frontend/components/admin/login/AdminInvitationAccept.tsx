"use client";

/**
 * STAFF INVITATION — preview and acceptance.
 *
 * THE TOKEN COMES FROM THE FRAGMENT, NEVER THE QUERY.
 *
 * An invitation token in `?invitation=…` lands in the server access log, the
 * browser history, the `Referer` of any third-party request the page makes, and
 * — if analytics is ever added — the analytics vendor's database. A fragment is
 * never sent to the server at all, so none of that can happen.
 *
 * That creates one honest difficulty: the server cannot validate the token, so
 * the page must render BEFORE anything is known about it. This component is
 * therefore built as: read the fragment client-side, strip it from the visible
 * URL immediately, and only then call the backend. There is no state in which
 * the token is in the address bar after mount.
 *
 * WHAT THIS PAGE WILL NOT DO
 * ---------------------------------------------------------------------------
 *  - It will not promise an email. The A1 backend's email provider is disabled,
 *    so the invitation note says so plainly (`INVITATION_EMAIL_NOTE`).
 *  - It will not sign anyone in. Acceptance returns `SIGN_IN_TO_ENROL` and the
 *    staff member is sent to the sign-in page to enrol a second factor. An
 *    accepted invitation is an account, not a session.
 *  - It will not weaken the password rule: 12–256 characters, checked by the
 *    backend. The local check only avoids a pointless round trip.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { AlertTriangle, CheckCircle2, LoaderCircle, UserPlus } from "lucide-react";

import { button, input } from "@/components/admin/live/UI";
import { Card, SectionHeading } from "@/components/admin/prepared/UI";
import { acceptInvitation, previewInvitation, type InvitationPreview } from "@/lib/admin-api/auth-client";
import {
  INVITATION_EMAIL_NOTE,
  readTokenFromFragment,
  stripTokenFromUrl,
} from "@/lib/admin-api/policy";

type Phase =
  | { kind: "reading" }
  | { kind: "missing"; message: string }
  | { kind: "loading" }
  | { kind: "preview"; preview: InvitationPreview; token: string }
  | { kind: "invalid"; message: string }
  | { kind: "submitting" }
  | { kind: "done" };

export function AdminInvitationAccept() {
  const router = useRouter();
  const [phase, setPhase] = useState<Phase>({ kind: "reading" });
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [error, setError] = useState("");
  // The token is held in a ref as well as state so the one-time strip below can
  // read it without depending on a render that may already have happened.
  const tokenRef = useRef<string | null>(null);

  useEffect(() => {
    const token = readTokenFromFragment(window.location.hash, "invitation");
    if (!token) {
      setPhase({
        kind: "missing",
        message:
          "This page needs a complete invitation link. Ask the Super Admin who invited you to send it again, and open the whole link.",
      });
      return;
    }
    tokenRef.current = token;
    // Remove the token from the address bar and from history.replaceState's entry
    // BEFORE the first backend call. `replaceState` (not `pushState`) means the
    // token-bearing URL is not left behind in the back button either.
    // `replaceState`, not `pushState`: the token-bearing URL must not survive in
    // the back/forward history either.
    stripTokenFromUrl("invitation");

    setPhase({ kind: "loading" });
    void (async () => {
      const result = await previewInvitation(token);
      if (!result.ok) {
        setPhase({ kind: "invalid", message: result.message });
        return;
      }
      setPhase({ kind: "preview", preview: result.data, token });
    })();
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
    setError("");
    setPhase({ kind: "submitting" });
    const result = await acceptInvitation(token, password);
    // Whatever happens, the password is not kept in memory after the attempt.
    setPassword("");
    setConfirm("");
    if (!result.ok) {
      setPhase({ kind: "preview", preview: (phase as { preview: InvitationPreview }).preview, token });
      setError(result.message);
      return;
    }
    // Acceptance means "sign in to enrol" — it never means "signed in".
    setPhase({ kind: "done" });
    router.replace("/admin/login?enrol=1");
  }, [password, confirm, phase, router]);

  return (
    <div className="mx-auto w-full max-w-xl px-4 py-10">
      <Card>
        <SectionHeading
          title="Staff invitation"
          description="Set a password to accept your Starfetch staff invitation. You will enrol a second factor when you sign in."
        />

        {phase.kind === "reading" || phase.kind === "loading" || phase.kind === "submitting" ? (
          <p role="status" className="mt-6 flex items-center gap-2 text-sm font-bold text-star-900">
            <LoaderCircle size={16} className="animate-spin" aria-hidden="true" />
            {phase.kind === "submitting" ? "Accepting your invitation…" : "Checking your invitation…"}
          </p>
        ) : null}

        {phase.kind === "missing" || phase.kind === "invalid" ? (
          <div role="alert" className="mt-4 flex items-start gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2">
            <AlertTriangle size={15} aria-hidden="true" className="mt-0.5 shrink-0 text-amber-800" />
            <div>
              <p className="text-[11px] font-bold leading-4 text-amber-900">
                {phase.kind === "missing" ? phase.message : "This invitation cannot be used."}
              </p>
              {phase.kind === "invalid" && (
                <p className="mt-1 text-[11px] leading-4 text-amber-900">
                  {phase.message} Invitations expire, and an invitation can only be accepted once.
                </p>
              )}
            </div>
          </div>
        ) : null}

        {phase.kind === "preview" && (
          <>
            {/* Exactly the three fields the backend returns. Nothing is inferred. */}
            <dl className="mt-4 grid gap-3 rounded-lg bg-[#f6f9f4] p-3 sm:grid-cols-3">
              <div>
                <dt className="text-[11px] text-star-muted">Name</dt>
                <dd className="mt-1 break-words text-sm font-bold text-star-900">{phase.preview.displayName}</dd>
              </div>
              <div>
                <dt className="text-[11px] text-star-muted">Invited address</dt>
                <dd className="mt-1 break-words text-sm font-bold text-star-900">{phase.preview.maskedEmail}</dd>
              </div>
              <div>
                <dt className="text-[11px] text-star-muted">Expires</dt>
                <dd className="mt-1 text-sm font-bold text-star-900">{phase.preview.expiresAt}</dd>
              </div>
            </dl>

            <p className="mt-3 rounded-lg border border-star-200 bg-star-50 p-3 text-[11px] leading-4 text-star-900">
              {INVITATION_EMAIL_NOTE}
            </p>

            {error && (
              <p role="alert" className="mt-3 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-[11px] font-bold text-red-800">
                {error}
              </p>
            )}

            <div className="mt-4 space-y-3">
              <label className="block text-xs font-bold text-star-900">
                Choose a password
                <input
                  className={input + " mt-1"}
                  type="password"
                  autoComplete="new-password"
                  minLength={12}
                  value={password}
                  onChange={(event) => setPassword(event.target.value)}
                />
              </label>
              <p className="text-[11px] text-star-muted">At least 12 characters. The backend enforces the full rule.</p>
              <label className="block text-xs font-bold text-star-900">
                Repeat the password
                <input
                  className={input + " mt-1"}
                  type="password"
                  autoComplete="new-password"
                  minLength={12}
                  value={confirm}
                  onChange={(event) => setConfirm(event.target.value)}
                />
              </label>
            </div>

            <button type="button" className={button + " mt-4 w-full"} onClick={() => void submit()}>
              <UserPlus size={14} aria-hidden="true" /> Accept invitation
            </button>
          </>
        )}

        {phase.kind === "done" && (
          <p role="status" className="mt-4 flex items-start gap-2 rounded-lg border border-star-200 bg-star-50 p-3 text-[11px] font-bold leading-4 text-star-900">
            <CheckCircle2 size={15} aria-hidden="true" className="mt-0.5 shrink-0" />
            Invitation accepted. Sign in and enrol your authenticator to finish setting up your account.
          </p>
        )}
      </Card>
    </div>
  );
}
