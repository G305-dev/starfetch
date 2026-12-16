// Isolated synthetic server and TLS proxy. No external destinations or stored login material.
const http = require("node:http"),
  https = require("node:https"),
  crypto = require("node:crypto"),
  fs = require("node:fs"),
  os = require("node:os"),
  path = require("node:path"),
  cp = require("node:child_process");
const { randomUUID: id } = crypto;
const host = "admin.a45.test",
  origin = "https://" + host + ":3543";
const api = "/api/v1/admin",
  loop = "127.0.0.1";
const at = (m = 0) => new Date(Date.now() + m * 60000).toISOString();
const hash = (text) => crypto.createHash("sha256").update(text).digest("hex");
const key = crypto.randomBytes(32);
const hmac = (text) => "v1=" + crypto.createHmac("sha256", key).update(text).digest("hex");
const people = ["Maker", "Checker"].map((displayName) => ({
  staffId: id(),
  displayName: "Synthetic " + displayName,
  session: id(),
  csrf: id(),
}));
const auth = (p) => ({ staffId: p.staffId, displayName: p.displayName, kind: "STAFF" });
const maker = people[0],
  checker = people[1];
const ok = (data, status = 200) => ({ status, payload: { data, meta: { requestId: id() } } });
const error = (status, code, blockers = []) => ({
  status,
  payload: { error: { code, context: { blockers }, message: "Request refused", requestId: id() } },
});
const pair = {
  PRODUCT_CREATE: ["products.draft"],
  PRODUCT_DRAFT_UPDATE: ["products.draft"],
  PRODUCT_APPROVE: ["products.draft", "products.approve"],
  PRODUCT_PUBLISH: ["products.publish", "products.publish"],
  PRODUCT_DEACTIVATE: ["products.publish", "products.publish"],
  PRODUCT_TERMS_CHANGE: ["products.rate-change.request", "products.approve"],
  INVESTMENT_PREPARE: ["investments.prepare"],
  INVESTMENT_APPROVE: ["investments.prepare", "investments.approve"],
  INVESTMENT_FUNDING_VERIFY: ["investments.funding.verify", "investments.funding.verify"],
  INVESTMENT_BOOK: ["investments.approve", "investments.book"],
  INVESTMENT_REDEMPTION: ["investments.redemption.request", "investments.redemption.approve"],
  INVESTMENT_ROLLOVER: ["investments.rollover.request", "investments.rollover.approve"],
  MATURITY_SETTLEMENT: ["maturities.settlement.verify", "maturities.settlement.verify"],
  TRANSACTION_PREPARE: ["transactions.prepare"],
  TRANSACTION_APPROVE: ["transactions.prepare", "transactions.approve"],
  TRANSACTION_SETTLE: ["transactions.settle.verify", "transactions.settle.verify"],
  TRANSACTION_REVERSE: ["transactions.reverse.request", "transactions.reverse.approve"],
  FINANCE_STATEMENT_IMPORT: ["finance.statement-import"],
  RECONCILIATION_MATCH: ["finance.reconcile", "finance.reconcile.approve"],
  RECONCILIATION_RESOLVE: ["finance.reconcile", "finance.reconcile.approve"],
  FINANCE_ADJUSTMENT_REQUEST: ["finance.adjustment.request", "finance.approve"],
};
const read = [
  "approvals.read",
  "admin.dashboard.read",
  "products.read",
  "investments.read",
  "transactions.read",
  "maturities.read",
  "finance.read",
  "investors.read",
  "accounts.read",
  "portfolios.read",
];
const rights = (p) => [
  ...new Set([
    ...read,
    ...Object.values(pair)
      .map((x) => x[p === maker ? 0 : 1])
      .filter(Boolean),
  ]),
];
const target = (a) =>
  ({
    PRODUCT: "product",
    TRANSACTION: "transaction",
    MATURITY: "maturity",
    INVESTMENT: "investment",
    RECONCILIATION: "reconciliation_item",
  })[a.split("_")[0]] ?? (a === "FINANCE_STATEMENT_IMPORT" ? "statement" : "investment_account");
const step = (a, key, n) => ({
  operation: a === "FINANCE_STATEMENT_IMPORT" ? "finance.statement.import" : "governance.request." + a,
  targetType: target(a),
  targetId: key,
  targetVersion: n,
});
const available = (a, p, state = "AVAILABLE", blockers = []) => ({
  state: p === maker ? state : "DENIED",
  requiredPermission: pair[a][0],
  checkerPermission: pair[a][1],
  blockers,
});
const accountId = id(),
  accountReference = "SYNTH-ACCOUNT",
  importId = id(),
  currency = "NGN";
