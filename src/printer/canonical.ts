/**
 * Canonical Value → HCL text printer.
 *
 * Implements the rules in docs/design.md §8. Opinionated output; pairs
 * with the M5 Value projection so that, for any well-formed JS value v,
 * `parse(stringify(v))` is structurally equal to v. Not byte-for-byte
 * round-trip — that's the Document API (M7). This printer normalizes
 * whitespace, ordering, and choice of block vs attribute.
 *
 * Block vs attribute policy (body level). A Value does not record
 * whether an object came from a block or an attribute, so the printer
 * prefers blocks and falls back to an attribute whenever blocks would
 * not parse back to the same Value:
 *   - Expression, primitive, or any array that is not a block list → attribute
 *   - Plain object that can be written as blocks                    → block(s)
 *   - Block list (2+ plain objects whose keys are all identifiers)   → repeated blocks
 *   - Any other plain object                                        → attribute
 *
 * A plain object can be written as blocks when every one of its values
 * can itself be written as blocks (its keys then become block labels),
 * or when every key is a valid identifier, so each key can be an
 * attribute or block name inside the block body. An object with a key
 * that needs quotes (`"roles/viewer"`) and a value that is not a block
 * becomes an object-literal attribute instead.
 *
 * Label peeling: when every value of an object can be written as
 * blocks, each key becomes one more block label and the printer
 * recurses into its value. This reproduces Terraform's
 * `resource "type" "name" {}` shape from the corresponding nested Value.
 * A one-item list of objects is written as a tuple, because one block
 * parses back as an object, so write a single block as an object.
 *
 * A body can only hold bare names, so a root key that is not an
 * identifier is a TypeError.
 *
 * An Expression is printed from its first token on, so trivia before
 * it (which exprToValue can leave in `.source`) is dropped. Inside a
 * tuple or object literal, more text can follow a value on its line,
 * so an Expression's same-line comment is trimmed there too. In a
 * tuple a comma follows every item, and a heredoc's closing marker must
 * end its line: strings in a tuple are always quoted, and the comma
 * after an Expression that ends in a heredoc goes on the next line.
 *
 * A value nested in a multi-line tuple or object literal is indented
 * one level past the line it starts on, as `terraform fmt` does. The
 * one-line-or-many test still counts only the attribute's indent, and a
 * heredoc's closing marker stays at the attribute's indent (fmt leaves
 * heredoc lines alone), so output that was already fmt clean is
 * unchanged. An Expression's own lines are never re-indented.
 */

import { lex } from "../lexer/lexer.js";
import { TokenKind } from "../lexer/token.js";
import type { Token } from "../lexer/token.js";
import { SourceFile } from "../source.js";
import { isIdContinue, isIdStart } from "../unicode.js";
import type { Expression, Value } from "../value.js";
import { isExpression } from "../value.js";

export interface StringifyOptions {
  /** Spaces per indent level. Default: 2. Tabs are never emitted. */
  indent?: number;
  /**
   * Emit a trailing newline at EOF. Default: true. When false, the
   * final line break is still kept after a heredoc's closing marker,
   * which must end its line.
   */
  trailingNewline?: boolean;
  /** Sort object/block-body keys alphabetically. Default: false. */
  sortKeys?: boolean;
  /**
   * JSON-style replacer. Called once with key `""` for the root, then
   * once for every key of every object, including keys that become
   * block labels, before anything is printed. Return `undefined` to
   * omit the pair. Tuple items are not passed to it, but objects inside
   * a tuple are walked.
   */
  replacer?: (key: string, value: unknown) => unknown;
}

export interface ResolvedStringifyOptions {
  readonly indent: number;
  readonly trailingNewline: boolean;
  readonly sortKeys: boolean;
  readonly replacer: ((key: string, value: unknown) => unknown) | undefined;
  /**
   * How the lines a multi-line value adds are indented. stringify gives
   * none: a line at nesting level n then gets the indent of a body at
   * depth n, and levels count from the depth of the body that holds the
   * attribute.
   */
  readonly lines: LineIndent | undefined;
}

/**
 * How Document.set indents the lines a multi-line value adds: a line at
 * nesting level n gets `base` (the indent of the argument's line), then
 * the file's own step n times. Levels count from 0. `step` gives the
 * step, and is called only when a value spans lines, since finding it
 * can walk the whole file.
 */
