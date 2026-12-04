// A2-FAS monitoring correction: pure functions of the independent ledger monitor (no I/O, no database).
//
// Export format: one immutable object per batch, `batch-<NNNNNNNNNN>.ndjson`.
//   line 1   header {type, v, batch, prev, snapshotAt, entries, minSeq, maxSeq, recordsSha256}
//            prev          = SHA-256 of the previous batch object's bytes (64 zeros for batch 1): a hash chain
//            recordsSha256 = SHA-256 of the record lines (everything after the header line)
//            snapshotAt    = database time of the run's REPEATABLE READ snapshot
//   line 2…  one ledger record per line {seq, recordedAt, tableName, operation, rowId, dbUser, kid, mac, entryHash}
//
// Completeness does not rely on a sequence high-water mark: every run compares the FULL set of ledger entries visible
// in its snapshot with the FULL set of exported records, so an entry whose transaction committed after a higher
// sequence number had been exported (late commit) is exported by the next run instead of being skipped for ever.
// Historical comparison: every exported record is compared field by field with the database's current entry.
import { createHash } from 'node:crypto';

export const EXPORT_TYPE = 'starfetch.admin-authz-ledger-export';
export const ZERO_HASH = '0'.repeat(64);
export const BATCH_RE = /^batch-(\d{10})\.ndjson$/;
export const RECORD_FIELDS = ['seq', 'recordedAt', 'tableName', 'operation', 'rowId', 'dbUser', 'kid', 'mac', 'entryHash'];

export const sha256 = (s) => createHash('sha256').update(s, 'utf8').digest('hex');
export const batchName = (n) => `batch-${String(n).padStart(10, '0')}.ndjson`;

/** Canonical, comparable form of a ledger row (database row or exported record). */
export function canonical(r) {
  return {
    seq: String(r.seq),
    recordedAt: new Date(r.recordedAt).toISOString(),
    tableName: String(r.tableName),
    operation: String(r.operation).trim(),
    rowId: String(r.rowId),
    dbUser: String(r.dbUser),
    kid: String(r.kid),
    mac: String(r.mac).trim(),
    entryHash: String(r.entryHash).trim(),
  };
}

/** Builds the bytes of batch `batch` (records must be canonical, ascending seq). */
export function buildBatch({ batch, prevText, snapshotAt, records }) {
  const body = records.map((r) => JSON.stringify(r)).join('\n') + '\n';
  const seqs = records.map((r) => BigInt(r.seq));
  const header = {
    type: EXPORT_TYPE,
    v: 1,
    batch,
    prev: prevText === null ? ZERO_HASH : sha256(prevText),
    snapshotAt: new Date(snapshotAt).toISOString(),
    entries: records.length,
    minSeq: String(seqs.reduce((a, b) => (b < a ? b : a))),
    maxSeq: String(seqs.reduce((a, b) => (b > a ? b : a))),
    recordsSha256: sha256(body),
  };
  return `${JSON.stringify(header)}\n${body}`;
}

/**
 * Verifies the exported objects themselves and returns the exported record set.
 * files: Map<name, text> of every `batch-*.ndjson` object in the destination.
 * Findings: EXPORT_FILE_ALTERED (header/hash/count/record mismatch or unparsable), EXPORT_CHAIN_BROKEN (prev link or
 * numbering gap: a missing or substituted batch), EXPORT_DUPLICATE_SEQ.
 */
export function checkExport(files) {
  const findings = [];
  const records = new Map(); // seq → { rec, batch }
  const nums = [...files.keys()].map((n) => BATCH_RE.exec(n)).filter(Boolean).map((m) => Number(m[1])).sort((a, b) => a - b);
  let prevText = null;
  let expected = 1;
  let last = { batch: 0, text: null, snapshotAt: null };
  for (const n of nums) {
    const name = batchName(n);
    const text = files.get(name);
    if (n !== expected) findings.push({ finding: 'EXPORT_CHAIN_BROKEN', batch: n, detail: `batch ${expected}${n - 1 > expected ? `…${n - 1}` : ''} missing` });
    expected = n + 1;
    const nl = text.indexOf('\n');
    let header = null;
    try {
      header = JSON.parse(text.slice(0, nl));
    } catch {
      /* reported below */
    }
    const body = nl >= 0 ? text.slice(nl + 1) : '';
    if (!header || header.type !== EXPORT_TYPE || header.v !== 1 || header.batch !== n) {
      findings.push({ finding: 'EXPORT_FILE_ALTERED', batch: n, detail: 'header missing or invalid' });
    } else {
      const wantPrev = prevText === null ? ZERO_HASH : sha256(prevText);
      if (header.prev !== wantPrev) findings.push({ finding: 'EXPORT_CHAIN_BROKEN', batch: n, detail: 'prev hash does not match the preceding batch' });
      if (header.recordsSha256 !== sha256(body)) findings.push({ finding: 'EXPORT_FILE_ALTERED', batch: n, detail: 'record hash mismatch' });
    }
    const lines = body.split('\n').filter((l) => l.length > 0);
    if (header && header.entries !== lines.length) findings.push({ finding: 'EXPORT_FILE_ALTERED', batch: n, detail: 'entry count mismatch' });
    for (const line of lines) {
      let rec;
      try {
        rec = canonical(JSON.parse(line));
      } catch {
        findings.push({ finding: 'EXPORT_FILE_ALTERED', batch: n, detail: 'unparsable record' });
        continue;
      }
      if (records.has(rec.seq)) {
        findings.push({ finding: 'EXPORT_DUPLICATE_SEQ', batch: n, seq: rec.seq, detail: `also in batch ${records.get(rec.seq).batch}` });
        continue;
      }
      records.set(rec.seq, { rec, batch: n });
    }
    prevText = text;
    last = { batch: n, text, snapshotAt: header?.snapshotAt ?? null };
  }
  return { records, findings, last };
}

