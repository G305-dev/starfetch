/** Stage 0 request allow-lists and cross-field safety checks. */
import { operationId051, validRequestSchema051 } from "./a45-contract-051-validate";
import { a45Operation } from "./operations-a45";
import {validSchema45, object45} from "./a45-stage0-validate";
export const MAX_A45_BODY_BYTES=64*1024;
export const A45_STATEMENT_MAX_ROWS=300;
export const A45_FORBIDDEN_FIELDS: readonly string[] = [
  // Banking identifiers staff must never type (§5.5).
  "accountNumber",
  "accountNo",
  "sortCode",
  "iban",
  "swift",
  "bic",
  "routingNumber",
  "bankAccountNumber",
  "bankDetails",
  "destinationAccount",
  // Identity material the console must never collect or relay (§3).
  "bvn",
  "nin",
  "tin",
  "passportNumber",
  "nationalId",
  "dateOfBirth",
  // Trusted authority the browser may never assert (§3).
  "staffId",
  "actorId",
  "actor",
  "role",
  "permissions",
  "isAdmin",
  "approvedBy",
  // Backend-controlled facts that must arrive in headers or from the server only.
  "status",
  "version",
  "etag",
  "journalId",
  "postedAt",
  "entryId",
  "availableActions",
  "totalMinor",
  "balanceMinor",
  "postedDebitMinor",
  "postedCreditMinor",
];

/**
 * Recursively look for a forbidden field.
 *
 * Returns the dotted path of the first hit so the 422 can name it. Recursion matters: an
 * allow-list on top-level keys alone would let `{ note: { accountNumber: "..." } }` through
 * if a row declared `note` as object-valued.
 */
export function findForbiddenField(value: unknown, path = "", depth=0): string | null {
  if(depth>40)return "Excessive nesting";
  if (value === null || typeof value !== "object") return null;
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) {
      const hit = findForbiddenField(value[index], `${path}[${index}]`,depth+1);
      if (hit) return hit;
    }
    return null;
  }
  for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
    const here = path ? `${path}.${key}` : key;
    if (A45_FORBIDDEN_FIELDS.includes(key)) return here;
    const deeper = findForbiddenField(nested, here,depth+1);
    if (deeper) return deeper;
  }
  return null;
}


export const A45_BODY_FIELDS: Readonly<Record<string,readonly string[]>> = {
 productCreate:["name","solutionCode","terms"], productDraftUpdate:["name","terms"],
 productChangeRequest:["action","reason","productTermVersionId","terms"],
 investmentPrepare:["accountId","productId","productTermVersionId","requestedAmountMinor","currency"],
 investmentChangeRequest:["action","reason","reasonCode","principalMinor","quoteHash","option","targetTermVersionId","consent","rolloverPrincipalMinor"],
 maturityChangeRequest:["action","reason"],
 interestPeriodChangeRequest:["action","reason"],
 moneyFlowVerify:["approvalRequestId","requestPayloadHash","reason"],
 transactionPrepare:["accountId","type","amountMinor","currency","note"],
 transactionChangeRequest:["action","reason","outcome","evidence","failureCode","evidenceReference","reasonCode"],
 financeStatementImport:["sourceLabel","currency","periodFrom","periodTo","lines"],
 financeReconciliationChangeRequest:["action","reason","transactionId","resolutionCode"],
 financeAdjustmentRequest:["currency","reason","reasonCode","evidenceReference","lines"],
};
export const positiveMinor = (v:unknown):v is string => typeof v==="string" && /^[1-9][0-9]{0,14}$/.test(v);
export const maskedReference = (v:unknown):v is string => typeof v==="string" && /^\*{3,}[A-Za-z0-9]{1,4}$/.test(v);
type BodyVerdict={ok:true}|{ok:false;problem:string};
const bad=(problem:string):BodyVerdict=>({ok:false,problem});

export function validateA45Body(operationId:string,body:Record<string,unknown>):BodyVerdict {
  const op=a45Operation(operationId);
  const contractId=op && operationId051(op.method,op.path);
  if (!Object.hasOwn(A45_BODY_FIELDS,operationId) || !object45(body) || findForbiddenField(body) || !contractId) return bad("Undeclared or forbidden field.");
  if (!validRequestSchema051(contractId,body)) return bad("The request does not match the 0.5.1 contract.");
  if (new TextEncoder().encode(JSON.stringify(body)).length > MAX_A45_BODY_BYTES) return bad("Request exceeds 64 KiB.");
  if (typeof body.reason==="string" && body.reason.trim().length<8) return bad("Enter at least eight characters for the reason.");
  if(body.action==="INVESTMENT_ROLLOVER"){
    const custom=body.option==="CUSTOM_PARTIAL_PRINCIPAL";
    if(custom?!positiveMinor(body.rolloverPrincipalMinor):Object.hasOwn(body,"rolloverPrincipalMinor"))return bad("Rollover principal is required only for a custom partial rollover.");
  }
  if (object45(body.terms)) {
    const t=body.terms;
    if (typeof t.maxAmountMinor==="string" && typeof t.minAmountMinor==="string" && BigInt(t.maxAmountMinor)<BigInt(t.minAmountMinor)) return bad("The maximum is below the minimum.");
    if (body.solutionCode==="FIXED_NOTE" && (t.tenorDays==null || t.annualRateBps==null || t.calculationPolicyCode==null)) return bad("Fixed Note requires tenor, rate and a calculation policy.");
  }
  if (operationId==="financeStatementImport") {
    const lines=body.lines as Record<string,unknown>[];
    if (String(body.periodFrom)>String(body.periodTo)) return bad("Enter a valid statement period.");
    if (new Set(lines.map(v=>v.lineNo)).size!==lines.length) return bad("Duplicate line number.");
    if (lines.some(v=>String(v.valueDate)<String(body.periodFrom)||String(v.valueDate)>String(body.periodTo))) return bad("Line dates must fall inside the statement period.");
  }
  if (operationId==="financeAdjustmentRequest"){
    const lines=body.lines as Record<string,unknown>[];
    if (lines.reduce((a,x)=>a+(x.direction==="DEBIT"?1n:-1n)*BigInt(String(x.amountMinor)),0n)!==0n) return bad("Ledger debits and credits must balance.");
    if(new Set(lines.map(x=>x.ledgerAccountCode)).size<2) return bad("Use the two permitted ledger accounts.");
  }
  if(body.action==="TRANSACTION_SETTLE" && object45(body.evidence) && body.evidence.currency!=="NGN")return bad("Only NGN is supported.");
  return {ok:true};
}
export function operationHasBody(id:string){return Object.hasOwn(A45_BODY_FIELDS,id);}