export interface LineIndent {
  readonly base: string;
  readonly step: () => string;
}

const DEFAULTS = {
  indent: 2,
  trailingNewline: true,
  sortKeys: false,
} as const;

/**
 * Emit a single Value in expression position — no attribute scaffolding,
 * no trailing newline. Used by the Document API to render replacement
 * subtrees for attribute values. `lines` gives the indent of the
 * argument's line and the file's indent step, so a multi-line value's
 * items go one level past that line and its closing bracket at it.
 */
export function stringifyExpression(
  value: Value,
  options: StringifyOptions = {},
  lines?: LineIndent,
): string {
  const opts = resolveOptions(options, lines);
  return printValueExpression(applyReplacer(value, opts), 0, 0, opts);
}

/** Canonical stringify. See StringifyOptions for options. */
export function stringify(
  value: Value,
  options: StringifyOptions = {},
): string {
  const opts = resolveOptions(options);

  const root = applyReplacer(value, opts);
  if (!isPlainObject(root)) {
    throw new TypeError(
      `HCL.stringify expects a plain object at the root (got ${describe(root)})`,
    );
  }

  const out: string[] = [];
  const endsWithHeredoc = printBody(root, 0, opts, out);
  let text = out.join("");

  // Guarantee (or suppress) a trailing newline, depending on option. A
  // heredoc's closing marker must end its line, so it keeps its line
  // break either way.
  if (opts.trailingNewline || endsWithHeredoc) {
    if (!text.endsWith("\n")) text += "\n";
  } else if (text.endsWith("\n")) {
    text = text.slice(0, -1);
  }
  return text;
}

// ─────────────────────────────────────────────────────────────────────────────
// Body and statement emission
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Print every entry of a body. Returns whether the last line printed
 * is a heredoc's closing marker, which must keep its line break.
 */
function printBody(
  obj: Record<string, Value>,
  depth: number,
  opts: ResolvedStringifyOptions,
  out: string[],
): boolean {
  let endsWithHeredoc = false;
  for (const key of orderedKeys(obj, opts)) {
    const value = obj[key];
    if (value === undefined) continue;
    endsWithHeredoc = printBodyEntry(key, value, depth, opts, out);
  }
  return endsWithHeredoc;
}

function printBodyEntry(
  key: string,
  value: Value,
  depth: number,
  opts: ResolvedStringifyOptions,
  out: string[],
): boolean {
  // Attribute and block names can't be quoted. Only the root can get
  // here with another key: a block body is used only when all its keys
  // are identifiers.
  if (!isValidIdentifier(key)) {
    throw new TypeError(
      `HCL.stringify cannot write the root key ${JSON.stringify(key)}: ` +
        "a top-level attribute or block name must be a valid identifier",
    );
  }
  if (canEmitAsBlocks(value)) {
    emitAsBlocks(key, [], value, depth, opts, out);
    return false;
  }
  return emitAttribute(key, value, depth, opts, out);
}

/**
 * Drives block emission, including label peeling. `value` must pass
 * canEmitAsBlocks: a block list, a label layer, or a plain object
 * whose keys are all identifiers.
 */
function emitAsBlocks(
  type: string,
  labels: readonly string[],
  value: Value,
  depth: number,
  opts: ResolvedStringifyOptions,
  out: string[],
): void {
  if (Array.isArray(value)) {
    // Each item is one block with exactly these labels. Peeling an
    // item's keys into more labels would group the blocks under those
    // keys instead of collecting them into this list.
    for (const item of value) {
      const body = item as Record<string, Value>;
      emitBlockShell(type, labels, body, depth, opts, out);
    }
    return;
  }
  const body = value as Record<string, Value>;
  if (isLabelLayer(body)) {
    for (const label of orderedKeys(body, opts)) {
      emitAsBlocks(type, [...labels, label], body[label]!, depth, opts, out);
    }
    return;
  }
  emitBlockShell(type, labels, body, depth, opts, out);
}

