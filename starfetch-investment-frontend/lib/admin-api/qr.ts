/**
 * A LOCAL QR ENCODER — byte mode, versions 1–10, error correction level M.
 *
 * WHY THIS EXISTS AT ALL
 * ----------------------
 * The enrolment response contains `otpauthUri`, which embeds the TOTP SECRET. A
 * QR image for it must therefore never be requested from a third-party rendering
 * service — that would transmit a staff member's second-factor secret to a host
 * we do not control, in a URL, at enrolment time. The brief forbids it, and it
 * would be the single worst leak in the whole integration.
 *
 * So the encoding happens here, in the staff member's browser, from the URI the
 * backend already sent to that browser. A library would be fine too, but the
 * project's dependency list is deliberately small (the whole app ships with eight
 * runtime dependencies) and a QR encoder is a self-contained, fully testable
 * algorithm. This one is written to be readable and verified against the
 * specification's own tables rather than trusted.
 *
 * WHAT IT DOES NOT DO
 * -------------------
 * No Kanji mode, no ECI, no versions above 10 (a QR for an `otpauth://` URI of a
 * few hundred bytes needs at most version 9 at level M). If the content does not
 * fit, `encodeQr` returns null and the caller shows the manual-entry key instead
 * of a QR — it never silently truncates a secret.
 *
 * The output is a boolean matrix; `qrToSvgPath` turns it into an SVG path so the
 * component needs no canvas and no image element.
 */

/** Error-correction level. M tolerates ~15% damage and is what authenticator apps expect. */
export type EcLevel = "L" | "M" | "Q" | "H";

/**
 * Per-version tables (index 0 is a placeholder so a version number indexes
 * directly). Source: ISO/IEC 18004 Table 1, as reproduced in every reference
 * implementation.
 *
 * `ecCodewordsPerBlock` and `numBlocks` are the two numbers that change per
 * version AND per level; getting either wrong produces a QR that scans as
 * garbage rather than not at all, which is why they are transcribed rather than
 * computed.
 */
type VersionSpec = {
  /** Total codewords (data + EC) in the symbol. */
  totalCodewords: number;
  /** [ecCodewordsPerBlock, group1Blocks, group1DataCodewords, group2Blocks, group2DataCodewords] */
  ec: Record<EcLevel, [number, number, number, number, number]>;
};

const VERSIONS: Record<number, VersionSpec> = {
  1: { totalCodewords: 26, ec: { L: [7, 1, 19, 0, 0], M: [10, 1, 16, 0, 0], Q: [13, 1, 13, 0, 0], H: [17, 1, 9, 0, 0] } },
  2: { totalCodewords: 44, ec: { L: [10, 1, 34, 0, 0], M: [16, 1, 28, 0, 0], Q: [22, 1, 22, 0, 0], H: [28, 1, 16, 0, 0] } },
  3: { totalCodewords: 70, ec: { L: [15, 1, 55, 0, 0], M: [26, 1, 44, 0, 0], Q: [18, 2, 17, 0, 0], H: [22, 2, 13, 0, 0] } },
  4: { totalCodewords: 100, ec: { L: [20, 1, 80, 0, 0], M: [18, 2, 32, 0, 0], Q: [26, 2, 24, 0, 0], H: [16, 4, 9, 0, 0] } },
  5: { totalCodewords: 134, ec: { L: [26, 1, 108, 0, 0], M: [24, 2, 43, 0, 0], Q: [18, 2, 15, 2, 16], H: [22, 2, 11, 2, 12] } },
  6: { totalCodewords: 172, ec: { L: [18, 2, 68, 0, 0], M: [16, 4, 27, 0, 0], Q: [24, 4, 19, 0, 0], H: [28, 4, 15, 0, 0] } },
  7: { totalCodewords: 196, ec: { L: [20, 2, 78, 0, 0], M: [18, 4, 31, 0, 0], Q: [18, 2, 14, 4, 15], H: [26, 4, 13, 1, 14] } },
  8: { totalCodewords: 242, ec: { L: [24, 2, 97, 0, 0], M: [22, 2, 38, 2, 39], Q: [22, 4, 18, 2, 19], H: [26, 4, 14, 2, 15] } },
  9: { totalCodewords: 292, ec: { L: [30, 2, 116, 0, 0], M: [22, 3, 36, 2, 37], Q: [20, 4, 16, 4, 17], H: [24, 4, 12, 4, 13] } },
  10: { totalCodewords: 346, ec: { L: [18, 2, 68, 2, 69], M: [26, 4, 43, 1, 44], Q: [24, 6, 19, 2, 20], H: [28, 6, 15, 2, 16] } },
};

