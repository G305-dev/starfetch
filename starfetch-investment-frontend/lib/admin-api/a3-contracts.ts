/**
 * A3 RESPONSE CONTRACTS — typed from the CONTROLLER AND SERVICE, not from memory.
 *
 * Every field below was read off `investor-accounts.service.ts`'s return values
 * and cross-checked against `ADMIN_A3_INVESTOR_ACCOUNTS_OPENAPI.yaml`. Where the
 * two disagree, the disagreement is recorded in `docs/admin/A3_CONTRACT_DELTA.md`
 * and the SERVICE's shape wins, because the service is what the network actually
 * carries.
 *
 * THE THREE THINGS THIS FILE EXISTS TO GET RIGHT
 * ----------------------------------------------
 *  1. **Money is a string of integer minor units.** `holdingsValueMinor`,
 *     `valueMinor`, `amountMinor`, `holdingsValueMinorSum` and
 *     `transactionsAmountMinorSum` are ALL `string` in the service
 *     (`str()` / `.toString()` on a BigInt or Decimal). They are typed as
 *     `string` here and are never `Number()`ed anywhere in the UI; `money()` from
 *     `contracts.ts` is the only formatter. A `number` type here would silently
 *     invite a float into a kobo amount.
 *  2. **Nullable means nullable.** `accountId`, `accountReference`,
 *     `lastTransactionAt`, `deactivation`, `current`, `portfolio`, `displayName`
 *     and the owner's `userId`/`jointAccountId`/`corporateAccountId` are `null` on
 *     the wire and typed `| null` here. `undefined` would let a missing value
 *     render as `NaN` or `undefined` instead of the honest "Not available".
 *  3. **Blockers are strings.** `blockers` is typed `unknown[]` at the boundary and
 *     narrowed by `normalizeBlockers()` in `a3-enums.ts`, because a type that said
 *     `{code,message}[]` would be a lie about 1.0.0-a3 and would make the
 *     normaliser unreachable.
 */

// ---------------------------------------------------------------------------
// Envelope
// ---------------------------------------------------------------------------

/** The paged-list envelope A3 uses, BEFORE the adapter maps it to `PageMeta`. */
export type A3Page<T> = {
  items: T[];
  page: number;
  pageSize: number;
  total: number;
};

/** The standard success envelope. `meta.requestId` is present on relayed responses. */
export type A3Envelope<T> = { data: T; meta?: { requestId?: string } };

// ---------------------------------------------------------------------------
// availableActions and step-up bindings
// ---------------------------------------------------------------------------

export type ActionState = "AVAILABLE" | "DENIED" | "BLOCKED" | "PENDING_APPROVAL" | "UNAVAILABLE";

/**
 * One `availableActions.<KEY>` entry, exactly as the service builds it:
 * `{ requiredPermission, checkerPermission, state, approvalRequestId?, blockers }`.
 *
 * `approvalRequestId` is present only for `PENDING_APPROVAL`. `blockers` is
 * `unknown[]` on purpose — see `normalizeBlockers`.
 */
export type AvailableAction = {
  state: ActionState;
  requiredPermission?: string;
  checkerPermission?: string;
  approvalRequestId?: string;
  blockers?: unknown[];
  [k: string]: unknown;
};

export type AvailableActions = Partial<Record<string, AvailableAction>>;

/**
 * A step-up binding. The four fields `POST governance/step-up` expects, supplied by
 * the BACKEND so the UI never assembles an operation name, target or version itself.
 */
export type StepUpBinding = {
  operation: string;
  /**
   * Narrowed to the registry union. It was `string`, which is how an unmatched
   * value reached `startStepUp` unchallenged; the union plus
   * `verifyA3BindingMatchesContract` make a wrong target a compile error or a
   * refused dialog rather than a failed request.
   */
  targetType: GovernanceTargetType;
  targetId: string;
  targetVersion: number;
};

export type StepUpMap = Partial<Record<string, StepUpBinding>>;

import type { GovernanceTargetType } from "./step-up-registry";

// ---------------------------------------------------------------------------
// Investors
// ---------------------------------------------------------------------------

/**
 * One row of `GET investors`.
 *
 * `accountStatus` carries the five stored statuses PLUS `NO_ACCOUNT` and
 * `QUARANTINED`, which the service derives. `accountType` carries `UNCLASSIFIED`
 * for an investor who has not chosen one. Both are plain strings here because the
 * backend may add a value this build does not know, and the UI must render it as
 * text rather than throw it away.
 */
