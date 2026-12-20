#!/usr/bin/env node
/**
 * Operational closeout — offline helper (no network, no database): prints the approvedValueSha256 that
 * public.a4a5_release_value_sha256(value) stores for a release decision value, i.e. SHA-256 hex of the jsonb text form
 * (keys ordered by length then bytes, ", " and ": " separators). Use it to pin { effectiveVersion, approvedValueSha256 }
 * in A4A5_RELEASE_PINS and to dry-run a POL-13 opening-position or POL-26 remittance value before the owner records it.
 *
 * Usage: node scripts/ops/release-value-hash.mjs <value.json> [--check POL-13|POL-26]
 * Numbers must be integers (amounts are integer strings by convention); anything else is refused so the hash is exact.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { Buffer } from 'node:buffer';
import process from 'node:process';
import { pathToFileURL } from 'node:url';

export function jsonbText(v) {
  if (v === null) return 'null';
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  if (typeof v === 'number') {
    if (!Number.isSafeInteger(v)) throw new Error(`non-integer number ${v}: write amounts as strings`);
    return String(v);
  }
  if (typeof v === 'string') return pgString(v);
  if (Array.isArray(v)) return `[${v.map(jsonbText).join(', ')}]`;
  const keys = [...new Set(Object.keys(v))].sort((a, b) => {
    const la = Buffer.byteLength(a), lb = Buffer.byteLength(b);
    return la !== lb ? la - lb : Buffer.compare(Buffer.from(a), Buffer.from(b));
  });
  return `{${keys.map((k) => `${pgString(k)}: ${jsonbText(v[k])}`).join(', ')}}`;
}

function pgString(s) {
  let out = '"';
  for (const ch of s) {
    const c = ch.codePointAt(0);
    if (ch === '"') out += '\\"';
    else if (ch === '\\') out += '\\\\';
    else if (ch === '\b') out += '\\b';
    else if (ch === '\f') out += '\\f';
    else if (ch === '\n') out += '\\n';
    else if (ch === '\r') out += '\\r';
    else if (ch === '\t') out += '\\t';
    else if (c < 0x20) out += `\\u${c.toString(16).padStart(4, '0')}`;
    else out += ch;
  }
  return `${out}"`;
}

export function releaseValueSha256(v) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('the approved value must be a JSON object');
  return createHash('sha256').update(jsonbText(v), 'utf8').digest('hex');
}

export function checkShape(kind, v) {
  const problems = [];
  if (kind === 'POL-26') {
    const strs = (x) => Array.isArray(x) && x.length > 0 && x.every((s) => typeof s === 'string' && s.length > 0);
    if (!strs(v.authorityCodes)) problems.push('authorityCodes must be a non-empty array of strings');
    if (!strs(v.whtPolicyCodes)) problems.push('whtPolicyCodes must be a non-empty array of strings');
    if (typeof v.clearingAccountCode !== 'string' || !/^[0-9]{4}$/.test(v.clearingAccountCode)) problems.push('clearingAccountCode must be a 4-digit string (Finance-confirmed ASSET, non-investor account)');
  } else if (kind === 'POL-13') {
    if (typeof v.cutoffDate !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v.cutoffDate)) problems.push('cutoffDate must be YYYY-MM-DD');
    if (!Array.isArray(v.positions)) problems.push('positions must be an array');
    else v.positions.forEach((p, i) => {
      if (!p || typeof p.currency !== 'string' || !/^[A-Z]{3}$/.test(p.currency)) problems.push(`positions[${i}].currency must be a 3-letter code`);
      if (!p || typeof p.ledgerAccountCode !== 'string' || !/^[0-9]{4}$/.test(p.ledgerAccountCode)) problems.push(`positions[${i}].ledgerAccountCode must be a 4-digit string`);
      if (!p || typeof p.balanceMinor !== 'string' || !/^-?[0-9]{1,18}$/.test(p.balanceMinor)) problems.push(`positions[${i}].balanceMinor must be a signed integer STRING (unknown is not zero: omit nothing, invent nothing)`);
    });
  }
  return problems;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [file, flag, kind] = process.argv.slice(2);
  if (!file) {
    process.stderr.write('usage: node scripts/ops/release-value-hash.mjs <value.json> [--check POL-13|POL-26]\n');
    process.exit(2);
  }
  const v = JSON.parse(readFileSync(file, 'utf8'));
  const problems = flag === '--check' ? checkShape(kind, v) : [];
  const out = { approvedValueSha256: releaseValueSha256(v), jsonbText: jsonbText(v), check: flag === '--check' ? { kind, ok: problems.length === 0, problems } : null };
  process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
  process.exit(problems.length ? 1 : 0);
}
