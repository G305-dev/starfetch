// Unit tests for the pure monitor library (no database). Run: node --test scripts/admin-authz-monitor-lib.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { batchName, buildBatch, canonical, checkExport, checkHead, compareWithDb, headOf, parseHead, sha256, ZERO_HASH } from './admin-authz-monitor-lib.mjs';

const T0 = Date.parse('2026-12-01T10:00:00.000Z');
const rec = (seq, over = {}) =>
  canonical({ seq, recordedAt: new Date(T0 + seq * 1000), tableName: 'staff_sessions', operation: 'I', rowId: `row-${seq}`, dbUser: 'starfetch_app', kid: 'k1', mac: `m${seq}`.padEnd(64, '0'), entryHash: `h${seq}`.padEnd(64, '0'), ...over });
const dbOf = (...rs) => new Map(rs.map((r) => [r.seq, r]));

/** Simulates repeated monitor runs against an in-memory destination. */
function runOnce(files, db, snapshotAt, lateWindowMs = 900e3) {
  const exp = checkExport(files);
  const cmp = compareWithDb(exp.records, db, { lastSnapshotAt: exp.last.snapshotAt, lateWindowMs });
  if (cmp.toExport.length) {
    const batch = exp.last.batch + 1;
    files.set(batchName(batch), buildBatch({ batch, prevText: exp.last.text, snapshotAt, records: cmp.toExport }));
  }
  return { findings: [...exp.findings, ...cmp.findings], exported: cmp.toExport.map((r) => r.seq), late: cmp.late };
}

test('repeated runs: first run exports everything, later runs export only new entries; chain links each batch to the previous one', () => {
  const files = new Map();
  const db = dbOf(rec(1), rec(2), rec(3));
  assert.deepEqual(runOnce(files, db, T0 + 10e3), { findings: [], exported: ['1', '2', '3'], late: [] });
  assert.deepEqual(runOnce(files, db, T0 + 20e3), { findings: [], exported: [], late: [] });
  assert.equal(files.size, 1);
  db.set('4', rec(4));
  assert.deepEqual(runOnce(files, db, T0 + 30e3), { findings: [], exported: ['4'], late: [] });
  const h2 = JSON.parse(files.get(batchName(2)).split('\n')[0]);
  assert.equal(h2.prev, sha256(files.get(batchName(1))));
  assert.equal(JSON.parse(files.get(batchName(1)).split('\n')[0]).prev, ZERO_HASH);
});

test('late commit: an entry with a LOWER seq that becomes visible after a higher seq was exported is exported next run (not skipped)', () => {
  const files = new Map();
  const db = dbOf(rec(1), rec(3)); // seq 2 still uncommitted
  assert.deepEqual(runOnce(files, db, T0 + 10e3).exported, ['1', '3']);
  db.set('2', rec(2)); // commits now; recordedAt (T0+2s) is before the previous snapshot, within the window
  const r = runOnce(files, db, T0 + 20e3);
  assert.deepEqual(r, { findings: [], exported: ['2'], late: ['2'] });
  assert.deepEqual([...checkExport(files).records.keys()].sort(), ['1', '2', '3']);
  assert.deepEqual(runOnce(files, db, T0 + 30e3).exported, []);
});

test('a "late" entry recorded long before the previous snapshot is reported (retroactive insertion)', () => {
  const files = new Map();
  const db = dbOf(rec(1), rec(3));
  runOnce(files, db, T0 + 3600e3);
  db.set('2', rec(2)); // recorded at T0+2s, previous snapshot T0+1h → outside a 15 min window
  const r = runOnce(files, db, T0 + 3700e3);
  assert.deepEqual(r.exported, ['2']);
  assert.deepEqual(r.findings.map((f) => [f.finding, f.seq]), [['LATE_ENTRY_OUTSIDE_WINDOW', '2']]);
});

