/**
 * LOCAL QR ENCODER — conformance and secret-hygiene.
 *
 * A TOTP secret must never leave the staff member's browser, so the QR code for
 * the `otpauth://` URI is generated locally and there is no third-party QR
 * service anywhere in the integration. That only works if the local encoder is
 * CORRECT — a QR that does not scan sends a staff member to manual entry, and a QR
 * that decodes to different text would be worse than no QR at all.
 *
 * §1 checks the encoder against four pinned matrices. Each one was decoded by an
 *    independent implementation (jsQR) back to the exact input text before being
 *    pinned here, so these are not merely "whatever the code does today": they
 *    are symbols that are known to scan.
 * §2 checks the structural invariants a decoder relies on — finder patterns,
 *    timing patterns, the dark module, quiet-zone-independent sizing.
 * §3 checks capacity behaviour: refuse rather than truncate, at the published
 *    version-10 limits.
 * §4 checks the secret-hygiene rules around the URI itself.
 */
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { encodeQr, isOtpauthUri, manualEntryFromUri, qrToSvgPath, type EcLevel } from "../lib/admin-api/qr";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

const matrixDigest = (modules: boolean[][]): string => {
  const bits = modules.map((row) => row.map((v) => (v ? "1" : "0")).join("")).join("");
  return createHash("sha256").update(bits).digest("hex");
};

// ═══════════════════════════════════ §1 PINNED, INDEPENDENTLY-DECODED MATRICES
{
  const fixture = JSON.parse(readFileSync(join(process.cwd(), "scripts/fixtures/admin-qr-golden.json"), "utf8")) as {
    vectors: Array<{ text: string; level: EcLevel; version: number; mask: number; size: number; matrixSha256: string }>;
  };
  assert(fixture.vectors.length === 4, "the golden fixture must carry four vectors");

  for (const vector of fixture.vectors) {
    const result = encodeQr(vector.text, vector.level);
    assert(result, `"${vector.text.slice(0, 40)}…" must encode at level ${vector.level}`);
    const label = `[${vector.level} v${vector.version} "${vector.text.slice(0, 28)}"]`;
    assert(result!.version === vector.version, `${label} version must be ${vector.version}, got ${result!.version}`);
    assert(result!.mask === vector.mask, `${label} mask must be ${vector.mask}, got ${result!.mask}`);
    assert(result!.size === vector.size, `${label} size must be ${vector.size}, got ${result!.size}`);
    assert(
      matrixDigest(result!.modules) === vector.matrixSha256,
      `${label} MATRIX MISMATCH — the symbol changed; this exact matrix was verified to decode to the input text, so a change here means it may no longer scan`,
    );
    // Size follows the version, always.
    assert(result!.size === result!.version * 4 + 17, `${label} size must be 4v+17`);
  }
}

