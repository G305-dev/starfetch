import { createRequire } from "node:module";
import { join } from "node:path";

const require = createRequire(import.meta.url);
const ROOT = process.env.A2_COMPILED_ROOT;
if (!ROOT) {
  console.error("A2_COMPILED_ROOT is not set; run this through tests/a2/run-all.mjs");
  process.exit(1);
}
const { classifyA2Error } = require(join(ROOT, "a2-errors.js"));
const r=[];const t=(n,c)=>r.push([c?"PASS":"FAIL",n]);

// The exact defect: a stale version must be a REFETCH, carrying currentVersion.
const stale = classifyA2Error(409,{error:{code:"RESOURCE_VERSION_STALE",message:"stale",context:{currentVersion:7}}});
t("RESOURCE_VERSION_STALE is refetch-class", stale.kind==="refetch");
t("RESOURCE_VERSION_STALE keeps currentVersion", stale.currentVersion===7);

const req = classifyA2Error(428,{error:{code:"PRECONDITION_REQUIRED"}});
t("PRECONDITION_REQUIRED is refetch-class", req.kind==="refetch");

const exp = classifyA2Error(409,{error:{code:"APPROVAL_EXPIRED",context:{status:"EXPIRED"}}});
t("APPROVAL_EXPIRED carries status", exp.status==="EXPIRED");

// A reused key is terminal for THIS intent: the same key must never be resent, and
// starting over is the only remedy. It is mapped `rejected` so no caller loops.
const reuse = classifyA2Error(422,{error:{code:"IDEMPOTENCY_KEY_REUSED"}});
t("IDEMPOTENCY_KEY_REUSED forbids same-intent retry", reuse.retrySameIntent!==true);
t("IDEMPOTENCY_KEY_REUSED tells operator to start over", /start the action again/i.test(reuse.action||""));

const conflic = classifyA2Error(422,{error:{code:"ROLE_CONFLICT",context:{conflicts:["A","B"]}}});
t("ROLE_CONFLICT keeps conflicts", Array.isArray(conflic.conflicts)&&conflic.conflicts.length===2);

const noChk = classifyA2Error(409,{error:{code:"NO_ELIGIBLE_CHECKER",context:{independentAuthorization:"AVAILABLE",independentAuthorizers:2}}});
t("NO_ELIGIBLE_CHECKER is 409/refetch-or-conflict, not crash", !!noChk.code);

const rl = classifyA2Error(429,{error:{code:"RATE_LIMITED"}},30);
t("RATE_LIMITED carries retryAfterSeconds", rl.retryAfterSeconds===30);
t("RATE_LIMITED is rate-limited kind", rl.kind==="rate-limited");

// Step-up failures are their own class: the remedy is to RE-AUTHENTICATE, not to
// treat the action as forbidden. Collapsing them into `rejected` would tell an
// eligible operator they lack permission when they only need a fresh token.
const su = classifyA2Error(403,{error:{code:"STEP_UP_INVALID"}});
t("STEP_UP_INVALID is restart-step-up", su.kind==="restart-step-up");
const suR = classifyA2Error(403,{error:{code:"STEP_UP_REQUIRED"}});
t("STEP_UP_REQUIRED is restart-step-up", suR.kind==="restart-step-up");
t("STEP_UP_* is not silently retryable", suR.retrySameIntent!==true);

// message must never leak a raw backend string
const leak = classifyA2Error(500,{error:{code:"INTERNAL",message:"pg: connection to 10.0.0.5 failed"}});
t("no raw backend message leaks", !leak.message.includes("10.0.0.5"));
t("unmapped 500 is retry-later", leak.kind==="retry-later");

/*
 * ── AN UNREACHABLE BACKEND IS NOT A DISABLED FEATURE ─────────────────────────
 *
 * A2-33's first screenshot showed a cancellation whose response was lost rendering
 * "Feature is not enabled yet. No changes were made." against a write that had, in
 * fact, committed. That is the most dangerous copy in the portal: it tells the
 * operator the request definitely did not happen, so they repeat it.
 */
{
  const v504 = classifyA2Error(504, null);
  t("a 504 is retry-later (⇒ uncertain), not feature-unavailable", v504.kind === "retry-later");
  t("a 504 keeps its status visible as HTTP_504", v504.code === "HTTP_504");

  const feature = classifyA2Error(503, { error: { code: "FEATURE_UNAVAILABLE", message: "x" } });
  t("503 FEATURE_UNAVAILABLE stays feature-unavailable (definitive for a read)", feature.kind === "feature-unavailable");

  const retryLater = classifyA2Error(500, null);
  // Check BOTH fields: the reassurance could hide in either, and it did — the COPY
  // table's `action` said "No changes were made" for feature-unavailable.
  const both = (v) => `${v.message} ${v.action ?? ""}`;
  t("an uncertain outcome never claims no changes were made", !/no changes were made/i.test(both(retryLater)));
  t("an uncertain outcome says the request may or may not have been applied", /may or may not/i.test(retryLater.message));
  t("a genuinely unavailable feature still states nothing was changed", /no changes were made/i.test(both(feature)));
}

for(const [a,b] of r) console.log(a.padEnd(5),b);
const f=r.filter(([a])=>a==="FAIL").length;
console.log(`\n${r.length-f}/${r.length} passed`);process.exit(f?1:0);