test('historical comparison: a deleted or rewritten exported entry is reported on every run, field by field', () => {
  const files = new Map();
  const db = dbOf(rec(1), rec(2), rec(3));
  runOnce(files, db, T0 + 10e3);
  db.delete('2');
  db.set('3', rec(3, { dbUser: 'starfetch_admin_cli', entryHash: 'f'.repeat(64) })); // internally consistent rewrite
  for (let i = 0; i < 2; i += 1) {
    const r = runOnce(files, db, T0 + 20e3 + i);
    assert.deepEqual(r.exported, []);
    assert.deepEqual(r.findings.map((f) => [f.finding, f.seq, f.fields ?? null]), [
      ['EXPORTED_ENTRY_MISSING', '2', null],
      ['EXPORTED_ENTRY_ALTERED', '3', ['dbUser', 'entryHash']],
    ]);
  }
});

test('export integrity: an edited record, a removed middle batch, a broken prev link and a duplicate seq are all reported', () => {
  const files = new Map();
  const db = dbOf(rec(1));
  runOnce(files, db, T0 + 1e3);
  db.set('2', rec(2));
  runOnce(files, db, T0 + 2e3);
  db.set('3', rec(3));
  runOnce(files, db, T0 + 3e3);
  assert.deepEqual(checkExport(files).findings, []);
  // (a) an edited record in batch 2
  const edited = new Map(files);
  edited.set(batchName(2), files.get(batchName(2)).replace('row-2', 'row-X'));
  const a = runOnce(edited, db, T0 + 4e3);
  assert.deepEqual(a.findings.map((f) => f.finding).sort(), ['EXPORTED_ENTRY_ALTERED', 'EXPORT_CHAIN_BROKEN', 'EXPORT_FILE_ALTERED']);
  // (b) batch 2 removed: gap + broken link reported; its entry is re-exported, not lost
  const removed = new Map(files);
  removed.delete(batchName(2));
  const b = runOnce(removed, db, T0 + 5e3);
  assert.ok(b.findings.some((f) => f.finding === 'EXPORT_CHAIN_BROKEN' && /missing/.test(f.detail)));
  assert.deepEqual(b.exported, ['2']);
  // (c) duplicate seq: a forged batch re-stating an already exported record
  const dup = new Map(files);
  dup.set(batchName(4), buildBatch({ batch: 4, prevText: files.get(batchName(3)), snapshotAt: T0 + 6e3, records: [rec(1)] }));
  assert.deepEqual(checkExport(dup).findings.map((f) => [f.finding, f.seq]), [['EXPORT_DUPLICATE_SEQ', '1']]);
  // (d) unparsable header
  const bad = new Map(files);
  bad.set(batchName(1), `not-json\n${files.get(batchName(1)).split('\n').slice(1).join('\n')}`);
  assert.ok(checkExport(bad).findings.some((f) => f.finding === 'EXPORT_FILE_ALTERED' && f.batch === 1));
});

test('canonical form: database rows (Date, bigint, CHAR padding) and exported JSON compare equal', () => {
  const fromDb = canonical({ seq: 7n, recordedAt: new Date(T0), tableName: 'staff_accounts', operation: 'U', rowId: 'r', dbUser: 'u', kid: 'k', mac: 'a'.repeat(64), entryHash: 'b'.repeat(64) });
  const fromJson = canonical(JSON.parse(JSON.stringify(fromDb)));
  assert.deepEqual(fromJson, fromDb);
  assert.equal(fromDb.seq, '7');
});

test('truncation: removing the newest batch (or everything) is invisible to the chain but detected against the previous exportHead', () => {
  const files = new Map();
  const db = dbOf(rec(1));
  runOnce(files, db, T0 + 1e3);
  db.set('2', rec(2));
  runOnce(files, db, T0 + 2e3);
  const head = headOf(batchName(2), files.get(batchName(2)));
  assert.deepEqual(checkHead(files, parseHead(`${head.batch}:${head.sha256}`)), []);
  const truncated = new Map(files);
  truncated.delete(batchName(2));
  assert.deepEqual(checkExport(truncated).findings, []); // the chain alone cannot see it
  assert.deepEqual(checkHead(truncated, head).map((f) => f.finding), ['EXPORT_TRUNCATED']);
  assert.deepEqual(checkHead(new Map(), head).map((f) => f.finding), ['EXPORT_TRUNCATED']);
  const replaced = new Map(files);
  replaced.set(batchName(2), buildBatch({ batch: 2, prevText: files.get(batchName(1)), snapshotAt: T0 + 9e3, records: [rec(2)] }));
  assert.deepEqual(checkHead(replaced, head).map((f) => f.detail), ['expected head batch differs']);
  assert.throws(() => parseHead('2:xyz'), /--expect-head/);
});

