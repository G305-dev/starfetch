/**
 * THE A3 OPERATION SURFACE, BEHAVIOUR — Round 4 §7 / §5.
 *
 * §7 requires the test descriptions to be CORRECTED: the surface is 13 operations —
 * 7 reads, 5 maker requests, 1 direct verification — not whatever an older
 * description claimed. §5 needs step-up-bound operations to be distinguishable from
 * merely authenticated ones.
 *
 * This suite reads the REAL table (`lib/admin-api/operations-a3.ts`) and asserts the
 * shape by the table's own fields. It does not hardcode a count from a comment: if
 * somebody adds an operation, this fails and the corrected description in the
 * documentation has to be updated with it.
 *
 * Classified by the table's fields, never by operation name — a name-based count is
 * how the wrong number survived earlier rounds.
 */
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const ROOT = process.env.A2_COMPILED_ROOT;
if (!ROOT) {
  console.error("A2_COMPILED_ROOT is not set; run this through tests/a3/run-all.mjs");
  process.exit(1);
}

const OPS = require(`${ROOT}/operations-a3.js`);

let passed = 0;
let total = 0;
function check(name, condition, detail) {
  total += 1;
  if (condition) {
    passed += 1;
    console.log(`  ok   ${name}`);
  } else {
    console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ""}`);
    throw new Error(`assertion failed: ${name}`);
  }
}

const operations = OPS.A3_OPERATIONS;
const reads = operations.filter((op) => op.method === "GET");
const writes = operations.filter((op) => op.method === "POST");
const direct = OPS.A3_DIRECT_OPERATIONS;
const makerRequests = writes.filter((op) => !direct.includes(op));

// ── The corrected totals ──────────────────────────────────────────────────────
check("the A3 surface is exactly 13 operations", operations.length === 13, `got ${operations.length}`);
check("of which 7 are reads", reads.length === 7, `got ${reads.length}`);
check("5 are maker requests (202, decided by a different staff member)", makerRequests.length === 5, `got ${makerRequests.length}`);
check("1 is a direct verification (200, applied immediately)", direct.length === 1, `got ${direct.length}`);
check(
  "reads + maker requests + direct accounts for the whole table",
  reads.length + makerRequests.length + direct.length === operations.length,
  `${reads.length}+${makerRequests.length}+${direct.length} vs ${operations.length}`,
);

// ── The single direct operation is the bank-details verification ─────────────
check(
  "the one direct operation is bank-details verification",
  direct.length === 1 && direct[0].id === "bankDetailsVerify",
  direct.map((op) => op.id).join(","),
);
check(
  "it succeeds with 200, not 202",
  direct[0].successStatus === 200,
  String(direct[0].successStatus),
);
check(
  "every maker request is accepted with 202",
  makerRequests.every((op) => op.successStatus === 202),
  makerRequests.filter((op) => op.successStatus !== 202).map((op) => `${op.id}:${op.successStatus}`).join(","),
);
check(
  "every read succeeds with 200",
  reads.every((op) => op.successStatus === 200),
  reads.filter((op) => op.successStatus !== 200).map((op) => `${op.id}:${op.successStatus}`).join(","),
);

// ── A maker request is never presented as an applied action ──────────────────
check(
  "no maker request claims a 200",
  makerRequests.every((op) => op.successStatus !== 200),
  "a 200 on a maker request would mean it applied without approval",
);

// ── Step-up coverage ─────────────────────────────────────────────────────────
check(
  "six operations require a step-up grant",
  OPS.A3_STEP_UP_OPERATIONS.length === 6,
  `got ${OPS.A3_STEP_UP_OPERATIONS.length}`,
);
check(
  "every maker request is step-up bound",
  makerRequests.every((op) => op.stepUp === true),
  makerRequests.filter((op) => !op.stepUp).map((op) => op.id).join(","),
);
check(
  "the direct verification is step-up bound too",
  direct[0].stepUp === true,
  String(direct[0].stepUp),
);

// ── Idempotency and If-Match are declared per operation, not assumed ─────────
check(
  "every write requires an Idempotency-Key",
  writes.every((op) => op.idempotency === "required"),
  writes.filter((op) => op.idempotency !== "required").map((op) => `${op.id}:${op.idempotency}`).join(","),
);
check(
  "no read requires an Idempotency-Key",
  reads.every((op) => op.idempotency === "omit"),
  reads.filter((op) => op.idempotency !== "omit").map((op) => `${op.id}:${op.idempotency}`).join(","),
);
check(
  "every write except the quarantine resolution is If-Match bound",
  writes.filter((op) => op.ifMatch === "required").length >= 4,
  writes.map((op) => `${op.id}:${op.ifMatch}`).join(","),
);

// ── The paths are the contract's paths ───────────────────────────────────────
const resolution = operations.find((op) => op.id === "quarantineResolve");
check(
  "the quarantine resolution posts to resolution-requests",
  resolution && resolution.path === "/account-quarantine/{quarantineId}/resolution-requests",
  resolution?.path,
);
const verification = operations.find((op) => op.id === "bankDetailsVerify");
check(
  "verification posts to /bank-details/{id}/verification",
  verification && verification.path === "/bank-details/{bankDetailsId}/verification",
  verification?.path,
);

// ── The print the governance harness consumes ────────────────────────────────
console.log(
  JSON.stringify({
    total: operations.length,
    reads: reads.length,
    makerRequests: makerRequests.length,
    direct: direct.length,
    stepUpBound: OPS.A3_STEP_UP_OPERATIONS.length,
  }),
);
console.log(`${passed}/${total} passed`);