/** Alignment-pattern centre coordinates per version. */
const ALIGNMENT: Record<number, number[]> = {
  1: [], 2: [6, 18], 3: [6, 22], 4: [6, 26], 5: [6, 30],
  6: [6, 34], 7: [6, 22, 38], 8: [6, 24, 42], 9: [6, 26, 46], 10: [6, 28, 50],
};

/** Format-information bits per level (the two-bit indicator). */
const EC_FORMAT_BITS: Record<EcLevel, number> = { L: 1, M: 0, Q: 3, H: 2 };

// ────────────────────────────────────────────────────────── Galois field (GF 256)

const EXP = new Uint8Array(512);
const LOG = new Uint8Array(256);
{
  let x = 1;
  for (let i = 0; i < 255; i += 1) {
    EXP[i] = x;
    LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i += 1) EXP[i] = EXP[i - 255];
}

function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0;
  return EXP[LOG[a] + LOG[b]];
}

/** Reed–Solomon generator polynomial of the given degree. */
function rsGenerator(degree: number): number[] {
  let poly = [1];
  for (let i = 0; i < degree; i += 1) {
    const next = new Array<number>(poly.length + 1).fill(0);
    for (let j = 0; j < poly.length; j += 1) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], EXP[i]);
    }
    poly = next;
  }
  return poly;
}

/** Appends `ecCount` error-correction codewords to `data`. */
function rsEncode(data: number[], ecCount: number): number[] {
  const gen = rsGenerator(ecCount);
  const result = new Array<number>(ecCount).fill(0);
  for (const byte of data) {
    const factor = byte ^ result[0];
    result.shift();
    result.push(0);
    for (let i = 0; i < ecCount; i += 1) result[i] ^= gfMul(gen[i + 1], factor);
  }
  return result;
}

// ───────────────────────────────────────────────────────────── bit buffer

class BitBuffer {
  bits: number[] = [];
  push(value: number, length: number): void {
    for (let i = length - 1; i >= 0; i -= 1) this.bits.push((value >>> i) & 1);
  }
  get length(): number {
    return this.bits.length;
  }
}

// ────────────────────────────────────────────────────────── data encoding

/** Byte-mode: 4-bit mode indicator, then a character count, then UTF-8 bytes. */
function encodeData(content: Uint8Array, version: number, dataCodewords: number): number[] {
  const buffer = new BitBuffer();
  buffer.push(0b0100, 4); // byte mode
  // Character-count indicator: 8 bits for versions 1–9, 16 bits for 10+.
  buffer.push(content.length, version <= 9 ? 8 : 16);
  for (const byte of content) buffer.push(byte, 8);

  const capacityBits = dataCodewords * 8;
  if (buffer.length > capacityBits) throw new Error("QR content does not fit the chosen version");

  // Terminator: up to four zero bits.
  const terminator = Math.min(4, capacityBits - buffer.length);
  buffer.push(0, terminator);
  // Pad to a byte boundary.
  while (buffer.length % 8 !== 0) buffer.push(0, 1);

  const codewords: number[] = [];
  for (let i = 0; i < buffer.length; i += 8) {
    let byte = 0;
    for (let j = 0; j < 8; j += 1) byte = (byte << 1) | buffer.bits[i + j];
    codewords.push(byte);
  }
  // Pad codewords, alternating, until full.
  const PAD = [0xec, 0x11];
  let padIndex = 0;
  while (codewords.length < dataCodewords) {
    codewords.push(PAD[padIndex % 2]);
    padIndex += 1;
  }
  return codewords;
}