/**
 * Compares the exported records with the database ledger visible in this run's snapshot.
 * db: Map<seq, canonical record>. lastSnapshotAt: snapshot time of the newest batch (or null).
 * Returns the entries to export (never exported yet, ascending), the late ones among them, and findings:
 *   EXPORTED_ENTRY_MISSING  — exported earlier, no longer in the database (deleted)
 *   EXPORTED_ENTRY_ALTERED  — exported earlier, the database now holds different values (rewritten)
 *   LATE_ENTRY_OUTSIDE_WINDOW — a not-yet-exported entry below an already exported seq whose recordedAt is more than
 *     lateWindowMs before the previous run's snapshot: a legitimate late commit means a transaction stayed open that
 *     long, so this indicates an entry inserted retroactively (or a stalled transaction) and is investigated.
 */
export function compareWithDb(exported, db, { lastSnapshotAt, lateWindowMs }) {
  const findings = [];
  for (const [seq, { rec, batch }] of exported) {
    const cur = db.get(seq);
    if (!cur) {
      findings.push({ finding: 'EXPORTED_ENTRY_MISSING', seq, batch, tableName: rec.tableName, rowId: rec.rowId });
      continue;
    }
    const fields = RECORD_FIELDS.filter((f) => cur[f] !== rec[f]);
    if (fields.length) findings.push({ finding: 'EXPORTED_ENTRY_ALTERED', seq, batch, tableName: rec.tableName, rowId: rec.rowId, fields });
  }
  let maxExported = -1n;
  for (const seq of exported.keys()) if (BigInt(seq) > maxExported) maxExported = BigInt(seq);
  const toExport = [...db.values()].filter((r) => !exported.has(r.seq)).sort((a, b) => (BigInt(a.seq) < BigInt(b.seq) ? -1 : 1));
  const late = toExport.filter((r) => BigInt(r.seq) < maxExported).map((r) => r.seq);
  if (lastSnapshotAt) {
    const limit = new Date(lastSnapshotAt).getTime() - lateWindowMs;
    for (const r of toExport) {
      if (BigInt(r.seq) < maxExported && new Date(r.recordedAt).getTime() < limit) {
        findings.push({ finding: 'LATE_ENTRY_OUTSIDE_WINDOW', seq: r.seq, tableName: r.tableName, rowId: r.rowId, recordedAt: r.recordedAt });
      }
    }
  }
  return { toExport, late, findings };
}

/** Parses `--expect-head <batch>:<sha256>` (the exportHead of the previous run, kept OUTSIDE the destination). */
export function parseHead(v) {
  const m = /^(\d{1,10}):([0-9a-f]{64})$/.exec(String(v ?? ''));
  if (!m) throw new Error('--expect-head must be <batch>:<sha256 hex> (the exportHead of the previous run)');
  return { batch: Number(m[1]), sha256: m[2] };
}

/**
 * The hash chain proves every batch up to the newest one present, but cannot show that the NEWEST batches (or the
 * whole destination) were removed. The previous run's exportHead, retained outside the destination by the scheduler,
 * closes that: EXPORT_TRUNCATED when that batch is no longer present byte-identical.
 */
export function checkHead(files, expectHead) {
  if (!expectHead) return [];
  const text = files.get(batchName(expectHead.batch));
  if (text !== undefined && sha256(text) === expectHead.sha256) return [];
  return [{ finding: 'EXPORT_TRUNCATED', batch: expectHead.batch, detail: text === undefined ? 'expected head batch is missing' : 'expected head batch differs' }];
}

export function headOf(name, text) {
  return text === null ? null : { batch: Number(BATCH_RE.exec(name)[1]), sha256: sha256(text) };
}