function emitBlockShell(
  type: string,
  labels: readonly string[],
  body: Record<string, Value>,
  depth: number,
  opts: ResolvedStringifyOptions,
  out: string[],
): void {
  const header = [type, ...labels.map(quotedString)].join(" ");
  const prefix = indent(depth, opts);
  if (Object.keys(body).length === 0) {
    out.push(`${prefix}${header} {}\n`);
    return;
  }
  out.push(`${prefix}${header} {\n`);
  printBody(body, depth + 1, opts, out);
  out.push(`${prefix}}\n`);
}

/** Returns whether the value ends with a heredoc's closing marker. */
function emitAttribute(
  key: string,
  value: Value,
  depth: number,
  opts: ResolvedStringifyOptions,
  out: string[],
): boolean {
  const prefix = indent(depth, opts);
  const printed = printAttributeValue(value, depth, opts);
  out.push(`${prefix}${key} = ${printed.text}\n`);
  return printed.endsWithHeredoc;
}

// ─────────────────────────────────────────────────────────────────────────────
// Expression position: value printing
//
// Two numbers place a value. `depth` is the depth of the body that holds
// its attribute. It sets the one-line width test and a heredoc's closing
// marker, and stays the same all the way down the value. `level` is the
// nesting level of the line the value starts on: a multi-line tuple or
// object puts its items at `level + 1` and its closing bracket at
// `level`, and each item is printed at `level + 1`.
// ─────────────────────────────────────────────────────────────────────────────

function printValueExpression(
  value: Value,
  depth: number,
  level: number,
  opts: ResolvedStringifyOptions,
): string {
  if (isExpression(value)) return lineExpression(value).text;
  if (value === null) return "null";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") return printNumber(value);
  if (typeof value === "string") return printString(value, depth, opts);
  if (Array.isArray(value)) return printTuple(value, depth, level, opts);
  if (isPlainObject(value)) {
    return printObjectLiteral(value, depth, level, opts);
  }
  return "null";
}

/** Printed text, plus whether it ends with a heredoc's closing marker. */
interface PrintedItem {
  readonly text: string;
  readonly endsWithHeredoc: boolean;
}

/** A body attribute's value. */
function printAttributeValue(
  value: Value,
  depth: number,
  opts: ResolvedStringifyOptions,
): PrintedItem {
  if (isExpression(value)) return lineExpression(value);
  const text = printValueExpression(value, depth, depth, opts);
  // printString writes either a quoted string or a heredoc.
  return {
    text,
    endsWithHeredoc: typeof value === "string" && text.startsWith("<<"),
  };
}

/**
 * An Expression's text for a place where it ends its line (a body
 * attribute, or the whole value given to Document.set): `.source` from
 * its first token on. The rest is kept verbatim, same-line comment
 * included, and its lines are not re-indented, so `.source` reads back
 * exactly for any Expression the parser produced (re-indenting could
 * also change a heredoc body, which is whitespace-sensitive). Trivia
 * before the first token is dropped: `parse` never puts any there, but
 * `exprToValue` on a node that starts its own line does
 * (`"\n  # lead\n  var.a"`), and after `y =` it would leave nothing on
 * the attribute's line. See inlineExpression for an Expression inside a
 * tuple or object literal.
 */
function lineExpression(expr: Expression): PrintedItem {
  const span = scanExpression(expr.source);
  return {
    text: expr.source.slice(span.start),
    endsWithHeredoc: span.endsWithHeredoc,
  };
}

/**
 * An Expression's text for a place where more text follows on its line
 * (a tuple item or an object-literal value). `.source` keeps the
 * same-line comment after the expression (it is the trailing trivia of
 * its last token), and that comment would hide the rest of the line,
 * so trivia before the first token and after the last is trimmed.
 */
function inlineExpression(expr: Expression): PrintedItem {
  const span = scanExpression(expr.source);
  return {
    text: expr.source.slice(span.start, span.end),
    endsWithHeredoc: span.endsWithHeredoc,
  };
}

/** Where an Expression's tokens start and end in its `.source`. */
interface ExpressionSpan {
  readonly start: number;
  readonly end: number;
  /** Whether the last token is a heredoc's closing marker. */
  readonly endsWithHeredoc: boolean;
}

/**
 * Lex an Expression's `.source` to find its first and last tokens.
 * `.source` never ends in a line break, and a closing marker only
 * closes a heredoc when a line break follows it (as in Go), so the
 * text is lexed with one added. Offsets still index into `.source`.
 */