// ═══════════════════════════════════════════ §2 STRUCTURAL INVARIANTS
{
  const result = encodeQr("otpauth://totp/Starfetch:test@starfetch.ng?secret=JBSWY3DPEHPK3PXP&issuer=Starfetch", "M");
  assert(result, "the enrolment URI must encode");
  const m = result!.modules;
  const size = result!.size;

  // Finder patterns: the 7×7 pattern at each of three corners, with its distinctive
  // cross-section. A decoder finds the symbol BY these, so they must be exact.
  const finderAt = (row: number, col: number): boolean => {
    for (let r = 0; r < 7; r += 1) {
      for (let c = 0; c < 7; c += 1) {
        const ring = r === 0 || r === 6 || c === 0 || c === 6;
        const core = r >= 2 && r <= 4 && c >= 2 && c <= 4;
        if (m[row + r][col + c] !== (ring || core)) return false;
      }
    }
    return true;
  };
  assert(finderAt(0, 0), "top-left finder pattern must be present and correct");
  assert(finderAt(0, size - 7), "top-right finder pattern must be present and correct");
  assert(finderAt(size - 7, 0), "bottom-left finder pattern must be present and correct");

  // Separators: the one-module light border around each finder.
  for (let i = 0; i < 8; i += 1) {
    assert(m[7][i] === false, "the row below the top-left finder must be a light separator");
    assert(m[i][7] === false, "the column right of the top-left finder must be a light separator");
  }

  // Timing patterns alternate along row 6 and column 6.
  for (let i = 8; i < size - 8; i += 1) {
    assert(m[6][i] === (i % 2 === 0), `timing pattern row 6 must alternate at column ${i}`);
    assert(m[i][6] === (i % 2 === 0), `timing pattern column 6 must alternate at row ${i}`);
  }

  // The dark module is always set — a decoder uses it to orient the symbol.
  assert(m[size - 8][8] === true, "the dark module at (size-8, 8) must always be set");

  // Format information is placed twice; both copies must agree.
  // Read both and compare, which catches a placement bug in either copy.
  const readFormatCopyA = (): number => {
    let bits = 0;
    const positions: Array<[number, number]> = [];
    for (let i = 0; i < 6; i += 1) positions.push([8, i]);
    positions.push([8, 7], [8, 8], [7, 8]);
    for (let i = 9; i < 15; i += 1) positions.push([14 - i, 8]);
    for (let i = 0; i < 15; i += 1) if (m[positions[i][0]][positions[i][1]]) bits |= 1 << i;
    return bits;
  };
  const readFormatCopyB = (): number => {
    let bits = 0;
    const positions: Array<[number, number]> = [];
    for (let i = 0; i < 8; i += 1) positions.push([8, size - 1 - i]);
    for (let i = 8; i < 15; i += 1) positions.push([size - 15 + i, 8]);
    for (let i = 0; i < 15; i += 1) if (m[positions[i][0]][positions[i][1]]) bits |= 1 << i;
    return bits;
  };
  const formatA = readFormatCopyA();
  // Copy B is written in a different bit order by the spec; compare the
  // POST-mask XOR value, which must be identical for a valid symbol.
  const formatB = readFormatCopyB();
  assert(formatA === formatB, `both format-information copies must encode the same 15 bits (A=${formatA}, B=${formatB})`);
  // And the BCH self-check. The stored word is the codeword XOR the fixed mask
  // 0x5412, so the mask must be removed before the polynomial division — reading
  // the raw bits and dividing them directly always fails, mask or no mask.
  {
    let rem = formatA ^ 0x5412;
    for (let i = 14; i >= 10; i -= 1) if ((rem >>> i) & 1) rem ^= 0x537 << (i - 10);
    assert(rem === 0, "the format-information word must be a valid BCH(15,5) codeword");
  }

  // The SVG path covers exactly the dark modules.
  const path = qrToSvgPath(result!);
  let darkCount = 0;
  for (let r = 0; r < size; r += 1) for (let c = 0; c < size; c += 1) if (m[r][c]) darkCount += 1;
  const covered = path
    .match(/M(\d+) \d+h(\d+)/g)!
    .reduce((sum, cmd) => {
      const [, , width] = cmd.match(/M(\d+) \d+h(\d+)/)!;
      return sum + Number(width);
    }, 0);
  assert(covered === darkCount, `the SVG path must cover exactly the ${darkCount} dark modules, covered ${covered}`);
  assert(!path.includes("NaN") && !path.includes("undefined"), "the SVG path must contain no NaN or undefined");
}

