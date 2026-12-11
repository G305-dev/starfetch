"use client";

/**
 * PERSONAL SECURITY — the live Phase A1 staffing surface.
 *
 * This is a NEW component, and it is deliberately small. `prepared/StaffSecurity.tsx`
 * is 657 lines of Emmanuel's security page and it stays exactly as it is: it is the
 * design, the copy, the section order and the reasoning behind each panel. What was
 * missing was a wire from those panels to David's implemented backend. This file is
 * that wire, rendered INSIDE the existing layout and using the existing design
 * system exports from `components/admin/live/UI.tsx` — no new colours, sizes,
 * typefaces, spacing scale or button styles.
 *
 * WHAT IS LIVE HERE (all real A1 operations, no mocks):
 *   - session history           GET  /auth/sessions
 *   - secure logout             POST /auth/logout
 *   - factor metadata           GET  /auth/mfa/factors
 *   - remaining recovery codes  GET  /auth/mfa/recovery-codes/remaining
 *   - regenerate codes          POST /auth/mfa/recovery-codes/regenerate   (+ step-up)
 *   - rotate authenticator      POST /auth/mfa/totp/rotate                 (+ step-up)
 *   - confirm rotation          POST /auth/mfa/totp/rotate/confirm
 *   - revoke a factor           POST /auth/mfa/factors/:id/revoke          (+ step-up)
 *
 * THE STEP-UP RULE
 * ---------------------------------------------------------------------------
 * A step-up token is single-use, expires in five minutes, and is bound to the
 * exact operation, target, target version and payload hash it was issued for.
 * So the token cannot be minted up front and held: the operator confirms a
 * six-digit code immediately before the action, and the token is spent by that
 * one request. `buildStepUpRequest` returns `null` when the version binding
 * cannot be established (no `accountVersion`, or zero, or fractional) and the
 * panel then refuses to start rather than sending a request that would bind to
 * nothing.
 *
 * `RESOURCE_VERSION_STALE` is handled by REFRESHING the authoritative metadata
 * and starting a NEW step-up. A generic `CONFLICT` deliberately is not: it means
 * something else went wrong and retrying would hide it.
 *
 * NO A2. Nothing here lists other staff, grants permissions, approves recovery
 * reviews or manages roles. Those are A2 and they are not built.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  KeyRound,
  LoaderCircle,
  LogOut,
  RefreshCw,
  ShieldCheck,
  Smartphone,
  Trash2,
} from "lucide-react";

import {
  button,
  Card,
  ErrorNotice,
  input,
  secondary,
  State,
  Th,
  Td,
} from "@/components/admin/live/UI";
// Section headings and status pills come from Emmanuel's own design system
// (`prepared/UI.tsx`), which is where the security page already gets them. Using
// the same exports is what keeps this panel visually identical to the prepared
// panels above it rather than a second, slightly-different look.
import { SectionHeading, StatusPill } from "@/components/admin/prepared/UI";
import {
  logout,
  readFactors,
  readRemainingRecoveryCodes,
  readSessions,
  regenerateRecoveryCodes,
  revokeFactor,
  rotateTotp,
  confirmTotpRotation,
  startStepUp,
  verifyStepUp,
  type ClientSession,
  type FactorView,
  type SessionHistoryEntry,
} from "@/lib/admin-api/auth-client";
import {
  classifySession,
  groupSessions,
  multipleCurrentWarning,
  sessionPanelHeading,
  sessionSummary,
  type ClassifiedSession,
} from "@/lib/admin-api/session-groups";
import {
  buildStepUpRequest,
  canRevokeFactor,
  classifyStepUpOutcome,
  lowRecoveryCodesAdvisory,
  type StepUpOperationKey,
} from "@/lib/admin-api/policy";
import { AdminQrCode, AdminRecoveryCodesOnce } from "@/components/admin/login/AdminQrCode";

// ─────────────────────────────────────────────────────────────────── helpers

/**
 * Human-readable session timestamps.
 *
 * `Intl` is given an explicit locale so the server and the browser cannot render
 * the same instant differently and trip a hydration warning.
 */
