/**
 * `Document` — the trivia-aware, mutable view over a parsed HCL source.
 *
 * Unlike `HCL.parse` which produces a lossy plain-JS `Value`, `Document`
 * keeps the full CST. `Document.toString()` is byte-identical to the
 * original source for any well-formed input, and `set` / `delete`
 * mutate the tree in place while preserving surrounding trivia
 * (comments, blank lines, indentation) per the guarantees in
 * docs/design.md §7.2.
 *
 * M7 scope (per the milestone scope question):
 *   - set / delete for attributes at any body level
 *   - delete for whole blocks identified by type + labels
 *   - insertion of new attributes at the end of the enclosing body
 *   - numeric path segments index into duplicate-block groups
 *
 * Out of scope for M7: editing block headers (type, labels), replacing
 * a whole block with a new subtree.
 */

import { HCLParseError } from "../errors.js";
import { SourceFile } from "../source.js";
import { TokenKind, type Token } from "../lexer/token.js";
import {
  parse as parseBody,
  type ParserOptions,
} from "../parser/parser.js";
import type {
  AttributeNode,
  BlockNode,
  BodyNode,
  ExprNode,
  Node,
} from "../parser/nodes.js";
import { print } from "../parser/print.js";
import {
  isValidIdentifier,
  stringifyExpression,
  type LineIndent,
} from "../printer/canonical.js";
import { exprToValue, isExpression, toValue, type Value } from "../value.js";

export interface DocumentOptions {
  /** Filename used in error messages. Default: "<input>". */
  filename?: string;
  /**
   * Throw on first error (default) or collect all errors and throw an
   * aggregate HCLParseError with `errors[]`.
   */
  bail?: boolean;
}

/** U+FEFF, a byte order mark when it starts the file. */
const BOM = "\ufeff";

/** One segment of a path — identifier, string, or numeric index. */
export type PathSegment = string | number;

export class Document {
  /**
   * The SourceFile wrapping the original input (unchanged by edits —
   * the live CST stays in `body`).
   */
  readonly source: SourceFile;
  /**
   * Mutable CST root. Edits to the body (via the editing API or by
   * direct mutation) show up in subsequent `toString()` / `toValue()`
   * calls.
   */
  readonly body: BodyNode;
  /**
   * Whether the source starts with a byte order mark. The parser keeps
   * it as leading trivia of the first token, where edits that move that
   * trivia would lose it or move it; the constructor takes it out of the
   * tree and `toString` puts it back in front.
   */
  private readonly bom: boolean;

  constructor(sourceText: string, options: DocumentOptions = {}) {
    const src = new SourceFile(sourceText, options.filename);
    const result = parseBody(src, {
      bail: options.bail ?? true,
    } satisfies ParserOptions);
    if (result.errors.length > 0) {
      const first = result.errors[0]!;
      const message =
        result.errors.length === 1
          ? first.message
          : `${result.errors.length} parse errors; first: ${first.message}`;
      throw new HCLParseError(src, first.range, message, result.errors);
    }
    this.source = src;
    this.body = result.body;
    const first = firstToken(this.body);
    this.bom = first?.leadingTrivia.startsWith(BOM) ?? false;
    if (first && this.bom) {
      mutateToken(first, { leadingTrivia: first.leadingTrivia.slice(1) });
    }
  }

  /**
   * Re-emit the current CST. For an unedited Document, this is
   * byte-identical to the original source by construction.
   */
  toString(): string {
    return (this.bom ? BOM : "") + print(this.body);
  }

  /** Convert the CST to the same `Value` shape that `HCL.parse` returns. */
  toValue(): Value {
    return toValue(this.body);
  }

  // ───────────────────────────────────────────────────────────────────────
  // Navigation
  // ───────────────────────────────────────────────────────────────────────

  /**
   * Resolve a path to its CST node. Returns undefined if the path does
   * not exist. For duplicate-block groups with no numeric index given,
   * returns the first matching block (matching `HCL.parse`'s grouping
   * semantics when accessing by key).
   */
  get(path: string | PathSegment[]): Node | undefined {
    const segs = parsePath(path);
    const resolved = resolve(this.body, segs);
    return resolved?.node;
  }

  // ───────────────────────────────────────────────────────────────────────
  // Edits
  // ───────────────────────────────────────────────────────────────────────