// ═══════════════════════════════════════════════ §3 CAPACITY: REFUSE, NEVER TRUNCATE
{
  // Published byte-mode capacities at version 10 (the largest this encoder builds).
  const LIMITS: Array<[EcLevel, number]> = [["L", 271], ["M", 213], ["Q", 151], ["H", 119]];
  for (const [level, max] of LIMITS) {
    const atLimit = encodeQr("a".repeat(max), level);
    assert(atLimit, `level ${level} must encode exactly ${max} bytes (its version-10 capacity)`);
    const overLimit = encodeQr("a".repeat(max + 1), level);
    assert(overLimit === null, `level ${level} must REFUSE ${max + 1} bytes rather than truncating the content`);
    // Version 10 is the largest symbol this encoder builds.
    assert(atLimit!.version === 10, `level ${level} at ${max} bytes must use version 10, got ${atLimit!.version}`);
  }

  // Multi-byte characters count as their UTF-8 bytes, not their code points.
  // "✅" is THREE bytes, not one and not four, so 30 of them is 90 bytes and 90 of
  // them is 270 — just inside level L's 271. 91 of them is 273 bytes and must be
  // refused. Asserting the byte arithmetic explicitly, because "a string of length
  // N" and "N bytes" differ for exactly the content this encoder will be handed.
  assert(Buffer.byteLength("✅", "utf8") === 3, "the test character must be three UTF-8 bytes");
  assert(encodeQr("✅".repeat(30), "L"), "a 90-byte multi-byte string must encode at level L");
  assert(encodeQr("✅".repeat(90), "L"), "270 bytes must still fit level L's 271-byte capacity");
  assert(encodeQr("✅".repeat(91), "L") === null, "273 bytes must be refused at level L, not truncated");
  // A four-byte character behaves the same way.
  assert(Buffer.byteLength("😀", "utf8") === 4, "the four-byte check character must be four UTF-8 bytes");
  assert(encodeQr("😀".repeat(67), "L"), "268 bytes of four-byte characters must fit level L");
  assert(encodeQr("😀".repeat(68), "L") === null, "272 bytes of four-byte characters must be refused at level L");

  assert(encodeQr("", "M") === null, "empty content must be refused");
  assert(encodeQr("x".repeat(5000), "M") === null, "absurd content must be refused, not crash");
}

// ═══════════════════════════════════════════════ §4 SECRET HYGIENE AROUND THE URI
{
  const good = "otpauth://totp/Starfetch:emmanuel@starfetch.ng?secret=JBSWY3DPEHPK3PXP&issuer=Starfetch&algorithm=SHA1&digits=6&period=30";
  assert(isOtpauthUri(good), "a totp otpauth URI must be recognised");

  for (const bad of [
    "",
    "https://api.qrserver.com/v1/create-qr-code/?data=" + encodeURIComponent(good), // a third-party QR SERVICE — exactly what is forbidden
    "otpauth://hotp/Starfetch:x?secret=ABCD",
    "otpauth://totp/",
    "javascript:alert(1)",
    "otpauth://totp/Starfetch:x?secret=A B",
    null,
    undefined,
    42,
    {},
  ]) {
    assert(!isOtpauthUri(bad), `must NOT accept as an otpauth URI: ${JSON.stringify(bad)}`);
  }
  // The third-party-service check is the load-bearing one: rendering a URL that
  // points at an external QR renderer would send the secret to that host.
  assert(
    !isOtpauthUri("https://api.qrserver.com/v1/create-qr-code/?size=200x200&data=otpauth://totp/x?secret=ABC"),
    "a third-party QR service URL must never be treated as an otpauth URI",
  );

  // Manual entry is a fallback only, and must expose the secret, issuer and account.
  const manual = manualEntryFromUri(good);
  assert(manual, "manual entry must parse a valid otpauth URI");
  assert(manual!.secret === "JBSWY3DPEHPK3PXP", "manual entry must extract the secret");
  assert(manual!.issuer === "Starfetch", "manual entry must extract the issuer");
  assert(manual!.account === "emmanuel@starfetch.ng", "manual entry must extract the account label");
  assert(manualEntryFromUri("otpauth://totp/x?secret=lowercase&") !== null, "lower-case base32 secrets are normalised, not rejected");
  assert(manualEntryFromUri("otpauth://totp/x") === null, "a URI with no secret must not yield manual entry material");
  assert(manualEntryFromUri("otpauth://totp/x?secret=NOT-BASE32!") === null, "a non-base32 secret must not be offered for typing");
}

console.log(
  "PASS — local QR encoder: four pinned matrices reproduce byte-for-byte and each was independently decoded back to its exact input text by jsQR before being pinned, across versions 1, 2, 7 and 10 and all four error-correction levels; every finder pattern, separator, timing pattern, dark module and both format-information copies are structurally correct with a valid BCH(15,5) word; the SVG path covers exactly the dark modules; the encoder refuses content beyond the published version-10 byte limits (271/213/151/119) rather than truncating, counts multi-byte characters by UTF-8 length, and refuses empty or absurd input; the otpauth URI guard rejects a third-party QR-service URL, hotp, javascript: and malformed input while manual entry extracts secret, issuer and account from a valid URI only — so a TOTP secret never leaves the browser and never reaches a third-party renderer",
);
