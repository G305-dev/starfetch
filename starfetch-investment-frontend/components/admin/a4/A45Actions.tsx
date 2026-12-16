"use client";
import { useEffect, useState, useRef, type FormEvent } from "react";
import { useSearchParams } from "next/navigation";
import { input, button, secondary, card } from "@/components/admin/live/UI";
import { useViewerActor, useViewerPermissions } from "@/components/admin/live/ViewerPermissions";
import { A3StepUpDialog } from "@/components/admin/a3/A3StepUpDialog";
import { useA45List, useA45Mutation, useA45Resource } from "./useA45";
import { BlockerList45, IndependenceNotice } from "./A45UI";
import { A45_PATH, serializeA45Body } from "@/lib/admin-api/a45-client";
import { A45_UUID, getA45Operation } from "@/lib/admin-api/operations-a45";
import {
  type A45Resource,
  type ProductDetail,
  type Product,
  type AdjustmentScope,
  type ReconciliationDetail,
  actionBlockers,
} from "@/lib/admin-api/a45-contracts";
import { isA45StepUpAction, A45_STEP_UP_OPERATIONS } from "@/lib/admin-api/step-up-registry";
import { validateA45Body, MAX_A45_BODY_BYTES } from "@/lib/admin-api/a45-body";
import { formatMinor, parseAmountInput } from "@/lib/admin-api/a45-money";
import {
  type Scope,
  type CreateAction,
  creation,
  authorized,
  authorizedProductDraftEdit040,
  labels,
  proposalUI,
} from "@/lib/admin-api/a45-policy";
import { validateCapabilities } from "@/lib/admin-api/a2-validate";
import { directDecisionData040, type DirectAction040 } from "@/lib/admin-api/a45-capabilities-040";
import { pendingDraft45, type Write45 } from "@/lib/admin-api/a45-intent";
import { sha256Hex } from "@/lib/admin-api/a2-client";
import { SOLUTION_LABELS } from "@/lib/admin-api/a45-enums";
import type { InvestorRow } from "@/lib/admin-api/a3-contracts";

const CAPABILITIES = "/governance/capabilities",
  INVESTORS = "/investors";
export function useProposalScope(enabled = true) {
  const read = useA45Resource<Scope>(enabled ? CAPABILITIES : null);
  const parsed = validateCapabilities(read.value);
  return { scope: parsed.ok ? (parsed.value as Scope) : undefined, refresh: read.retry };
}
export function useRecordId(key = "record") {
  const raw = useSearchParams()?.get(key);
  return raw && A45_UUID.test(raw) ? raw : null;
}
type Detail = A45Resource & {
  status: string;
  currency?: string;
  accountId?: string;
  productId?: string;
  investmentId?: string | null;
  amountMinor?: string;
  payableMinor?: string | null;
  requestedAmountMinor?: string | null;
  fundingTransactionId?: string | null;
};
type Props = {
  ready?: boolean;
  record?: Detail;
  adjustment?: AdjustmentScope;
  id?: string;
  operation?: string;
  create?: CreateAction;
  onChanged: () => void;
};
const specific: Record<string, string> = {
  productChangeRequest: "product",
  investmentChangeRequest: "investment",
  maturityChangeRequest: "investment_maturity",
  transactionChangeRequest: "financial_transaction",
  financeReconciliationChangeRequest: "reconciliation_item",
};
export function A45Actions(props: Props) {
  const actor = useViewerActor();
  return <ActionForm key={actor} {...props} />;
}