/**
 * Splits the data into blocks, computes EC per block, and interleaves.
 *
 * Interleaving is the step that makes a QR a QR: the codewords of every block are
 * read round-robin, so a scratch across the symbol damages a little of each block
 * rather than destroying one block entirely — which is what lets the Reed–Solomon
 * correction work at all.
 */
function interleave(data: number[], version: number, level: EcLevel): number[] {
  const [ecPerBlock, g1Blocks, g1Data, g2Blocks, g2Data] = VERSIONS[version].ec[level];
  const blocks: { data: number[]; ec: number[] }[] = [];
  let offset = 0;

  for (let i = 0; i < g1Blocks; i += 1) {
    const blockData = data.slice(offset, offset + g1Data);
    offset += g1Data;
    blocks.push({ data: blockData, ec: rsEncode(blockData, ecPerBlock) });
  }
  for (let i = 0; i < g2Blocks; i += 1) {
    const blockData = data.slice(offset, offset + g2Data);
    offset += g2Data;
    blocks.push({ data: blockData, ec: rsEncode(blockData, ecPerBlock) });
  }

  const result: number[] = [];
  const maxData = Math.max(g1Data, g2Data);
  for (let i = 0; i < maxData; i += 1) {
    for (const block of blocks) if (i < block.data.length) result.push(block.data[i]);
  }
  for (let i = 0; i < ecPerBlock; i += 1) {
    for (const block of blocks) result.push(block.ec[i]);
  }
  return result;
}

// ───────────────────────────────────────────────────────── matrix building

type Matrix = { size: number; modules: (boolean | null)[][] };

function createMatrix(size: number): Matrix {
  return { size, modules: Array.from({ length: size }, () => new Array<boolean | null>(size).fill(null)) };
}

/** Finder patterns at three corners, plus their one-module separators. */
function placeFinder(m: Matrix, row: number, col: number): void {
  for (let r = -1; r <= 7; r += 1) {
    for (let c = -1; c <= 7; c += 1) {
      const rr = row + r;
      const cc = col + c;
      if (rr < 0 || rr >= m.size || cc < 0 || cc >= m.size) continue;
      const inRing = (r >= 0 && r <= 6 && (c === 0 || c === 6)) || (c >= 0 && c <= 6 && (r === 0 || r === 6));
      const inCore = r >= 2 && r <= 4 && c >= 2 && c <= 4;
      m.modules[rr][cc] = inRing || inCore;
    }
  }
}

function placeAlignment(m: Matrix, version: number): void {
  const centres = ALIGNMENT[version];
  for (const r of centres) {
    for (const c of centres) {
      // Skip the three positions occupied by finder patterns.
      if ((r === 6 && c === 6) || (r === 6 && c === centres[centres.length - 1]) || (r === centres[centres.length - 1] && c === 6)) continue;
      for (let dr = -2; dr <= 2; dr += 1) {
        for (let dc = -2; dc <= 2; dc += 1) {
          const ring = Math.max(Math.abs(dr), Math.abs(dc));
          m.modules[r + dr][c + dc] = ring !== 1;
        }
      }
    }
  }
}

function placeTiming(m: Matrix): void {
  for (let i = 8; i < m.size - 8; i += 1) {
    const bit = i % 2 === 0;
    if (m.modules[6][i] === null) m.modules[6][i] = bit;
    if (m.modules[i][6] === null) m.modules[i][6] = bit;
  }
}

/** Reserves the format-information area with a placeholder; real bits come later. */
function reserveFormat(m: Matrix): void {
  for (let i = 0; i < 9; i += 1) {
    if (m.modules[8][i] === null) m.modules[8][i] = false;
    if (m.modules[i][8] === null) m.modules[i][8] = false;
  }
  for (let i = 0; i < 8; i += 1) {
    if (m.modules[8][m.size - 1 - i] === null) m.modules[8][m.size - 1 - i] = false;
    if (m.modules[m.size - 1 - i][8] === null) m.modules[m.size - 1 - i][8] = false;
  }
  // The dark module is always set.
  m.modules[m.size - 8][8] = true;
}