// ── A7 outbox aggregates ────────────────────────────────────────────────────────────────────────────────────────
import { A7_STAT_FIELDS, evaluateA7, normaliseA7Stats } from './admin-authz-monitor-lib.mjs';
const clean = () => Object.fromEntries(A7_STAT_FIELDS.map((f) => [f, f === 'lastAttemptSeconds' ? null : 0n]));

test('A7: a healthy outbox (BigInt row from the database) has no findings; recent work within thresholds is fine', () => {
  assert.deepEqual(evaluateA7(clean()).findings, []);
  const busy = { ...clean(), deliveriesDue: 40n, oldestDueSeconds: 120n, sending: 4n, failed24h: 3n, failedTotal: 9n, requestsDispatching: 1n, oldestDispatchingSeconds: 60n, scheduledOverdue: 1n, oldestOverdueSeconds: 30n, lastAttemptSeconds: 5n };
  const r = evaluateA7(busy);
  assert.deepEqual(r.findings, []);
  assert.equal(r.stats.deliveriesDue, 40);
  assert.equal(r.stats.lastAttemptSeconds, 5);
});

test('A7: every failure class is detected, with redacted numeric values only', () => {
  const bad = { ...clean(), deliveriesDue: 2n, oldestDueSeconds: 901n, sendingLeaseExpired: 1n, failed24h: 11n, uncertain24h: 1n, requestsHeld: 2n,
    requestsDispatching: 1n, oldestDispatchingSeconds: 3601n, scheduledOverdue: 1n, oldestOverdueSeconds: 1000n, openAttemptsOrphaned: 1n,
    acceptedWithoutAttempt: 1n, messagesWithoutDelivery: 1n, completedCountMismatch: 1n, marketingEmailHandedOver: 1n };
  const names = evaluateA7(bad).findings.map((x) => x.finding);
  assert.deepEqual(names, ['A7_BACKLOG_STALE', 'A7_LEASES_EXPIRED', 'A7_FAILED_24H', 'A7_UNCERTAIN_24H', 'A7_REQUESTS_HELD', 'A7_FANOUT_STALLED',
    'A7_SCHEDULER_STALE', 'A7_EVIDENCE_OPEN_ATTEMPT_ORPHANED', 'A7_EVIDENCE_ACCEPTED_WITHOUT_ATTEMPT', 'A7_EVIDENCE_MESSAGE_WITHOUT_DELIVERY',
    'A7_EVIDENCE_RECIPIENT_COUNT_MISMATCH', 'A7_MARKETING_EMAIL_HANDED_OVER']);
  for (const x of evaluateA7(bad).findings) for (const v of Object.values(x)) assert.ok(typeof v === 'string' ? /^A7_[A-Z0-9_]+$/.test(v) : Number.isInteger(v));
});

test('A7: thresholds are boundaries (equal is fine, one more is a finding) and can be tightened', () => {
  const edge = { ...clean(), deliveriesDue: 1n, oldestDueSeconds: 900n, failed24h: 10n };
  assert.deepEqual(evaluateA7(edge).findings, []);
  assert.deepEqual(evaluateA7(edge, { maxFailed24h: 0 }).findings.map((x) => x.finding), ['A7_FAILED_24H']);
  // An old age with nothing due is not a backlog.
  assert.deepEqual(evaluateA7({ ...clean(), oldestDueSeconds: 99999n }).findings, []);
});

test('A7: malformed rows fail closed (missing / negative / fractional / unknown columns)', () => {
  assert.throws(() => normaliseA7Stats(null), /no row/);
  const missing = clean();
  delete missing.deliveriesDue;
  assert.throws(() => normaliseA7Stats(missing), /deliveriesDue missing/);
  assert.throws(() => normaliseA7Stats({ ...clean(), failed24h: -1 }), /non-negative integer/);
  assert.throws(() => normaliseA7Stats({ ...clean(), failed24h: 1.5 }), /non-negative integer/);
  assert.throws(() => normaliseA7Stats({ ...clean(), recipientEmail: 'x' }), /unexpected columns/);
});
