/**
 * HCL2 lexer. Produces a flat array of Token records from a SourceFile.
 *
 * The lexer is mode-tracking: it maintains a stack of lex modes so that
 * context-sensitive tokens (quoted strings, template interpolations, heredoc
 * bodies, control sequences) can be disambiguated without parser feedback.
 * Modes are described in docs/design.md §5.2.
 *
 * Trivia model (docs/design.md §5.4): every token carries the whitespace,
 * comments, and bracket-suppressed newlines that precede its lexeme as
 * `leadingTrivia`, plus any same-line whitespace / same-line comment after
 * its lexeme as `trailingTrivia`. Concatenating
 * `leadingTrivia + lexeme + trailingTrivia` across every token (including
 * the final EOF) reproduces the input source byte-for-byte. The lex tests
 * verify this invariant on every fixture.
 *
 * Newline handling: real `\n` / `\r\n` terminators emit NEWLINE
 * tokens at the top level so the parser can use them as statement
 * terminators. As in hashicorp/hcl, a CR on its own is not a line break:
 * outside strings and comments it is an INVALID token. Inside balanced
 * `(...)` and `[...]`, and inside
 * `${...}` / `%{...}` interpolations, newlines are treated as whitespace
 * and absorbed into leading trivia. Braces (`{...}`) do NOT suppress
 * newlines at the lexer level; the parser decides later whether a given
 * brace pair is a block body (newlines significant) or an object literal
 * (newlines ignored). A raw line break in quoted-string text is an error
 * in HCL, so it lexes as an INVALID token (heredoc bodies keep theirs).
 */

import type { Position, Range, SourceFile } from "../source.js";
import { isIdContinue, isIdStart } from "../unicode.js";
import type { Token } from "./token.js";
import { TokenKind } from "./token.js";

interface ModeFrame {
  kind: "NORMAL" | "TEMPLATE" | "TEMPLATE_INTERP" | "TEMPLATE_CONTROL";
  /** Populated only when kind === "TEMPLATE" for a heredoc body. */
  heredoc?: { delimiter: string; strip: boolean };
  /**
   * Brace nesting depth for TEMPLATE_INTERP / TEMPLATE_CONTROL. Starts at
   * 0 when the mode is pushed; each `{` increments, each `}` decrements.
   * When a `}` is seen at depth 0, the mode pops and TEMPLATE_SEQ_END is
   * emitted.
   */
  braceDepth: number;
  /**
   * TEMPLATE_INTERP / TEMPLATE_CONTROL only: the offset just after the
   * `${` or `%{`, where a `~` strip marker may sit.
   */
  bodyStart?: number;
  /**
   * TEMPLATE_INTERP / TEMPLATE_CONTROL only: how many brackets were open
   * when the sequence began. Brackets above this belong to the sequence.
   */
  bracketBase?: number;
}

const SPACE = 0x20;
const TAB = 0x09;
const LF = 0x0a;
const CR = 0x0d;
const HASH = 0x23;
const SLASH = 0x2f;
const STAR = 0x2a;
const QUOTE = 0x22;
const BACKSLASH = 0x5c;
const DOLLAR = 0x24;
const PERCENT = 0x25;
const LBRACE = 0x7b;
/**
 * Bracket-stack entry for a `{` that opens a for expression. Unlike an
 * object's `{`, it treats line breaks as whitespace, as hclsyntax does
 * for the whole of a for expression.
 */
const FOR_BRACE = 0x1007b;
/**
 * Bracket-stack entry for the `[` of a `[*]` opened where line breaks
 * count. Unlike other brackets it keeps them counting, so a line break
 * inside the splat marker is an error, as in hclsyntax.
 */
const SPLAT_BRACKET = 0x1005b;
const RBRACE = 0x7d;
const TILDE = 0x7e;
const LT = 0x3c;
const MINUS = 0x2d;
const BOM = 0xfeff;

/** Public entry point. Lex the given source file into a token array. */
export function lex(source: SourceFile): Token[] {
  return new Lexer(source).tokenize();
}

export class Lexer {
  private readonly source: SourceFile;
  private readonly text: string;
  private pos = 0;
  private readonly modes: ModeFrame[] = [{ kind: "NORMAL", braceDepth: 0 }];
  /**
   * Stack of open `(`, `[` and `{`, for newline suppression. A template
   * sequence (`${ }` / `%{ }`) owns the brackets opened inside it: an
   * extra closer there cannot pop one opened outside, and the ones left
   * open are dropped when the sequence ends.
   */
  private readonly brackets: number[] = [];

  constructor(source: SourceFile) {
    this.source = source;
    this.text = source.text;
  }

  tokenize(): Token[] {
    const tokens: Token[] = [];
    for (;;) {
      const token = this.nextToken();
      tokens.push(token);
      this.previous = token;
      if (token.kind === TokenKind.EOF) break;
    }
    return tokens;
  }

  /** The token before the one being scanned, if any. */
  private previous: Token | null = null;

  private currentMode(): ModeFrame {
    return this.modes[this.modes.length - 1]!;
  }

