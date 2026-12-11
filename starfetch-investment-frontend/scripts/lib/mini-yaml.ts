/**
 * A MINIMAL, DEPENDENCY-FREE YAML READER — enough to read the A3 OpenAPI document.
 *
 * ===========================================================================
 * WHY HAND-WRITTEN INSTEAD OF `js-yaml`
 * ===========================================================================
 * The brief forbids unnecessary dependency upgrades, and the contract test is not the
 * place to add one: a parser pulled in at test time is a supply-chain surface on a
 * security-sensitive build, and it is another thing that can drift between machines.
 *
 * This reader supports the subset the OpenAPI document actually uses:
 *
 *   - block mappings (`key: value`, nested by indentation)
 *   - block sequences (`- item`, including `- key: value` objects)
 *   - flow sequences (`[a, b]`) and flow mappings (`{a: b}`) on a single line
 *   - single- and double-quoted scalars, including multi-line folded paragraphs
 *   - comments (`#`) and blank lines
 *   - literal-ish block scalars (`|`, `>`) reduced to a single string
 *
 * IT IS DELIBERATELY STRICT. Where it cannot understand a construct it THROWS rather
 * than guessing, because a silent misparse in a contract test is worse than a loud
 * failure: it would compare our routes against a document the test had mangled.
 */
import { readFileSync } from "node:fs";


/** Whether a scalar starts with a quote that is not closed on the same line. */
function isUnterminatedQuote(text: string): boolean {
  const t = text.trim();
  if (t.length === 0) return false;
  const quote = t[0];
  if (quote !== "'" && quote !== '"') return false;
  return !isClosed(t, quote);
}

/** Whether a quoted scalar has its closing quote (ignoring the opening one). */
function isClosed(text: string, quote: string): boolean {
  if (text.length < 2 || text[0] !== quote) return false;
  for (let i = 1; i < text.length; i += 1) {
    if (quote === "'" && text[i] === "'" && text[i + 1] === "'") {
      i += 1; // an escaped quote
      continue;
    }
    if (quote === '"' && text[i] === "\\") {
      i += 1;
      continue;
    }
    if (text[i] === quote) return i === text.length - 1;
  }
  return false;
}

export type YamlValue = string | number | boolean | null | YamlValue[] | { [k: string]: YamlValue };

type Line = { indent: number; text: string; raw: string };

/** Strip a trailing comment that is not inside a quoted string. */
function stripComment(line: string): string {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === "'" && !inDouble) inSingle = !inSingle;
    else if (ch === '"' && !inSingle) inDouble = !inDouble;
    else if (ch === "#" && !inSingle && !inDouble && (i === 0 || line[i - 1] === " ")) {
      return line.slice(0, i).trimEnd();
    }
  }
  return line;
}

/** Parse a quoted scalar, honouring the escapes the generator emits. */
function parseQuoted(text: string): string {
  const quote = text[0];
  const body = text.slice(1, text.lastIndexOf(quote));
  if (quote === "'") return body.replace(/''/g, "'");
  return body
    .replace(/\\n/g, "\n")
    .replace(/\\t/g, "\t")
    .replace(/\\"/g, '"')
    .replace(/\\\\/g, "\\");
}

/** Coerce an unquoted scalar to its obvious type. */
function parseScalar(text: string): YamlValue {
  const t = text.trim();
  if (t === "" || t === "~" || t === "null") return null;
  if (t === "true") return true;
  if (t === "false") return false;
  if (/^-?\d+$/.test(t)) return Number(t);
  if (/^-?\d+\.\d+$/.test(t)) return Number(t);
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) return parseQuoted(t);
  return t;
}

/** Split on commas that are not inside brackets or quotes. */
function splitFlow(text: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let current = "";
  let inSingle = false;
  let inDouble = false;
  for (const ch of text) {
    if (ch === "'" && !inDouble) inSingle = !inSingle;
    else if (ch === '"' && !inSingle) inDouble = !inDouble;
    if (!inSingle && !inDouble) {
      if (ch === "[" || ch === "{") depth += 1;
      if (ch === "]" || ch === "}") depth -= 1;
      if (ch === "," && depth === 0) {
        out.push(current);
        current = "";
        continue;
      }
    }
    current += ch;
  }
  if (current.trim() !== "") out.push(current);
  return out;
}

