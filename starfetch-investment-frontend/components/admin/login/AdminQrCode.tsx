"use client";

/**
 * LOCAL QR DISPLAY for the TOTP enrolment URI.
 *
 * The `otpauth://` URI contains the staff member's second-factor SECRET. This
 * component therefore:
 *
 *   - encodes the QR **in the browser**, from the URI the backend already sent to
 *     that browser. No request is made to any third-party QR service, and no image
 *     URL containing the secret leaves the machine. There is no `img src` pointing
 *     anywhere and no network call in this file at all.
 *   - renders the result as an inline SVG path, so there is no canvas, no data URI
 *     in the DOM and nothing to screenshot out of an image cache.
 *   - offers the secret for MANUAL entry only as a fallback, collapsed behind a
 *     disclosure, because a hand-typed secret is transcribed wrongly far more often
 *     than a scanned one. The primary instruction is always "scan".
 *
 * The design is Emmanuel's: the same card, radius, palette and type scale the rest
 * of the portal uses. Nothing new is introduced.
 */

import { useMemo, useState } from "react";
import { Check, Copy, QrCode as QrIcon } from "lucide-react";
import { encodeQr, qrToSvgPath, isOtpauthUri, manualEntryFromUri } from "@/lib/admin-api/qr";
import { button, secondary } from "@/components/admin/live/UI";

/** Quiet-zone modules required around a symbol for a scanner to find it. */
const QUIET_ZONE = 4;

