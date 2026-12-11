/**
 * SESSION GROUPING, BEHAVIOUR — §8.2.
 *
 * The defect was a card headed "Active sessions" that listed session HISTORY, and a
 * status of "Active" inferred from a null `endedAt`. These cases execute the
 * classifier directly.
 */
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const ROOT = process.env.A2_COMPILED_ROOT;
if (!ROOT) {
  console.error("A2_COMPILED_ROOT is not set; run this through tests/a2/run-all.mjs");
  process.exit(1);
}
const G = require(`${ROOT}/session-groups.js`);

let passed = 0;
let total = 0;
function check(name, condition, detail) {
  total += 1;
  if (condition) { passed += 1; console.log(`  ok   ${name}`); }
  else { console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ""}`); throw new Error(name); }
}

const base = { current: false, createdAt: "2026-11-01T09:00:00Z", endedAt: null, endReason: null };

console.log("── session grouping ──");

// ── Positive evidence of liveness ──────────────────────────────────────────
{
  const live = G.classifySession(base);
  check("no end time and no end reason is ACTIVE", live.group === "ACTIVE");
  check("and it is reported live", live.live === true);
  check("its label is not the word Active", live.label !== "Active");
}
{
  const cur = G.classifySession({ ...base, current: true });
  check("current is its own group", cur.group === "CURRENT");
  check("current is live", cur.live === true);
}

// ── THE REGRESSION: a revoked session with no endedAt is NOT active ───────
{
  const revoked = G.classifySession({ ...base, endedAt: null, endReason: "REVOKED" });
  check("a REVOKED session with a null endedAt is REVOKED", revoked.group === "REVOKED", `got ${revoked.group}`);
  check("and is not live", revoked.live === false);
  check("and is not labelled Active", revoked.label !== "Active");
}
{
  // The old function's exact failure: endedAt null, unknown reason.
  const unknownReason = G.classifySession({ ...base, endedAt: null, endReason: "SOMETHING_NEW" });
  check("an unrecognised end reason is ENDED, not ACTIVE", unknownReason.group === "ENDED", `got ${unknownReason.group}`);
  check("the raw code is shown", unknownReason.label.includes("SOMETHING_NEW"));
  check("it is not live", unknownReason.live === false);
}

// ── The three specific end reasons ────────────────────────────────────────
{
  check("IDLE_TIMEOUT is EXPIRED", G.classifySession({ ...base, endedAt: "2026-11-01T10:00:00Z", endReason: "IDLE_TIMEOUT" }).group === "EXPIRED");
  check("ABSOLUTE_TIMEOUT is EXPIRED", G.classifySession({ ...base, endedAt: "2026-11-01T10:00:00Z", endReason: "ABSOLUTE_TIMEOUT" }).group === "EXPIRED");
  check("REVOKED is REVOKED", G.classifySession({ ...base, endedAt: "2026-11-01T10:00:00Z", endReason: "REVOKED" }).group === "REVOKED");
  check("LOGOUT is ENDED", G.classifySession({ ...base, endedAt: "2026-11-01T10:00:00Z", endReason: "LOGOUT" }).group === "ENDED");
  check("RECOVERY_RESTRICTED is ENDED", G.classifySession({ ...base, endedAt: "2026-11-01T10:00:00Z", endReason: "RECOVERY_RESTRICTED" }).group === "ENDED");
  // endedAt with NO reason
  check("an end time with no reason is ENDED", G.classifySession({ ...base, endedAt: "2026-11-01T10:00:00Z" }).group === "ENDED");
}

// ── A contradiction is surfaced, not resolved by guessing ─────────────────
{
  const contradictory = G.classifySession({ ...base, current: true, endedAt: "2026-11-01T10:00:00Z" });
  check("current + endedAt is UNKNOWN", contradictory.group === "UNKNOWN");
  check("its liveness is unknown, not guessed", contradictory.live === null);
}

// ── Grouping and the live count ───────────────────────────────────────────
{
  const rows = [
    { ...base, current: true },
    { ...base },
    { ...base, endedAt: "2026-11-01T10:00:00Z", endReason: "LOGOUT" },
    { ...base, endedAt: "2026-11-01T10:00:00Z", endReason: "IDLE_TIMEOUT" },
    { ...base, current: true, endedAt: "2026-11-01T11:00:00Z" },
  ];
  const g = G.groupSessions(rows);
  check("the current session is grouped", g.current.length === 1);
  check("one other session is active", g.active.length === 1);
  check("two have ended", g.ended.length === 2);
  check("one is unknown", g.unknown.length === 1);
  check("liveCount counts current + active only", g.liveCount === 2, `got ${g.liveCount}`);
  check("more than one current is detected", g.multipleCurrent === false);
  check("every row is accounted for", g.current.length + g.active.length + g.ended.length + g.unknown.length === rows.length);
}
{
  const g = G.groupSessions([{ ...base, current: true }, { ...base, current: true }]);
  check("two current sessions are flagged", g.multipleCurrent === true);
  check("the warning is non-null", G.multipleCurrentWarning(g) !== null);
  check("the warning tells the operator not to rely on either row", /report this/i.test(G.multipleCurrentWarning(g)));
}
{
  const g = G.groupSessions([{ ...base, current: true }]);
  check("one current is not flagged", g.multipleCurrent === false);
  check("the warning is null", G.multipleCurrentWarning(g) === null);
}

// ── The heading no longer claims everything is active ─────────────────────
{
  const h = G.sessionPanelHeading();
  check("the heading says history", /history/i.test(h.title), h.title);
  check("the heading does not say 'Active sessions'", !/^active sessions$/i.test(h.title));
  check("the description says only live sessions are signed in", /only sessions marked as live/i.test(h.description));
}

// ── The summary counts, and handles zero ──────────────────────────────────
{
  check("zero live reads plainly", /no session is currently/i.test(G.sessionSummary(G.groupSessions([{ ...base, endedAt: "2026-11-01T10:00:00Z", endReason: "LOGOUT" }]))));
  check("one live reads in the singular", /^1 session is currently/i.test(G.sessionSummary(G.groupSessions([{ ...base, current: true }]))));
  check("two live read in the plural", /^2 sessions are currently/i.test(G.sessionSummary(G.groupSessions([{ ...base, current: true }, { ...base }]))));
}

// ── Every classification carries a tone the pill understands ──────────────
{
  const samples = [
    { ...base, current: true },
    { ...base },
    { ...base, endedAt: "2026-11-01T10:00:00Z", endReason: "IDLE_TIMEOUT" },
    { ...base, endedAt: "2026-11-01T10:00:00Z", endReason: "REVOKED" },
    { ...base, endedAt: "2026-11-01T10:00:00Z", endReason: "LOGOUT" },
    { ...base, current: true, endedAt: "2026-11-01T10:00:00Z" },
  ];
  const tones = new Set(["positive", "neutral", "caution", "warning"]);
  for (const s of samples) {
    const c = G.classifySession(s);
    check(`tone for ${c.group} is valid`, tones.has(c.tone), c.tone);
    check(`explanation for ${c.group} is non-empty`, typeof c.explanation === "string" && c.explanation.length > 10);
  }
}

console.log(`\n${passed}/${total} passed`);