function scanExpression(source: string): ExpressionSpan {
  let first: Token | undefined;
  let last: Token | undefined;
  for (const token of lex(new SourceFile(`${source}\n`))) {
    if (token.kind === TokenKind.NEWLINE || token.kind === TokenKind.EOF) {
      continue;
    }
    first ??= token;
    last = token;
  }
  if (!first || !last) {
    return { start: 0, end: source.length, endsWithHeredoc: false };
  }
  return {
    start: first.range.start.offset,
    end: Math.min(last.range.end.offset, source.length),
    endsWithHeredoc: last.kind === TokenKind.HEREDOC_END,
  };
}

function printNumber(n: number): string {
  // Non-finite numbers have no HCL representation; encode as null.
  if (!Number.isFinite(n)) return "null";
  return String(n);
}

function printTuple(
  items: ReadonlyArray<Value>,
  depth: number,
  level: number,
  opts: ResolvedStringifyOptions,
): string {
  if (items.length === 0) return "[]";
  const parts = items.map((v) => printTupleItem(v, depth, level + 1, opts));
  const inline = `[${parts.map((p) => p.text).join(", ")}]`;
  if (
    fitsInline(indent(depth, opts).length + inline.length) &&
    !containsNewline(inline)
  ) {
    return inline;
  }
  const innerIndent = lineIndent(level + 1, opts);
  const outerIndent = lineIndent(level, opts);
  // A heredoc's closing marker must end its line, so the comma after
  // it goes on the next line (`terraform fmt` keeps that shape).
  const body = parts
    .map(
      (p) =>
        `${innerIndent}${p.text}${p.endsWithHeredoc ? `\n${innerIndent}` : ""},`,
    )
    .join("\n");
  return `[\n${body}\n${outerIndent}]`;
}

function printTupleItem(
  value: Value,
  depth: number,
  level: number,
  opts: ResolvedStringifyOptions,
): PrintedItem {
  // A comma follows every item, so a string is always quoted here: a
  // heredoc's closing marker can't share its line with the comma.
  if (typeof value === "string") {
    return { text: quotedString(value), endsWithHeredoc: false };
  }
  if (isExpression(value)) return inlineExpression(value);
  return {
    text: printValueExpression(value, depth, level, opts),
    endsWithHeredoc: false,
  };
}

function printObjectLiteral(
  obj: Record<string, Value>,
  depth: number,
  level: number,
  opts: ResolvedStringifyOptions,
): string {
  const entries: string[] = [];
  for (const k of orderedKeys(obj, opts)) {
    const value = obj[k];
    if (value === undefined) continue;
    const keyText = formatObjectKey(k);
    // An entry may share its line with the next one (`{ a = x, b = 1 }`),
    // so an Expression's trailing comment is trimmed. A heredoc here
    // forces one entry per line, with no commas, so it can stay.
    const valText = isExpression(value)
      ? inlineExpression(value).text
      : printValueExpression(value, depth, level + 1, opts);
    entries.push(`${keyText} = ${valText}`);
  }
  if (entries.length === 0) return "{}";
  const inline = `{ ${entries.join(", ")} }`;
  if (
    fitsInline(indent(depth, opts).length + inline.length) &&
    !containsNewline(inline)
  ) {
    return inline;
  }
  const innerIndent = lineIndent(level + 1, opts);
  const outerIndent = lineIndent(level, opts);
  const body = entries.map((e) => `${innerIndent}${e}`).join("\n");
  return `{\n${body}\n${outerIndent}}`;
}

// ─────────────────────────────────────────────────────────────────────────────
// Strings (quoted + heredoc) with escape handling
// ─────────────────────────────────────────────────────────────────────────────

const HEREDOC_NEWLINE_THRESHOLD = 2;
const HEREDOC_WIDTH_THRESHOLD = 80;
const LONE_CR = /\r(?!\n)/;