  /**
   * Replace the value of an existing attribute, or insert a new
   * attribute at the end of the enclosing body. The attribute's
   * surrounding trivia (leading comments, same-line trailing comments)
   * is preserved on replacement. When the new value ends in a heredoc,
   * a same-line comment moves onto its own line above the attribute.
   */
  set(path: string | PathSegment[], value: Value): void {
    const segs = parsePath(path);
    if (segs.length === 0) {
      throw new Error("set() requires a non-empty path");
    }
    // Inserted line breaks match the file's: CRLF if its first line
    // break is CRLF, LF otherwise.
    const newline = /\r?\n/.exec(this.source.text)?.[0] ?? "\n";
    // The file's indent step. Finding it can walk the whole file, so it
    // is found only when needed (a value that spans lines, an argument
    // put into an empty or one-line block), and at most once per edit.
    const fileStep = once(() => fileIndentStep(this.body));
    const resolved = resolve(this.body, segs);
    if (resolved && resolved.node.kind === "Attribute") {
      const attr = resolved.node;
      const block = resolved.parentBlock;
      const base = argumentLineIndent(
        resolved.parentBody,
        block,
        resolved.indexInParts,
      );
      replaceAttributeValue(attr, value, {
        base,
        step: once(() => indentStep(block, base, fileStep)),
      });
      // A heredoc's closing marker has to end its line, so a one-line
      // block can't hold one, and nothing else can follow it there.
      const end = lastToken(attr.expression);
      if (end?.kind === TokenKind.HEREDOC_END) {
        endHeredocLine(
          resolved.parentBody,
          block,
          attr,
          end,
          newline,
          fileStep,
        );
      }
      return;
    }
    // Insert a new attribute. Parent path is everything but the last
    // segment; the last segment is the new attribute name.
    const parentSegs = segs.slice(0, -1);
    const newName = segs[segs.length - 1];
    if (typeof newName !== "string") {
      throw new Error("new attribute name must be a string");
    }
    let block: BlockNode | null = null;
    if (parentSegs.length > 0) {
      block = parentBlockFor(this.body, parentSegs) ?? null;
      if (!block) {
        throw new Error(`set() could not locate parent body for path ${JSON.stringify(segs)}`);
      }
    }
    insertAttribute(
      block?.body ?? this.body,
      block,
      newName,
      value,
      newline,
      fileStep,
    );
  }