function when(iso: string | null): string {
  if (!iso) return "—";
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return "Unknown";
  return new Intl.DateTimeFormat("en-GB", {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone: "UTC",
  }).format(new Date(ms));
}

/**
 * How a session is presented — DELEGATED to `session-groups.ts`.
 *
 * THE DEFECT THIS REPLACES: this function began `if (!entry.endedAt) return
 * { text: "Active" ... }`, i.e. it inferred liveness from the ABSENCE of an end
 * timestamp. A session revoked without an end time, or ended for a reason not in this
 * switch, rendered as "Active". The classification now requires positive evidence of
 * liveness and returns UNKNOWN for combinations the contract does not define.
 */
function endReasonLabel(entry: SessionHistoryEntry): ClassifiedSession {
  return classifySession(entry);
}

/**
 * The backend returns `ipClass` (a coarse bucket) and `userAgentFamily`, and for
 * A1 the family is always the literal `"unavailable"`. Rendering "unavailable"
 * verbatim is honest; inventing a browser name would not be. Note that no IP
 * address is ever sent, so none can be displayed.
 */
function deviceLabel(entry: SessionHistoryEntry): string {
  const family = entry.userAgentFamily;
  if (!family || family === "unavailable") return "Device not identified";
  return family;
}

type Async<T> =
  | { status: "loading" }
  | { status: "ready"; value: T }
  | { status: "error"; message: string };

// ────────────────────────────────────────────────────────────── step-up modal

/**
 * THE STEP-UP DIALOG.
 *
 * Deliberately a two-phase flow, matching the backend's two operations:
 *
 *   1. `POST /auth/step-up` asks for a challenge, bound to the operation and
 *      version. It returns a challenge id.
 *   2. `POST /auth/step-up/verify` spends one six-digit code and returns a token
 *      that the protected request must present immediately.
 *
 * The token never leaves this component's parent, is never persisted to storage,
 * and is discarded on unmount: a step-up token sitting in `localStorage` would
 * be a five-minute bearer credential for a security operation.
 */