export function AdminQrCode({
  otpauthUri,
  issuer,
  accountLabel,
}: {
  otpauthUri: string;
  issuer?: string;
  accountLabel?: string;
}) {
  const [showSecret, setShowSecret] = useState(false);
  const [copied, setCopied] = useState(false);

  const encoded = useMemo(() => {
    // Refuse to render anything that is not a well-formed totp otpauth URI. A
    // different scheme is not a credential this portal will put in front of an
    // authenticator.
    if (!isOtpauthUri(otpauthUri)) return null;
    const result = encodeQr(otpauthUri, "M");
    if (!result) return null;
    return { ...result, path: qrToSvgPath(result) };
  }, [otpauthUri]);

  const manual = useMemo(() => manualEntryFromUri(otpauthUri), [otpauthUri]);

  // A URI that cannot be encoded is shown as manual entry ONLY. Rendering a partial
  // QR would produce a symbol that scans to the wrong secret, which is worse than
  // no QR at all.
  if (!encoded) {
    return (
      <div className="rounded-lg border border-amber-200 bg-amber-50 p-4">
        <p className="text-xs font-bold text-amber-900">The QR code could not be produced on this device.</p>
        <p className="mt-1 text-[11px] leading-4 text-amber-800">
          Add the account to your authenticator manually using the key below. Do not attempt to scan a code from
          another source.
        </p>
        {manual && <SecretBlock secret={manual.secret} issuer={issuer ?? manual.issuer ?? "Starfetch"} account={accountLabel ?? manual.account ?? ""} />}
      </div>
    );
  }

  const size = encoded.size + QUIET_ZONE * 2;

  return (
    <div className="flex flex-col items-start gap-4 sm:flex-row sm:items-center">
      <div className="shrink-0 rounded-lg border border-[#d9e3d8] bg-white p-3">
        <svg
          viewBox={`${-QUIET_ZONE} ${-QUIET_ZONE} ${size} ${size}`}
          width={168}
          height={168}
          role="img"
          aria-label="QR code for this account's authenticator app. Scan it with your authenticator."
          shapeRendering="crispEdges"
          className="block h-auto w-[168px] max-w-full"
        >
          <rect x={-QUIET_ZONE} y={-QUIET_ZONE} width={size} height={size} fill="#ffffff" />
          <path d={encoded.path} fill="#003b28" />
        </svg>
      </div>

      <div className="min-w-0">
        <p className="flex items-center gap-1.5 text-xs font-extrabold text-star-900">
          <QrIcon size={14} aria-hidden="true" />
          Scan with your authenticator app
        </p>
        <ol className="mt-2 list-decimal space-y-1 pl-4 text-[11px] leading-4 text-star-muted">
          <li>Open your authenticator app and choose “Add account”.</li>
          <li>Scan the code shown here.</li>
          <li>Enter the six-digit code the app produces to finish setting up.</li>
        </ol>

        <button
          type="button"
          className="mt-3 text-[11px] font-bold text-star-700 underline underline-offset-2 hover:text-star-900"
          onClick={() => setShowSecret((v) => !v)}
          aria-expanded={showSecret}
        >
          {showSecret ? "Hide the setup key" : "Can't scan? Show the setup key"}
        </button>

        {showSecret && manual && (
          <div className="mt-2">
            <SecretBlock secret={manual.secret} issuer={issuer ?? manual.issuer ?? "Starfetch"} account={accountLabel ?? manual.account ?? ""} />
          </div>
        )}
      </div>
    </div>
  );

  function SecretBlock({ secret, issuer, account }: { secret: string; issuer: string; account: string }) {
    return (
      <div className="rounded-lg border border-star-200 bg-[#f6f9f4] p-3">
        <dl className="grid gap-1.5 text-[11px]">
          <div className="flex gap-2">
            <dt className="w-16 shrink-0 text-star-muted">Account</dt>
            <dd className="break-all font-bold text-star-900">{account || "—"}</dd>
          </div>
          <div className="flex gap-2">
            <dt className="w-16 shrink-0 text-star-muted">Issuer</dt>
            <dd className="font-bold text-star-900">{issuer}</dd>
          </div>
          <div className="flex gap-2">
            <dt className="w-16 shrink-0 text-star-muted">Key</dt>
            <dd className="break-all font-mono font-bold tracking-[0.08em] text-star-900">{secret}</dd>
          </div>
          <div className="flex gap-2">
            <dt className="w-16 shrink-0 text-star-muted">Type</dt>
            <dd className="text-star-900">Time-based, 6 digits, 30 seconds, SHA-1</dd>
          </div>
        </dl>
        <button
          type="button"
          className={`${secondary} mt-2 min-h-8 px-3 py-1.5 text-[11px]`}
          onClick={() => {
            // Clipboard only, never storage. The key is a secret and must not be
            // written anywhere on the device that outlives the tab.
            void navigator.clipboard?.writeText(secret).then(() => {
              setCopied(true);
              window.setTimeout(() => setCopied(false), 2000);
            });
          }}
        >
          {copied ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
          {copied ? "Copied" : "Copy key"}
        </button>
        <p className="mt-2 text-[10px] leading-4 text-star-muted">
          This key is the second factor for your account. Never send it to anyone, including Starfetch staff.
        </p>
      </div>
    );
  }
}

/**
 * The one-time recovery-code display.
 *
 * Shown once, immediately after enrolment confirmation, and never again — the
 * backend stores only hashes. `onAcknowledge` is required before the flow can
 * continue, so a staff member cannot skip past the only chance to save them.
 */
export function AdminRecoveryCodesOnce({
  codes,
  onAcknowledge,
  continueLabel,
}: {
  codes: string[];
  onAcknowledge: () => void;
  continueLabel: string;
}) {
  const [saved, setSaved] = useState(false);
  const [copied, setCopied] = useState(false);

  return (
    <div className="space-y-3">
      <div className="rounded-lg border border-amber-200 bg-amber-50 p-3">
        <p className="text-xs font-extrabold text-amber-900">Save these recovery codes now</p>
        <p className="mt-1 text-[11px] leading-4 text-amber-800">
          These codes are shown once. Store them somewhere offline and safe. Each code works a single time, and
          using one restricts your account until a Super Admin reviews it.
        </p>
      </div>

      <ul className="grid grid-cols-1 gap-1.5 rounded-lg border border-[#d9e3d8] bg-[#f6f9f4] p-3 font-mono text-xs sm:grid-cols-2">
        {codes.map((code) => (
          <li key={code} className="select-all rounded bg-white px-2 py-1.5 font-bold tracking-[0.12em] text-star-900">
            {code}
          </li>
        ))}
      </ul>

      <div className="flex flex-wrap gap-2">
        <button
          type="button"
          className={`${secondary} min-h-9`}
          onClick={() => {
            void navigator.clipboard?.writeText(codes.join("\n")).then(() => {
              setCopied(true);
              window.setTimeout(() => setCopied(false), 2000);
            });
          }}
        >
          {copied ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
          {copied ? "Copied" : "Copy all codes"}
        </button>
        <button type="button" className={`${secondary} min-h-9`} onClick={() => window.print()}>
          Print
        </button>
      </div>

      <label className="flex items-start gap-2 text-[11px] leading-4 text-star-900">
        <input
          type="checkbox"
          checked={saved}
          onChange={(event) => setSaved(event.target.checked)}
          className="mt-0.5 h-4 w-4 rounded border-[#d9e3d8]"
        />
        <span>I have saved these recovery codes somewhere safe. I understand they will not be shown again.</span>
      </label>

      <button type="button" disabled={!saved} className={button} onClick={onAcknowledge}>
        {continueLabel}
      </button>
    </div>
  );
}
