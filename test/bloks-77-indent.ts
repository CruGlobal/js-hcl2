// Shared by the BLOKS-77 tests: checks that every line of HCL text is
// indented the way `terraform fmt` indents it.
import { lex } from "../src/lexer/lexer.js";
import { TokenKind } from "../src/lexer/token.js";
import { SourceFile } from "../src/source.js";

const OPEN: ReadonlySet<string> = new Set([
  TokenKind.LBRACE,
  TokenKind.LBRACK,
  TokenKind.LPAREN,
]);
const CLOSE: ReadonlySet<string> = new Set([
  TokenKind.RBRACE,
  TokenKind.RBRACK,
  TokenKind.RPAREN,
]);

/**
 * The lines of `text` whose indent is not `step` once per bracket that
 * is open where the line starts (one fewer when the line starts with a
 * closing bracket). That is how `terraform fmt` indents text where each
 * line opens or closes at most one bracket, which holds for everything
 * the printer writes outside an Expression. Heredoc bodies and closing
 * markers are skipped, since fmt leaves them alone, and so is the inside
 * of a quoted string.
 */
export function misIndented(text: string, step = "  "): string[] {
  const lines = text.split(/\r?\n/);
  const bad: string[] = [];
  let depth = 0;
  let heredoc = false;
  let quoted = false;
  let lastLine = 0;
  for (const t of lex(new SourceFile(text))) {
    if (t.kind === TokenKind.HEREDOC_BEGIN) {
      heredoc = true;
      continue;
    }
    if (heredoc) {
      if (t.kind === TokenKind.HEREDOC_END) {
        heredoc = false;
        lastLine = t.range.end.line;
      }
      continue;
    }
    if (t.kind === TokenKind.NEWLINE || t.kind === TokenKind.EOF) continue;
    const line = t.range.start.line;
    if (line !== lastLine && !quoted) {
      const want = step.repeat(depth - (CLOSE.has(t.kind) ? 1 : 0));
      const src = lines[line - 1]!;
      const have = /^[ \t]*/.exec(src)![0];
      if (have !== want) bad.push(`line ${line}: ${JSON.stringify(src)}`);
    }
    lastLine = t.range.end.line;
    if (t.kind === TokenKind.OQUOTE) quoted = true;
    else if (t.kind === TokenKind.CQUOTE) quoted = false;
    else if (!quoted && OPEN.has(t.kind)) depth++;
    else if (!quoted && CLOSE.has(t.kind)) depth--;
  }
  return bad;
}