const account = { accountId, accountReference };
const investors = ["ACTIVE", "SUSPENDED", "ACTIVE"].map((accountStatus, i) => ({
  ...account,
  investorId: id(),
  displayName: "Synthetic holder",
  emailMasked: "***",
  accountStatus,
  accountType: i === 2 ? "JOINT" : "INDIVIDUAL",
  kycStatus: "APPROVED",
  deactivated: false,
  jointMemberships: 0,
  createdAt: at(),
  updatedAt: at(),
  ...(i ? { accountId: id(), accountReference: "SYNTH-BLOCKED-" + i } : {}),
}));
const caps = (p) => ({
  governance: "ENABLED",
  emergencyRecovery: "DISABLED",
  permissions: rights(p),
  viewer: { staffId: p.staffId },
  actions: Object.fromEntries(
    Object.entries(pair).map(([k, [makerPermission, checkerPermission]]) => [
      k,
      {
        request: p === maker,
        decide: p === checker && !!checkerPermission,
        makerPermission,
        checkerPermission,
      },
    ]),
  ),
  availableActions: Object.fromEntries(
    [
      "PRODUCT_CREATE",
      "INVESTMENT_PREPARE",
      "TRANSACTION_PREPARE",
      "FINANCE_STATEMENT_IMPORT",
      "FINANCE_ADJUSTMENT_REQUEST",
    ].map((a) => [a, available(a, p)]),
  ),
  stepUp: {
    FINANCE_STATEMENT_IMPORT: step("FINANCE_STATEMENT_IMPORT", importId, 1),
    FINANCE_ADJUSTMENT_REQUEST: step("FINANCE_ADJUSTMENT_REQUEST", accountId, 1),
  },
  importScope: { id: importId, version: 1 },
  adjustmentScope: { accountId, version: 1, etag: '"1"', codes: ["CASH", "CLEARING"] },
});
const page = (items, q) => {
  const page = +(q.get("page") || 1),
    pageSize = +(q.get("pageSize") || 25);
  return { items: items.slice((page - 1) * pageSize, page * pageSize), total: items.length, page, pageSize };
};
const pages = {
  "/products": "productId",
  "/investments": "investmentId",
  "/maturities": "maturityId",
  "/transactions": "transactionId",
  "/finance/ledger": "journalId",
  "/finance/statements": "statementId",
  "/finance/reconciliation": "itemId",
};
const names = Object.keys(pages);
const state = () => ({
  db: Object.fromEntries(names.map((k) => [k, []])),
  extra: {},
  pending: [],
  keys: new Map(),
  challenges: new Map(),
  tokens: new Map(),
  nonces: new Set(),
  fault: null,
  count: { signed: 0, denied: 0, replay: 0, stepUp: 0, decided: 0, stale: 0 },
  routes: new Set(),
});
const s = state();
function actions(t, r) {
  const D = r.status;
  if (t === "/products")
    return (
      {
        DRAFT: ["PRODUCT_DRAFT_UPDATE", "PRODUCT_APPROVE"],
        APPROVED: ["PRODUCT_PUBLISH"],
        PUBLISHED: ["PRODUCT_TERMS_CHANGE", "PRODUCT_DEACTIVATE"],
      }[D] ?? []
    );
  if (t === "/transactions")
    return (
      { DRAFT: ["TRANSACTION_APPROVE"], APPROVED: ["TRANSACTION_SETTLE"], POSTED: ["TRANSACTION_REVERSE"] }[
        D
      ] ?? []
    );
  if (t === "/investments")
    return (
      {
        DRAFT: ["INVESTMENT_APPROVE"],
        APPROVED: ["INVESTMENT_FUNDING_VERIFY"],
        FUNDED: ["INVESTMENT_BOOK"],
        BOOKED: ["INVESTMENT_REDEMPTION", "INVESTMENT_ROLLOVER"],
      }[D] ?? []
    );
  if (t === "/maturities" && D === "DUE") return ["MATURITY_SETTLEMENT"];
  if (t === "/finance/reconciliation")
    return D === "CANDIDATE"
      ? ["RECONCILIATION_MATCH"]
      : ["EXCEPTION", "UNMATCHED"].includes(D)
        ? ["RECONCILIATION_RESOLVE"]
        : [];
  return [];
}
const view = (a, p) => {
  const allowed = p === checker && p.staffId !== a.maker.staffId && a.status === "PENDING";
  const binding = (k) => ({
    operation: "governance." + k,
    targetType: "admin_approval_request",
    targetId: a.id,
    targetVersion: a.version,
  });
  return {
    ...a,
    viewer: {
      canApprove: allowed,
      canReject: allowed,
      canCancel: false,
      blockedReason: allowed ? null : p === maker ? "SELF_APPROVAL" : "NOT_PENDING",
      stepUp: allowed ? { approve: binding("approve"), reject: binding("reject") } : undefined,
    },
  };
};
function detail(t, r, p, q = new URLSearchParams()) {
  if (t === "/finance/ledger") return r;
  const key = r[pages[t]],
    x = s.extra[key] ?? {},
    v = { ...r, ...x, etag: '"' + r.version + '"', availableActions: {}, stepUp: {} };
  const pending = s.pending.find((a) => a.approval.target.id === key && a.approval.status === "PENDING");
  for (const action of actions(t, r)) {
    v.availableActions[action] = pending
      ? { ...available(action, p, "PENDING_APPROVAL"), approvalRequestId: pending.approval.id }
      : available(action, p);
    if (action !== "PRODUCT_DRAFT_UPDATE") v.stepUp[action] = step(action, key, r.version);
  }
  if (t === "/products")
    v.availableActions.FUTURE_POLICY = {
      state: "BLOCKED",
      requiredPermission: "products.read",
      blockers: ["UNREVIEWED_POLICY"],
    };
  if (t === "/finance/statements") v.lines = page(x.lines, q);
  if (t === "/transactions" && r.journalId)
    v.journal = s.db["/finance/ledger"].find((j) => j.journalId === r.journalId);
  return v;
}
function terms(b) {
  return {
    currency,
    minAmountMinor: b.minAmountMinor,
    maxAmountMinor: b.maxAmountMinor ?? null,
    productTermVersionId: id(),
    version: 1,
    tenorDays: b.tenorDays ?? null,
    annualRateBps: b.annualRateBps ?? null,
    eligibility: b.eligibility,
    termReference: b.termReference,
    approvedAt: null,
    approvedByStaffId: null,
    effectiveFrom: null,
  };
}
function create(t, b, p) {
  const key = id(),
    status = "DRAFT",
    version = 1,
    createdAt = at();
  let r, x;
  if (t === "/products") {
    r = {
      productId: key,
      productReference: "SYNTH-PRODUCT",
      name: b.name,
      solutionCode: b.solutionCode,
      status,
      version,
      publishedTermVersionId: null,
      createdAt,
      updatedAt: at(),
    };
    x = { currentTerms: terms(b), previousTerms: [] };
  } else if (t === "/investments") {
    const product = s.db["/products"].find(
      (v) =>
        v.productId === b.productId &&
        v.status === "PUBLISHED" &&
        v.publishedTermVersionId === b.productTermVersionId,
    );
    if (!product) return error(422, "VALIDATION_FAILED", ["PRODUCT_NOT_PUBLISHED"]);
    r = {
      investmentId: key,
      investmentReference: "SYNTH-INVESTMENT",
      ...account,
      status,
      version,
      currency,
      productId: b.productId,
      productTermVersionId: b.productTermVersionId,
      solutionCode: product.solutionCode,
      solutionName: product.name,
      requestedAmountMinor: b.requestedAmountMinor,
      amountInvestedMinor: null,
      startDate: null,
      maturityDate: null,
      currentValueMinor: null,
      totalReturnMinor: null,
      valuationStatus: "UNAVAILABLE",
      valuationAsOf: null,
    };
    x = {
      terms: structuredClone(s.extra[b.productId].currentTerms),
      fundingTransactionId: null,
      fundingVerifiedAt: null,
      bookedAt: null,
      agreementReference: "SYNTH-AGREEMENT",
      mandateReference: null,
      lifecycle: [{ at: at(), status, actorLabel: p.displayName, note: null }],
      accountEligibility: {
        ...account,
        eligible: true,
        blockers: [],
        kycStatus: "APPROVED",
        accountStatus: "ACTIVE",
      },
    };
  } else if (t === "/transactions") {
    if (b.type === "WITHDRAWAL") return error(422, "VALIDATION_FAILED", ["INSUFFICIENT_AVAILABLE_BALANCE"]);
    if (
      b.type === "INVESTMENT_FUNDING" &&
      !s.db["/investments"].some(
        (i) =>
          i.investmentId === b.investmentId &&
          i.status === "APPROVED" &&
          i.requestedAmountMinor === b.amountMinor,
      )
    )
      return error(422, "VALIDATION_FAILED", ["FUNDING_NOT_VERIFIED"]);
    r = {
      transactionId: key,
      transactionReference: "SYNTH-TXN-" + (s.db[t].length + 1),
      ...account,
      investmentId: b.investmentId ?? null,
      type: b.type,
      status,
      amountMinor: b.amountMinor,
      currency,
      occurredAt: null,
      createdAt,
      version,
      approvalRequestId: null,
      settlementReferenceMasked: null,
      journalId: null,
    };
    x = {
      direction: "CREDIT",
      settlementEvidenceLabel: null,
      settledAt: null,
      reversalOfTransactionId: null,
      reversedByTransactionId: null,
      journal: null,
    };
  } else if (t === "/finance/statements") {
    if (s.db[t].some((r) => r.statementReference === b.statementReference))
      return error(409, "DUPLICATE_STATEMENT");
    r = {
      statementId: key,
      statementReference: b.statementReference,
      sourceLabel: b.sourceLabel,
      status: "STAGED",
      periodFrom: b.periodFrom,
      periodTo: b.periodTo,
      currency,
      importedAt: null,
      lineCount: b.lines.length,
      version,
    };
    x = {
      lines: b.lines.map((l, i) => ({
        ...l,
        statementLineId: id(),
        matchedTransactionId: null,
        matchStatus: i === 0 ? "CANDIDATE" : i === 1 ? "EXCEPTION" : "UNMATCHED",
      })),
    };
    for (const line of x.lines) {
      const c =
        line.matchStatus === "CANDIDATE"
          ? s.db["/transactions"].find((v) => v.status === "POSTED" && v.amountMinor === line.amountMinor)
          : null;
      const item = {
        itemId: id(),
        statementLineId: line.statementLineId,
        candidateTransactionId: c?.transactionId ?? null,
        status: line.matchStatus,
        mismatchReasonCode: line.matchStatus === "EXCEPTION" ? "RECONCILIATION_AMBIGUOUS" : null,
        amountMinor: line.amountMinor,
        currency,
        version,
      };
      s.db["/finance/reconciliation"].push(item);
      s.extra[item.itemId] = { candidateTransaction: c ?? null, statementLine: line };
    }
  } else return error(404, "RESOURCE_NOT_FOUND");
  s.db[t].unshift(r);
  s.extra[key] = x;
  return ok(t === "/finance/statements" ? r : detail(t, r, p), 201);
}
function journal(sourceId, amountMinor, reverse, adjustment) {
  const j = {
    journalId: id(),
    actorLabel: checker.displayName,
    journalReference: "SYNTH-JOURNAL-" + (s.db["/finance/ledger"].length + 1),
    sourceType: adjustment ? "ADJUSTMENT" : reverse ? "REVERSAL" : "TRANSACTION",
    sourceId,
    currency,
    postedAt: at(),
    entries: ["DEBIT", "CREDIT"].map((direction, i) => ({
      entryId: id(),
      ledgerAccountCode: (reverse ? ["CLEARING", "CASH"] : ["CASH", "CLEARING"])[i],
      direction,
      amountMinor,
      investmentAccountId: accountId,
    })),
    reversalOfJournalId: reverse?.journalId ?? null,
    reversedByJournalId: null,
  };
  if (reverse) reverse.reversedByJournalId = j.journalId;
  s.db["/finance/ledger"].unshift(j);
  return j;
}
function execute({ approval: a, b, r, t }) {
  const k = a.action,
    x = s.extra[a.target.id];
  if (k === "FINANCE_ADJUSTMENT_REQUEST") {
    journal(a.id, b.amountMinor, null, true);
    return;
  }
  r.version++;
  const next = {
    PRODUCT_APPROVE: "APPROVED",
    PRODUCT_PUBLISH: "PUBLISHED",
    PRODUCT_DEACTIVATE: "DEACTIVATED",
    PRODUCT_TERMS_CHANGE: "DRAFT",
    INVESTMENT_APPROVE: "APPROVED",
    INVESTMENT_FUNDING_VERIFY: "FUNDED",
    INVESTMENT_BOOK: "BOOKED",
    INVESTMENT_REDEMPTION: "REDEEMED",
    INVESTMENT_ROLLOVER: "ROLLED_OVER",
    TRANSACTION_APPROVE: "APPROVED",
    TRANSACTION_SETTLE: "POSTED",
    TRANSACTION_REVERSE: "REVERSED",
    MATURITY_SETTLEMENT: "SETTLED",
    RECONCILIATION_MATCH: "MATCHED",
    RECONCILIATION_RESOLVE: "RESOLVED",
  };
  r.status = next[k];
  switch (k) {
    case "PRODUCT_APPROVE":
      x.currentTerms.approvedAt = at();
      x.currentTerms.approvedByStaffId = checker.staffId;
      break;
    case "PRODUCT_PUBLISH":
      r.publishedTermVersionId = x.currentTerms.productTermVersionId;
      break;
    case "PRODUCT_TERMS_CHANGE":
      x.previousTerms.push(x.currentTerms);
      x.currentTerms = {
        ...terms(b.terms),
        effectiveFrom: b.effectiveFrom,
        version: x.currentTerms.version + 1,
      };
      break;
    case "TRANSACTION_SETTLE":
      r.occurredAt = at();
      r.journalId = journal(r.transactionId, r.amountMinor).journalId;
      r.settlementReferenceMasked = "***1111";
      x.settledAt = at();
      x.settlementEvidenceLabel = "Verified case";
      break;
    case "TRANSACTION_REVERSE":
      journal(
        a.id,
        r.amountMinor,
        s.db["/finance/ledger"].find((j) => j.journalId === r.journalId),
      );
      break;
    case "INVESTMENT_FUNDING_VERIFY":
      x.fundingVerifiedAt = at();
      x.fundingTransactionId = b.settlementTransactionId;
      break;
    case "INVESTMENT_BOOK":
      r.amountInvestedMinor = r.requestedAmountMinor;
      x.bookedAt = at();
      r.startDate = "2026-11-13";
      r.maturityDate = "2026-12-13";
      break;
    case "MATURITY_SETTLEMENT":
      x.settledAmountMinor = b.settledAmountMinor;
      x.settledAt = at();
      r.settlementTransactionId = b.settlementTransactionId;
      break;
    case "RECONCILIATION_MATCH":
      x.statementLine.matchedTransactionId = b.candidateTransactionId;
      x.statementLine.matchStatus = "MATCHED";
      break;
    case "RECONCILIATION_RESOLVE":
      x.statementLine.matchStatus = "RESOLVED";
      break;
  }
  if (t === "/investments")
    x.lifecycle.push({ at: at(), status: r.status, actorLabel: checker.displayName, note: null });
}
function signed(req, url, bytes, p) {
  const h = req.headers,
    H = (k) => h["x-sf-admin-" + k],
    d = (k) => (h[k] ? hash(h[k]) : "-");
  const canonical =
    [
      "SF-ADMIN-HMAC-V1",
      H("key-id"),
      req.method,
      url.pathname,
      url.search.slice(1),
      H("timestamp"),
      H("nonce"),
      hash(bytes),
      H("client-ip"),
      h["x-request-id"],
      H("activity"),
      hash("session:" + p.session),
      d("x-csrf-token"),
      d("x-sf-step-up"),
      d("if-match"),
      d("idempotency-key"),
    ].join("\n") + "\n";
  if (
    !H("nonce") ||
    s.nonces.has(H("nonce")) ||
    H("signature") !== hmac(canonical) ||
    H("content-sha256") !== hash(bytes)
  )
    return false;
  s.nonces.add(H("nonce"));
  s.count.signed++;
  return true;
}
function route(req, raw) {
  const url = new URL(req.url, "http://127.0.0.1"),
    u = url.pathname.slice(api.length),
    q = url.searchParams,
    h = req.headers,
    m = req.method;
  const p = people.find((x) => h.cookie === "__Host-sf_admin_session=" + x.session);
  if (!p || !url.pathname.startsWith(api + "/") || !signed(req, url, raw, p)) return error(404, "NOT_FOUND");
  const t = names.find((k) => u === k || u.startsWith(k + "/")),
    keyId = t ? u.slice(t.length + 1).split("/")[0] : "",
    r = t && s.db[t].find((v) => v[pages[t]] === keyId);
  const approval = s.pending.find((x) => x.approval.id === u.split("/")[2]);
  if (m === "GET") {
    if (u === "/products" && s.fault === "expired") {
      s.fault = null;
      return error(401, "SESSION_EXPIRED");
    }
    if (u === "/products" && s.fault === "disabled") {
      s.fault = null;
      return error(503, "FEATURE_UNAVAILABLE");
    }
    if (u === "/products" && s.fault === "throttle") {
      s.fault = null;
      return error(429, "RATE_LIMITED");
    }
    if (u === "/products" && s.fault === "invalid") {
      s.fault = null;
      return ok({ items: [{}], page: 1, total: 1, pageSize: 25 });
    }

    if (u === "/auth/session") {
      const expiry = at(14);
      return ok({
        staffId: p.staffId,
        displayName: p.displayName,
        role: "STAFF",
        roles: ["OPERATIONS"],
        permissions: rights(p),
        mfaVerified: true,
        amr: ["pwd", "otp", "mfa"],
        sessionExpiresAt: expiry,
        idleExpiresAt: expiry,
        absoluteExpiresAt: at(60),
        securityActionRequired: null,
        accountVersion: 2,
      });
    }
    if (u === "/governance/capabilities") return ok(caps(p));
    if (u === "/investors") return ok(page(investors, q));
    if (u === "/accounts/" + accountId) {
      if (s.fault === "wrongAccount") {
        s.fault = null;
        return ok({
          accountId: id(),
          accountReference: "WRONG-ROW",
          accountType: "INDIVIDUAL",
          status: "ACTIVE",
          currency,
        });
      }
      if (s.fault === "deniedAccount") {
        s.fault = null;
        return error(403, "PERMISSION_DENIED");
      }
      return ok({ ...account, accountType: "INDIVIDUAL", status: "ACTIVE", currency });
    }
    if (u === "/approvals")
      return ok(
        page(
          s.pending
            .map((x) => view(x.approval, p))
            .filter(
              (x) =>
                (!q.get("action") || q.get("action") === x.action) &&
                (!q.get("status") || q.get("status") === x.status),
            ),
          q,
        ),
      );
    if (approval) return ok(view(approval.approval, p));
    if (u === "/finance/summary") {
      const rows = s.db["/finance/ledger"],
        sum = rows.reduce((v, j) => v + BigInt(j.entries[0].amountMinor), 0n).toString();
      const n = (status) => s.db["/finance/reconciliation"].filter((v) => v.status === status).length;
      return ok({
        asOf: at(),
        totalsByCurrency: rows.length ? [{ currency, postedDebitMinor: sum, postedCreditMinor: sum }] : [],
        reconciliationCounts: {
          matched: n("MATCHED"),
          unmatched: n("UNMATCHED"),
          exceptions: n("EXCEPTION"),
        },
      });
    }
    if (t && u === t)
      return ok(
        page(
          s.db[t].filter((x) =>
            [...q].every(([k, val]) =>
              k === "q"
                ? JSON.stringify(x).toLowerCase().includes(val.toLowerCase())
                : !(k in x) || x[k] === val,
            ),
          ),
          q,
        ),
      );
    if (r) return ok(detail(t, r, p, q));
    return error(404, "RESOURCE_NOT_FOUND");
  }
  const b = JSON.parse(raw);
  if (h["x-csrf-token"] !== p.csrf) return error(403, "CSRF_REJECTED");
  if (u === "/governance/step-up") {
    const challengeId = id();
    s.challenges.set(challengeId, { ...b, p });
    return ok({ challengeId, challengeExpiresAt: at(4), methods: ["TOTP"] });
  }
  if (u === "/auth/step-up/verify") {
    const c = s.challenges.get(b.challengeId);
    s.challenges.delete(b.challengeId);
    if (!c || c.p !== p || b.code !== s.code) return error(403, "STEP_UP_INVALID");
    const stepUpToken = id();
    s.tokens.set(stepUpToken, c);
    return ok({ stepUpToken, expiresAt: at(3) });
  }
  const action = approval
    ? "governance." + u.split("/")[3]
    : u === "/finance/statements"
      ? "FINANCE_STATEMENT_IMPORT"
      : u === "/finance/adjustment-requests"
        ? "FINANCE_ADJUSTMENT_REQUEST"
        : b.action;
  const adj = action === "FINANCE_ADJUSTMENT_REQUEST";
  const idKey = h["idempotency-key"],
    n = approval?.approval.version ?? r?.version ?? 1,
    subject =
      approval?.approval.id ?? (adj ? accountId : action === "FINANCE_STATEMENT_IMPORT" ? importId : keyId);
  if (!idKey) return error(422, "VALIDATION_FAILED");
  if (action) {
    const c = s.tokens.get(h["x-sf-step-up"]);
    s.tokens.delete(h["x-sf-step-up"]);
    const expected = approval
      ? { operation: action, targetType: "admin_approval_request", targetId: subject, targetVersion: n }
      : step(action, subject, n);
    if (
      !c ||
      c.p !== p ||
      c.payloadHash !== hash(raw) ||
      Object.entries(expected).some(([k, v]) => c[k] !== v)
    )
      return error(403, "STEP_UP_INVALID");
    s.count.stepUp++;
  }
  const fingerprint = hash([p.staffId, u, m, h["if-match"], raw].join("\n"));
  if (s.keys.has(idKey)) {
    const old = s.keys.get(idKey);
    if (old.fingerprint !== fingerprint) return error(409, "CONFLICT");
    s.count.replay++;
    return old.out;
  }
  if ((approval || r || adj) && h["if-match"] !== '"' + n + '"') return error(409, "RESOURCE_VERSION_STALE");
  if (s.fault === "conflict") {
    s.fault = null;
    s.count.stale++;
    return error(409, "RESOURCE_VERSION_STALE");
  }
  if (s.fault === "stale") {
    s.fault = null;
    s.count.stale++;
    return error(428, "PRECONDITION_REQUIRED");
  }
  if (s.fault === "failed") {
    s.fault = null;
    return error(422, "VALIDATION_FAILED", ["SETTLEMENT_EVIDENCE_REQUIRED"]);
  }
  if (approval) {
    if (
      p !== checker ||
      p.staffId === approval.approval.maker.staffId ||
      approval.approval.status !== "PENDING" ||
      !["governance.approve", "governance.reject"].includes(action)
    )
      return error(403, "INDEPENDENT_ACTOR_REQUIRED");
    if (approval.r && approval.r.version !== approval.approval.target.version)
      return error(409, "RESOURCE_VERSION_STALE");
    const yes = action === "governance.approve";
    if (yes) execute(approval);
    Object.assign(approval.approval, {
      checker: auth(p),
      status: yes ? "APPROVED" : "REJECTED",
      version: 2,
      etag: '"2"',
      decisionReason: b.reason,
      decidedAt: at(),
      executedAt: yes ? at() : null,
    });
    s.count.decided++;
    return save(ok(view(approval.approval, p)));
  }
  if (p !== maker || (b.accountId && b.accountId !== accountId)) {
    s.count.denied++;
    return error(403, "FORBIDDEN");
  }
  if (t && t === u && m === "POST") return save(create(t, b, p));
  if (t === "/products" && r && m === "PATCH" && r.status === "DRAFT" && u.endsWith("/draft")) {
    r.name = b.name;
    r.solutionCode = b.solutionCode;
    r.version++;
    s.extra[keyId].currentTerms = terms(b);
    return save(ok(detail(t, r, p)));
  }
  if (
    !adj &&
    (!r ||
      !actions(t, r).includes(action) ||
      s.pending.some((x) => x.approval.target.id === keyId && x.approval.status === "PENDING"))
  )
    return error(403, "FORBIDDEN");
  if (
    b.settlementTransactionId &&
    !s.db["/transactions"].some(
      (j) =>
        j.transactionId === b.settlementTransactionId &&
        j.status === "POSTED" &&
        j.amountMinor === b.settledAmountMinor,
    )
  )
    return error(422, "VALIDATION_FAILED", ["FUNDING_NOT_VERIFIED"]);
  const [requiredMakerPermission, requiredCheckerPermission] = pair[action];
  const a = {
    id: id(),
    action,
    status: "PENDING",
    decisionMode: "MAKER_CHECKER",
    version: 1,
    etag: '"1"',
    checker: null,
    maker: auth(p),
    requiredMakerPermission,
    requiredCheckerPermission,
    reason: b.note ?? b.reason,
    createdAt: at(),
    expiresAt: at(60),
    target: {
      type: target(action),
      id: subject,
      version: n,
      displayName: r?.[pages[t].replace("Id", "Reference")] ?? "Synthetic subject",
    },
  };
  s.pending.unshift({ approval: a, r, t, b });
  return save(ok(view(a, p), 202));
  function save(out) {
    if (out.status < 300) {
      s.keys.set(idKey, { out, fingerprint });
      if (s.fault === "uncertain") {
        s.fault = null;
        return error(504, "UPSTREAM_UNREACHABLE");
      }
    }
    return out;
  }
}
async function main() {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "a45-"));
  const pem = path.join(temp, "server.crt"),
    privateKey = path.join(temp, "server.key");
  const verify = id();
  cp.execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-days",
      "1",
      "-subj",
      "/CN=" + host,
      "-addext",
      "subjectAltName=DNS:" + host + ",IP:127.0.0.1",
      "-keyout",
      privateKey,
      "-out",
      pem,
    ],
    { stdio: "ignore" },
  );
  const tls = { key: fs.readFileSync(privateKey), cert: fs.readFileSync(pem) };
  const env = {
    ...process.env,
    NODE_ENV: "development",
    NEXT_TELEMETRY_DISABLED: "1",
    NODE_EXTRA_CA_CERTS: pem,
    ADMIN_STAFF_SESSION_COOKIE: "__Host-sf_admin_session",
    ADMIN_HOSTNAMES: host,
    PUBLIC_HOSTNAMES: "public.a45.test",
    ADMIN_CLIENT_IP_TRUST: "trusted-proxy",
    ADMIN_CLIENT_IP_PROXY_HEADER: "x-test-address",
    ADMIN_CLIENT_IP_PROXY_SECRET: verify,
    ADMIN_BFF_HMAC_SECRET: key.toString("base64url"),
    ADMIN_BFF_HMAC_KEY_ID: "local",
    ADMIN_RELEASE_APPROVED: "true",
    ADMIN_STAFF_INTEGRATION_ENABLED: "approved-v1",
    ADMIN_BACKEND_URL: "https://127.0.0.1:4030",
    // Scoped to this child only. No env file and no deployment-level changes.
    ADMIN_PRODUCTS_INVESTMENTS_ENABLED: "approved-v1",
    ADMIN_FINANCIAL_LEDGER_ENABLED: "approved-v1",
  };
  const upstream = https.createServer(tls, async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    try {
      const out = route(req, raw);
      if (out.status >= 200 && out.status < 300) {
        const path = new URL(req.url, origin).pathname.slice(api.length);
        s.routes.add(req.method + " " + path.replace(/[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}/gi, "{}"));
      }
      if (out.status >= 400 && process.env.A45_VERBOSE)
        console.log(req.method, new URL(req.url, origin).pathname, out.status, out.payload.error.code);
      res.writeHead(out.status, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify(out.payload));
    } catch (err) {
      console.log("Fixture error", err.name, err.stack.split("\n")[1]);
      res.writeHead(500);
      res.end();
    }
  });
  const proxy = https.createServer(tls, (req, res) => {
    if (req.headers.host !== host + ":3543") {
      res.writeHead(404);
      return res.end();
    }
    const headers = { ...req.headers };
    for (const h of Object.keys(headers))
      if (h.startsWith("x-forwarded") || h === "x-real-ip" || h.startsWith("x-sf-admin-")) delete headers[h];
    const r = http.request(
      {
        host: loop,
        port: 3542,
        method: req.method,
        path: req.url,
        headers: {
          ...headers,
          "x-forwarded-proto": "https",
          "x-test-address": loop,
          "x-sf-origin-verify": verify,
        },
      },
      (up) => {
        res.writeHead(up.statusCode, up.headers);
        up.pipe(res);
      },
    );
    r.on("error", () => {
      res.writeHead(503);
      res.end();
    });
    req.pipe(r);
  });
  await Promise.all(
    [
      [proxy, 3543],
      [upstream, 4030],
    ].map(
      ([server, port]) =>
        new Promise((resolve, reject) => server.on("error", reject).listen(port, loop, resolve)),
    ),
  );
  const next = cp.spawn(
    process.execPath,
    [require.resolve("next/dist/bin/next"), "dev", "-H", loop, "-p", "3542"],
    { env, stdio: process.env.A45_VERBOSE ? "inherit" : "ignore" },
  );
  const stop = () => {
    next.kill();
    proxy.close();
    upstream.close();
    fs.rmSync(temp, { force: true, recursive: true });
  };
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  try {
    for (let i = 0; i < 120; i++) {
      if (next.exitCode !== null) throw Error("Next failed");
      try {
        await fetch("http://127.0.0.1:3542");
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 250));
      }
    }
    s.code = String(crypto.randomInt(100000, 999999));
    await require("./journeys.cjs")({ s, people, origin, account, at, loop, tls });
  } finally {
    stop();
  }
}
main().catch((e) => {
  console.error(e.message);
  process.exitCode = 1;
});