/** Parse a flow collection (`[a, b]` or `{a: b, c: d}`). */
function parseFlow(text: string): YamlValue {
  const t = text.trim();
  if (t.startsWith("[") && t.endsWith("]")) {
    const inner = t.slice(1, -1).trim();
    if (inner === "") return [];
    return splitFlow(inner).map((part) => parseValue(part));
  }
  if (t.startsWith("{") && t.endsWith("}")) {
    const inner = t.slice(1, -1).trim();
    const obj: { [k: string]: YamlValue } = {};
    if (inner === "") return obj;
    for (const part of splitFlow(inner)) {
      const idx = part.indexOf(":");
      if (idx < 0) throw new Error(`flow mapping entry has no colon: ${part}`);
      obj[String(parseScalar(part.slice(0, idx)))] = parseValue(part.slice(idx + 1));
    }
    return obj;
  }
  return parseScalar(t);
}

/** Parse a value that may be a flow collection or a scalar. */
function parseValue(text: string): YamlValue {
  const t = text.trim();
  if (t.startsWith("[") || t.startsWith("{")) return parseFlow(t);
  return parseScalar(t);
}

/** Find the position of the first `:` that separates a key from its value. */
function splitKey(text: string): { key: string; rest: string } | null {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === "'" && !inDouble) inSingle = !inSingle;
    else if (ch === '"' && !inSingle) inDouble = !inDouble;
    else if (ch === ":" && !inSingle && !inDouble) {
      const next = text[i + 1];
      // A key colon is followed by a space or ends the line.
      if (next === undefined || next === " ") {
        const rawKey = text.slice(0, i).trim();
        const key = (rawKey.startsWith('"') || rawKey.startsWith("'") ? parseQuoted(rawKey) : rawKey) as string;
        return { key, rest: text.slice(i + 1).trim() };
      }
    }
  }
  return null;
}

/**
 * Parse a YAML document.
 *
 * Blank lines, comment-only lines and document markers (`---`, `...`) are removed
 * before parsing. Indentation is preserved, so nesting comes from it.
 */