function ActionForm({ record, adjustment, id, operation, create, onChanged, ready = true }: Props) {
  const actor = useViewerActor(),
    permissions = useViewerPermissions();
  const { scope, refresh } = useProposalScope(ready);
  const [selected, setSelected] = useState("");
  const [notice, setNotice] = useState("");
  const [review, setReview] = useState<Write45 | null>(null);
  const [challenge, setChallenge] = useState(false);
  const previous = useRef<HTMLButtonElement | null>(null);
  const mutation = useA45Mutation();
  const uncertain = mutation.phase === "uncertain",
    busy = mutation.phase === "submitting",
    done = ["filed", "applied"].includes(mutation.phase);
  const [priorDraft, setPriorDraft] = useState(false);
  useEffect(() => {
    if (create !== "TRANSACTION_PREPARE" || !ready || !proposalUI() || !actor || busy) return;
    let active = true;
    // Only an opaque marker is read. This check cannot send or reconstruct a draft.
    Promise.resolve()
      .then(() => pendingDraft45(actor, window.sessionStorage))
      .then((pending) => {
        if (active) setPriorDraft(pending);
      })
      .catch(() => {
        if (active) setPriorDraft(false);
      });
    return () => {
      active = false;
    };
  }, [actor, create, ready, busy]);
  const entries = record?.availableActions;
  const actions: string[] = create ? [create] : Object.keys(entries ?? {});
  const policy = (key: string) => {
    const addition = Object.hasOwn(creation, key) ? creation[key as CreateAction] : null;
    const code = addition ? addition[0] : operation;
    const subject = record ?? adjustment;
    const targetId = id ?? adjustment?.currency ?? "";
    const version = subject?.version ?? 0;
    const act = (subject as A45Resource|undefined ?? scope)?.availableActions?.[key];
    const binding = (subject as A45Resource|undefined ?? scope)?.stepUp?.[key];
    const directKeys: Record<string, DirectAction040> = {
      PRODUCT_CREATE: "PRODUCT_DRAFT_CREATE", INVESTMENT_PREPARE: "INVESTMENT_PREPARE",
      TRANSACTION_PREPARE: "TRANSACTION_PREPARE", FINANCE_STATEMENT_IMPORT: "STATEMENT_IMPORT",
    };
    const direct = Object.hasOwn(directKeys, key) ? directDecisionData040(scope, actor, directKeys[key]) : null;
    const existingAllowed =
      ready &&
      !!code &&
      proposalUI() &&
      !!act?.requiredPermission &&
      permissions.includes(act.requiredPermission) &&
      (create
        ? key === create
        : key === "EDIT_DRAFT"
          ? operation === "productChangeRequest" && record?.status === "DRAFT"
          : !addition &&
            isA45StepUpAction(key) &&
            A45_STEP_UP_OPERATIONS[key].targetType === specific[code]) &&
      (key === "EDIT_DRAFT" ? authorizedProductDraftEdit040(scope, actor, permissions, record, targetId, version) : authorized(key, scope, actor, subject, targetId, version)) &&
      (!record?.currency || record.currency === "NGN") &&
      (key !== "RECONCILIATION_MATCH" || safeCandidate(record as ReconciliationDetail));
    const allowed = direct ? ready && !!code && proposalUI() && key === create && direct.allowed && permissions.includes(direct.requiredPermission) : existingAllowed;
    return { code, targetId, version, act, binding, allowed, direct };
  };
  const { code, targetId, version, binding, allowed, act } = policy(selected);
  function close() {
    setSelected("");
    setReview(null);
    setChallenge(false);
    setNotice("");
    requestAnimationFrame(() => previous.current?.focus());
  }
  function start(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!allowed || !code || busy || review) return;
    try {
      const payload = fields(selected, new FormData(e.currentTarget), record);
      const bodyText = serializeA45Body(code, payload);
      const verdict = validateA45Body(code, JSON.parse(bodyText));
      if (!verdict.ok) throw new Error(verdict.problem);
      if (new TextEncoder().encode(bodyText).length > MAX_A45_BODY_BYTES)
        throw new Error("The request is too large.");
      const op = getA45Operation(code);
      const path = A45_PATH(code, op.params.length ? { [op.params[0]]: targetId } : {});
      setNotice("");
      setReview(
        Object.freeze({
          actor,
          operation: code,
          path,
          targetId,
          version,
          bodyText,
          ifMatch: record?.etag ?? adjustment?.etag ?? null,
        }),
      );
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Review the form.");
    }
  }
  async function confirm(token = "", digest = "") {
    if (
      !review ||
      !allowed ||
      review.actor !== actor ||
      review.operation !== code ||
      review.targetId !== targetId ||
      review.version !== version ||
      busy ||
      done
    )
      return;
    if (
      isA45StepUpAction(selected) &&
      (!token || !challenge || (await sha256Hex(review.bodyText)) !== digest)
    ) {
      setNotice("The request changed. Reload the record.");
      return;
    }
    setChallenge(false);
    await mutation.submit(review, token, uncertain);
  }
  const reload = () => {
    if (busy || uncertain) return;
    mutation.reset();
    close();
    refresh();
    onChanged();
  };
  const locked = busy || uncertain || mutation.phase === "stale" || done;
  // Keep the frozen request and guard mounted during loading and error states.
  // Never expose the form against a stale list or stale capability response.
  if (!ready) return null;
  if (!actions.length) return <p className="text-sm text-star-muted">No available actions.</p>;
  return (
    <div className={create ? card : "space-y-3 border-t border-star-200 pt-4"}>
      {priorDraft && !busy && !uncertain && !done && (
        <p role="alert" className="mb-3 text-sm">
          A previous draft may have been saved. Check the transaction list first. To recover the original
          request, re-enter its exact details and review them before choosing Retry identical request.
        </p>
      )}
      <div className="flex flex-wrap gap-3">
        {actions.map((key) => {
          const p = policy(key);
          return (
            <div className="space-y-1 text-xs" key={key}>
              <button
                type="button"
                className={secondary}
                disabled={!p.allowed || !!selected || locked}
                onClick={(e) => {
                  previous.current = e.currentTarget;
                  setSelected(key);
                  setNotice("");
                }}
              >
                {Object.hasOwn(labels, key) ? labels[key] : "Unsupported action"}
              </button>
              {!p.allowed && (
                <p>
                  {!proposalUI()
                    ? "Pending contract approval"
                    : p.direct?.state === "DENIED"
                      ? `Permission denied: ${p.direct.requiredPermission}`
                      : p.direct?.state === "UNAVAILABLE"
                        ? "Feature unavailable"
                    : p.act?.state === "PENDING_APPROVAL"
                      ? "Pending approval"
                      : p.act?.state === "DENIED"
                        ? "Permission denied"
                        : "Unavailable for this record"}
                </p>
              )}
              {p.act?.approvalRequestId && A45_UUID.test(p.act.approvalRequestId) && (
                <ApprovalLink id={p.act.approvalRequestId} />
              )}
              {p.direct && p.direct.state !== "UNKNOWN" && !p.direct.completionAvailable && <p>Completion depends on {p.direct.completionDependsOn ?? "an unavailable feature"}.</p>}
              <BlockerList45 codes={p.direct && p.direct.state !== "UNKNOWN" ? p.direct.blockers : actionBlockers(p.act)} />
            </div>
          );
        })}
      </div>
      {selected && (
        <div className="mt-3 space-y-3 text-sm">
          <h4 className="font-bold">
            {labels[selected]} {version > 0 ? " · version " + version : ""}
          </h4>
          {act?.checkerPermission && <IndependenceNotice checkerPermission={act.checkerPermission} />}
          {!allowed && <p role="alert">Availability changed. Reload the record.</p>}
          <form onSubmit={start} hidden={!!review || !allowed}>
            <fieldset disabled={!!review || locked} className="grid min-w-0 gap-3 sm:grid-cols-2">
              <Fields action={selected} record={record} />
              <div className="flex flex-wrap gap-2 sm:col-span-2">
                <button className={button} type="submit">
                  Review request
                </button>
                <button type="button" className={secondary} onClick={close}>
                  Cancel
                </button>
              </div>
            </fieldset>
          </form>
          {notice && <p role="alert">{notice}</p>}
          {mutation.recoveryNotice && <p role="alert">{mutation.recoveryNotice}</p>}
          {mutation.error && (
            <div role="alert">
              <p>{mutation.error.message}</p>
              {mutation.error.approvalRequestId && <ApprovalLink id={mutation.error.approvalRequestId}/>}
              {mutation.error.statementId && <a className="underline" href={"/admin/finance/statements?record="+mutation.error.statementId}>View imported statement</a>}
              <BlockerList45 codes={(mutation.error as { blockers?: string[] }).blockers} />
            </div>
          )}
          {mutation.phase === "stale" && (
            <p role="alert">
              Reload the record and check whether the previous change was applied before reviewing the new version.
            </p>
          )}
          {uncertain && (
            <p role="alert">
              Outcome unknown. Check the record separately. Only the identical request can be retried with its
              original key.
            </p>
          )}
          {done && (
            <p role="status">
              {mutation.phase === "filed"
                ? "Request filed for independent review."
                : selected === "FINANCE_STATEMENT_IMPORT"
                  ? "Statement imported. No posting was made."
                  : "Draft saved."}{" "}
              {mutation.approvalRequestId && <ApprovalLink id={mutation.approvalRequestId} />}
            </p>
          )}
          {review && allowed && !done && mutation.phase !== "stale" && (
            <div className="space-y-3">
              <p className="break-all">Review {targetId || "new draft"}. This action does not send money.</p>
              <dl className="space-y-1">
                {Object.entries(JSON.parse(review.bodyText)).map(([k, v]) => (
                  <div className="flex flex-wrap gap-2" key={k}>
                    <dt className="font-bold">{k}</dt>
                    <dd className="break-all">
                      {k === "lines" && Array.isArray(v)
                        ? selected === "LEDGER_ADJUSTMENT" ? JSON.stringify(v) : v.length + " statement rows"
                        : typeof v === "object"
                          ? JSON.stringify(k === "evidence" && v ? {...v as object, settlementReference:"[redacted]"} : v)
                          : String(v)}
                    </dd>
                  </div>
                ))}
              </dl>
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  className={button}
                  disabled={busy || challenge}
                  onClick={() => (isA45StepUpAction(selected) ? setChallenge(true) : void confirm())}
                >
                  {busy
                    ? "Submitting…"
                    : uncertain
                      ? "Retry identical request"
                      : isA45StepUpAction(selected)
                        ? "Verify and submit"
                        : "Confirm draft"}
                </button>
                {!locked && (
                  <button type="button" className={secondary} onClick={() => setReview(null)}>
                    Edit details
                  </button>
                )}
                {!locked && (
                  <button type="button" className={secondary} onClick={close}>
                    Cancel
                  </button>
                )}
              </div>
              {challenge && isA45StepUpAction(selected) && (
                <A3StepUpDialog
                  open
                  title={labels[selected]}
                  action={selected}
                  binding={binding}
                  selectedId={targetId}
                  selectedVersion={version}
                  bodyText={review.bodyText}
                  summary={[
                    ["Target", targetId],
                    ["Version", version],
                    ["Action", labels[selected]],
                  ]}
                  consequence="Submit the reviewed request only. No automatic payout."
                  onCancel={() => setChallenge(false)}
                  onAuthorized={(out) => void confirm(out.stepUpToken, out.payloadHash)}
                />
              )}
            </div>
          )}
          {!busy &&
            !uncertain &&
            (done || !allowed || mutation.phase === "stale" || mutation.phase === "failed") && (
              <button type="button" className={secondary} onClick={reload}>
                Reload records
              </button>
            )}
        </div>
      )}
    </div>
  );
}
function ApprovalLink({ id }: { id: string }) {
  return (
    <a className="font-bold text-star-900 underline" href={"/admin/approvals?approval=" + id}>
      View approval
    </a>
  );
}
function safeCandidate(r: ReconciliationDetail) {
  const t = r?.candidates?.[0];
  return !!(t && r.candidates.length===1 && ["UNMATCHED","CANDIDATE"].includes(r.status) && !r.mismatchReasonCode && t.transactionId===r.candidateTransactionId && t.status==="POSTED" && t.amountMinor===r.amountMinor && t.currency===r.currency);

}
function Field({
  label,
  name,
  initial = "",
  type = "text",
  optional = false,
  readOnly = false,
}: {
  label: string;
  name: string;
  initial?: string;
  type?: string;
  optional?: boolean;
  readOnly?: boolean;
}) {
  return (
    <label className="text-xs font-medium">
      {label}
      <input
        className={input}
        name={name}
        type={type}
        required={!optional}
        readOnly={readOnly}
        autoComplete="off"
        maxLength={120}
        defaultValue={initial}
      />
    </label>
  );
}
function Choices({
  name,
  label,
  choices,
  initial = "",
  onChange,
}: {
  name: string;
  label: string;
  choices: [string, string, boolean?][];
  initial?: string;
  onChange?: (value: string) => void;
}) {
  return (
    <label className="min-w-0 text-xs font-medium">
      {label}
      <select
        name={name}
        className={input}
        required
        defaultValue={initial}
        onChange={(e) => onChange?.(e.target.value)}
      >
        <option value="">Select</option>
        {choices.map(([key, title, disabled]) => (
          <option disabled={disabled} value={key} key={key}>
            {title}
          </option>
        ))}
      </select>
    </label>
  );
}
function More({
  label,
  meta,
  change,
}: {
  label: string;
  meta?: { page: number; totalPages: number };
  change: (n: number) => void;
}) {
  if (!meta || meta.totalPages <= 1) return null;
  return (
    <div className="flex flex-wrap items-center gap-1 text-xs">
      <button
        type="button"
        className={secondary}
        disabled={meta.page <= 1}
        onClick={() => change(meta.page - 1)}
      >
        Previous {label}
      </button>
      <span>
        {meta.page} / {meta.totalPages}
      </span>
      <button
        type="button"
        className={secondary}
        disabled={meta.page >= meta.totalPages}
        onClick={() => change(meta.page + 1)}
      >
        Next {label}
      </button>
    </div>
  );
}
function AccountAndProduct({ action, record }: { action: string; record?: Detail }) {
  const [productId, setProduct] = useState("");
  const investment = action === "INVESTMENT_PREPARE",
    transaction = action === "TRANSACTION_PREPARE";
  const [accountPage, setAccountPage] = useState(1),
    [productPage, setProductPage] = useState(1);
  const a3 = useA45List<InvestorRow>(investment || transaction ? INVESTORS : null, {
    page: accountPage,
    pageSize: 50,
  });
  const products = useA45List<Product>(!transaction ? A45_PATH("products") : null, {
    page: productPage,
    pageSize: 50,
    status: "PUBLISHED",
  });
  const picked = useA45Resource<ProductDetail>(productId ? A45_PATH("product", { productId }) : null);
  const t = picked.value?.terms.published;
  return (
    <>
      {(investment || transaction) && (
        <>
          <Choices
            label="A3 account"
            key={accountPage}
            name="accountId"
            choices={(a3.items ?? [])
              .filter(
                (x) => x.accountId && A45_UUID.test(x.accountId) && typeof x.accountReference === "string",
              )
              .map((x) => [
                x.accountId!,
                x.accountReference + " · " + x.accountStatus + " · KYC " + x.kycStatus,
                x.accountStatus !== "ACTIVE" ||
                  x.kycStatus !== "APPROVED" ||
                  x.deactivated !== false ||
                  !["INDIVIDUAL", "CORPORATE"].includes(x.accountType),
              ])}
          />
          <More
            label="accounts"
            meta={a3.meta}
            change={(n) => {
              setAccountPage(n);
            }}
          />
          <Field name={investment ? "requestedAmountMinor" : "amountMinor"} label="Amount (NGN)" />
          {a3.error && <p role="alert">A3 account eligibility unavailable</p>}
        </>
      )}
      {transaction ? (
        <>
          <Choices
            name="type"
            label="Instruction type"
            choices={[
              ["DEPOSIT", "Deposit"],
              ["WITHDRAWAL", "Withdrawal"],
            ]}
          />

        </>
      ) : (
        <>
          <Choices
            key={productPage}
            name="productId"
            label="Published product"
            onChange={setProduct}
            choices={(products.items ?? [])
              .filter(
                (x) =>
                  x.status === "PUBLISHED" &&
                  x.publishedTermVersionId &&
                  (!record || x.productId === record.productId),
              )
              .map((x) => [x.productId, x.name])}
          />
          <More
            label="products"
            meta={products.meta}
            change={(n) => {
              setProductPage(n);
              setProduct("");
            }}
          />
          {t &&
          t.approvedAt &&
          t.currency === "NGN" &&
          picked.value?.status === "PUBLISHED" &&
          t.productTermVersionId === picked.value?.publishedTermVersionId ? (
            <Choices
              name="productTermVersionId"
              label="Approved version"
              choices={[
                [
                  t.productTermVersionId,
                  "v" +
                    t.version +
                    " · " +
                    (t.termsReference ?? "No reference") +
                    " · minimum " +
                    formatMinor(t.minAmountMinor, t.currency),
                ],
              ]}
            />
          ) : (
            <p>Select a published product with approved NGN terms.</p>
          )}
        </>
      )}
    </>
  );
}
function Terms({ action, record }: { action: string; record?: ProductDetail }) {
  const t = (action==="EDIT_DRAFT" ? record?.terms.draft : record?.terms.latestApproved) as (NonNullable<ProductDetail["terms"]["draft"]> & {
    interestPaymentFrequency?:string;earlyRedemptionAllowed?:boolean;earlyRedemptionPenaltyBps?:number|null;
    partialRedemptionAllowed?:boolean;minRedemptionMinor?:string|null;minRemainingPrincipalMinor?:string|null;
    rolloverOptions?:string[];withholdingTaxPolicyCode?:string|null;
  })|null|undefined;
  function money(n?: string | null) {
    return n ? String(BigInt(n) / 100n) + "." + String(BigInt(n) % 100n).padStart(2, "0") : "";
  }
  return (
    <>
      {action !== "PRODUCT_TERMS_CHANGE" && <Field name="name" label="Product name" initial={record?.name} />}
      {action === "PRODUCT_CREATE" && <Choices name="solutionCode" label="Solution" choices={Object.entries(SOLUTION_LABELS)} />}
      <Field name="termsReference" label="Terms reference (optional)" optional initial={t?.termsReference ?? ""} />
      <label className="text-xs font-medium">Calculation policy
        <select className={input} name="calculationPolicyCode" defaultValue={t?.calculationPolicyCode ?? ""}>
          <option value="">Use backend default</option>
          <option value="SIMPLE_ACT365_HALFUP_V2">ACT/365 half-up — backend default, pending policy approval</option>
          <option value="SIMPLE_ACT360_HALFUP_V1">ACT/360 half-up — pending policy approval</option>
          <option value="SIMPLE_ACT366LEAP_HALFUP_V1">ACT/366 leap half-up — pending policy approval</option>
          {t?.calculationPolicyCode==="SIMPLE_ACT365_FLOOR_V1"&&<option value="SIMPLE_ACT365_FLOOR_V1" disabled>ACT/365 floor — superseded</option>}
          {proposalUI()&&<option value="SYNTHETIC_SIMPLE_ACT365_FLOOR">Synthetic test only — simple ACT/365 floor</option>}
        </select>
      </label>
      <Field name="minAmountMinor" label="Minimum (NGN)" initial={money(t?.minAmountMinor)} />
      <Field
        name="maxAmountMinor"
        label="Maximum (NGN, optional)"
        optional
        initial={money(t?.maxAmountMinor)}
      />
      <Field
        name="annualRateBps"
        label="Annual rate (basis points, optional)"
        optional
        initial={String(t?.annualRateBps ?? "")}
      />
      <Field name="tenorDays" label="Tenor (days, optional)" optional initial={String(t?.tenorDays ?? "")} />
      <fieldset>
        <legend>Eligibility</legend>
        {["INDIVIDUAL", "CORPORATE", "JOINT"].map((k) => (
          <label className="mr-3 text-xs" key={k}>
            <input
              type="checkbox"
              name="eligibility"
              value={k}
              defaultChecked={t?.eligibility.some((rule) => rule === k)}
            />{" "}
            {k.replaceAll("_", " ")}
          </label>
        ))}
      </fieldset>
      <Field name="effectiveFrom" label="Effective date (optional)" type="date" optional initial={t?.effectiveFrom ?? ""} />
      <label className="text-xs font-medium">Interest payment frequency
        <select className={input} name="interestPaymentFrequency" defaultValue={t?.interestPaymentFrequency??""}>
          <option value="" disabled={!!t?.interestPaymentFrequency}>Use backend default / not assigned</option><option value="AT_MATURITY">At maturity</option>
          {["MONTHLY","QUARTERLY"].map(v=><option key={v} value={v}>{v.replaceAll("_"," ")} — manual settlement</option>)}
          {["SEMI_ANNUAL","ANNUAL"].map(v=><option key={v} value={v} disabled>{v.replaceAll("_"," ")} — unsupported</option>)}
        </select>
      </label>
      {([ ["earlyRedemptionAllowed","Early redemption",t?.earlyRedemptionAllowed], ["partialRedemptionAllowed","Partial redemption",t?.partialRedemptionAllowed] ] as const).map(([name,label,value])=><label key={name} className="text-xs font-medium">{label}
        <select className={input} name={name} defaultValue={value===undefined?"":String(value)}><option value="" disabled={value!==undefined}>Use backend default / not assigned</option><option value="true">Allowed</option><option value="false">Not allowed</option></select>
      </label>)}
      <Field name="earlyRedemptionPenaltyBps" label="Early redemption penalty (basis points, optional)" optional initial={String(t?.earlyRedemptionPenaltyBps??"")} />
      <Field name="minRedemptionMinor" label="Minimum redemption (NGN, optional)" optional initial={money(t?.minRedemptionMinor)} />
      <Field name="minRemainingPrincipalMinor" label="Minimum remaining principal (NGN, optional)" optional initial={money(t?.minRemainingPrincipalMinor)} />
      <fieldset><legend>Supported rollover options</legend>{["PRINCIPAL_ONLY","PRINCIPAL_PLUS_NET_INTEREST","CUSTOM_PARTIAL_PRINCIPAL"].map(k=><label className="mr-3 text-xs" key={k}><input type="checkbox" name="rolloverOptions" value={k} defaultChecked={t?.rolloverOptions?.includes(k)}/> {k.replaceAll("_"," ")}</label>)}</fieldset>
      <label className="text-xs font-medium">Withholding tax policy
        <select className={input} name="withholdingTaxPolicyCode" defaultValue={t?.withholdingTaxPolicyCode??""}>
          <option value="">Use backend default / not assigned</option>
          {(proposalUI()?["WHT_10PCT_V1","SYNTHETIC_WHT_10PCT_GROSS","SYNTHETIC_WHT_10PCT_AFTER_PENALTY"]:["WHT_10PCT_V1"]).map(v=><option key={v} value={v}>{v.replaceAll("_"," ")}</option>)}
        </select>
      </label>
    </>
  );
}
function StatementFile() {
  const [lines, setLines] = useState(""),
    [message, setMessage] = useState("");
  const generation = useRef(0);
  return (
    <>
      <p className="sm:col-span-2">
        Use a redacted JSON array of up to 300 lines. The complete request must fit in 64 KiB. Use only isolated synthetic input in this review build. Never upload a real bank statement.
      </p>
      <Field name="sourceLabel" label="Redacted source label" />
      <Field name="periodFrom" label="Period start" type="date" />
      <Field name="periodTo" label="Period end" type="date" />
      <label>
        Synthetic statement lines
        <input
          className={input}
          type="file"
          accept=".json"
          required
          onChange={async (e) => {
            const seq = ++generation.current,
              file = e.currentTarget.files?.[0];
            setLines("");
            setMessage("");
            if (!file || file.size > MAX_A45_BODY_BYTES) {
              setMessage("Select a file under 64 KiB.");
              return;
            }
            try {
              const rows = JSON.parse(await file.text());
              if (seq !== generation.current) return;
              if (!Array.isArray(rows) || !rows.length || rows.length > 300) throw new Error();
              const verdict = validateA45Body("financeStatementImport", {
                sourceLabel: "Review",
                periodFrom: "0001-01-01",
                periodTo: "9999-12-31",
                currency: "NGN",
                lines: rows,
              });
              if (!verdict.ok) {
                setMessage(
                  verdict.problem.includes("Duplicate")
                    ? "Duplicate line detected."
                    : "Invalid rows. Use only the approved statement fields.",
                );
                return;
              }
              setLines(JSON.stringify(rows));
              setMessage(rows.length + " statement rows loaded.");
            } catch {
              if (seq === generation.current)
                setMessage("Invalid statement file. Check the redacted JSON rows.");
            }
          }}
        />
      </label>
      <input type="hidden" name="lines" value={lines} />
      <span role="status">{message}</span>
    </>
  );
}
const choice = (values:string[]): [string,string][] => values.map(x=>[x,x.replaceAll("_"," ")]);
function SettlementFields({record}:{record?:Detail}) {
  const [outcome,setOutcome]=useState("");
  return <>
    <Choices name="outcome" label="Verified outcome" choices={choice(["SETTLED","FAILED"])} onChange={setOutcome}/>
    {outcome==="SETTLED" && <>
      <Choices name="method" label="Manual verification method" choices={choice(["MANUAL_BANK_STATEMENT","MANUAL_BANK_CONFIRMATION","MANUAL_TRANSFER_RECEIPT"])}/>
      <Field name="settlementReference" label="Settlement reference" />
      <Field name="valueDate" label="Value date" type="date"/>
      <Field name="amountMinor" label={"Verified amount (NGN) — "+formatMinor(record?.amountMinor??null,"NGN")}/>
      <Field name="evidenceReference" label="Evidence case reference"/>
      <Field name="statementLineId" label="Statement line ID (optional)" optional/>
      <label><input type="checkbox" name="counterpartyMatchesVerifiedBankRecord" required/> Confirm counterparty matches the verified bank record</label>
    </>}
    {outcome==="FAILED" && <>
      <Choices name="failureCode" label="Failure code" choices={choice(["NOT_RECEIVED","PARTIAL_PAYMENT","EXCESS_PAYMENT","PAYMENT_RETURNED","PAYER_NOT_VERIFIED","OTHER"])}/>
      <Field name="evidenceReference" label="Evidence case reference"/>
    </>}
  </>;
}
function Fields({ action, record }: { action: string; record?: Detail }) {
  const product=record as ProductDetail|undefined;
  return <>
    {["PRODUCT_CREATE","EDIT_DRAFT","PRODUCT_TERMS_CHANGE"].includes(action) && <Terms action={action} record={product}/>}
    {["PRODUCT_APPROVE","PRODUCT_PUBLISH"].includes(action) && <Choices name="productTermVersionId" label="Term version" choices={(product?.terms.versions??[]).filter(t=>t.status===(action==="PRODUCT_APPROVE"?"DRAFT":"APPROVED")).map(t=>[t.productTermVersionId,"v"+t.version+" · "+t.status])}/>}
    {["TRANSACTION_PREPARE","INVESTMENT_PREPARE"].includes(action) && <AccountAndProduct action={action} record={record}/>}
    {action==="TRANSACTION_PREPARE" && <Field name="note" label="Note (optional)" optional/>}
    {action==="FINANCE_STATEMENT_IMPORT" && <StatementFile/>}
    {action==="LEDGER_ADJUSTMENT" && <>
      <p>NGN balanced ledger adjustment — no investor account debit or credit.</p>
      <Field name="amountMinor" label="Adjustment amount (NGN)"/>
      <Choices name="debitAccountCode" label="Debit ledger code" choices={choice(["1010","2990"])}/>
      <Choices name="creditAccountCode" label="Credit ledger code" choices={choice(["1010","2990"])}/>
      <Choices name="reasonCode" label="Reason code" choices={choice(["BANK_CHARGE","BANK_ERROR","SUSPENSE_CLEARING","OTHER"])}/>
      <Field name="evidenceReference" label="Evidence case reference"/>
    </>}
    {action==="TRANSACTION_SETTLE" && <SettlementFields record={record}/>}
    {action==="TRANSACTION_REVERSE" && <Choices name="reasonCode" label="Reversal reason" choices={choice(["SETTLEMENT_ERROR","PAYMENT_RETURNED","DUPLICATE_POSTING","OTHER"])}/>}
    {action==="INVESTMENT_FUNDING_VERIFY" && <p>Request reservation of existing posted cash. This does not book the investment.</p>}
    {action==="INVESTMENT_FUNDING_RELEASE" && <><p>Request release of the existing reservation. An independent decision is required; this posts no journal.</p><Choices name="reasonCode" label="Funding release reason" choices={choice(["PRODUCT_DEACTIVATED","ACCOUNT_NOT_TRANSACTABLE","INSTRUCTION_WITHDRAWN","BOOKING_BLOCKED","OTHER"])}/></>}
    {action==="MATURITY_SETTLEMENT" && <p>Settle the maturity to investor cash. Payout requires a separate authorised withdrawal.</p>}
    {action==="RECONCILIATION_MATCH" && <Choices name="transactionId" label="Confirm posted candidate" choices={(record as ReconciliationDetail).candidates.map(t=>[t.transactionId,t.transactionReference])}/>}
    {action==="RECONCILIATION_RESOLVE" && <Choices name="resolutionCode" label="Resolution" choices={choice(["NOT_INVESTOR_FUNDS","BANK_ERROR_REPORTED","DUPLICATE_LINE","HANDLED_BY_NEW_TRANSACTION","FUNDS_RETURNED_TO_SOURCE","OTHER"])}/>}
    {isA45StepUpAction(action) && <Field name="reason" label="Reason for review"/>}
  </>;
}
function fields(action:string,data:FormData,record:Detail|undefined) {
  const p:Record<string,unknown>={};
  for(const [key,value] of data.entries()){
    if(typeof value!=="string"||!value.trim()||(key==="eligibility"||key==="rolloverOptions"))continue;
    if(key.endsWith("Minor")){
      const converted=parseAmountInput(value);if(!converted.ok)throw new Error(converted.reason);p[key]=converted.minor;
    }else if(["tenorDays","annualRateBps","earlyRedemptionPenaltyBps"].includes(key)){
      if(!/^\d{1,6}$/.test(value))throw new Error("Use whole numbers for rate and tenor.");p[key]=Number(value);
    }else if(["earlyRedemptionAllowed","partialRedemptionAllowed"].includes(key)){
      if(value!=="true"&&value!=="false")throw new Error("Choose an available redemption policy.");p[key]=value==="true";
    }else p[key]=value.trim();
  }
  if(action==="FINANCE_STATEMENT_IMPORT"){
    if(!p.lines)throw new Error("Choose valid synthetic statement lines first.");
    return {...p,lines:JSON.parse(String(p.lines)),currency:"NGN"};
  }
  if(["PRODUCT_CREATE","EDIT_DRAFT","PRODUCT_TERMS_CHANGE"].includes(action)){
    if(action==="EDIT_DRAFT"){
      const draft=(record as ProductDetail|undefined)?.terms.draft as {interestPaymentFrequency?:string}|null|undefined;
      if(draft?.interestPaymentFrequency && draft.interestPaymentFrequency!=="AT_MATURITY")throw new Error("Unsupported existing interest frequency; draft terms cannot be replaced safely.");
    }
    const {name,solutionCode,reason,...rest}=p;
    const rolloverOptions=data.getAll("rolloverOptions");
    const nullable=["maxAmountMinor","tenorDays","annualRateBps","calculationPolicyCode","effectiveFrom","termsReference","earlyRedemptionPenaltyBps","minRedemptionMinor","minRemainingPrincipalMinor","withholdingTaxPolicyCode"];
    if(action==="EDIT_DRAFT")for(const key of nullable)if(!Object.hasOwn(rest,key))rest[key]=null;
    const terms={...rest,currency:"NGN",eligibility:data.getAll("eligibility"),...(action!=="PRODUCT_CREATE"||rolloverOptions.length?{rolloverOptions}: {})};
    return action==="PRODUCT_CREATE"?{name,solutionCode,terms}:action==="EDIT_DRAFT"?{name,terms}:{action,reason,terms};
  }
  if(action==="LEDGER_ADJUSTMENT"){
    const {amountMinor,debitAccountCode,creditAccountCode,...rest}=p;
    return {...rest,currency:"NGN",lines:[{ledgerAccountCode:debitAccountCode,direction:"DEBIT",amountMinor},{ledgerAccountCode:creditAccountCode,direction:"CREDIT",amountMinor}]};
  }
  if(action==="TRANSACTION_SETTLE"&&p.outcome==="SETTLED"){
    const {reason,outcome,...evidence}=p;
    if(evidence.amountMinor!==record?.amountMinor||record?.currency!=="NGN")throw new Error("Settlement must match the complete record.");
    return {action,reason,outcome,evidence:{...evidence,currency:"NGN",counterpartyMatchesVerifiedBankRecord:data.get("counterpartyMatchesVerifiedBankRecord")==="on"}};
  }
  if(Object.hasOwn(creation,action))return {...p,currency:"NGN"};
  return {action,...p};
}