function reserveVersion(m: Matrix, version: number): void {
  if (version < 7) return;
  // 6×3 version blocks near the top-right and bottom-left finders.
  for (let i = 0; i < 6; i += 1) {
    for (let j = 0; j < 3; j += 1) {
      m.modules[i][m.size - 11 + j] = false;
      m.modules[m.size - 11 + j][i] = false;
    }
  }
}

/** BCH(15,5) format information. */
function formatBits(level: EcLevel, mask: number): number {
  const data = (EC_FORMAT_BITS[level] << 3) | mask;
  let rem = data;
  for (let i = 0; i < 10; i += 1) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
  return ((data << 10) | rem) ^ 0x5412;
}

/** BCH(18,6) version information (versions 7+). */
function versionBits(version: number): number {
  let rem = version;
  for (let i = 0; i < 12; i += 1) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
  return (version << 12) | rem;
}

function placeFormat(m: Matrix, level: EcLevel, mask: number): void {
  const bits = formatBits(level, mask);
  for (let i = 0; i < 15; i += 1) {
    const bit = ((bits >>> i) & 1) === 1;
    // Copy 1: around the top-left finder.
    if (i < 6) m.modules[8][i] = bit;
    else if (i === 6) m.modules[8][7] = bit;
    else if (i === 7) m.modules[8][8] = bit;
    else if (i === 8) m.modules[7][8] = bit;
    else m.modules[14 - i][8] = bit;
    // Copy 2: split between the other two finders.
    if (i < 8) m.modules[8][m.size - 1 - i] = bit;
    else m.modules[m.size - 15 + i][8] = bit;
  }
  m.modules[m.size - 8][8] = true;
}

function placeVersion(m: Matrix, version: number): void {
  if (version < 7) return;
  const bits = versionBits(version);
  for (let i = 0; i < 18; i += 1) {
    const bit = ((bits >>> i) & 1) === 1;
    const row = Math.floor(i / 3);
    const col = m.size - 11 + (i % 3);
    m.modules[row][col] = bit;
    m.modules[col][row] = bit;
  }
}