export function parseYaml(source: string): YamlValue {
  const lines: Line[] = [];
  const rawLines = source.split(/\r?\n/); // CRLF and LF both work

  for (const raw of rawLines) {
    const withoutComment = stripComment(raw);
    if (withoutComment.trim() === "") continue;
    if (/^(---|\.\.\.)\s*$/.test(withoutComment.trim())) continue;
    const indent = withoutComment.length - withoutComment.trimStart().length;
    lines.push({ indent, text: withoutComment.trim(), raw });
  }

  let cursor = 0;

  function parseBlock(minIndent: number): YamlValue {
    if (cursor >= lines.length) return null;
    const first = lines[cursor];
    if (first.indent < minIndent) return null;

    const indent = first.indent;

    // A sequence at this indentation?
    if (first.text.startsWith("- ") || first.text === "-") {
      const items: YamlValue[] = [];
      while (cursor < lines.length) {
        const line = lines[cursor];
        if (line.indent !== indent || !(line.text.startsWith("- ") || line.text === "-")) break;
        const content = line.text === "-" ? "" : line.text.slice(2).trim();
        cursor += 1;

        if (content === "") {
          items.push(parseBlock(indent + 1));
        } else {
          const asKey = splitKey(content);
          if (asKey) {
            /*
             * `- key: value` opens an OBJECT. Its remaining entries are the lines at
             * one indent deeper than the dash, and they may be keys OR sequences
             * (`required:` followed by `- change`). Both are handled in one loop, and a
             * sequence is attached to the key immediately above it.
             */
            const objIndent = indent + 2;
            const obj: { [k: string]: YamlValue } = {};
            if (asKey.rest === "") {
              const next = lines[cursor];
              if (next && next.indent === objIndent && (next.text.startsWith("- ") || next.text === "-")) {
                obj[asKey.key] = parseBlock(objIndent);
              } else if (next && next.indent > indent) {
                obj[asKey.key] = parseBlock(objIndent);
              } else {
                obj[asKey.key] = null;
              }
            } else {
              obj[asKey.key] = parseValue(asKey.rest);
            }

            while (cursor < lines.length && lines[cursor].indent === objIndent) {
              const nextLine = lines[cursor];

              // A sequence item belongs to the key above it.
              if (nextLine.text.startsWith("- ") || nextLine.text === "-") {
                const lastKey = Object.keys(obj).pop();
                if (!lastKey) throw new Error(`a sequence has no parent key at line: ${nextLine.raw}`);
                obj[lastKey] = parseBlock(objIndent);
                continue;
              }

              const kv = splitKey(nextLine.text);
              if (!kv) throw new Error(`expected a key at line: ${nextLine.raw}`);
              cursor += 1;

              if (kv.rest === "") {
                const following = lines[cursor];
                const isSeq =
                  following !== undefined && following.indent === objIndent &&
                  (following.text.startsWith("- ") || following.text === "-");
                if (isSeq) obj[kv.key] = parseBlock(objIndent);
                else if (following && following.indent > objIndent) obj[kv.key] = parseBlock(objIndent + 1);
                else obj[kv.key] = null;
              } else if (isUnterminatedQuote(kv.rest)) {
                /*
                 * A MULTI-LINE QUOTED SCALAR INSIDE A `- key:` OBJECT.
                 *
                 * The mapping branch has handled this since the first fixture, but the
                 * sequence-object branch did not — so 1.1.0-a3c's wrapped
                 * `description: 'The person''s identity type ...` fell through to
                 * `parseValue`, which returned a mangled scalar and left the
                 * continuation line to be read as a key. The reader threw loudly
                 * ("unconsumed YAML at line 76"), which is the correct behaviour for an
                 * unsupported construct; this adds support for it rather than
                 * suppressing the error.
                 *
                 * Quoted scalars fold line breaks to a single space, and `''` is an
                 * escaped apostrophe. None of this text is compared by the contract
                 * test, so the folding only has to be stable.
                 */
                const quote = kv.rest[0];
                let acc = kv.rest;
                while (!isClosed(acc, quote) && cursor < lines.length) {
                  acc += " " + lines[cursor].text;
                  cursor += 1;
                }
                if (!isClosed(acc, quote)) {
                  throw new Error(`unterminated quoted scalar starting: ${kv.rest.slice(0, 60)}`);
                }
                obj[kv.key] = parseValue(acc);
              } else {
                obj[kv.key] = parseValue(kv.rest);
                // Folded plain-scalar continuation.
                if (typeof obj[kv.key] === "string") {
                  while (
                    cursor < lines.length &&
                    lines[cursor].indent > objIndent &&
                    !(lines[cursor].text.startsWith("- ") || lines[cursor].text === "-") &&
                    !splitKey(lines[cursor].text)
                  ) {
                    obj[kv.key] = `${String(obj[kv.key])} ${lines[cursor].text}`.trim();
                    cursor += 1;
                  }
                }
              }
            }
            items.push(obj);
          } else {
            items.push(parseValue(content));
          }
        }
      }
      return items;
    }

    // A mapping at this indentation.
    const obj: { [k: string]: YamlValue } = {};
    while (cursor < lines.length) {
      const line = lines[cursor];
      if (line.indent !== indent) break;
      /*
       * A SAME-INDENT SEQUENCE still belongs to the PREVIOUS key:
       *
       *     enum:
       *     - INVESTOR_REQUEST
       *
       * It is not a new entry in this mapping, so it is consumed as the previous key's
       * value rather than being parsed as an (invalid) key of its own.
       */
      if (line.text.startsWith("- ") || line.text === "-") {
        const lastKey = Object.keys(obj).pop();
        if (!lastKey) throw new Error(`a sequence has no parent key at line: ${line.raw}`);
        obj[lastKey] = parseBlock(indent);
        continue;
      }
      const kv = splitKey(line.text);
      if (!kv) throw new Error(`expected a key at line: ${line.raw}`);
      cursor += 1;

      if (kv.rest === "") {
        /*
         * NESTED BLOCK, WITH YAML'S SAME-INDENT SEQUENCE RULE.
         *
         * A mapping key's block sequence may sit at the SAME indentation as the key:
         *
         *     servers:
         *     - url: https://...
         *
         * That is what this document does, and treating "not deeper" as "null" made
         * `servers` empty and then failed on the orphaned dash. A dash at the key's own
         * indent belongs to the key; anything else at or below it does not.
         */
        const next = lines[cursor];
        const isSameIndentSequence =
          next !== undefined && next.indent === indent && (next.text.startsWith("- ") || next.text === "-");
        // (handled by the mapping loop's sequence branch; kept for clarity of intent)
        if (isSameIndentSequence) {
          obj[kv.key] = parseBlock(indent);
        } else if (next && next.indent > indent) {
          obj[kv.key] = parseBlock(indent + 1);
        } else {
          obj[kv.key] = null;
        }
      } else if (isUnterminatedQuote(kv.rest)) {
        /*
         * A MULTI-LINE QUOTED SCALAR. The generator wraps long `description` values
         * across several lines inside one single-quoted string. The continuation lines
         * are ordinary deeper-indented text that would otherwise look like a new key,
         * so they are consumed here until the closing quote is found.
         *
         * Folded with spaces, which is what YAML does for a quoted scalar's line
         * breaks — and none of this text is compared by the contract test, so the
         * exact folding only has to be stable, not perfect.
         */
        const quote = kv.rest[0];
        let acc = kv.rest;
        while (!isClosed(acc, quote) && cursor < lines.length) {
          acc += " " + lines[cursor].text;
          cursor += 1;
        }
        if (!isClosed(acc, quote)) throw new Error(`unterminated quoted scalar starting at line: ${line.raw}`);
        obj[kv.key] = parseQuoted(acc);
      } else if (kv.rest === "|" || kv.rest === ">" || kv.rest === "|-" || kv.rest === ">-") {
        // Block scalar: consume deeper lines verbatim-ish.
        const parts: string[] = [];
        while (cursor < lines.length && lines[cursor].indent > indent) {
          parts.push(lines[cursor].text);
          cursor += 1;
        }
        obj[kv.key] = parts.join(kv.rest.startsWith(">") ? " " : "\n");
      } else {
        obj[kv.key] = parseValue(kv.rest);
        /*
         * PLAIN MULTI-LINE SCALAR.
         *
         * A value may simply continue on deeper-indented lines with no quoting:
         *
         *     description: Maker request for `ACCOUNT_ACTIVATE`. Creates a PENDING...
         *       changes until a different eligible staff member approves...
         *
         * Those lines are continuation TEXT, not keys. They are folded with spaces
         * until a line appears that is at the key's indent (a new key) or shallow
         * (closing the block). A continuation line that itself looks like `key:` would
         * be misread, so the document's own convention — scalar text never contains a
         * top-level colon-space at that indent — is relied on and no other.
         */
        if (typeof obj[kv.key] === "string") {
          while (
            cursor < lines.length &&
            lines[cursor].indent > indent &&
            !(lines[cursor].text.startsWith("- ") || lines[cursor].text === "-")
          ) {
            const cont = lines[cursor];
            // A deeper line that parses as a key starts a real nested mapping, not text.
            const asKey = splitKey(cont.text);
            if (asKey) break;
            obj[kv.key] = `${String(obj[kv.key])} ${cont.text}`.trim();
            cursor += 1;
          }
        }
      }
    }
    return obj;
  }

  const result = parseBlock(0);
  if (cursor < lines.length) {
    throw new Error(`unconsumed YAML at line ${cursor}: ${lines[cursor]?.raw ?? ""}`);
  }
  return result;
}

/** Read and parse a YAML file. Line endings are normalised, so CRLF works. */
export function readYamlFile(path: string): YamlValue {
  return parseYaml(readFileSync(path, "utf8"));
}