function printString(
  value: string,
  depth: number,
  opts: ResolvedStringifyOptions,
): string {
  // Heredocs always end with a newline (the one before the closing
  // delimiter is part of the body). We can only lossly emit a value as
  // a heredoc when it already ends with \n — otherwise fall back to a
  // quoted string even if it would otherwise cross the thresholds.
  // A heredoc body can't hold a CR that is not part of a CRLF.
  const newlineCount = countOccurrences(value, "\n");
  const shouldConsiderHeredoc =
    newlineCount > HEREDOC_NEWLINE_THRESHOLD ||
    quotedString(value).length > HEREDOC_WIDTH_THRESHOLD;
  if (shouldConsiderHeredoc && value.endsWith("\n") && !LONE_CR.test(value)) {
    return printHeredoc(value, depth, opts);
  }
  return quotedString(value);
}

function quotedString(s: string): string {
  let out = '"';
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    // Escape template markers so the printed text isn't re-interpreted
    // on a subsequent parse.
    if (c === 0x24 /* $ */ && s.charCodeAt(i + 1) === 0x7b /* { */) {
      out += "$${";
      i++;
      continue;
    }
    if (c === 0x25 /* % */ && s.charCodeAt(i + 1) === 0x7b /* { */) {
      out += "%%{";
      i++;
      continue;
    }
    switch (c) {
      case 0x22:
        out += '\\"';
        continue;
      case 0x5c:
        out += "\\\\";
        continue;
      case 0x0a:
        out += "\\n";
        continue;
      case 0x0d:
        out += "\\r";
        continue;
      case 0x09:
        out += "\\t";
        continue;
      default:
        if (c < 0x20) {
          out += "\\u" + c.toString(16).padStart(4, "0");
          continue;
        }
        out += s[i]!;
    }
  }
  out += '"';
  return out;
}

