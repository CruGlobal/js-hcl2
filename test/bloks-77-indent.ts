// Shared by the BLOKS-77 tests: checks that every line of HCL text is
// indented the way `terraform fmt` indents it.
import { lex } from "../src/lexer/lexer.js";
import { TokenKind, type Token } from "../src/lexer/token.js";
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
 * The lines of `text` that `terraform fmt` would indent another way,
 * with `step` for one level. fmt looks at each line's brackets as a
 * whole: a line that opens more than it closes adds one level for the
 * lines after it, however many brackets it opens, and a line that
 * closes more than it opens drops the levels those brackets added,
 * itself included. So `b { x = [` adds one level, and `] }` drops it.
 *
 * Heredoc bodies and closing markers are skipped, since fmt leaves them
 * alone, and so is a line that starts inside a quoted string (an
 * interpolation can hold line breaks). A line that starts with `<<EOT`
 * is checked. Brackets inside quotes are not counted; quotes nest, since
 * an interpolation can hold a quoted string. Lines with no tokens (blank,
 * or only a comment) are not checked.
 */
export function misIndented(text: string, step = "  "): string[] {
  const lines = text.split(/\r?\n/);
  const bad: string[] = [];
  // How many brackets each level of indent was opened by.
  const levels: number[] = [];
  let quotes = 0;
  let heredoc = false;
  // The line being read, whether it is checked, and its net brackets.
  let line = 0;
  let checked = false;
  let net = 0;

  const endLine = () => {
    if (line === 0) return;
    let closed = net < 0 ? -net : 0;
    while (closed > 0 && levels.length > 0) {
      const top = levels[levels.length - 1]!;
      if (closed >= top) {
        closed -= top;
        levels.pop();
      } else {
        levels[levels.length - 1] = top - closed;
        closed = 0;
      }
    }
    if (checked) {
      const src = lines[line - 1]!;
      const have = /^[ \t]*/.exec(src)![0];
      if (have !== step.repeat(levels.length)) {
        bad.push(`line ${line}: ${JSON.stringify(src)}`);
      }
    }
    if (net > 0) levels.push(net);
  };

  const startLine = (t: Token) => {
    endLine();
    line = t.range.start.line;
    checked = quotes === 0;
    net = 0;
  };

  for (const t of lex(new SourceFile(text))) {
    if (heredoc) {
      if (t.kind === TokenKind.HEREDOC_END) heredoc = false;
      continue;
    }
    if (t.kind === TokenKind.NEWLINE || t.kind === TokenKind.EOF) continue;
    if (t.range.start.line !== line) startLine(t);
    if (t.kind === TokenKind.HEREDOC_BEGIN) {
      // fmt stops counting a line's brackets at a heredoc.
      heredoc = true;
      continue;
    }
    if (t.kind === TokenKind.OQUOTE) quotes++;
    else if (t.kind === TokenKind.CQUOTE) quotes--;
    else if (quotes === 0) {
      if (OPEN.has(t.kind)) net++;
      else if (CLOSE.has(t.kind)) net--;
    }
  }
  endLine();
  return bad;
}