function StepUpDialog({
  label,
  bindings,
  onCancel,
  onToken,
}: {
  label: string;
  bindings: NonNullable<ReturnType<typeof buildStepUpRequest>>;
  onCancel: () => void;
  onToken: (token: string) => void;
}) {
  const [challengeId, setChallengeId] = useState<string | null>(null);
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const cancelled = useRef(false);

  useEffect(() => () => {
    cancelled.current = true;
  }, []);

  const begin = useCallback(async () => {
    setBusy(true);
    setError(null);
    const result = await startStepUp({
      operation: bindings.operation,
      targetType: bindings.targetType,
      targetId: bindings.targetId,
      targetVersion: bindings.targetVersion,
    });
    if (cancelled.current) return;
    setBusy(false);
    if (!result.ok) {
      setError(result.message);
      return;
    }
    setChallengeId(result.data.challengeId);
  }, [bindings]);

  const submit = useCallback(async () => {
    if (!challengeId) return;
    if (!/^\d{6}$/.test(code)) {
      setError("Enter the six-digit code from your authenticator.");
      return;
    }
    setBusy(true);
    setError(null);
    const result = await verifyStepUp(challengeId, code);
    if (cancelled.current) return;
    setBusy(false);
    if (!result.ok) {
      // A spent or expired challenge cannot be reused; the operator must restart.
      setError(result.message);
      setChallengeId(null);
      setCode("");
      return;
    }
    const token = (result.data as { stepUpToken?: unknown }).stepUpToken;
    if (typeof token !== "string" || token.length === 0) {
      setError("The security confirmation did not return a usable token. No changes were made.");
      return;
    }
    onToken(token);
  }, [challengeId, code, onToken]);

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-star-900/40 p-4" role="dialog" aria-modal="true" aria-label={label}>
      <div className="w-full max-w-md rounded-xl border border-[#e7ece7] bg-white p-5 shadow-xl">
        <div className="flex items-start gap-3">
          <ShieldCheck size={18} aria-hidden="true" className="mt-0.5 text-star-900" />
          <div>
            <h2 className="text-sm font-extrabold text-star-900">Confirm it is you</h2>
            <p className="mt-1 text-[11px] leading-4 text-star-muted">
              {label} changes your account security, so it needs a fresh authenticator code. This confirmation works
              once and expires in five minutes.
            </p>
          </div>
        </div>

        {error && <ErrorNotice error={error} />}

        {challengeId === null ? (
          <div className="mt-4 flex justify-end gap-2">
            <button type="button" className={secondary} onClick={onCancel} disabled={busy}>
              Cancel
            </button>
            <button type="button" className={button} onClick={begin} disabled={busy}>
              {busy && <LoaderCircle size={14} className="animate-spin" aria-hidden="true" />}
              Continue
            </button>
          </div>
        ) : (
          <div className="mt-4 space-y-3">
            <label className="block text-xs font-bold text-star-900">
              Six-digit code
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
            <div className="flex justify-end gap-2">
              <button type="button" className={secondary} onClick={onCancel} disabled={busy}>
                Cancel
              </button>
              <button type="button" className={button} onClick={submit} disabled={busy || code.length !== 6}>
                {busy && <LoaderCircle size={14} className="animate-spin" aria-hidden="true" />}
                Confirm
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

// ─────────────────────────────────────────────── the step-up-protected action

/**
 * Runs one step-up-protected operation, end to end.
 *
 * The sequence is: bind -> confirm -> spend -> classify. The important property
 * is that a stale version REFRESHES and restarts, while everything else stops
 * and reports. That distinction lives in `classifyStepUpOutcome`, which is
 * shared with the policy suite so it cannot drift.
 */
function useStepUpAction(session: ClientSession, onStale: () => void) {
  const [pending, setPending] = useState<{ key: StepUpOperationKey; factor?: FactorView } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const start = useCallback((key: StepUpOperationKey, factor?: FactorView) => {
    setError(null);
    setNotice(null);
    setPending({ key, factor });
  }, []);

  const cancel = useCallback(() => setPending(null), []);

  const finish = useCallback(
    (token: string, run: (token: string) => Promise<{ ok: boolean; status?: number; code?: string }>) => {
      const bindings = pending;
      setPending(null);
      if (!bindings) return;
      setBusy(true);
      void (async () => {
        const result = await run(token);
        const outcome = classifyStepUpOutcome(result.ok ? 200 : result.status ?? 0, result.ok ? null : result.code ?? null);
        setBusy(false);
        if (outcome.kind === "ok") {
          setNotice("Done. The change took effect.");
          return;
        }
        if (outcome.kind === "restart-step-up") {
          // The record moved underneath us. Refresh the authoritative metadata so
          // the NEXT step-up binds to the new version, and say so plainly.
          setNotice(outcome.message);
          onStale();
          return;
        }
        setError(outcome.message);
      })();
    },
    [pending, onStale],
  );

  return { pending, start, cancel, finish, busy, error, notice, setError, setNotice };
}

/** Resolve the bindings for a pending step-up action, or explain why it cannot start. */
function bindingsFor(key: StepUpOperationKey, session: ClientSession, factor?: FactorView) {
  return buildStepUpRequest(key, {
    staffId: session.staffId,
    accountVersion: session.accountVersion,
    ...(factor ? { factorId: factor.id, factorVersion: factor.version } : {}),
  });
}

// ──────────────────────────────────────────────────────────────── the panels

function RecoveryCodePanel({
  session,
  remaining,
  onChanged,
  stepUp,
}: {
  session: ClientSession;
  remaining: Async<{ remaining: number }>;
  onChanged: () => void;
  stepUp: ReturnType<typeof useStepUpAction>;
}) {
  const remainingCount = remaining.status === "ready" ? remaining.value.remaining : null;
  const advisory = lowRecoveryCodesAdvisory(session.securityActionRequired, remainingCount);
  const [codes, setCodes] = useState<string[] | null>(null);
  const [acknowledged, setAcknowledged] = useState(false);

  return (
    <Card>
      <SectionHeading
        title="Recovery codes"
        description="Used only when your authenticator is unavailable. Each code works once."
      />

      {advisory.show && (
        <div className="mt-3 flex items-start gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2" role="status">
          <AlertTriangle size={15} aria-hidden="true" className="mt-0.5 shrink-0 text-amber-800" />
          <p className="text-[11px] leading-4 font-bold text-amber-900">{advisory.message}</p>
        </div>
      )}

      <div className="mt-3 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-[#e7ece7] p-3">
        <div>
          <p className="text-[11px] text-star-muted">Codes remaining</p>
          {remaining.status === "loading" ? (
            <p className="mt-1 text-sm font-bold text-star-muted">Checking…</p>
          ) : remaining.status === "error" ? (
            <p className="mt-1 text-sm font-bold text-star-muted">Unavailable</p>
          ) : (
            <p className="mt-1 text-2xl font-extrabold text-star-900">{remaining.value.remaining}</p>
          )}
        </div>
        <button
          type="button"
          className={secondary}
          disabled={remaining.status !== "ready" || stepUp.busy}
          onClick={() => {
            setCodes(null);
            stepUp.start("recovery-codes-regenerate");
          }}
        >
          <RefreshCw size={13} aria-hidden="true" /> Generate a new set
        </button>
      </div>

      <p className="mt-2 text-[11px] leading-4 text-star-muted">
        Generating a new set replaces every existing code immediately. The old codes stop working.
      </p>

      {codes && (
        <div className="mt-4">
          <AdminRecoveryCodesOnce
            codes={codes}
            continueLabel="I have saved these codes"
            onAcknowledge={() => {
              setAcknowledged(true);
              setCodes(null);
              onChanged();
            }}
          />
        </div>
      )}

      {/* The token hand-off is wired by the parent so one dialog serves every action. */}
      <StepUpBridge stepUp={stepUp} keyName="recovery-codes-regenerate" session={session} onToken={(token) => {
        stepUp.finish(token, async (t) => {
          const result = await regenerateRecoveryCodes(t);
          if (result.ok) {
            setCodes(result.data.recoveryCodes);
            setAcknowledged(false);
            return { ok: true };
          }
          return { ok: false, status: result.status, code: result.code };
        });
      }} />
    </Card>
  );
}

/**
 * Renders the dialog for THIS action when it is the pending one.
 *
 * Each panel owns its own bridge so the panels stay independent, but only one can
 * be pending at a time because `pending` holds a single key.
 */
function StepUpBridge({
  stepUp,
  keyName,
  session,
  factor,
  onToken,
}: {
  stepUp: ReturnType<typeof useStepUpAction>;
  keyName: StepUpOperationKey;
  session: ClientSession;
  factor?: FactorView;
  onToken: (token: string) => void;
}) {
  if (!stepUp.pending || stepUp.pending.key !== keyName) return null;
  const bindings = bindingsFor(keyName, session, factor);
  if (!bindings) {
    return (
      <div className="mt-3">
        <ErrorNotice error="This action cannot be confirmed safely right now: the account version is unavailable. Reload the page and try again." />
        <div className="flex justify-end">
          <button type="button" className={secondary} onClick={stepUp.cancel}>
            Close
          </button>
        </div>
      </div>
    );
  }
  return (
    <StepUpDialog
      label={keyName === "factor-revoke" ? "Removing a second factor" : keyName === "totp-rotate" ? "Replacing your authenticator" : "Generating recovery codes"}
      bindings={bindings}
      onCancel={stepUp.cancel}
      onToken={onToken}
    />
  );
}

function FactorsPanel({
  session,
  factors,
  reload,
  stepUp,
}: {
  session: ClientSession;
  factors: Async<{ factors: FactorView[] }>;
  reload: () => void;
  stepUp: ReturnType<typeof useStepUpAction>;
}) {
  const [rotation, setRotation] = useState<{ id: string; uri: string } | null>(null);
  const [rotated, setRotated] = useState(false);
  const [code, setCode] = useState("");

  const list = factors.status === "ready" ? factors.value.factors : [];
  const active = list.filter((f) => f.status === "ACTIVE");

  return (
    <Card>
      <SectionHeading
        title="Second factors"
        description="Authenticator apps enrolled on your account, and whether each is in use."
      />

      {factors.status === "loading" && <State status="loading" />}
      {factors.status === "error" && <State status="error" message={factors.message} onRetry={reload} />}

      {factors.status === "ready" && list.length === 0 && (
        <State status="empty" message="No authenticator is enrolled on this account. Enrolment is required before a session can be issued." />
      )}

      {factors.status === "ready" && list.length > 0 && (
        <div className="mt-3 overflow-x-auto rounded-lg border border-[#e7ece7]">
          <table className="w-full border-collapse">
            <thead>
              <tr>
                <Th>Factor</Th>
                <Th>Status</Th>
                <Th>Added</Th>
                <Th>Last confirmed</Th>
                <Th>Version</Th>
                <Th>Action</Th>
              </tr>
            </thead>
            <tbody className="divide-y divide-star-200 bg-white">
              {list.map((factor) => {
                const verdict = canRevokeFactor(list, factor.id);
                return (
                  <tr key={factor.id}>
                    <td className="px-4 py-3 text-xs text-[#263b2c]">
                      <span className="inline-flex items-center gap-2 font-bold text-star-900">
                        <Smartphone size={14} aria-hidden="true" /> Authenticator app
                        {factor.isCurrent && <StatusPill tone="positive">This device</StatusPill>}
                      </span>
                    </td>
                    <td className="px-4 py-3 text-xs">
                      <StatusPill tone={factor.status === "ACTIVE" ? "positive" : "caution"}>{factor.status}</StatusPill>
                    </td>
                    <Td>{when(factor.createdAt)}</Td>
                    <Td>{when(factor.confirmedAt)}</Td>
                    <Td>{factor.version}</Td>
                    <td className="px-4 py-3">
                      <button
                        type="button"
                        className={secondary}
                        disabled={!verdict.allowed || stepUp.busy}
                        title={verdict.allowed ? "" : verdict.reason}
                        onClick={() => stepUp.start("factor-revoke", factor)}
                      >
                        <Trash2 size={13} aria-hidden="true" /> Remove
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {factors.status === "ready" && active.length <= 1 && (
        <p className="mt-2 text-[11px] leading-4 text-star-muted">
          You have one active second factor. It cannot be removed — that would lock you out of your own account. Add a
          replacement first.
        </p>
      )}

      <div className="mt-4 flex flex-wrap items-center justify-between gap-2 border-t border-star-200 pt-3">
        <p className="text-[11px] leading-4 text-star-muted">
          Replacing your authenticator issues a new secret. The old authenticator stops working once you confirm the new
          one.
        </p>
        <button
          type="button"
          className={secondary}
          disabled={stepUp.busy}
          onClick={() => {
            setRotated(false);
            setCode("");
            stepUp.start("totp-rotate");
          }}
        >
          <KeyRound size={13} aria-hidden="true" /> Replace authenticator
        </button>
      </div>

      {rotation && (
        <div className="mt-4 rounded-lg border border-[#e7ece7] p-4">
          <SectionHeading title="Scan the new code" description="Then confirm with a code from the new authenticator." />
          <div className="mt-3 flex flex-col items-center gap-3 sm:flex-row sm:items-start">
            <AdminQrCode otpauthUri={rotation.uri} />
            <div className="flex-1 space-y-3">
              <label className="block text-xs font-bold text-star-900">
                Six-digit code from the new authenticator
                <input
                  className={input + " mt-1"}
                  inputMode="numeric"
                  maxLength={6}
                  value={code}
                  onChange={(event) => setCode(event.target.value.replace(/\D/g, "").slice(0, 6))}
                  placeholder="000000"
                />
              </label>
              <button
                type="button"
                className={button}
                disabled={code.length !== 6 || rotated}
                onClick={() => {
                  void (async () => {
                    const result = await confirmTotpRotation(rotation.id, code);
                    if (result.ok) {
                      setRotated(true);
                      reload();
                    }
                  })();
                }}
              >
                Confirm the new authenticator
              </button>
              {rotated && (
                <p role="status" className="rounded-lg border border-star-200 bg-star-50 p-3 text-[11px] font-bold text-star-900">
                  The new authenticator is confirmed and the previous one no longer works.
                </p>
              )}
            </div>
          </div>
        </div>
      )}

      <StepUpBridge stepUp={stepUp} keyName="totp-rotate" session={session} onToken={(token) => {
        stepUp.finish(token, async (t) => {
          const result = await rotateTotp(t);
          if (result.ok) {
            setRotation({ id: result.data.enrolmentId, uri: result.data.otpauthUri });
            setRotated(false);
            setCode("");
            return { ok: true };
          }
          return { ok: false, status: result.status, code: result.code };
        });
      }} />

      {stepUp.pending?.key === "factor-revoke" && stepUp.pending.factor && (
        <StepUpBridge
          stepUp={stepUp}
          keyName="factor-revoke"
          session={session}
          factor={stepUp.pending.factor}
          onToken={(token) => {
            const factor = stepUp.pending?.factor;
            stepUp.finish(token, async (t) => {
              if (!factor) return { ok: false };
              const result = await revokeFactor(factor.id, t);
              if (result.ok) {
                reload();
                return { ok: true };
              }
              return { ok: false, status: result.status, code: result.code };
            });
          }}
        />
      )}
    </Card>
  );
}

function SessionHistoryPanel({
  sessions,
  reload,
}: {
  sessions: Async<{ sessions: SessionHistoryEntry[] }>;
  reload: () => void;
}) {
  const entries = sessions.status === "ready" ? sessions.value.sessions : [];
  /*
   * GROUPED, NOT LISTED AS RETURNED (§8.2).
   *
   * The endpoint is session HISTORY. The card is headed accordingly and states how
   * many sessions are live, rather than presenting every historical row under a
   * heading that claims they are all active.
   */
  const grouped = groupSessions(entries);
  const heading = sessionPanelHeading();
  const contradiction = multipleCurrentWarning(grouped);

  return (
    <Card>
      <SectionHeading title={heading.title} description={heading.description} />
      {sessions.status === "loading" && <State status="loading" />}
      {sessions.status === "error" && <State status="error" message={sessions.message} onRetry={reload} />}
      {sessions.status === "ready" && entries.length === 0 && <State status="empty" message="No sessions are recorded for this account." />}
      {sessions.status === "ready" && entries.length > 0 && (
        <>
          <p className="mt-3 text-[11px] font-bold text-star-900">{sessionSummary(grouped)}</p>
          {contradiction && (
            <p role="alert" className="mt-2 rounded-lg border border-amber-200 bg-amber-50 p-2 text-[11px] leading-4 text-amber-900">
              {contradiction}
            </p>
          )}
        </>
      )}
      {sessions.status === "ready" && entries.length > 0 && (
        <div className="mt-3 overflow-x-auto rounded-lg border border-[#e7ece7]">
          <table className="w-full border-collapse">
            <thead>
              <tr>
                <Th>Started</Th>
                <Th>Device</Th>
                <Th>Network</Th>
                <Th>Ended</Th>
                <Th>Outcome</Th>
              </tr>
            </thead>
            <tbody className="divide-y divide-star-200 bg-white">
              {entries.map((entry) => {
                const reason = endReasonLabel(entry);
                return (
                  <tr key={`${entry.createdAt}-${entry.endedAt ?? "active"}`}>
                    <td className="px-4 py-3 text-xs font-bold text-star-900">
                      {when(entry.createdAt)}
                      {reason.group === "CURRENT" && <span className="ml-2"><StatusPill tone="positive">This session</StatusPill></span>}
                    </td>
                    <Td>{deviceLabel(entry)}</Td>
                    <Td>{entry.ipClass}</Td>
                    <Td>{when(entry.endedAt)}</Td>
                    <td className="px-4 py-3 text-xs">
                      <span title={reason.explanation}>
                        <StatusPill tone={reason.tone}>{reason.label}</StatusPill>
                      </span>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      <p className="mt-2 text-[11px] leading-4 text-star-muted">
        The backend records a coarse network class and a device family, never an IP address. Where it cannot identify a
        device it says so rather than guessing.
      </p>
    </Card>
  );
}

// ─────────────────────────────────────────────────────────────────── surface

export function PersonalSecurityLive({ session }: { session: ClientSession }) {
  const [revision, setRevision] = useState(0);
  const [factors, setFactors] = useState<Async<{ factors: FactorView[] }>>({ status: "loading" });
  const [remaining, setRemaining] = useState<Async<{ remaining: number }>>({ status: "loading" });
  const [sessions, setSessions] = useState<Async<{ sessions: SessionHistoryEntry[] }>>({ status: "loading" });
  const [signingOut, setSigningOut] = useState(false);

  const reload = useCallback(() => setRevision((n) => n + 1), []);
  const stepUp = useStepUpAction(session, reload);

  useEffect(() => {
    let live = true;
    setFactors({ status: "loading" });
    setRemaining({ status: "loading" });
    setSessions({ status: "loading" });

    void (async () => {
      const [f, r, s] = await Promise.all([readFactors(), readRemainingRecoveryCodes(), readSessions()]);
      if (!live) return;
      setFactors(f.ok ? { status: "ready", value: f.data } : { status: "error", message: f.message });
      setRemaining(r.ok ? { status: "ready", value: r.data } : { status: "error", message: r.message });
      setSessions(s.ok ? { status: "ready", value: s.data } : { status: "error", message: s.message });
    })();

    return () => {
      live = false;
    };
  }, [revision]);

  const signOut = useCallback(async () => {
    setSigningOut(true);
    const result = await logout();
    if (result.ok) {
      // A full navigation, not a client push: the session cookie is gone, so the
      // next request must go through the server gate rather than a cached route.
      window.location.assign("/admin/login");
      return;
    }
    setSigningOut(false);
    stepUp.setError(result.message);
  }, [stepUp]);

  const summary = useMemo(() => {
    const active = factors.status === "ready" ? factors.value.factors.filter((f) => f.status === "ACTIVE").length : null;
    return {
      activeFactors: active,
      remaining: remaining.status === "ready" ? remaining.value.remaining : null,
    };
  }, [factors, remaining]);

  return (
    <div className="space-y-4">
      <Card>
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <SectionHeading
              title="Your security"
              description="Everything here applies to your own staff account. Changes to your factors need a fresh authenticator code."
            />
            <p className="mt-2 text-[11px] text-star-muted">
              Signed in as <span className="font-bold text-star-900">{session.displayName}</span> · session expires{" "}
              {when(session.sessionExpiresAt)} · idle window ends {when(session.idleExpiresAt)}
            </p>
          </div>
          <button type="button" className={secondary} disabled={signingOut} onClick={() => void signOut()}>
            {signingOut ? <LoaderCircle size={13} className="animate-spin" aria-hidden="true" /> : <LogOut size={13} aria-hidden="true" />}
            Sign out
          </button>
        </div>

        {stepUp.error && <ErrorNotice error={stepUp.error} />}
        {stepUp.notice && (
          <p role="status" className="mt-3 rounded-lg border border-star-200 bg-star-50 p-3 text-[11px] font-bold text-star-900">
            {stepUp.notice}
          </p>
        )}

        <dl className="mt-4 grid gap-3 sm:grid-cols-3">
          <div className="rounded-lg bg-[#f6f9f4] p-3">
            <dt className="text-[11px] text-star-muted">Active second factors</dt>
            <dd className="mt-1 text-sm font-bold text-star-900">{summary.activeFactors ?? "—"}</dd>
          </div>
          <div className="rounded-lg bg-[#f6f9f4] p-3">
            <dt className="text-[11px] text-star-muted">Recovery codes left</dt>
            <dd className="mt-1 text-sm font-bold text-star-900">{summary.remaining ?? "—"}</dd>
          </div>
          <div className="rounded-lg bg-[#f6f9f4] p-3">
            <dt className="text-[11px] text-star-muted">Account version</dt>
            <dd className="mt-1 text-sm font-bold text-star-900">{session.accountVersion}</dd>
          </div>
        </dl>
      </Card>

      <FactorsPanel session={session} factors={factors} reload={reload} stepUp={stepUp} />
      <RecoveryCodePanel session={session} remaining={remaining} onChanged={reload} stepUp={stepUp} />
      <SessionHistoryPanel sessions={sessions} reload={reload} />
    </div>
  );
}