export type InvestorRow = {
  investorId: string;
  accountId: string | null;
  accountReference: string | null;
  displayName: string;
  emailMasked: string;
  accountType: string;
  accountStatus: string;
  kycStatus: string;
  /** A COUNT of joint memberships, not a status. */
  jointMemberships: number;
  deactivated: boolean;
  createdAt: string;
  updatedAt: string;
};

/** One account belonging to an investor, with HOW they belong to it. */
export type InvestorAccountRef = {
  accountId: string;
  accountReference: string;
  accountType: string;
  status: string;
  /** `OWNER` | `JOINT_MEMBER` | `CORPORATE_INITIATOR` — from `facts.accounts[].relationship`. */
  relationship: string;
};

export type InvestorDeactivation = {
  deactivatedAt: string;
  reasonCode: string;
  approvalRequestId: string | null;
  /** How many sessions the approval revoked. Not a boolean. */
  sessionsRevoked: number;
};

export type InvestorPortfolioRef = {
  portfolioId: string;
  linkedAccountId: string | null;
  holdingsCount: number;
  transactionsCount: number;
};

/**
 * `GET investors/{id}` — the row plus the detail-only blocks.
 *
 * `version` and `etag` are the investor's If-Match source: 0 while active, 1 once
 * deactivated. `etag` is already quoted by the service (`"0"`) and is forwarded
 * VERBATIM.
 */
export type InvestorDetail = InvestorRow & {
  version: number;
  etag: string;
  emailVerified: boolean;
  accounts: InvestorAccountRef[];
  jointAccountIds: string[];
  corporateAccountIds: string[];
  deactivation: InvestorDeactivation | null;
  portfolio: InvestorPortfolioRef | null;
  quarantine: QuarantineRecord[];
  availableActions: { DEACTIVATE?: AvailableAction } & AvailableActions;
  stepUp: { DEACTIVATE?: StepUpBinding } & StepUpMap;
};

// ---------------------------------------------------------------------------
// Accounts
// ---------------------------------------------------------------------------

export type AccountOwner = {
  kind: string;
  userId: string | null;
  jointAccountId: string | null;
  corporateAccountId: string | null;
  /** `ownerIsValid()`: whether the owner still resolves to a real owner record. */
  valid: boolean;
};

export type JointMember = {
  investorId: string;
  kycStatus: string;
  deactivated: boolean;
};

/** The masked bank summary on the account detail. NEVER a full number. */
/**
 * `AccountDetail.bankDetails` — the CURRENT bank record, summarised.
 *
 * TWO FIELDS DECIDE WHAT MAY BE SHOWN, and neither existed in the type before Round 4:
 *
 *   `redacted` — TRUE when the viewer lacks `bank-details.read`. The backend then sends
 *       `bankName: null` and `accountNumberMasked: null`. So "the permission hid this" and
 *       "there is no bank name" arrive looking identical unless the flag is read, and a
 *       page that ignored it would tell a reviewer the investor has no bank details when
 *       in fact they are simply not permitted to see them. Both fields are nullable for
 *       exactly this reason, and the UI must NEVER infer a value for them.
 *
 *   `matchesSource` — whether this record still matches the CURRENT approved source
 *       revision. FALSE means a later revision exists: the record cannot be VERIFIED and
 *       cannot back an activation. That is a completely different operator problem from
 *       "pending verification", and it must be stated rather than left to the verify
 *       capability to imply.
 */
export type AccountBankSummary = {
  bankDetailsId: string;
  status: string;
  /** NULL when `redacted` — the viewer may not read bank details. */
  bankName: string | null;
  /** NULL when `redacted`; otherwise always `******1234`-shaped. */
  accountNumberMasked: string | null;
  /** TRUE when the backend withheld bankName/accountNumberMasked from this viewer. */
  redacted?: boolean;
  /** FALSE when a later source revision exists — cannot be verified or back activation. */
  matchesSource?: boolean;
  verifiedAt: string | null;
};

export type AccountLifecycle = {
  kycClearedAt: string | null;
  activatedAt: string | null;
  activationApprovalId: string | null;
  suspendedAt: string | null;
  suspensionApprovalId: string | null;
  closedAt: string | null;
  closureApprovalId: string | null;
  lastChangeApprovalId: string | null;
};