function printHeredoc(
  value: string,
  depth: number,
  opts: ResolvedStringifyOptions,
): string {
  // Caller guarantees `value.endsWith("\n")`; that final newline is the
  // one that separates the last content line from the closing delimiter
  // line.
  // Escape only template markers; heredoc bodies don't use backslash
  // escapes. The replacements are functions because `$$` in a
  // replacement string means one `$`.
  const escaped = value
    .replace(/\$\{/g, () => "$${")
    .replace(/%\{/g, () => "%%{");
  const delimiter = chooseHeredocDelimiter(escaped);
  return `<<${delimiter}\n${escaped}${indent(depth, opts)}${delimiter}`;
}

function chooseHeredocDelimiter(body: string): string {
  let name = "EOT";
  let n = 0;
  // The delimiter must not appear as a whole-line token inside the body.
  const hasCollision = (d: string): boolean => {
    const lines = body.split(/\r?\n/);
    return lines.some((l) => l.trim() === d);
  };
  while (hasCollision(name)) {
    n++;
    name = `EOT${n}`;
  }
  return name;
}

// ─────────────────────────────────────────────────────────────────────────────
// Identifier + key formatting
// ─────────────────────────────────────────────────────────────────────────────

export function isValidIdentifier(s: string): boolean {
  if (s.length === 0) return false;
  const first = s.codePointAt(0)!;
  if (!isIdStart(first)) return false;
  let i = first > 0xffff ? 2 : 1;
  while (i < s.length) {
    const cp = s.codePointAt(i)!;
    if (!isIdContinue(cp)) return false;
    i += cp > 0xffff ? 2 : 1;
  }
  return true;
}

/**
 * Keys that are identifiers but do not read back as a name in an
 * object literal: `{ for = 1 }` starts a for expression, and
 * `{ null = 1 }` has a null key. `true` and `false` read back as the
 * strings "true" and "false", so they stay bare.
 */
const OBJECT_KEY_KEYWORDS: ReadonlySet<string> = new Set(["for", "null"]);

/** Format a key inside an object literal (`{ key = value }`). */
function formatObjectKey(key: string): string {
  return isValidIdentifier(key) && !OBJECT_KEY_KEYWORDS.has(key)
    ? key
    : quotedString(key);
}

// ─────────────────────────────────────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────────────────────────────────────

function resolveOptions(
  options: StringifyOptions,
  lines?: LineIndent,
): ResolvedStringifyOptions {
  return {
    indent: options.indent ?? DEFAULTS.indent,
    trailingNewline: options.trailingNewline ?? DEFAULTS.trailingNewline,
    sortKeys: options.sortKeys ?? DEFAULTS.sortKeys,
    replacer: options.replacer,
    lines,
  };
}

/**
 * Run the replacer over the whole tree before anything is printed, the
 * way JSON.stringify does: once for the root (key `""`), then once for
 * every key of every plain object in what it returned, labels included.
 * The block-or-attribute choice is then made on the replaced values,
 * so the output reads back to them. Tuple items are not passed to the
 * replacer, but objects inside a tuple are walked. An Expression is a
 * leaf.
 */
function applyReplacer(value: Value, opts: ResolvedStringifyOptions): Value {
  const replacer = opts.replacer;
  if (!replacer) return value;
  const walk = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(walk);
    if (!isPlainObject(v)) return v;
    const out: Record<string, Value> = {};
    for (const key of orderedKeys(v, opts)) {
      const next = replacer(key, v[key]);
      if (next === undefined) continue;
      // defineProperty, so a "__proto__" key stays an own key.
      Object.defineProperty(out, key, {
        value: walk(next),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return out;
  };
  return walk(replacer("", value)) as Value;
}

function orderedKeys(
  obj: Record<string, Value>,
  opts: ResolvedStringifyOptions,
): string[] {
  return opts.sortKeys ? Object.keys(obj).sort() : Object.keys(obj);
}

function isPlainObject(v: unknown): v is Record<string, Value> {
  if (typeof v !== "object" || v === null) return false;
  if (Array.isArray(v)) return false;
  if (isExpression(v)) return false;
  // Exclude non-plain objects (Date, Map, etc.). A "plain" object has a
  // null prototype or Object.prototype as its prototype.
  const proto = Object.getPrototypeOf(v) as object | null;
  return proto === null || proto === Object.prototype;
}

/**
 * True when `value` can be written as one or more blocks that parse
 * back to it: a block list, a label layer, or a plain object whose
 * keys are all identifiers (each key is then an attribute or a nested
 * block inside the block body, chosen on its own).
 */
function canEmitAsBlocks(value: Value): boolean {
  if (isBlockList(value)) return true;
  if (!isPlainObject(value)) return false;
  return hasIdentifierKeys(value) || isLabelLayer(value);
}

/**
 * A list of blocks that share a type and labels: two or more plain
 * objects, each usable as a block body. One block parses as a plain
 * object, never as a one-item list, so a one-item list stays a tuple.
 */
function isBlockList(
  value: Value,
): value is ReadonlyArray<Record<string, Value>> {
  return (
    Array.isArray(value) &&
    value.length > 1 &&
    value.every((item) => isPlainObject(item) && hasIdentifierKeys(item))
  );
}

/**
 * A "label layer": a non-empty object whose every value can itself be
 * written as blocks, so each key can become one more block label.
 * Labels are quoted strings, so any key works, including "" and keys
 * that are not identifiers.
 */
function isLabelLayer(obj: Record<string, Value>): boolean {
  const values = Object.values(obj);
  if (values.length === 0) return false;
  return values.every(canEmitAsBlocks);
}

/** True when every key of `obj` can be a bare attribute or block name. */
function hasIdentifierKeys(obj: Record<string, Value>): boolean {
  return Object.keys(obj).every(isValidIdentifier);
}

/** The indent of a body at `depth`. */
function indent(depth: number, opts: ResolvedStringifyOptions): string {
  return " ".repeat(depth * opts.indent);
}

/**
 * The indent of a line of a multi-line value at nesting `level`. It is
 * built only for a line that is written, so an indent option that no
 * line uses (a negative one, say) still gives flat output.
 */
function lineIndent(level: number, opts: ResolvedStringifyOptions): string {
  const lines = opts.lines;
  return lines ? lines.base + lines.step().repeat(level) : indent(level, opts);
}

function countOccurrences(s: string, needle: string): number {
  if (needle.length === 0) return 0;
  let count = 0;
  let idx = 0;
  while ((idx = s.indexOf(needle, idx)) !== -1) {
    count++;
    idx += needle.length;
  }
  return count;
}

const INLINE_WIDTH_LIMIT = 80;

function fitsInline(width: number): boolean {
  return width <= INLINE_WIDTH_LIMIT;
}

function containsNewline(s: string): boolean {
  return s.indexOf("\n") !== -1;
}

function describe(v: unknown): string {
  if (v === null) return "null";
  if (Array.isArray(v)) return "array";
  return typeof v;
}
