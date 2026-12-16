"use strict";
const { test } = require("node:test"),
  assert = require("node:assert/strict"),
  fs = require("node:fs"),
  path = require("node:path");
const ts = require("typescript"),
  Module = require("module");
const resolve = Module._resolveFilename;
Module._resolveFilename = function (name, ...rest) {
  return resolve.call(this, name.startsWith("@/") ? path.resolve(name.slice(2)) : name, ...rest);
};
require.extensions[".ts"] = (m, file) =>
  m._compile(
    ts.transpileModule(fs.readFileSync(file, "utf8"), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText,
    file,
  );
const op = require("@/lib/admin-api/operations-a45"),
  routes = require("@/lib/admin-api/a45-routes"),
  r = require("@/lib/admin-api/step-up-registry"),
  money = require("@/lib/admin-api/a45-money"),
  body = require("@/lib/admin-api/a45-body"),
  client = require("@/lib/admin-api/a45-client");
const id = "12345678-1234-4234-8234-abcd12345678";
const spec=JSON.parse(fs.readFileSync("tests/a45/contract-040/ADMIN_A4_A5_OPENAPI_0.4.0.json","utf8"));
const pairs=Object.entries(spec.paths).filter(([p])=>p!=="/governance/capabilities").flatMap(([p,methods])=>Object.entries(methods).filter(([m])=>["get","post","patch"].includes(m)).map(([m,d])=>[m.toUpperCase(),p,d]));
for(const [method,pattern,definition] of pairs)test(method+" "+pattern,()=>{
 const url=pattern.replace(/\{\w+\}/g,id),segments=url.slice(1).split("/");
 const match=m=>[routes.matchA4Route(segments,m),routes.matchA5Route(segments,m)].filter(v=>v.ok);
 const found=match(method);assert.equal(found.length,1);
 const row=op.a45Operation(found[0].operation);
 assert.equal(row.method,method);assert.equal(row.path,pattern);assert.equal(client.A45_PATH(row.id,found[0].path),url);
 const headers=definition.parameters.map(x=>x.$ref?spec.components.parameters[x.$ref.split("/").pop()]:x).filter(x=>x.in==="header").map(x=>x.name);
 assert.equal(row.csrf,headers.includes("X-CSRF-Token"));assert.equal(row.idempotency==="required",headers.includes("Idempotency-Key"));assert.equal(row.ifMatch==="required",headers.includes("If-Match"));assert.equal(row.stepUp,headers.includes("X-SF-Step-Up"));
 for(const m of ["PUT","DELETE","GET","POST","PATCH"])if(!pairs.some(([v,p])=>p===pattern&&v===m))assert.equal(match(m).length,0);
});
test("contract counts",()=>{assert.equal(pairs.length,28);assert.equal(op.A45_OPERATIONS.length,28);assert.equal(r.A45_STEP_UP_ACTION_NAMES.length,17);});
for(const [a,binding] of Object.entries(r.A45_STEP_UP_OPERATIONS))test(a+" selected target and version",()=>{
 const target=a==="LEDGER_ADJUSTMENT"?"NGN":id,version=a==="LEDGER_ADJUSTMENT"?0:3;
 const b={...binding,targetId:target,targetVersion:version};
 assert.equal(r.verifyA45Binding(a,b,target,version),true);
 for(const wrong of [{operation:"__unknown"},{targetType:"staff_account"},{targetVersion:version+1},{targetId:"00000000-0000-4000-8000-000000000001"}])assert.equal(r.verifyA45Binding(a,{...b,...wrong},target,version),false);
 assert.equal(r.verifyA45Binding("UNKNOWN",b,target,version),false);assert.equal(r.verifyA3BindingMatchesContract(a,b),false);
});
test("strict money, dates and scales", () => {
  assert.equal(money.parseAmountInput("$20").ok, false);
  assert.equal(money.readMinor(42).kind, "malformed");
  assert.equal(money.formatMinor("123", "JPY"), "JPY 123");
  assert.equal(money.formatMinor("0", "XOF"), "XOF 0");
  assert.equal(money.isBusinessDate("2026-02-29"), false);
});
test("no empty writes or silently stripped fields", () => {
  for (const o of op.A45_OPERATIONS.filter((o) => o.csrf))
    assert.equal(body.validateA45Body(o.id, {}).ok, false, o.id);
  for (const key of [
    "fundingEvidenceReference",
    "settlementEvidenceReference",
    "matchedTransactionId",
    "resolutionOutcome",
  ])
    assert.throws(() => client.serializeA45Body("investmentChangeRequest", { [key]: "x" }));
});
const { Intent45 } = require("@/lib/admin-api/a45-intent");
const { validA45Response } = require("@/lib/admin-api/a45-response");
const { authorized, financialDecision, proposalUI } = require("@/lib/admin-api/a45-policy");
const { buildA45Query } = require("@/lib/admin-api/a45-query");
const second = "bbbbbbbb-5555-4333-8111-aabbccddeeff";
test("isolation, duplicate protection, exact retry and stale lock", () => {
  const intent = {
    actor: id,
    operation: "investmentChangeRequest",
    targetId: second,
    path: "/investments/" + second + "/change-requests",
    ifMatch: '"1"',
    version: 1,
    bodyText: '{"a":1}',
  };
  const g = new Intent45();
  let minted = 0;
  const generate = () => String(++minted);
  assert.equal(proposalUI(), false);
  assert.equal(g.begin(intent, true, generate), null);
  assert.equal(g.begin(intent, false, generate), "1");
  for (const retry of [true, false]) assert.equal(g.begin(intent, retry, generate), null);
  g.finish("unknown");
  for (const [key, value] of Object.entries({
    actor: second,
    operation: "productCreate",
    targetId: id,
    path: "/products",
    version: 2,
    ifMatch: '"2"',
    bodyText: '{"a": 1}',
  }))
    assert.equal(g.begin({ ...intent, [key]: value }, true, generate), null);
  assert.equal(g.begin(intent, false, generate), null);
  assert.equal(g.begin({ ...intent }, true, generate), "1");
  assert.equal(minted, 1);
  g.finish("stale");
  for (const retry of [true, false]) assert.equal(g.begin(intent, retry, generate), null);
});
test("refuse role-only authority, blocked states, actor substitution and unrecognised grants", () => {
  const key = "PRODUCT_APPROVE",
    makerPermission = "products.draft",
    checkerPermission = "products.approve";
  const caps = {
    governance: "ENABLED",
    viewer: { staffId: id },
    permissions: [makerPermission],
    actions: { [key]: { request: true, makerPermission, checkerPermission, feature:"ENABLED" } },
  };
  const a = { state: "AVAILABLE", requiredPermission: makerPermission, checkerPermission, blockers: [] };
  const record = {
    version: 1,
    etag: '"1"',
    availableActions: { [key]: a },
    stepUp: { [key]: { ...r.A45_STEP_UP_OPERATIONS[key], targetId: second, targetVersion: 1 } },
  };
  const check = (patch = {}, actor = id, scope = caps) =>
    authorized(key, scope, actor, { ...record, availableActions: { [key]: { ...a, ...patch } } }, second, 1);
  assert.equal(check(), true);
  for (const patch of [
    { state: "DENIED" },
    { state: "BLOCKED" },
    { state: "UNAVAILABLE" },
    { state: "PENDING_APPROVAL" },
    { state: "OTHER" },
    { blockers: ["UNKNOWN"] },
    { requiredPermission: "other" },
    { approvalRequestId: second },
  ])
    assert.equal(check(patch), false);
  for (const patch of [
    { permissions: [], role: "SUPER_ADMIN" },
    { actions: {} },
    { viewer: undefined },
    { governance: "DISABLED" },
  ])
    assert.equal(check({}, id, { ...caps, ...patch }), false);
  assert.equal(check({}, second), false);
  assert.equal(authorized("NEW_POLICY", caps, id, record, second, 1), false);
  const approval = {
    action: key,
    status: "PENDING",
    decisionMode: "MAKER_CHECKER",
    maker: { staffId: id },
    checker: null,
    requiredMakerPermission: makerPermission,
    requiredCheckerPermission: checkerPermission,
    version: 1,
    etag: '"1"',
    target: { type: "product", id: second },
    id: second,
    viewer: {
      canApprove: true,
      stepUp: {
        approve: {
          operation: "governance.approve",
          targetType: "admin_approval_request",
          targetId: second,
          targetVersion: 1,
        },
      },
    },
  };
  const checker = {
    ...caps,
    viewer: { staffId: second },
    permissions: [checkerPermission],
    actions: { [key]: { makerPermission, checkerPermission, decide: true, feature:"ENABLED" } },
  };
  assert.equal(financialDecision(approval, checker, second, "approve"), true);
  assert.equal(
    financialDecision({ ...approval, maker: { staffId: second } }, checker, second, "approve"),
    false,
  );
  assert.equal(financialDecision(approval, checker, second, "reject"), false);
});
const fixtures040=JSON.parse(fs.readFileSync("tests/a45/contract-040/ADMIN_A4_A5_RESPONSE_FIXTURES_0.4.0.json","utf8")).fixtures;
const fixture=(f)=>{const v=fixtures040[f+".json"];assert.ok(v,"missing official fixture "+f);return v;};
const reason="Synthetic review reason";
test("canonical reasons, exact evidence, match and resolution fields required",()=>{
 const settlement=fixture("requestTransactionChange.202.settle").request.body;
 for(const [operation,payload] of [
  ["investmentChangeRequest",{action:"INVESTMENT_FUNDING_VERIFY",reason}],
  ["investmentChangeRequest",{action:"INVESTMENT_BOOK",reason}],
  ["maturityChangeRequest",{action:"MATURITY_SETTLEMENT",reason}],
  ["transactionChangeRequest",settlement],
  ["transactionChangeRequest",{action:"TRANSACTION_SETTLE",reason,outcome:"FAILED",failureCode:"NOT_RECEIVED",evidenceReference:"TEST-CASE"}],
  ["financeReconciliationChangeRequest",{action:"RECONCILIATION_MATCH",reason,transactionId:id}],
  ["financeReconciliationChangeRequest",{action:"RECONCILIATION_RESOLVE",reason,resolutionCode:"OTHER"}],
 ]){
  assert.equal(body.validateA45Body(operation,payload).ok,true,JSON.stringify(payload));
  assert.deepEqual(JSON.parse(client.serializeA45Body(operation,payload)),payload);
  assert.equal(body.validateA45Body(operation,{...payload,unlisted:"test"}).ok,false);
  for(const k of Object.keys(payload)){const copy={...payload};delete copy[k];assert.equal(body.validateA45Body(operation,copy).ok,false,k);}
 }
 for(const evidence of [{...settlement.evidence,counterpartyMatchesVerifiedBankRecord:false},{...settlement.evidence,currency:"USD"},{...settlement.evidence,accountNumber:"1"}])assert.equal(body.validateA45Body("transactionChangeRequest",{...settlement,evidence}).ok,false);
});
test("reject malformed or excessive statement rows, nonpositive money and unavailable redemption",()=>{
 const request=fixture("importStatement.201").request.body,line=request.lines[0];
 const valid=lines=>body.validateA45Body("financeStatementImport",{...request,lines}).ok;
 assert.equal(valid([line]),true);
 for(const lines of [[],[line,line],Array.from({length:301},(_,i)=>({...line,lineNo:i+1})),[{...line,narration:"test"}],[{...line,valueDate:"2028-12-30"}]])assert.equal(valid(lines),false);
 for(const amountMinor of [0,100,"001","9223372036854775808","0.1","-100","0"])assert.equal(valid([{...line,amountMinor}]),false);
 assert.equal(valid([line,{...line,lineNo:line.lineNo+1}]),true,"duplicate reference with distinct lineNo is backend-owned");
 for(const action of ["INVESTMENT_REDEMPTION","INVESTMENT_ROLLOVER"])assert.equal(body.validateA45Body("investmentChangeRequest",{action,reason}).ok,false);
});
test("maturity filters accept scheduled and settled; reject foreign states and invalid dates",()=>{
 assert.equal(buildA45Query("maturities",{status:"SCHEDULED",dueFrom:"2026-12-01",dueTo:"2026-12-31"}).ok,true);
 for(const q of [{status:"DUE"},{status:"POSTED"},{currency:"NGN"},{dueFrom:"2026-12-13",dueTo:"2026-12-12"}])assert.equal(buildA45Query("maturities",q).ok,false);
 assert.equal(buildA45Query("financeLedger",{journalReference:"AB"}).ok,false);
 assert.equal(buildA45Query("financeLedger",{reference:"ABCDE"}).ok,false);
});
const envelopeTest=(file,operation,patch,params={})=>{
 const data=structuredClone(fixture(file).response);patch?.(data.data);
 return validA45Response(op.a45Operation(operation),200,data,params);
};
test("invalid success and numeric amounts never reach a financial view",()=>{
 const summary=fixture("getFinanceSummary.200").response;
 const ok=data=>validA45Response(op.a45Operation("financeSummary"),200,data,{});
 assert.ok(ok(summary));
 assert.equal(validA45Response(op.a45Operation("financeSummary"),201,summary,{}),false);
 for(const v of [1,null,"100.0","-50",{},"0x10"]){const b=structuredClone(summary);b.data.totalsByCurrency[0].postedDebitMinor=v;assert.equal(ok(b),false);}
 const f=fixture("requestProductChange.202"),p={productId:f.response.data.target.id};
 const receipt=data=>validA45Response(op.a45Operation("productChangeRequest"),202,{...f.response,data},p,f.request.body,f.request.headers["If-Match"]);
 assert.ok(receipt(f.response.data));for(const v of [{},{id:second},{...f.response.data,status:"APPROVED"},{...f.response.data,target:{...f.response.data.target,id:second}}])assert.equal(receipt(v),false);
});
test("journal balanced, immutable and distinct IDs; adjustment only permitted accounts",()=>{
 const f=fixture("getJournal.200"),params={journalId:f.response.data.journalId};
 const check=patch=>envelopeTest("getJournal.200","financeJournal",patch,params);
 assert.ok(check());
 for(const patch of [d=>d.entries[1].entryId=d.entries[0].entryId,d=>d.entries[1].amountMinor="1",d=>d.entries[1].amountMinor=123,d=>d.entries[1].direction=d.entries[0].direction,d=>d.entries[1].currency="USD"])assert.equal(check(patch),false);
 const adjustment=fixture("requestLedgerAdjustment.202").request.body;
 assert.ok(body.validateA45Body("financeAdjustmentRequest",adjustment).ok);
 for(const patch of [{ledgerAccountCode:"2010"},{amountMinor:"1"},{direction:adjustment.lines[0].direction}])assert.equal(body.validateA45Body("financeAdjustmentRequest",{...adjustment,lines:[adjustment.lines[0],{...adjustment.lines[1],...patch}]}).ok,false);
});
test("calendar dates and UTC instants are visibly ISO, with invalid dates refused", () => {
  assert.equal(money.formatBusinessDate("2028-02-29"), "2028-02-29");
  for (const value of [null, undefined, "", "2026-02-29", "2026-02-12T00:00:00Z"])
    assert.equal(money.formatBusinessDate(value, "missing"), "missing");
  for (const value of ["2026-12-13T23:59:59.123Z", "2026-12-13T23:59:59Z"])
    assert.equal(money.formatInstant(value), value);
  for (const value of [null, "", "2026-12-13", "2026-02-29T12:00:00Z", "2026-12-13T12:00:00", "invalid"])
    assert.equal(money.formatInstant(value, "missing"), "missing");
});

test("investment reads distinguish instruction from actual booking",()=>{
 const file="getInvestment.200.draft-blocked",d=fixture(file).response.data,params={investmentId:d.investmentId};
 const check=patch=>envelopeTest(file,"investment",patch,params);
 assert.ok(check());
 for(const patch of [x=>x.amountInvestedMinor=x.requestedAmountMinor,x=>x.status="BOOKED",x=>x.currentValueMinor="1",x=>x.valuationStatus="BOOK_VALUE_PRINCIPAL"])assert.equal(check(patch),false);
 const booked=fixture("getInvestment.200").response.data;
 assert.ok(envelopeTest("getInvestment.200","investment",undefined,{investmentId:booked.investmentId}));
 assert.equal(envelopeTest("getInvestment.200","investment",x=>x.booking=null,{investmentId:booked.investmentId}),false);
});
test("maturity settlement facts and posted transaction receipts cannot be fabricated",()=>{
 const d=fixture("getMaturity.200").response.data,params={maturityId:d.maturityId};
 assert.ok(envelopeTest("getMaturity.200","maturity",undefined,params));
 assert.equal(envelopeTest("getMaturity.200","maturity",x=>x.status=x.status==="SETTLED"?"SCHEDULED":"SETTLED",params),false);
 const tx=fixture("getTransaction.200").response.data,tp={transactionId:tx.transactionId};
 assert.ok(envelopeTest("getTransaction.200","transaction",undefined,tp));
 for(const patch of [x=>x.journalId=null,x=>x.settlement=null,x=>x.settlementReferenceMasked="1234567890",x=>x.direction=x.direction==="DEBIT"?"CREDIT":"DEBIT"])assert.equal(envelopeTest("getTransaction.200","transaction",patch,tp),false);
});
test("idempotent patch reuses the key only for an exact retry after unknown outcome",()=>{
 const intent={actor:id,operation:"productDraftUpdate",path:"/products/"+second+"/draft",targetId:second,version:1,ifMatch:'"1"',bodyText:'{"name":"Test"}'};
 const guard=new Intent45();assert.equal(guard.begin(intent,false,()=>"key"),"key");guard.finish("unknown");assert.equal(guard.begin({...intent,bodyText:'{"name":"Changed"}'},true,()=>"different"),null);assert.equal(guard.begin(intent,true,()=>"different"),"key");
});
test("tab recovery keeps drafts distinct by operator and prevents altered re-entry", async () => {
  const { reserveDraft45 } = require("@/lib/admin-api/a45-intent");
  const entries = new Map();
  const store = {
    getItem: (k) => entries.get(k) ?? null,
    setItem: (k, v) => entries.set(k, v),
    removeItem: (k) => entries.delete(k),
  };
  const d = {
    actor: id,
    operation: "transactionPrepare",
    targetId: "",
    path: "/transactions",
    version: 0,
    ifMatch: null,
    bodyText: '{"note":"private","amountMinor":"123"}',
  };
  let count = 0;
  const generate = () => String.fromCharCode(65 + count++).repeat(43);
  const run = (v, retry = false) => reserveDraft45(v, retry, store, generate);
  await assert.rejects(run(d, true));
  const first = await run(d);
  assert.equal(first.restored, false);
  assert.match(first.key, /^[a-zA-Z0-9_-]{43}$/);
  for (const x of [id, "private", "amountMinor", first.key])
    assert.equal(JSON.stringify([...entries]).includes(x), false);
  for (const [field, val] of Object.entries({
    targetId: second,
    path: "/other",
    version: 1,
    ifMatch: '"1"',
    bodyText: d.bodyText + " ",
  }))
    assert.equal(await run({ ...d, [field]: val }), null);
  const restored = await run({ ...d });
  assert.equal(restored.restored, true);
  assert.equal(restored.key, first.key);
  assert.equal((await run(d, true)).key, first.key);
  assert.equal(count, 1);
  const other = await run({ ...d, actor: second });
  assert.notEqual(other.key, first.key);
  other.release();
  assert.equal(entries.size, 1);
  first.release();
  const fresh = await run(d);
  assert.notEqual(fresh.key, first.key);
  first.release();
  assert.equal(entries.size, 1);
  const slot = entries.keys().next().value;
  entries.set(slot, "broken");
  await assert.rejects(run(d));
  await assert.rejects(
    reserveDraft45(
      d,
      false,
      {
        getItem: () => null,
        setItem() {
          throw Error("quota");
        },
      },
      generate,
    ),
  );
});
test("financial cancellation is the pending maker's direct A2 action only",()=>{
 const {financialCancel}=require("@/lib/admin-api/a45-policy");
 const f=fixture("requestProductChange.202").response.data;
 const a={...f,viewer:{...f.viewer,canCancel:true}};
 assert.ok(financialCancel(a,a.maker.staffId));
 for(const patch of [{status:"APPROVED"},{checker:{staffId:id}},{etag:'"999"'},{viewer:{canCancel:false}}])assert.equal(financialCancel({...a,...patch},a.maker.staffId),false);
 assert.equal(financialCancel(a,id),false);
});