export type PendingRequest = {
  approvalRequestId: string;
  action: string;
  createdAt: string;
};

/**
 * `GET accounts/{id}`.
 *
 * `displayName` falls back to the owner's label server-side and
 * `customDisplayName` is the stored value (often null) — the two are separate on
 * purpose so the UI can tell "named" from "derived".
 */
export type AccountDetail = {
  accountId: string;
  accountReference: string;
  accountType: string;
  displayName: string;
  customDisplayName: string | null;
  status: string;
  currency: string;
  version: number;
  etag: string;
  origin: string;
  owner: AccountOwner;
  kycStatus: string;
  jointMembers: JointMember[];
  deactivatedOwnerIds: string[];
  quarantined: boolean;
  bankDetails: AccountBankSummary | null;
  portfolio: { portfolioId: string; holdingsCount: number } | null;
  lifecycle: AccountLifecycle;
  createdAt: string;
  updatedAt: string;
  availableActions: {
    ACTIVATE?: AvailableAction;
    UPDATE?: AvailableAction;
    SUSPEND?: AvailableAction;
    CLOSE?: AvailableAction;
    BANK_DETAILS_CHANGE?: AvailableAction;
  } & AvailableActions;
  stepUp: StepUpMap;
  pendingRequests: PendingRequest[];
};

// ---------------------------------------------------------------------------
// Bank details
// ---------------------------------------------------------------------------

export type BankVerification = {
  decision: string;
  decidedAt: string;
  verifiedByStaffId: string | null;
  method: string | null;
  reference: string | null;
  note: string | null;
};

/**
 * One bank record's verification capability.
 *
 * The step-up here is the BANK RECORD's own binding, not the account's — the
 * contract is explicit that bank verification uses `record.verify.stepUp`.
 *
 * `allowedDecisions` (new in 1.1.0-a3c) is the ONLY authority on which decisions the
 * operator may take, and it is deliberately not derivable from `state`:
 *
 *   state BLOCKED + allowedDecisions ["REJECTED"]
 *       The classic stale case — the investor's bank source moved after this record
 *       was created (`BANK_SOURCE_CHANGED`). We must NOT verify details that no
 *       longer match their source, but rejecting them is exactly the right action,
 *       because the record can never become verifiable. Round 2 disabled the whole
 *       control here, which stranded the record forever.
 *
 *       BLOCKED therefore does NOT mean "nothing is possible". Reading it that way
 *       was the single most consequential modelling error in Round 2.
 *
 *   state DENIED / UNAVAILABLE, or allowedDecisions empty / absent
 *       Nothing is possible. Render the control disabled with the reason.
 *
 * The default when the field is missing is "nothing allowed" — an older backend that
 * does not send it must not silently grant a verification nobody authorised.
 */
export type BankVerifyCapability = {
  state: ActionState;
  /**
   * Every decision the backend will accept right now. Absent means NONE.
   * A decision not in this list is refused locally before any request is sent.
   */
  allowedDecisions?: Array<"VERIFIED" | "REJECTED">;
  blockers?: unknown[];
  requiredPermission?: string;
  stepUp?: StepUpBinding;
};

export type BankRecord = {
  bankDetailsId: string;
  status: string;
  bankName: string;
  /** Always `******1234`-shaped. The backend stores only the last four digits. */
  accountNumberMasked: string;
  source: string;
  sourceVersion: number | null;
  /**
   * Whether this record still matches the CURRENT approved source revision.
   *
   * FALSE means a later revision of the investor's own bank details exists. The record is
   * frozen at the values it was adopted from, so it is not WRONG — it is out of date, and
   * the contract says it cannot be VERIFIED and cannot back an activation. Rendering it
   * as an ordinary pending record would invite a verifier to approve details the investor
   * has already replaced.
   */
  matchesSource?: boolean;
  version: number;
  etag: string;
  changeApprovalRequestId: string | null;
  verification: BankVerification | null;
  supersededAt: string | null;
  createdAt: string;
  verify: BankVerifyCapability;
};