  /**
   * Remove an attribute or block at `path`. Returns true when something
   * was removed, false when the path did not resolve.
   */
  delete(path: string | PathSegment[]): boolean {
    const segs = parsePath(path);
    if (segs.length === 0) return false;
    const resolved = resolve(this.body, segs);
    if (!resolved) return false;
    if (resolved.node.kind !== "Attribute" && resolved.node.kind !== "Block") {
      return false;
    }
    return removeBodyChild(resolved.parentBody, resolved.indexInParts);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Path parsing
// ─────────────────────────────────────────────────────────────────────────────

function parsePath(path: string | PathSegment[]): PathSegment[] {
  if (Array.isArray(path)) {
    return path.map((s) => coerceSegment(s));
  }
  if (path.length === 0) return [];
  return path.split(".").map((s) => coerceSegment(s));
}

function coerceSegment(s: PathSegment): PathSegment {
  if (typeof s === "number") return s;
  return /^\d+$/.test(s) ? Number(s) : s;
}

// ─────────────────────────────────────────────────────────────────────────────
// Navigation internals
// ─────────────────────────────────────────────────────────────────────────────

interface Resolved {
  readonly node: Node;
  readonly parentBody: BodyNode;
  /** The block whose body is `parentBody`; null for the document root. */
  readonly parentBlock: BlockNode | null;
  readonly indexInParts: number;
}

/**
 * Walk the CST to find the node for `segments`. Returns the node along
 * with its parent body and index in that body's `parts` array (needed
 * for delete and for locating insertion points). `owner` is the block
 * whose body `body` is, or null for the root.
 */
function resolve(
  body: BodyNode,
  segments: PathSegment[],
  owner: BlockNode | null = null,
): Resolved | undefined {
  if (segments.length === 0) return undefined;
  const [first, ...rest] = segments;

  // Attribute match. Only valid when the path terminates here.
  if (typeof first === "string") {
    const attrIdx = body.parts.findIndex(
      (p) => isAttribute(p) && p.name === first,
    );
    if (attrIdx >= 0) {
      const node = body.parts[attrIdx]!;
      if (rest.length === 0 && isAttribute(node)) {
        return { node, parentBody: body, parentBlock: owner, indexInParts: attrIdx };
      }
      // Attribute match but path continues — attributes hold expressions
      // which this version does not descend into.
      return undefined;
    }
  }

  // Block match: peel labels, then optionally an index, then descend.
  if (typeof first !== "string") return undefined;
  return resolveBlock(body, first, rest, owner);
}

function resolveBlock(
  body: BodyNode,
  type: string,
  rest: PathSegment[],
  owner: BlockNode | null,
): Resolved | undefined {
  // Find all candidate blocks of this type.
  const candidates: { block: BlockNode; idx: number }[] = [];
  body.parts.forEach((p, idx) => {
    if (isBlock(p) && p.type === type) candidates.push({ block: p, idx });
  });
  if (candidates.length === 0) return undefined;

  // Peel label segments as long as they match. A candidate is kept in
  // the running if its labels agree with the peeled segments so far.
  let labelDepth = 0;
  let matching = candidates;
  while (labelDepth < rest.length) {
    const seg = rest[labelDepth];
    if (typeof seg !== "string") break;
    const next = matching.filter(({ block }) => {
      const labels = block.labels?.labels ?? [];
      return labels[labelDepth]?.value === seg;
    });
    if (next.length === 0) break;
    matching = next;
    labelDepth++;
  }

  // Narrow to blocks whose label count exactly matches the peel depth —
  // otherwise the path segment is either an index into a duplicate
  // group or a body-level key.
  let exact = matching.filter(
    ({ block }) => (block.labels?.labels.length ?? 0) === labelDepth,
  );
  if (exact.length === 0) {
    // No exact match; still allow longer-label blocks to match a path
    // that stops at the type (test: {"resource"} against a resource
    // with 2 labels). Caller sees the first candidate.
    exact = matching;
  }

  let remaining = rest.slice(labelDepth);

  // Numeric index into the duplicate-block group.
  if (remaining.length > 0 && typeof remaining[0] === "number") {
    const i = remaining[0];
    if (i < 0 || i >= exact.length) return undefined;
    const chosen = exact[i]!;
    remaining = remaining.slice(1);
    if (remaining.length === 0) {
      return {
        node: chosen.block,
        parentBody: body,
        parentBlock: owner,
        indexInParts: chosen.idx,
      };
    }
    return resolve(chosen.block.body, remaining, chosen.block);
  }

  if (remaining.length === 0) {
    const chosen = exact[0]!;
    return {
      node: chosen.block,
      parentBody: body,
      parentBlock: owner,
      indexInParts: chosen.idx,
    };
  }

  // Descend: with multiple candidates and no index, pick the first.
  const chosen = exact[0]!;
  return resolve(chosen.block.body, remaining, chosen.block);
}

/**
 * Find the block whose body WOULD contain an attribute whose key is the
 * last segment of the full path. Used by set() when the path does not
 * currently resolve. Creates no new structure — returns undefined if
 * `parentSegs` does not name a block.
 */
function parentBlockFor(
  rootBody: BodyNode,
  parentSegs: PathSegment[],
): BlockNode | undefined {
  const resolved = resolve(rootBody, parentSegs);
  if (resolved && isBlock(resolved.node)) return resolved.node;
  return undefined;
}

function isAttribute(n: unknown): n is AttributeNode {
  return (
    typeof n === "object" &&
    n !== null &&
    (n as { kind?: unknown }).kind === "Attribute"
  );
}

function isBlock(n: unknown): n is BlockNode {
  return (
    typeof n === "object" &&
    n !== null &&
    (n as { kind?: unknown }).kind === "Block"
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// Mutation: attribute value replacement
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Replace `attr.expression` with a newly-built ExprNode carrying the
 * given Value. The IDENT + ASSIGN tokens and trivia around them stay
 * untouched; the replacement preserves the old expression's first-
 * token leading trivia (the space after `=`) and last-token trailing
 * trivia (typically empty, occasionally a same-line comment). `lines`
 * places the lines of a multi-line value.
 */
function replaceAttributeValue(
  attr: AttributeNode,
  value: Value,
  lines: LineIndent,
): void {
  const oldExpr = attr.expression;
  const oldFirst = firstToken(oldExpr);
  const oldLast = lastToken(oldExpr);

  const newExprText = stringifyExpression(value, {}, lines);
  const newExpr = parseExpressionStandalone(newExprText);

  // Preserve adjacent trivia.
  const newFirst = firstToken(newExpr);
  const newLast = lastToken(newExpr);
  if (oldFirst && newFirst) {
    mutateToken(newFirst, { leadingTrivia: oldFirst.leadingTrivia });
  }
  if (oldLast && newLast) {
    mutateToken(newLast, { trailingTrivia: oldLast.trailingTrivia });
  }

  // Splice the new expression in place of the old.
  const parts = attr.parts as unknown as (Token | ExprNode)[];
  const exprIdx = parts.indexOf(oldExpr);
  if (exprIdx < 0) {
    throw new Error("internal: attribute's expression not found in parts");
  }
  parts[exprIdx] = newExpr;
  (attr as { expression: ExprNode }).expression = newExpr;
  // Range end moves with the new expression.
  (attr as { range: AttributeNode["range"] }).range = {
    start: attr.range.start,
    end: newExpr.range.end,
  };
}

/**
 * Parse a fragment of HCL as a standalone expression. Used by
 * replaceAttributeValue to get a fully-structured ExprNode from
 * canonical-printer output.
 */
function parseExpressionStandalone(text: string): ExprNode {
  // Scaffold as an attribute so parseBody handles it reliably; extract
  // the expression afterwards. `a` is a minimal valid HCL identifier.
  const scaffolded = `a = ${text}\n`;
  const src = new SourceFile(scaffolded);
  const result = parseBody(src, { bail: true });
  const attr = result.body.attributes[0];
  if (!attr) throw new Error("internal: canonical printer produced unparseable expression");
  return attr.expression;
}

// ─────────────────────────────────────────────────────────────────────────────
// Mutation: new attribute insertion
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Append a new attribute to the end of `body`, which is `block`'s body
 * or (when `block` is null) the document root. Indentation is copied
 * from the body's existing statements; if none exist, it is one level
 * past the block's own line (see innerIndent). The new entry is
 * preceded by a NEWLINE so it does not merge with the previous
 * statement. `fileStep` gives the file's indent step.
 *
 * A block that opens and closes on one line (`b {}`, `b { a = 1 }`) is
 * split over lines first: HCL allows at most one argument in a one-line
 * block, and only when it closes on that line.
 */
function insertAttribute(
  body: BodyNode,
  block: BlockNode | null,
  name: string,
  value: Value,
  newline: string,
  fileStep: FileStep,
): void {
  const parts = body.parts as unknown as (AttributeNode | BlockNode | Token)[];
  let indentTrivia = detectBodyIndent(body) ?? "";
  if (block) {
    const inner = once(() => innerIndent(block, fileStep));
    // A one-line block holds at most one statement, so after a split
    // the new one goes at the indent just given to that one.
    indentTrivia = splitBlock(block, newline, inner)
      ? inner()
      : (detectBodyIndent(body) ?? inner());
  }

  // Build the attribute source directly: `name = <expr>`. Using
  // stringifyExpression keeps object-typed values as object literals
  // rather than letting the body-level block-vs-attribute policy kick
  // in and emit them as blocks.
  const keyText = isValidIdentifier(name) ? name : JSON.stringify(name);
  const base = indentTrivia;
  const step = once(() => indentStep(block, base, fileStep));
  const exprText = stringifyExpression(value, {}, { base, step });
  const attrSource = `${keyText} = ${exprText}`;
  const scaffolded = `${attrSource}\n`;
  const parsed = parseBody(new SourceFile(scaffolded), { bail: true });
  const newAttr = parsed.body.attributes[0];
  if (!newAttr) {
    throw new Error("internal: could not parse newly-formatted attribute");
  }

  // Stamp the attribute's first-token leading trivia with the target
  // indent (stripping whatever the re-parse inherited).
  const first = firstToken(newAttr);
  if (first) mutateToken(first, { leadingTrivia: indentTrivia });

  // If the body does not already end with a NEWLINE (a file with no
  // final line break), insert one first. Otherwise append directly,
  // followed by a fresh NEWLINE so subsequent inserts behave
  // identically.
  const { insertAt, needsLeadingNewline } = findAppendInsertion(parts);
  const additions: (AttributeNode | BlockNode | Token)[] = [];
  if (needsLeadingNewline) additions.push(makeNewlineToken(newline));
  additions.push(newAttr);
  additions.push(makeNewlineToken(newline));
  parts.splice(insertAt, 0, ...additions);
}

/**
 * Lay out a block that opens or closes on a line with other content
 * (`b {}`, `b { a = 1 }`) the way `terraform fmt` writes a block: a line
 * break after `{`, its statement on its own line at the indent `inner`
 * gives (see innerIndent), and `}` on its own line at the block's
 * indent. The blanks that padded the braces go; comments stay. The
 * statement's later lines move in with it (see indentLaterLines). Does
 * nothing to a block already laid out that way. Returns true when the
 * body started on the `{` line.
 */
function splitBlock(
  block: BlockNode,
  newline: string,
  inner: () => string,
): boolean {
  const body = block.body;
  const parts = body.parts as unknown as (AttributeNode | BlockNode | Token)[];
  const opensOnBraceLine = !isNewline(parts[0]);
  const closesOnContentLine = !isNewline(parts[parts.length - 1]);
  const bodyIdx = block.parts.indexOf(body);
  const lbrace = block.parts[bodyIdx - 1] as Token;
  const rbrace = block.parts[bodyIdx + 1] as Token;

  if (opensOnBraceLine) {
    mutateToken(lbrace, { trailingTrivia: trimEndBlanks(lbrace.trailingTrivia) });
    parts.unshift(makeNewlineToken(newline));
    const stmt = parts[1];
    const moved = isNode(stmt) ? firstToken(stmt) : undefined;
    if (moved) {
      mutateToken(moved, {
        leadingTrivia: inner() + moved.leadingTrivia.replace(/^[ \t]+/, ""),
      });
    }
    if (isAttribute(stmt)) {
      const delta = extraIndent(startIndent(firstToken(block)), inner());
      indentLaterLines(stmt, delta);
    }
  }
  if (closesOnContentLine) {
    // An empty body now holds just the line break added above.
    const last = parts[parts.length - 1]!;
    if (!isNewline(last)) {
      const tok = lastToken(last);
      if (tok) mutateToken(tok, { trailingTrivia: trimEndBlanks(tok.trailingTrivia) });
      parts.push(makeNewlineToken(newline));
    }
    mutateToken(rbrace, {
      leadingTrivia:
        startIndent(firstToken(block)) +
        rbrace.leadingTrivia.replace(/^[ \t]+/, ""),
    });
  }
  return opensOnBraceLine;
}

/**
 * Make the heredoc that ends `attr`'s value (`end` is its closing
 * marker) also end its line. `block` is the block whose body `body` is,
 * or null at the top level. A one-line block is split over lines first,
 * with `fileStep` giving the file's indent step.
 * What followed the old value on that line, a comment, moves onto a
 * line of its own just above the attribute, at the attribute's indent:
 * `a = 1 # c` becomes `# c` then `a = <<EOT`. Blanks there are dropped.
 * If nothing ends the line (the attribute ends a file with no final line
 * break), a line break is added.
 *
 * The moved comment becomes the leading trivia of the NEWLINE token
 * that ends its new line, which is how the lexer reads a comment on a
 * line of its own, so the tree matches a fresh parse of the output.
 */
function endHeredocLine(
  body: BodyNode,
  block: BlockNode | null,
  attr: AttributeNode,
  end: Token,
  newline: string,
  fileStep: FileStep,
): void {
  const parts = body.parts as unknown as (AttributeNode | BlockNode | Token)[];
  let rest = end.trailingTrivia;
  mutateToken(end, { trailingTrivia: "" });
  // A block comment that starts on this line but ends on a later one is
  // not trailing trivia: it leads the next token. That is the line break
  // or EOF, or in a one-line block, where nothing follows the attribute
  // in its body, the `}`. Take it before the split, which would leave it
  // in front of the `}`.
  const next = parts[parts.indexOf(attr) + 1] ?? (block && closingBrace(block));
  if (
    isTokenLike(next) &&
    (next.kind === TokenKind.NEWLINE ||
      next.kind === TokenKind.EOF ||
      next.kind === TokenKind.RBRACE)
  ) {
    rest += next.leadingTrivia;
    mutateToken(next, { leadingTrivia: "" });
  }
  // A heredoc's closing marker has to end its line, so a one-line block
  // can't hold one.
  if (block) splitBlock(block, newline, () => innerIndent(block, fileStep));
  const idx = parts.indexOf(attr);
  if (!isNewline(parts[idx + 1])) {
    parts.splice(idx + 1, 0, makeNewlineToken(newline));
  }
  // A line comment at the end of a file with no final line break keeps
  // a lone CR (it is not a line break). It goes with the blanks, so the
  // moved line ends in just the file's line break, as a fresh parse
  // reads it.
  const comment = rest.replace(/^[ \t]+|[ \t\r]+$/g, "");
  if (comment) {
    const line = makeNewlineToken(newline);
    mutateToken(line, {
      leadingTrivia: lineIndent(firstToken(attr)) + comment,
    });
    parts.splice(idx, 0, line);
  }
}

/**
 * Add `delta` to the indent of each line of `attr` after its first, for
 * an argument that moved `delta` further in. Only a value that is all
 * literals moves: an Expression's lines are kept as written (design.md
 * 8.1). Lines inside a quoted string, a heredoc or a comment stay as they
 * are, and blank lines stay blank, so the value does not change.
 */
function indentLaterLines(attr: AttributeNode, delta: string): void {
  if (!delta || hasExpression(exprToValue(attr.expression))) return;
  let quotes = 0;
  let heredoc = false;
  // Whether the text before the current token ends a line.
  let lineEnded = false;
  allTokens(attr).forEach((tok, i) => {
    if (heredoc) {
      heredoc = tok.kind !== TokenKind.HEREDOC_END;
      return;
    }
    if (quotes === 0 && i > 0) {
      const lead = tok.leadingTrivia;
      const blank = tok.kind === TokenKind.NEWLINE;
      mutateToken(tok, {
        leadingTrivia: indentLineStarts(lead, lineEnded, delta, blank),
      });
    }
    if (tok.kind === TokenKind.OQUOTE) quotes++;
    else if (tok.kind === TokenKind.CQUOTE) quotes--;
    else if (tok.kind === TokenKind.HEREDOC_BEGIN && quotes === 0) {
      heredoc = true;
    }
    lineEnded = quotes === 0 && tok.kind === TokenKind.NEWLINE;
    if (quotes === 0 && !heredoc) {
      const trail = tok.trailingTrivia;
      mutateToken(tok, {
        trailingTrivia: indentLineStarts(trail, false, delta, false),
      });
    }
  });
}

/**
 * `trivia` with `delta` added at the start of each line in it: after
 * each line break that is not inside a comment, and at its start when
 * `lineStart`. A line with nothing but blanks gets nothing; `beforeBreak`
 * says a line break follows the trivia.
 */
function indentLineStarts(
  trivia: string,
  lineStart: boolean,
  delta: string,
  beforeBreak: boolean,
): string {
  let out = "";
  let i = 0;
  const startLine = () => {
    const end = i + /^[ \t]*/.exec(trivia.slice(i))![0].length;
    const blank =
      end === trivia.length
        ? beforeBreak
        : trivia[end] === "\n" || trivia[end] === "\r";
    if (!blank) out += delta;
  };
  if (lineStart) startLine();
  while (i < trivia.length) {
    let end = i + 1;
    if (trivia[i] === "#" || trivia.startsWith("//", i)) {
      end = trivia.indexOf("\n", i);
      if (end < 0) end = trivia.length;
    } else if (trivia.startsWith("/*", i)) {
      end = trivia.indexOf("*/", i + 2);
      end = end < 0 ? trivia.length : end + 2;
    }
    out += trivia.slice(i, end);
    const broke = trivia[i] === "\n";
    i = end;
    if (broke) startLine();
  }
  return out;
}

/** Whether `v` is or holds an Expression. */
function hasExpression(v: Value): boolean {
  if (isExpression(v)) return true;
  if (Array.isArray(v)) return v.some(hasExpression);
  if (v !== null && typeof v === "object") {
    return Object.values(v).some(hasExpression);
  }
  return false;
}

/** The `}` that closes `block`. */
function closingBrace(block: BlockNode): Token {
  return block.parts[block.parts.indexOf(block.body) + 1] as Token;
}

/**
 * The indent of the line that `body.parts[idx]`, an argument, starts
 * on: its own, or in a one-line block (`b { a = 1 }`), the block's. A
 * block comment before it that ends on that line does not count: the
 * indent is where the comment starts, as `terraform fmt` sees it.
 */
function argumentLineIndent(
  body: BodyNode,
  block: BlockNode | null,
  idx: number,
): string {
  if (block && !isNewline(body.parts[idx - 1])) {
    return startIndent(firstToken(block));
  }
  return startIndent(firstToken(body.parts[idx]!));
}

/**
 * One indent level in this file, for the lines of a multi-line value
 * whose argument's line is indented `base`: what that line adds to the
 * line of `block`, the block that holds it. Failing that (a top-level
 * argument, a one-line block), the file's step that `fileStep` gives.
 * Failing that, two spaces, or a tab when `base` ends in one.
 */
function indentStep(
  block: BlockNode | null,
  base: string,
  fileStep: FileStep,
): string {
  if (block) {
    const step = extraIndent(startIndent(firstToken(block)), base);
    if (step) return step;
  }
  return fileStep() ?? (base.endsWith("\t") ? "\t" : "  ");
}

/** Gives the file's indent step (see fileIndentStep), if it has one. */
type FileStep = () => string | undefined;

/**
 * The file's indent step: what the first statement on its own line in a
 * block adds to the block's line, for the first block in the file, in
 * order and depth first, where that is more. Undefined when no block has
 * one.
 */
function fileIndentStep(body: BodyNode): string | undefined {
  for (const block of body.parts) {
    if (!isBlock(block)) continue;
    const parts = block.body.parts;
    // A body that starts on the `{` line holds one argument, no more.
    if (!isNewline(parts[0])) continue;
    const own = parts.find(
      (p, i) => (isAttribute(p) || isBlock(p)) && isNewline(parts[i - 1]),
    );
    if (own) {
      const step = extraIndent(
        startIndent(firstToken(block)),
        startIndent(firstToken(own)),
      );
      if (step) return step;
    }
    const nested = fileIndentStep(block.body);
    if (nested !== undefined) return nested;
  }
  return undefined;
}

/** What `inner` adds to `outer`, or "" when it does not start with it. */
function extraIndent(outer: string, inner: string): string {
  return inner.startsWith(outer) ? inner.slice(outer.length) : "";
}

/**
 * One level past `block`'s line, for an argument inserted into it when
 * it is empty or on one line: the block's indent plus the file's step
 * (see fileIndentStep). In a file with no step to find, a tab when the
 * block's line is indented with tabs, else two spaces.
 */
function innerIndent(block: BlockNode, fileStep: FileStep): string {
  const indent = startIndent(firstToken(block));
  return indent + (fileStep() ?? (indent.endsWith("\t") ? "\t" : "  "));
}

/** `f`, run at most once: later calls give its first result. */
function once<T>(f: () => T): () => T {
  let box: { value: T } | undefined;
  return () => (box ??= { value: f() }).value;
}

/**
 * Work out where to insert new statements in a body: just before the
 * EOF token (if present) or at the very end. Also indicates whether a
 * leading NEWLINE is needed (true when the last content before the
 * insertion point is not already a NEWLINE).
 */
function findAppendInsertion(
  parts: ReadonlyArray<AttributeNode | BlockNode | Token>,
): { insertAt: number; needsLeadingNewline: boolean } {
  // EOF is always the last token in the root body; block bodies don't
  // carry one.
  let insertAt = parts.length;
  const last = parts[parts.length - 1];
  if (last && !isNode(last) && last.kind === TokenKind.EOF) {
    insertAt = parts.length - 1;
  }
  const prev = parts[insertAt - 1];
  const needsLeadingNewline =
    prev !== undefined && (isNode(prev) || prev.kind !== TokenKind.NEWLINE);
  return { insertAt, needsLeadingNewline };
}

function isNode(x: unknown): x is AttributeNode | BlockNode {
  return typeof x === "object" && x !== null && !("lexeme" in x);
}

function isNewline(x: unknown): boolean {
  return isTokenLike(x) && x.kind === TokenKind.NEWLINE;
}

/**
 * Indentation of the body's first statement, or undefined when the body
 * has none.
 */
function detectBodyIndent(body: BodyNode): string | undefined {
  for (const part of body.parts) {
    if (isAttribute(part) || isBlock(part)) {
      const first = firstToken(part);
      if (first) {
        // Pull the indentation from the first-token leading trivia.
        const match = /[ \t]*$/.exec(first.leadingTrivia);
        return match ? match[0] : "";
      }
    }
  }
  return undefined;
}

/**
 * The blanks at the start of the line `tok` is on. A statement's first
 * token follows a NEWLINE token (or starts the file), so its leading
 * trivia starts at the beginning of a line, unless a block comment in
 * it spans lines.
 */
function lineIndent(tok: Token | undefined): string {
  if (!tok) return "";
  const trivia = tok.leadingTrivia;
  const lineStart = trivia.lastIndexOf("\n") + 1;
  return /^[ \t]*/.exec(trivia.slice(lineStart))![0];
}

/**
 * The blanks at the start of the line where `tok`'s leading trivia
 * starts. For a statement's first token, that is the statement's own
 * line, or, when a block comment that runs over lines ends on the
 * statement's line, the line that comment starts on.
 */
function startIndent(tok: Token | undefined): string {
  return tok ? /^[ \t]*/.exec(tok.leadingTrivia)![0] : "";
}

function trimEndBlanks(s: string): string {
  return s.replace(/[ \t]+$/, "");
}

function makeNewlineToken(lexeme: string): Token {
  // A synthetic NEWLINE used for inserted separators. It carries no
  // trivia of its own — any leading / trailing context belongs to
  // adjacent real tokens.
  return {
    kind: TokenKind.NEWLINE,
    lexeme,
    leadingTrivia: "",
    trailingTrivia: "",
    range: {
      start: { line: 0, column: 0, offset: 0 },
      end: { line: 0, column: 0, offset: lexeme.length },
    },
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Mutation: deletion
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Remove `body.parts[index]` (an attribute or block) and the NEWLINE
 * immediately following it, if one is present, so the deletion does
 * not leave a blank line behind.
 */
function removeBodyChild(body: BodyNode, index: number): boolean {
  const parts = body.parts as unknown as (AttributeNode | BlockNode | Token)[];
  if (index < 0 || index >= parts.length) return false;
  let deleteCount = 1;
  const next = parts[index + 1];
  if (next && !isNode(next) && next.kind === TokenKind.NEWLINE) {
    deleteCount = 2;
  }
  parts.splice(index, deleteCount);
  return true;
}

// ─────────────────────────────────────────────────────────────────────────────
// Token helpers
// ─────────────────────────────────────────────────────────────────────────────

/** Find the very first Token in a tree (descending into nested nodes). */
function firstToken(n: Node | ExprNode | Token): Token | undefined {
  if (isTokenLike(n)) return n;
  for (const part of (n as { parts: ReadonlyArray<unknown> }).parts) {
    const tok = firstToken(part as Node | Token);
    if (tok) return tok;
  }
  return undefined;
}

/** Every Token in a tree, in source order. */
function allTokens(n: Node | ExprNode | Token, out: Token[] = []): Token[] {
  if (isTokenLike(n)) {
    out.push(n);
    return out;
  }
  for (const part of (n as { parts: ReadonlyArray<unknown> }).parts) {
    allTokens(part as Node | Token, out);
  }
  return out;
}

/** Find the last Token in a tree. */
function lastToken(n: Node | ExprNode | Token): Token | undefined {
  if (isTokenLike(n)) return n;
  const parts = (n as { parts: ReadonlyArray<unknown> }).parts;
  for (let i = parts.length - 1; i >= 0; i--) {
    const tok = lastToken(parts[i] as Node | Token);
    if (tok) return tok;
  }
  return undefined;
}

function isTokenLike(n: unknown): n is Token {
  return typeof n === "object" && n !== null && "lexeme" in n;
}

/** Write to a token's trivia. Tokens are readonly in the public API but
 *  mutable at runtime — this helper makes the intentional mutation
 *  explicit at call sites. */
function mutateToken(
  tok: Token,
  patch: Partial<Pick<Token, "leadingTrivia" | "trailingTrivia">>,
): void {
  const m = tok as { leadingTrivia: string; trailingTrivia: string };
  if (patch.leadingTrivia !== undefined) m.leadingTrivia = patch.leadingTrivia;
  if (patch.trailingTrivia !== undefined) m.trailingTrivia = patch.trailingTrivia;
}