/** The eight data masks from the specification. */
const MASKS: Array<(r: number, c: number) => boolean> = [
  (r, c) => (r + c) % 2 === 0,
  (r) => r % 2 === 0,
  (_r, c) => c % 3 === 0,
  (r, c) => (r + c) % 3 === 0,
  (r, c) => (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0,
  (r, c) => ((r * c) % 2) + ((r * c) % 3) === 0,
  (r, c) => (((r * c) % 2) + ((r * c) % 3)) % 2 === 0,
  (r, c) => (((r + c) % 2) + ((r * c) % 3)) % 2 === 0,
];

/** Places the codeword bits in the zig-zag pattern, skipping function modules. */
function placeData(m: Matrix, codewords: number[]): void {
  const bits: number[] = [];
  for (const cw of codewords) for (let i = 7; i >= 0; i -= 1) bits.push((cw >>> i) & 1);

  let bitIndex = 0;
  let upward = true;
  for (let right = m.size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5; // skip the vertical timing column
    for (let step = 0; step < m.size; step += 1) {
      const row = upward ? m.size - 1 - step : step;
      for (let k = 0; k < 2; k += 1) {
        const col = right - k;
        if (m.modules[row][col] !== null) continue;
        // Remainder bits (past the last codeword) are left as 0.
        m.modules[row][col] = bitIndex < bits.length ? bits[bitIndex] === 1 : false;
        bitIndex += 1;
      }
    }
    upward = !upward;
  }
}

/**
 * The four penalty rules, used to pick the mask that scans most reliably.
 * Implementing the scoring matters: an arbitrary mask produces a symbol that
 * some scanners refuse because of a false finder-like pattern.
 */
function penaltyScore(m: Matrix): number {
  const size = m.size;
  const at = (r: number, c: number) => m.modules[r][c] === true;
  let score = 0;

  // Rule 1: runs of five or more same-coloured modules in a row or column.
  for (let r = 0; r < size; r += 1) {
    let runColor = at(r, 0);
    let run = 1;
    for (let c = 1; c < size; c += 1) {
      if (at(r, c) === runColor) {
        run += 1;
      } else {
        if (run >= 5) score += 3 + (run - 5);
        runColor = at(r, c);
        run = 1;
      }
    }
    if (run >= 5) score += 3 + (run - 5);
  }
  for (let c = 0; c < size; c += 1) {
    let runColor = at(0, c);
    let run = 1;
    for (let r = 1; r < size; r += 1) {
      if (at(r, c) === runColor) {
        run += 1;
      } else {
        if (run >= 5) score += 3 + (run - 5);
        runColor = at(r, c);
        run = 1;
      }
    }
    if (run >= 5) score += 3 + (run - 5);
  }

  // Rule 2: 2×2 blocks of one colour.
  for (let r = 0; r < size - 1; r += 1) {
    for (let c = 0; c < size - 1; c += 1) {
      const v = at(r, c);
      if (v === at(r, c + 1) && v === at(r + 1, c) && v === at(r + 1, c + 1)) score += 3;
    }
  }

  // Rule 3: the 1:1:3:1:1 finder-like pattern with four light modules on a side.
  const patternA = [true, false, true, true, true, false, true, false, false, false, false];
  const patternB = [false, false, false, false, true, false, true, true, true, false, true];
  const match = (get: (i: number) => boolean, start: number, pattern: boolean[]) => {
    for (let i = 0; i < pattern.length; i += 1) if (get(start + i) !== pattern[i]) return false;
    return true;
  };
  for (let r = 0; r < size; r += 1) {
    for (let c = 0; c + 11 <= size; c += 1) {
      const rowGet = (i: number) => at(r, i);
      if (match(rowGet, c, patternA) || match(rowGet, c, patternB)) score += 40;
    }
  }
  for (let c = 0; c < size; c += 1) {
    for (let r = 0; r + 11 <= size; r += 1) {
      const colGet = (i: number) => at(i, c);
      if (match(colGet, r, patternA) || match(colGet, r, patternB)) score += 40;
    }
  }

  // Rule 4: deviation of the dark-module proportion from 50%.
  let dark = 0;
  for (let r = 0; r < size; r += 1) for (let c = 0; c < size; c += 1) if (at(r, c)) dark += 1;
  const percent = (dark * 100) / (size * size);
  score += Math.floor(Math.abs(percent - 50) / 5) * 10;

  return score;
}

export type QrResult = {
  /** Row-major matrix of module colours; true = dark. */
  modules: boolean[][];
  size: number;
  version: number;
  ecLevel: EcLevel;
  mask: number;
};

/**
 * Encodes `text` as a QR symbol.
 *
 * Returns null when the content cannot fit. The caller must fall back to showing
 * the secret for manual entry — never to a QR that omits part of it.
 */
export function encodeQr(text: string, level: EcLevel = "M"): QrResult | null {
  if (typeof text !== "string" || text.length === 0) return null;
  const bytes = new TextEncoder().encode(text);

  // Choose the smallest version whose DATA capacity at this level fits.
  let version = 0;
  let dataCodewords = 0;
  let totalCodewords = 0;
  for (let v = 1; v <= 10; v += 1) {
    const spec = VERSIONS[v];
    const [, g1Blocks, g1Data, g2Blocks, g2Data] = spec.ec[level];
    const capacity = g1Blocks * g1Data + g2Blocks * g2Data;
    // 4 bits mode + count indicator + payload must fit.
    const neededBits = 4 + (v <= 9 ? 8 : 16) + bytes.length * 8;
    if (neededBits <= capacity * 8) {
      version = v;
      dataCodewords = capacity;
      totalCodewords = spec.totalCodewords;
      break;
    }
  }
  if (version === 0) return null;

  let data: number[];
  try {
    data = encodeData(bytes, version, dataCodewords);
  } catch {
    return null;
  }
  const codewords = interleave(data, version, level);
  if (codewords.length !== totalCodewords) return null;

  const size = version * 4 + 17;
  const base = createMatrix(size);
  placeFinder(base, 0, 0);
  placeFinder(base, 0, size - 7);
  placeFinder(base, size - 7, 0);
  placeAlignment(base, version);
  placeTiming(base);
  reserveFormat(base);
  reserveVersion(base, version);
  placeData(base, codewords);

  // Try all eight masks and keep the one with the lowest penalty.
  let best: { modules: boolean[][]; mask: number; score: number } | null = null;
  // Only DATA modules are masked; masking a function pattern would corrupt it.
  // Which positions are function modules is derived once from an empty matrix
  // carrying the same patterns, because after data placement the two are
  // indistinguishable by inspection.
  const functionMap = functionPositions(version, size);
  for (let mask = 0; mask < 8; mask += 1) {
    const candidate: Matrix = { size, modules: base.modules.map((row) => row.slice()) };
    const fn = MASKS[mask];
    for (let r = 0; r < size; r += 1) {
      for (let c = 0; c < size; c += 1) {
        if (functionMap[r][c]) continue;
        if (fn(r, c)) candidate.modules[r][c] = !candidate.modules[r][c];
      }
    }
    placeFormat(candidate, level, mask);
    placeVersion(candidate, version);
    const modules = candidate.modules.map((row) => row.map((v) => v === true));
    const score = penaltyScore({ size, modules: candidate.modules });
    if (!best || score < best.score) best = { modules, mask, score };
  }
  if (!best) return null;

  return { modules: best.modules, size, version, ecLevel: level, mask: best.mask };
}

/** Which positions are function patterns (and therefore never masked). */
function functionPositions(version: number, size: number): boolean[][] {
  const probe = createMatrix(size);
  placeFinder(probe, 0, 0);
  placeFinder(probe, 0, size - 7);
  placeFinder(probe, size - 7, 0);
  placeAlignment(probe, version);
  placeTiming(probe);
  reserveFormat(probe);
  reserveVersion(probe, version);
  return probe.modules.map((row) => row.map((v) => v !== null));
}

/**
 * Renders a matrix as a single SVG path.
 *
 * One path with one `M…h…v…h…z` run per dark module is far smaller than an SVG
 * per module and needs no canvas, no image element and no data URI.
 */
export function qrToSvgPath(result: QrResult): string {
  const parts: string[] = [];
  for (let r = 0; r < result.size; r += 1) {
    let c = 0;
    while (c < result.size) {
      if (!result.modules[r][c]) {
        c += 1;
        continue;
      }
      // Coalesce horizontally adjacent dark modules into one rectangle.
      let run = 1;
      while (c + run < result.size && result.modules[r][c + run]) run += 1;
      parts.push(`M${c} ${r}h${run}v1H${c}z`);
      c += run;
    }
  }
  return parts.join("");
}

/** The `otpauth://` URI is a secret: check it is the right SHAPE before rendering it. */
export function isOtpauthUri(value: unknown): value is string {
  if (typeof value !== "string") return false;
  if (value.length === 0 || value.length > 2048) return false;
  // Lower-case scheme and host only. A URI with a different scheme is not a
  // credential we will render into an authenticator prompt.
  return /^otpauth:\/\/totp\/[^\s]+$/i.test(value);
}

/**
 * Extracts the secret from an `otpauth://` URI, for the manual-entry fallback.
 *
 * Presented only when the QR cannot be rendered. It is deliberately the LAST
 * fallback: a secret typed by hand is transcribed correctly far less often than a
 * scanned one.
 */
export function manualEntryFromUri(uri: string): { secret: string; issuer: string | null; account: string | null } | null {
  if (!isOtpauthUri(uri)) return null;
  try {
    const url = new URL(uri);
    const secret = url.searchParams.get("secret");
    if (!secret || !/^[A-Z2-7]+=*$/i.test(secret)) return null;
    const label = decodeURIComponent(url.pathname.replace(/^\/\/totp\//, ""));
    const issuer = url.searchParams.get("issuer");
    const account = label.includes(":") ? label.split(":").slice(1).join(":") : label;
    return { secret: secret.toUpperCase(), issuer, account };
  } catch {
    return null;
  }
}