/**
 * The investor's own source, as read by the bank-source port.
 *
 * FIVE states as of 1.1.0-a3c (it was three). Each maps to a DIFFERENT operator
 * message and a different backend blocker, and collapsing any two of them tells the
 * staff member the wrong thing about who has to act next:
 *
 *   OK            a snapshot exists; `matchesCurrent` says whether adopting it
 *                 would be refused as BANK_DETAILS_UNCHANGED
 *   MISSING       the investor has no source at all      → BANK_DETAILS_MISSING
 *   INCOMPLETE    the investor has started but not finished → BANK_SOURCE_INCOMPLETE
 *                 (the INVESTOR must act)
 *   NOT_APPROVED  the source is complete but its KYC / corporate application is
 *                 not approved                            → BANK_SOURCE_NOT_APPROVED
 *                 (an APPROVER must act — a different queue entirely)
 *   UNAVAILABLE   it cannot be read right now; for a joint account the reason is
 *                 JOINT_BANK_SOURCE_NOT_SUPPORTED (K-2)  → BANK_SOURCE_UNAVAILABLE
 *                 or JOINT_BANK_SOURCE_NOT_SUPPORTED
 *
 * `sourceVersion` became an INTEGER in 1.1.0-a3c (it was `string | null`), and
 * `matchesSource` on a record is separate from `matchesCurrent` on the source.
 */
export type BankSource =
  | {
      state: "OK";
      source: "INDIVIDUAL_KYC" | "CORPORATE_PROFILE";
      sourceVersion: number;
      bankName: string;
      accountNumberMasked: string;
      matchesCurrent: boolean;
    }
  | { state: "MISSING" }
  | { state: "INCOMPLETE" }
  | { state: "NOT_APPROVED" }
  | { state: "UNAVAILABLE"; reason?: string };

/** `GET accounts/{id}/bank-details`. `current` is null when no record is current. */
export type BankDetailsResponse = {
  accountId: string;
  accountReference: string;
  accountVersion: number;
  current: BankRecord | null;
  /** Up to 50, newest first — the service's own cap. */
  history: BankRecord[];
  source: BankSource;
  availableActions: { BANK_DETAILS_CHANGE?: AvailableAction } & AvailableActions;
  stepUp: { BANK_DETAILS_CHANGE?: StepUpBinding } & StepUpMap;
};

/** The view returned by the ONE direct action (`200`), and by an idempotent replay. */
export type BankVerificationResult = {
  bankDetailsId: string;
  accountId: string;
  status: string;
  bankName: string;
  accountNumberMasked: string;
  version: number;
  etag: string;
  verification: BankVerification | null;
  idempotentReplay?: boolean;
};

// ---------------------------------------------------------------------------
// Account quarantine
// ---------------------------------------------------------------------------

export type QuarantineSubject = {
  portfolioId: string | null;
  investorId: string | null;
  jointAccountId: string | null;
  corporateAccountId: string | null;
};

/**
 * One quarantine record.
 *
 * The financial totals are FROZEN AT BACKFILL TIME and are labelled as such in the
 * UI: they describe what the backfill found, not what the record holds now.
 * `holdingsValueMinorSum` and `transactionsAmountMinorSum` are minor-unit strings.
 */
export type QuarantineRecord = {
  quarantineId: string;
  subjectKind: string;
  subject: QuarantineSubject;
  reasonCode: string;
  details: unknown;
  holdingsCount: number;
  /**
   * IN `totalsCurrency`. When `totalsCurrency` is `MIXED` or `NONE` this is `"0"`
   * and the real figures are in `totalsByCurrency` — printing the zero would tell a
   * reviewer a frozen finding is empty when it is not.
   */
  holdingsValueMinorSum: string;
  transactionsCount: number;
  /** IN `totalsCurrency`; same MIXED/NONE caveat as above. */
  transactionsAmountMinorSum: string;
  /**
   * The currency of the two sums: an ISO code, `MIXED` (holdings in several
   * currencies, which are NEVER added across each other) or `NONE` (no amounts).
   * Frozen at detection, so it reflects the finding, not the portfolio today.
   */
  totalsCurrency: string;
  /** Per-currency frozen totals, keyed by ISO code. `{}` when `totalsCurrency` is NONE. */
  totalsByCurrency?: Record<
    string,
    {
      holdingsCount: number;
      transactionsCount: number;
      holdingsValueMinorSum: string;
      transactionsAmountMinorSum: string;
    }
  >;
  backfillRunId: string | null;
  status: string;
  /**
   * The RECORDED OUTCOME of a resolved finding: `LINKED_EXISTING`,
   * `CREATED_ACCOUNT` or `NO_ACCOUNT`, and null while OPEN.
   *
   * These are NOT the request-body values. A maker requests
   * `LINK_EXISTING_ACCOUNT` / `CREATE_ACCOUNT` / `NO_ACCOUNT`; the backend records
   * the OUTCOME using a different vocabulary because what happened may differ from
   * what was asked (a link can discover the account already existed). Rendering the
   * request value where the outcome belongs would report an intention as a fact.
   */
  resolution: string | null;
  resolvedAccountId: string | null;
  resolutionApprovalRequestId: string | null;
  /** The OPEN RESOLVE request for this finding, if any. Distinct from the above. */
  pendingApprovalRequestId?: string | null;
  resolvedAt: string | null;
  version: number;
  etag: string;
  createdAt: string;
  stepUp: { RESOLVE?: StepUpBinding } & StepUpMap;
  /** 1.1.0-a3c exposes RESOLVE here, which is what gates the action — not `status`. */
  availableActions?: { RESOLVE?: AvailableAction } & AvailableActions;
};