  private shouldSuppressNewlines(): boolean {
    const top = this.currentMode();
    // The innermost bracket opened in the current context decides: inside
    // ( or [ or a for expression's { newlines are insignificant, inside an
    // object's { they separate items (as in an object literal in a call
    // argument, or in `${ }`).
    if (this.brackets.length > (top.bracketBase ?? 0)) {
      const topBracket = this.brackets[this.brackets.length - 1]!;
      return topBracket === 0x28 || topBracket === 0x5b || topBracket === FOR_BRACE;
    }
    // With no bracket of its own open, `${ }` and `%{ }` treat newlines as
    // whitespace; the top level keeps them as statement ends.
    return top.kind === "TEMPLATE_INTERP" || top.kind === "TEMPLATE_CONTROL";
  }

  /** Close the innermost bracket, but never one opened outside the current sequence. */
  private popBracket(): void {
    if (this.brackets.length > (this.currentMode().bracketBase ?? 0)) {
      this.brackets.pop();
    }
  }

  private nextToken(): Token {
    const mode = this.currentMode();
    if (mode.kind === "TEMPLATE") {
      return this.templateToken();
    }
    return this.normalToken();
  }

  /** Build a Token record, computing range from start/end offsets. */
  private make(
    kind: TokenKind,
    leadingStart: number,
    lexemeStart: number,
    lexemeEnd: number,
    trailingEnd: number,
    error?: string,
  ): Token {
    const start: Position = this.source.positionOf(lexemeStart);
    const end: Position = this.source.positionOf(lexemeEnd);
    const range: Range = { start, end };
    const token: Token = {
      kind,
      lexeme: this.text.slice(lexemeStart, lexemeEnd),
      leadingTrivia: this.text.slice(leadingStart, lexemeStart),
      trailingTrivia: this.text.slice(lexemeEnd, trailingEnd),
      range,
      ...(error !== undefined ? { error } : {}),
    };
    return token;
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Trivia skipping
  // ─────────────────────────────────────────────────────────────────────────

  private skipLeadingTrivia(): void {
    // A byte order mark at the start of the file is trivia, as in
    // hashicorp/hcl, which drops it before scanning. Anywhere else it is
    // an invalid character.
    if (this.pos === 0 && this.text.charCodeAt(0) === BOM) this.pos++;
    for (;;) {
      const c = this.text.charCodeAt(this.pos);
      if (c === SPACE || c === TAB) {
        this.pos++;
        continue;
      }
      if (this.shouldSuppressNewlines()) {
        const width = this.lineBreakWidth(this.pos);
        if (width > 0) {
          this.pos += width;
          continue;
        }
      }
      if (c === HASH) {
        this.skipLineComment();
        continue;
      }
      if (c === SLASH) {
        const next = this.text.charCodeAt(this.pos + 1);
        if (next === SLASH) {
          this.skipLineComment();
          continue;
        }
        if (next === STAR) {
          // An unterminated `/*` is not trivia: scanNormalLexeme turns it
          // into an INVALID token so the parser reports it.
          if (this.text.indexOf("*/", this.pos + 2) === -1) break;
          this.skipBlockComment();
          continue;
        }
      }
      break;
    }
  }

  /**
   * Skip same-line trivia following a token. Stops at newlines (which are
   * either NEWLINE tokens or content), at non-trivia characters, and at
   * block comments that would cross a newline (those belong to the next
   * token's leading trivia, not this token's trailing trivia).
   */
  private skipTrailingTrivia(): void {
    for (;;) {
      const c = this.text.charCodeAt(this.pos);
      if (c === SPACE || c === TAB) {
        this.pos++;
        continue;
      }
      if (c === HASH) {
        this.skipLineComment();
        break; // line comment runs to EOL, nothing more can be trailing
      }
      if (c === SLASH) {
        const next = this.text.charCodeAt(this.pos + 1);
        if (next === SLASH) {
          this.skipLineComment();
          break;
        }
        if (next === STAR && this.blockCommentEndsOnSameLine(this.pos)) {
          this.skipBlockComment();
          continue;
        }
      }
      break;
    }
  }

  /**
   * Advance past a `#` or `//` comment up to (not including) the line
   * break. A lone CR does not end the comment.
   */
  private skipLineComment(): void {
    while (this.pos < this.text.length) {
      if (this.lineBreakWidth(this.pos) > 0) break;
      this.pos++;
    }
  }

  /** 2 for CRLF at `at`, 1 for LF, 0 otherwise (a lone CR included). */
  private lineBreakWidth(at: number): number {
    const c = this.text.charCodeAt(at);
    if (c === LF) return 1;
    if (c === CR && this.text.charCodeAt(at + 1) === LF) return 2;
    return 0;
  }

  /**
   * True when the `{` at `pos` opens a for expression: the next tokens,
   * past whitespace, line breaks and comments, are `for <name> [, <name>]
   * in`. A `{` right after a block header (a name, or a quoted label) is a
   * block body even if its first line reads that way; `in` and `if` are
   * the names an expression `{` can follow.
   */
  private opensForExpression(): boolean {
    const prev = this.previous;
    if (prev?.kind === TokenKind.CQUOTE) return false;
    if (prev?.kind === TokenKind.IDENT && prev.lexeme !== "in" && prev.lexeme !== "if") {
      return false;
    }
    let i = this.skipBlank(this.pos + 1);
    if (!this.isWordAt(i, "for")) return false;
    i = this.skipBlank(i + 3);
    i = this.skipIdent(i);
    if (i < 0) return false;
    i = this.skipBlank(i);
    if (this.text.charCodeAt(i) === 0x2c /* , */) {
      i = this.skipIdent(this.skipBlank(i + 1));
      if (i < 0) return false;
      i = this.skipBlank(i);
    }
    return this.isWordAt(i, "in");
  }

  /** True when `[`, `*`, `]` (with only blanks between) start at `i`. */
  private atSplatMarker(i: number): boolean {
    const star = this.skipBlank(i + 1);
    if (this.text.charCodeAt(star) !== STAR) return false;
    return this.text.charCodeAt(this.skipBlank(star + 1)) === 0x5d /* ] */;
  }

  /** Skip spaces, tabs, line breaks (LF, CRLF) and comments from `i`. */
  private skipBlank(i: number): number {
    for (;;) {
      const c = this.text.charCodeAt(i);
      if (c === SPACE || c === TAB) {
        i++;
      } else if (this.lineBreakWidth(i) > 0) {
        i += this.lineBreakWidth(i);
      } else if (c === HASH || (c === SLASH && this.text.charCodeAt(i + 1) === SLASH)) {
        while (i < this.text.length && this.lineBreakWidth(i) === 0) i++;
      } else if (c === SLASH && this.text.charCodeAt(i + 1) === STAR) {
        const end = this.text.indexOf("*/", i + 2);
        if (end === -1) return i;
        i = end + 2;
      } else {
        return i;
      }
    }
  }

  /** True when the identifier `word`, and nothing longer, starts at `i`. */
  private isWordAt(i: number, word: string): boolean {
    return (
      this.text.startsWith(word, i) && !isIdContinueCode(this.text, i + word.length)
    );
  }

  /** The offset just past an identifier starting at `i`, or -1 if none does. */
  private skipIdent(i: number): number {
    if (!isIdStartCode(this.text, i)) return -1;
    do {
      i += (this.text.codePointAt(i) ?? 0) > 0xffff ? 2 : 1;
    } while (i < this.text.length && isIdContinueCode(this.text, i));
    return i;
  }

  /** Advance past a `/* ... *\/` comment (callers check that it closes). */
  private skipBlockComment(): void {
    this.pos += 2; // consume opening `/*`
    while (this.pos < this.text.length) {
      if (
        this.text.charCodeAt(this.pos) === STAR &&
        this.text.charCodeAt(this.pos + 1) === SLASH
      ) {
        this.pos += 2;
        return;
      }
      this.pos++;
    }
  }

  /** True iff a `/*...*\/` comment starting at `from` closes on the same line. */
  private blockCommentEndsOnSameLine(from: number): boolean {
    let i = from + 2;
    while (i < this.text.length - 1) {
      const c = this.text.charCodeAt(i);
      if (c === LF) return false;
      if (c === STAR && this.text.charCodeAt(i + 1) === SLASH) return true;
      i++;
    }
    return false;
  }

  // ─────────────────────────────────────────────────────────────────────────
  // NORMAL / TEMPLATE_INTERP / TEMPLATE_CONTROL scanning
  // ─────────────────────────────────────────────────────────────────────────

  private normalToken(): Token {
    const leadingStart = this.pos;
    this.skipLeadingTrivia();
    const lexemeStart = this.pos;

    if (lexemeStart >= this.text.length) {
      // EOF has no lexeme, no trailing trivia.
      return this.make(
        TokenKind.EOF,
        leadingStart,
        lexemeStart,
        lexemeStart,
        lexemeStart,
      );
    }

    const c = this.text.charCodeAt(lexemeStart);
    const { kind, error } = this.scanNormalLexeme(c);
    const lexemeEnd = this.pos;
    // A NEWLINE lexeme ends on a new line, so anything that follows is on
    // a different line and cannot be same-line trailing trivia. Leave it
    // for the next token's leading trivia.
    //
    // Similarly, tokens that transition into TEMPLATE mode (OQUOTE,
    // HEREDOC_BEGIN) must not skip trailing trivia — the next character
    // is template body content, not whitespace to absorb.
    const nextMode = this.currentMode();
    if (kind !== TokenKind.NEWLINE && nextMode.kind !== "TEMPLATE") {
      this.skipTrailingTrivia();
    }
    const trailingEnd = this.pos;

    return this.make(kind, leadingStart, lexemeStart, lexemeEnd, trailingEnd, error);
  }

  private scanNormalLexeme(c: number): { kind: TokenKind; error?: string } {
    // Newline at top level (only reached when suppression is off).
    const lineBreak = this.lineBreakWidth(this.pos);
    if (lineBreak > 0) {
      this.pos += lineBreak;
      return { kind: TokenKind.NEWLINE };
    }
    if (c === CR) {
      this.pos++;
      return { kind: TokenKind.INVALID, error: LONE_CR };
    }

    // A `/*` with no `*/` after it (skipLeadingTrivia leaves only those).
    if (c === SLASH && this.text.charCodeAt(this.pos + 1) === STAR) {
      this.pos = this.text.length;
      return { kind: TokenKind.INVALID, error: UNTERMINATED_COMMENT };
    }

    // String literal opener.
    if (c === QUOTE) {
      this.pos++;
      this.pushMode({ kind: "TEMPLATE", braceDepth: 0 });
      return { kind: TokenKind.OQUOTE };
    }

    // Heredoc opener (<< or <<-).
    if (c === LT && this.text.charCodeAt(this.pos + 1) === LT) {
      const heredoc = this.tryScanHeredocBegin();
      if (heredoc) return heredoc;
    }

    // Close brace in a template-interp/control context pops the mode.
    if (c === RBRACE) {
      const mode = this.currentMode();
      if (
        (mode.kind === "TEMPLATE_INTERP" || mode.kind === "TEMPLATE_CONTROL") &&
        mode.braceDepth === 0
      ) {
        this.pos++;
        this.popMode();
        return { kind: TokenKind.TEMPLATE_SEQ_END };
      }
      if (mode.kind === "TEMPLATE_INTERP" || mode.kind === "TEMPLATE_CONTROL") {
        mode.braceDepth--;
      }
      // Pop the matching `{` off the bracket stack (pushed for
      // newline-significance tracking above).
      const top = this.brackets[this.brackets.length - 1];
      if (top === LBRACE || top === FOR_BRACE) {
        this.popBracket();
      }
      this.pos++;
      return { kind: TokenKind.RBRACE };
    }

    // Strip markers (~) immediately inside ${~ ... ~} or %{~ ... ~}.
    // As in hashicorp/hcl, `~` is a strip marker only right after the
    // `${` / `%{` or right before a `}`; anywhere else it is bitwise NOT,
    // which HCL does not support. The parser tells strip-on-enter from
    // strip-on-exit by position; here we only emit TEMPLATE_STRIP.
    if (c === TILDE) {
      const mode = this.currentMode();
      const at = this.pos;
      this.pos++;
      if (mode.kind === "TEMPLATE_INTERP" || mode.kind === "TEMPLATE_CONTROL") {
        if (at === mode.bodyStart || this.text.charCodeAt(this.pos) === RBRACE) {
          return { kind: TokenKind.TEMPLATE_STRIP };
        }
        return { kind: TokenKind.INVALID, error: MISPLACED_STRIP_MARKER };
      }
      return { kind: TokenKind.INVALID, error: BITWISE_NOT };
    }

    if (c === LBRACE) {
      const mode = this.currentMode();
      if (mode.kind === "TEMPLATE_INTERP" || mode.kind === "TEMPLATE_CONTROL") {
        mode.braceDepth++;
      }
      // Push onto the bracket stack so an object literal nested inside
      // () or [] re-enters a newline-significant context (see
      // shouldSuppressNewlines). Block bodies also land here, which is
      // fine — the parser is already newline-tolerant in block bodies.
      // A `{` that opens a for expression is pushed as FOR_BRACE instead.
      this.brackets.push(this.opensForExpression() ? FOR_BRACE : LBRACE);
      this.pos++;
      return { kind: TokenKind.LBRACE };
    }

    // Other single- and multi-character punctuation / operators.
    const punct = this.scanPunctuation(c);
    if (punct) return punct;

    // Numbers
    if (c >= 0x30 && c <= 0x39) {
      return this.scanNumber();
    }

    // Identifiers
    if (isIdStartCode(this.text, this.pos)) {
      return this.scanIdent();
    }

    // Unknown character — emit an INVALID token and consume one code point.
    const offset = this.pos;
    this.advanceCodePoint();
    return {
      kind: TokenKind.INVALID,
      error: `unexpected character ${JSON.stringify(this.text.slice(offset, this.pos))}`,
    };
  }

  private scanPunctuation(c: number): { kind: TokenKind } | null {
    switch (c) {
      case 0x28 /* ( */:
        this.pos++;
        this.brackets.push(c);
        return { kind: TokenKind.LPAREN };
      case 0x29 /* ) */:
        this.pos++;
        this.popBracket();
        return { kind: TokenKind.RPAREN };
      case 0x5b /* [ */: {
        const splat = !this.shouldSuppressNewlines() && this.atSplatMarker(this.pos);
        this.pos++;
        this.brackets.push(splat ? SPLAT_BRACKET : c);
        return { kind: TokenKind.LBRACK };
      }
      case 0x5d /* ] */:
        this.pos++;
        this.popBracket();
        return { kind: TokenKind.RBRACK };
      case 0x2c /* , */:
        this.pos++;
        return { kind: TokenKind.COMMA };
      case 0x3a /* : */:
        if (this.text.charCodeAt(this.pos + 1) === 0x3a) {
          this.pos += 2;
          return { kind: TokenKind.DOUBLE_COLON };
        }
        this.pos++;
        return { kind: TokenKind.COLON };
      case 0x3f /* ? */:
        this.pos++;
        return { kind: TokenKind.QUESTION };
      case 0x2e /* . */: {
        if (
          this.text.charCodeAt(this.pos + 1) === 0x2e &&
          this.text.charCodeAt(this.pos + 2) === 0x2e
        ) {
          this.pos += 3;
          return { kind: TokenKind.ELLIPSIS };
        }
        this.pos++;
        return { kind: TokenKind.DOT };
      }
      case 0x2b /* + */:
        this.pos++;
        return { kind: TokenKind.PLUS };
      case MINUS /* - */:
        this.pos++;
        return { kind: TokenKind.MINUS };
      case STAR /* * */:
        this.pos++;
        return { kind: TokenKind.STAR };
      case SLASH /* / */:
        this.pos++;
        return { kind: TokenKind.SLASH };
      case PERCENT /* % */:
        this.pos++;
        return { kind: TokenKind.PERCENT };
      case 0x21 /* ! */:
        if (this.text.charCodeAt(this.pos + 1) === 0x3d) {
          this.pos += 2;
          return { kind: TokenKind.NEQ };
        }
        this.pos++;
        return { kind: TokenKind.BANG };
      case 0x3d /* = */: {
        const next = this.text.charCodeAt(this.pos + 1);
        if (next === 0x3d) {
          this.pos += 2;
          return { kind: TokenKind.EQ };
        }
        if (next === 0x3e) {
          this.pos += 2;
          return { kind: TokenKind.FATARROW };
        }
        this.pos++;
        return { kind: TokenKind.ASSIGN };
      }
      case LT /* < */: {
        if (this.text.charCodeAt(this.pos + 1) === 0x3d) {
          this.pos += 2;
          return { kind: TokenKind.LE };
        }
        this.pos++;
        return { kind: TokenKind.LT };
      }
      case 0x3e /* > */: {
        if (this.text.charCodeAt(this.pos + 1) === 0x3d) {
          this.pos += 2;
          return { kind: TokenKind.GE };
        }
        this.pos++;
        return { kind: TokenKind.GT };
      }
      case 0x26 /* & */:
        if (this.text.charCodeAt(this.pos + 1) === 0x26) {
          this.pos += 2;
          return { kind: TokenKind.AND };
        }
        return null;
      case 0x7c /* | */:
        if (this.text.charCodeAt(this.pos + 1) === 0x7c) {
          this.pos += 2;
          return { kind: TokenKind.OR };
        }
        return null;
    }
    return null;
  }

  /**
   * Scan a number the way hashicorp/hcl's scanner does: a digit, then any
   * run of digits, dots and exponents (`e` or `E`, an optional sign, a
   * digit), as long as it does not end in a dot. So `1.2.3` and `1e2.0`
   * are each one token, which the parser rejects as an invalid number
   * literal (or, after a `.`, as a chained legacy index), and `1.e2` is
   * the number 100, all as in Terraform.
   */
  private scanNumber(): { kind: TokenKind } {
    let i = this.pos + 1;
    let end = i;
    for (;;) {
      const c = this.text.charCodeAt(i);
      if (isDigit(c)) {
        end = ++i;
      } else if (c === 0x2e /* . */) {
        i++;
      } else if (c === 0x65 /* e */ || c === 0x45 /* E */) {
        let next = i + 1;
        const sign = this.text.charCodeAt(next);
        if (sign === 0x2b || sign === MINUS) next++;
        if (!isDigit(this.text.charCodeAt(next))) break;
        end = i = next + 1;
      } else {
        break;
      }
    }
    this.pos = end;
    return { kind: TokenKind.NUMBER };
  }

  private scanIdent(): { kind: TokenKind } {
    this.advanceCodePoint();
    while (this.pos < this.text.length) {
      if (!isIdContinueCode(this.text, this.pos)) break;
      this.advanceCodePoint();
    }
    return { kind: TokenKind.IDENT };
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Heredocs
  // ─────────────────────────────────────────────────────────────────────────

  /**
   * Try to parse a heredoc opener starting at `<<` or `<<-`. If the pattern
   * doesn't match, returns null and leaves `pos` unchanged (caller will
   * re-process the `<` as a LT punctuation token).
   */
  private tryScanHeredocBegin():
    | { kind: TokenKind; error?: string }
    | null {
    const save = this.pos;
    this.pos += 2; // consume `<<`
    let strip = false;
    if (this.text.charCodeAt(this.pos) === MINUS) {
      strip = true;
      this.pos++;
    }
    const identStart = this.pos;
    if (!isIdStartCode(this.text, this.pos)) {
      this.pos = save;
      return null;
    }
    this.advanceCodePoint();
    while (this.pos < this.text.length && isIdContinueCode(this.text, this.pos)) {
      this.advanceCodePoint();
    }
    const delimiter = this.text.slice(identStart, this.pos);
    // Require a line break after the delimiter (consumed as part of
    // HEREDOC_BEGIN).
    const lineBreak = this.lineBreakWidth(this.pos);
    if (lineBreak === 0) {
      // Not a well-formed heredoc; back out and let caller handle `<<` as LT LT.
      this.pos = save;
      return null;
    }
    this.pos += lineBreak;
    this.pushMode({ kind: "TEMPLATE", heredoc: { delimiter, strip }, braceDepth: 0 });
    return { kind: TokenKind.HEREDOC_BEGIN };
  }

  // ─────────────────────────────────────────────────────────────────────────
  // TEMPLATE mode — quoted strings and heredoc bodies
  // ─────────────────────────────────────────────────────────────────────────

  private templateToken(): Token {
    const leadingStart = this.pos;
    // No trivia is stripped inside templates — every character is content
    // until we hit a structural marker.
    const lexemeStart = this.pos;

    if (lexemeStart >= this.text.length) {
      return this.make(
        TokenKind.EOF,
        leadingStart,
        lexemeStart,
        lexemeStart,
        lexemeStart,
        "unterminated template",
      );
    }

    const mode = this.currentMode();
    const c = this.text.charCodeAt(lexemeStart);

    // Interpolation opener: ${ or %{
    if (c === DOLLAR && this.text.charCodeAt(lexemeStart + 1) === LBRACE) {
      this.pos += 2;
      this.pushMode({
        kind: "TEMPLATE_INTERP",
        braceDepth: 0,
        bodyStart: this.pos,
        bracketBase: this.brackets.length,
      });
      // Skip optional strip marker immediately after ${
      // (Emitted as a separate TEMPLATE_STRIP by the next call.)
      return this.finishTemplateStructural(
        TokenKind.TEMPLATE_INTERP,
        leadingStart,
        lexemeStart,
      );
    }
    if (c === PERCENT && this.text.charCodeAt(lexemeStart + 1) === LBRACE) {
      this.pos += 2;
      this.pushMode({
        kind: "TEMPLATE_CONTROL",
        braceDepth: 0,
        bodyStart: this.pos,
        bracketBase: this.brackets.length,
      });
      return this.finishTemplateStructural(
        TokenKind.TEMPLATE_CONTROL,
        leadingStart,
        lexemeStart,
      );
    }

    // Close of a quoted string.
    if (c === QUOTE && mode.heredoc === undefined) {
      this.pos++;
      this.popMode();
      return this.finishTemplateStructural(
        TokenKind.CQUOTE,
        leadingStart,
        lexemeStart,
      );
    }

    // At the start of a heredoc line, try to match the closing delimiter.
    // The marker line, white space included, is the token's lexeme; the
    // line break after it is left for the next token.
    if (mode.heredoc && this.atStartOfHeredocLine(lexemeStart)) {
      const end = this.matchHeredocEnd(lexemeStart, mode.heredoc);
      if (end > 0) {
        this.pos = end;
        this.popMode();
        return this.make(
          TokenKind.HEREDOC_END,
          leadingStart,
          lexemeStart,
          end,
          end,
        );
      }
    }

    // Otherwise this is literal content. Consume until the next structural
    // marker in the template.
    return this.scanQuotedLit(leadingStart, lexemeStart, mode);
  }

  private finishTemplateStructural(
    kind: TokenKind,
    leadingStart: number,
    lexemeStart: number,
  ): Token {
    const lexemeEnd = this.pos;
    // Structural template tokens may carry same-line trailing trivia ONLY
    // when we are now back in a NORMAL-like mode (CQUOTE / HEREDOC_END /
    // TEMPLATE_SEQ_END). If the next state is still TEMPLATE, trivia would
    // be template content and must not be consumed.
    const next = this.currentMode();
    if (next.kind !== "TEMPLATE") this.skipTrailingTrivia();
    const trailingEnd = this.pos;
    return this.make(kind, leadingStart, lexemeStart, lexemeEnd, trailingEnd);
  }

  private scanQuotedLit(
    leadingStart: number,
    lexemeStart: number,
    mode: ModeFrame,
  ): Token {
    while (this.pos < this.text.length) {
      const c = this.text.charCodeAt(this.pos);

      if (mode.heredoc === undefined) {
        if (c === QUOTE) break;
        if (c === LF || c === CR) {
          // HCL does not allow a raw line break in a quoted string. End the
          // literal here; the next call emits the run of line breaks as one
          // INVALID token and the string carries on after it, so the
          // parser reports the error and the CST stays lossless.
          if (this.pos > lexemeStart) break;
          while (
            this.text.charCodeAt(this.pos) === LF ||
            this.text.charCodeAt(this.pos) === CR
          ) {
            this.pos++;
          }
          return this.make(
            TokenKind.INVALID,
            leadingStart,
            lexemeStart,
            this.pos,
            this.pos,
            MULTI_LINE_STRING,
          );
        }
      } else {
        const lineBreak = this.lineBreakWidth(this.pos);
        if (lineBreak > 0) {
          // Advance past the newline as part of the literal, then check
          // for a closing delimiter at the start of the next line.
          this.pos += lineBreak;
          if (this.matchHeredocEnd(this.pos, mode.heredoc) > 0) break;
          continue;
        }
        if (c === CR && this.crAfterMarkerChar(this.pos)) {
          this.pos++;
          continue;
        }
        if (c === CR) {
          // A lone CR is not a line break (hashicorp/hcl reports "Invalid
          // character"). It gets its own INVALID token and the body
          // carries on after it.
          if (this.pos > lexemeStart) break;
          this.pos++;
          return this.make(
            TokenKind.INVALID,
            leadingStart,
            lexemeStart,
            this.pos,
            this.pos,
            LONE_CR,
          );
        }
      }

      // `$${` / `%%{` are the literal-marker escapes. Consume the whole
      // three-char sequence as one unit so the trailing `{` can't be
      // re-read as an interpolation/directive opener. This must be
      // recognized greedily here — pairing a bare `$$`/`%%` first would
      // mis-segment `%%%{` (a literal `%` followed by an escaped `%{`) as
      // `%%` + `%{`-directive, diverging from the unescaper in value.ts,
      // which collapses exactly `$${`→`${` / `%%{`→`%{` and otherwise
      // advances one char.
      if (
        c === DOLLAR &&
        this.text.charCodeAt(this.pos + 1) === DOLLAR &&
        this.text.charCodeAt(this.pos + 2) === LBRACE
      ) {
        this.pos += 3;
        continue;
      }
      if (
        c === PERCENT &&
        this.text.charCodeAt(this.pos + 1) === PERCENT &&
        this.text.charCodeAt(this.pos + 2) === LBRACE
      ) {
        this.pos += 3;
        continue;
      }
      // A bare `${` / `%{` opens an interpolation / directive.
      if (c === DOLLAR && this.text.charCodeAt(this.pos + 1) === LBRACE) break;
      if (c === PERCENT && this.text.charCodeAt(this.pos + 1) === LBRACE) break;
      // Anything else — including a lone `$` or `%` — is literal content;
      // it falls through to the single-char advance below.
      if (c === BACKSLASH && mode.heredoc === undefined) {
        // Quoted strings only: heredoc bodies treat `\` as plain text.
        const escape = scanEscape(this.text, this.pos);
        if (escape.error === undefined) {
          this.pos += escape.length;
          continue;
        }
        // An escape HCL does not define. End the literal here so the bad
        // sequence gets its own INVALID token on the next call.
        if (this.pos > lexemeStart) break;
        this.pos += escape.length;
        return this.make(
          TokenKind.INVALID,
          leadingStart,
          lexemeStart,
          this.pos,
          this.pos,
          escape.error,
        );
      }
      this.pos++;
    }
    const lexemeEnd = this.pos;
    // Never consume trailing trivia in TEMPLATE mode — adjacent whitespace
    // is literal content.
    return this.make(
      TokenKind.QUOTED_LIT,
      leadingStart,
      lexemeStart,
      lexemeEnd,
      lexemeEnd,
    );
  }

  /**
   * True if the lone CR at `at` in a heredoc body is body text, as
   * hashicorp/hcl's scanner reads it: right after a single `$` or `%`
   * (one that is not itself read with a `$` or `%` before it) and right
   * before a CR or LF. The scanner reads such a `$` or `%` together with
   * the character after it, so `$` then a CR then a line break is text;
   * a CR there followed by anything else is still an invalid character.
   */
  private crAfterMarkerChar(at: number): boolean {
    const isMarker = (c: number): boolean => c === DOLLAR || c === PERCENT;
    const next = this.text.charCodeAt(at + 1);
    return (
      (next === CR || next === LF) &&
      isMarker(this.text.charCodeAt(at - 1)) &&
      !isMarker(this.text.charCodeAt(at - 2))
    );
  }

  /**
   * True iff `offset` is the first character of a line in the heredoc body
   * (either the very start of the body, or immediately after a newline).
   */
  private atStartOfHeredocLine(offset: number): boolean {
    if (offset === 0) return true;
    return this.text.charCodeAt(offset - 1) === LF;
  }

  /**
   * If the line starting at `offset` closes the heredoc, return the offset
   * of the line break that ends it; otherwise return 0. As in hashicorp/hcl,
   * the line closes the heredoc when it holds the delimiter and nothing
   * else but white space, and ends in a line break (LF or CRLF): a marker
   * at the very end of the file does not close it, and Terraform reports
   * the heredoc as unterminated.
   *
   * Both `<<` and `<<-` permit white space around the close marker —
   * `<<-` additionally strips that common prefix from the body lines
   * during value evaluation, but at the lexer level the matching rules
   * are identical. The hashicorp/hcl specsuite fixture `heredoc.hcl`
   * relies on this (its `marker_at_suffix` heredoc uses a `<<EOT` opener
   * but closes with two leading spaces on the `EOT` line).
   */
  private matchHeredocEnd(
    offset: number,
    heredoc: { delimiter: string; strip: boolean },
  ): number {
    const i = this.skipHeredocSpace(offset);
    const delim = heredoc.delimiter;
    if (!this.text.startsWith(delim, i)) return 0;
    const end = this.skipHeredocSpace(i + delim.length);
    return this.lineBreakWidth(end) > 0 ? end : 0;
  }

  /** Skip the white space hashicorp/hcl allows around a heredoc's close marker. */
  private skipHeredocSpace(i: number): number {
    while (isHeredocSpace(this.text.charCodeAt(i))) i++;
    return i;
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Mode stack helpers
  // ─────────────────────────────────────────────────────────────────────────

  private pushMode(frame: ModeFrame): void {
    this.modes.push(frame);
  }

  private popMode(): void {
    if (this.modes.length <= 1) return;
    const frame = this.modes.pop()!;
    // Drop brackets a template sequence left open.
    if (frame.bracketBase !== undefined) {
      this.brackets.length = frame.bracketBase;
    }
  }

  /** Advance `pos` past exactly one Unicode code point (handles surrogate pairs). */
  private advanceCodePoint(): void {
    const c = this.text.charCodeAt(this.pos);
    if (c >= 0xd800 && c <= 0xdbff && this.pos + 1 < this.text.length) {
      const next = this.text.charCodeAt(this.pos + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        this.pos += 2;
        return;
      }
    }
    this.pos++;
  }
}

function isDigit(c: number): boolean {
  return c >= 0x30 && c <= 0x39;
}

/**
 * The white space hashicorp/hcl trims from a heredoc's close-marker line
 * (Go's unicode.IsSpace), less LF and CR: those end the line, and a CR
 * on its own is an invalid character there. All of them are in the BMP.
 */
function isHeredocSpace(c: number): boolean {
  return (
    c === SPACE ||
    c === TAB ||
    c === 0x0b || // vertical tab
    c === 0x0c || // form feed
    c === 0x85 || // next line
    c === 0xa0 || // no-break space
    c === 0x1680 ||
    (c >= 0x2000 && c <= 0x200a) ||
    c === 0x2028 ||
    c === 0x2029 ||
    c === 0x202f ||
    c === 0x205f ||
    c === 0x3000
  );
}

function isHexDigit(c: number): boolean {
  return isDigit(c) || (c >= 0x41 && c <= 0x46) || (c >= 0x61 && c <= 0x66);
}

const LONE_CR =
  "invalid character: a carriage return (CR) on its own is not a line " +
  "break; end lines with LF or CRLF";

const BITWISE_NOT =
  'unsupported operator: bitwise operators are not supported; did you mean boolean NOT ("!")?';

const MISPLACED_STRIP_MARKER =
  'unsupported operator: "~" strips whitespace only right after "${" or ' +
  '"%{" or right before "}"; HCL has no bitwise NOT';

const UNTERMINATED_COMMENT =
  "unterminated comment: a /* comment must be closed with */";

const MULTI_LINE_STRING =
  "invalid multi-line string: a quoted string cannot span lines; " +
  "write \\n for a line break, or use a heredoc";

const VALID_ESCAPES =
  'HCL allows \\n, \\r, \\t, \\", \\\\, \\uNNNN and \\UNNNNNNNN; ' +
  "write \\\\ for a literal backslash";

/**
 * Measure the backslash escape that starts at `at` in a quoted string and
 * check it against the escapes HCL defines (hclsyntax spec, "Template
 * Expressions"): `\n \r \t \" \\`, `\u` + exactly 4 hex digits, and `\U` +
 * exactly 8 hex digits naming a Unicode scalar value. `length` is how much
 * the escape spans, valid or not, so the caller can step over it; `error`
 * is set when terraform would reject it as an invalid escape sequence.
 */
function scanEscape(
  text: string,
  at: number,
): { length: number; error?: string } {
  const next = text.codePointAt(at + 1);
  if (next === undefined || next === LF || next === CR) {
    return {
      length: 1,
      error:
        "invalid escape sequence: a backslash must be followed by an escape character",
    };
  }
  switch (next) {
    case 0x6e /* n */:
    case 0x72 /* r */:
    case 0x74 /* t */:
    case QUOTE:
    case BACKSLASH:
      return { length: 2 };
    case 0x75 /* u */:
    case 0x55 /* U */: {
      const want = next === 0x75 ? 4 : 8;
      let digits = 0;
      while (digits < want && isHexDigit(text.charCodeAt(at + 2 + digits))) {
        digits++;
      }
      const length = 2 + digits;
      if (digits < want) {
        const name = want === 4 ? "four" : "eight";
        return {
          length,
          error: `invalid escape sequence: \\${String.fromCharCode(next)} must be followed by ${name} hexadecimal digits`,
        };
      }
      const cp = parseInt(text.slice(at + 2, at + length), 16);
      if ((cp >= 0xd800 && cp <= 0xdfff) || cp > 0x10ffff) {
        const hex = cp.toString(16).toUpperCase().padStart(4, "0");
        return {
          length,
          error: `invalid escape sequence: cannot encode U+${hex}, which is not a Unicode character`,
        };
      }
      return { length };
    }
  }
  const length = next > 0xffff ? 3 : 2;
  const shown =
    next < 0x20 || next === 0x7f
      ? `'\\' followed by U+${next.toString(16).toUpperCase().padStart(4, "0")}`
      : `'${text.slice(at, at + length)}'`;
  return {
    length,
    error: `invalid escape sequence: ${shown} is not a valid escape (${VALID_ESCAPES})`,
  };
}

/** Read one code point at `offset` and test ID_Start. */
function isIdStartCode(text: string, offset: number): boolean {
  const cp = text.codePointAt(offset);
  return cp !== undefined && isIdStart(cp);
}

/** Read one code point at `offset` and test ID_Continue. */
function isIdContinueCode(text: string, offset: number): boolean {
  const cp = text.codePointAt(offset);
  return cp !== undefined && isIdContinue(cp);
}