// ---------------------------------------------------------------------------
// Portfolios
// ---------------------------------------------------------------------------

export type PortfolioOwner = {
  investorId: string | null;
  jointAccountId: string | null;
};

/**
 * One portfolio, from `portfolioItem()`.
 *
 * `holdingsValueMinor` is the NGN sum only. `holdingsCurrencies` lists every
 * currency present, so a portfolio holding USD says so and the UI can disclose that
 * the NGN figure excludes it. `currency` is the literal `NGN` and `valuationStatus`
 * is the literal `BOOK_VALUE_AS_RECORDED`.
 */
export type PortfolioItem = {
  portfolioId: string;
  accountId: string | null;
  accountReference: string | null;
  accountStatus: string | null;
  accountType: string;
  owner: PortfolioOwner;
  linked: boolean;
  quarantined: boolean;
  holdingsCount: number;
  /**
   * The NGN subtotal ONLY. This is not the portfolio's total value, and presenting
   * it as one misstates a multi-currency portfolio — hence `multiCurrency`.
   */
  holdingsValueMinor: string;
  /** One entry per currency held, sorted by currency. Never summed across currencies. */
  holdingsValueByCurrency?: Array<{ currency: string; holdingsCount: number; valueMinor: string }>;
  /**
   * More than one currency is held. When true the UI must show the per-currency
   * breakdown and label `holdingsValueMinor` as NGN only — adding NGN to USD would
   * produce a meaningless figure that looks authoritative.
   */
  multiCurrency?: boolean;
  holdingsCurrencies: string[];
  /** The literal `NGN`: the currency OF `holdingsValueMinor`. */
  currency: string;
  transactionsCount: number;
  lastTransactionAt: string | null;
  valuationStatus: string;
  createdAt: string;
  updatedAt: string;
};

export type Holding = {
  holdingId: string;
  instrumentLabel: string;
  /** A DECIMAL string or null — not a minor-unit integer. Typed as a string only. */
  quantity: string | null;
  valueMinor: string;
  currency: string;
  asOf: string;
};

export type PortfolioTransaction = {
  transactionId: string;
  type: string;
  status: string;
  amountMinor: string;
  currency: string;
  description: string | null;
  occurredAt: string;
};

/**
 * `GET portfolios/{id}`.
 *
 * `readOnly` is the literal `true` — there is no edit control anywhere in the
 * Portfolios section, and the type says so rather than relying on the UI to
 * remember. `holdings` is capped at 200 by the backend (K-6) and the cap is
 * displayed; `transactions` is independently paged.
 */
export type PortfolioDetail = PortfolioItem & {
  readOnly: true;
  holdings: Holding[];
  transactions: A3Page<PortfolioTransaction>;
  quarantine: QuarantineRecord[];
};

/** The backend's holdings cap. Displayed, never implied. */
export const A3_HOLDINGS_CAP = 200;

/** The backend's bank-history cap on the bank-details response. */
export const A3_BANK_HISTORY_CAP = 50;

/** The backend's policy numbers, for the UI's own pre-validation. */
export const A3_POLICY = {
  pageSizeDefault: 25,
  pageSizeMax: 100,
  searchMin: 2,
  searchMax: 80,
  noteMax: 500,
  reasonMin: 8,
  reasonMax: 2000,
  displayNameMin: 2,
  displayNameMax: 120,
  referenceMin: 3,
  referenceMax: 120,
} as const;
