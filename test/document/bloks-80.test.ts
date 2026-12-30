// BLOKS-80: a heredoc's closing marker has to end its line. When
// Document.set gives an argument a value that prints as a heredoc, whatever
// sat after the old value on its line (a comment, blanks) can't stay there,
// and a heredoc that ends the file needs a line break after it.
//
// Every expected output below was checked with hcl v2.24.0 (the version in
// Terraform 1.13.2): it accepts them all. `terraform fmt` leaves them as
// they are, with two exceptions: it turns the tab indent into spaces, and
// it adds the final line break to a file that ends with a block's `}`.
import { describe, expect, it } from "vitest";
import HCL, { isExpression, parseDocument } from "../../src/index.js";
import type {
  Document,
  Expression,
  PathSegment,
  Value,
} from "../../src/index.js";
import type { Node } from "../../src/parser/nodes.js";
import type { Token } from "../../src/lexer/token.js";

const LINES = "l1\nl2\nl3\n";
const H = "<<EOT\nl1\nl2\nl3\nEOT";

interface Case {
  name: string;
  input: string;
  path: PathSegment[];
  expected: string;
}

function setOut(
  input: string,
  path: PathSegment[],
  value: Value,
): { doc: Document; out: string } {
  const doc = parseDocument(input);
  doc.set(path, value);
  return { doc, out: doc.toString() };
}

/** Every token of a tree, in source order. */
function tokens(n: Node | Token, out: Token[] = []): Token[] {
  if ("lexeme" in n) {
    out.push(n);
    return out;
  }
  for (const p of n.parts) tokens(p as Node | Token, out);
  return out;
}

const shape = (t: Token) => [
  t.kind,
  t.leadingTrivia,
  t.lexeme,
  t.trailingTrivia,
];

/** Read a value by path through plain objects (no duplicate blocks here). */
function valueAt(v: Value, path: PathSegment[]): unknown {
  let cur: unknown = v;
  for (const seg of path) cur = (cur as Record<string, unknown>)[String(seg)];
  return cur;
}

function check(c: Case) {
  const { doc, out } = setOut(c.input, c.path, LINES);
  expect(out).toBe(c.expected);
  // js-hcl2 reads it back, and gets the new value.
  expect(parseDocument(out).toString()).toBe(out);
  expect(valueAt(HCL.parse(out), c.path)).toBe(LINES);
  // The edit left the tree the way a fresh parse of the output builds it:
  // the moved comment is leading trivia of the line break that ends its
  // new line, as the lexer would attach it.
  expect(tokens(doc.body).map(shape)).toEqual(
    tokens(parseDocument(out).body).map(shape),
  );
}

describe("BLOKS-80: heredoc replacing a value that has a same-line comment", () => {
  const CASES: Case[] = [
    {
      name: "`#` comment at the top level",
      input: "a = 1 # c\n",
      path: ["a"],
      expected: `# c\na = ${H}\n`,
    },
    {
      name: "`//` comment at the top level, with neighbors",
      input: "x = 0\na = 1 // c\nz = 2\n",
      path: ["a"],
      expected: `x = 0\n// c\na = ${H}\nz = 2\n`,
    },
    {
      name: "`/* */` comment at the top level",
      input: "a = 1 /* m */\n",
      path: ["a"],
      expected: `/* m */\na = ${H}\n`,
    },
    {
      name: "comment in a block goes above at the argument's indent",
      input: "b {\n  a = 1 # c\n}\n",
      path: ["b", "a"],
      expected: `b {\n  # c\n  a = ${H}\n}\n`,
    },
    {
      name: "comment two blocks deep",
      input: 'x {\n  y "l" {\n    a = 1 // c\n  }\n}\n',
      path: ["x", "y", "l", "a"],
      expected: `x {\n  y "l" {\n    // c\n    a = ${H}\n  }\n}\n`,
    },
    {
      name: "tab indent",
      input: "b {\n\ta = 1 # c\n}\n",
      path: ["b", "a"],
      expected: `b {\n\t# c\n\ta = ${H}\n}\n`,
    },
    {
      name: "a comment already above the argument stays first",
      input: "# above\na = 1 # c\n",
      path: ["a"],
      expected: `# above\n# c\na = ${H}\n`,
    },
    {
      name: "two comments after the value move together",
      input: "a = 1 /* x */ # y\n",
      path: ["a"],
      expected: `/* x */ # y\na = ${H}\n`,
    },
    {
      name: "a block comment that starts on the line and ends on a later one",
      input: "a = 1 /* x\ny */\nb = 2\n",
      path: ["a"],
      expected: `/* x\ny */\na = ${H}\nb = 2\n`,
    },
    {
      name: "one-line block with a block comment after the value",
      input: "b { a = 1 /* m */ }\n",
      path: ["b", "a"],
      expected: `b {\n  /* m */\n  a = ${H}\n}\n`,
    },
    {
      name: "nested one-line block with a block comment",
      input: "a {\n  b { x = 1 /* m */ }\n}\n",
      path: ["a", "b", "x"],
      expected: `a {\n  b {\n    /* m */\n    x = ${H}\n  }\n}\n`,
    },
    // In a one-line block, a block comment that runs onto a later line
    // leads the `}`, not a line break. It moves above all the same, and
    // `}` goes on its own line at the block's indent.
    {
      name: "one-line block with a block comment that ends on a later line",
      input: "b { a = 1 /* x\ny */ }\n",
      path: ["b", "a"],
      expected: `b {\n  /* x\ny */\n  a = ${H}\n}\n`,
    },
    {
      name: "same, with a same-line comment before it",
      input: "b { a = 1 /* m */ /* x\ny */ }\n",
      path: ["b", "a"],
      expected: `b {\n  /* m */ /* x\ny */\n  a = ${H}\n}\n`,
    },
    {
      name: "same, nested, in a file with no final line break",
      input: "a {\n  b { x = 1 /* p\nq */ }\n}",
      path: ["a", "b", "x"],
      expected: `a {\n  b {\n    /* p\nq */\n    x = ${H}\n  }\n}`,
    },
    {
      name: "same, in a one-line block that ends the file",
      input: "b { a = 1 /* x\ny */ }",
      path: ["b", "a"],
      expected: `b {\n  /* x\ny */\n  a = ${H}\n}`,
    },
    {
      name: "comment is the last thing in a file with no final line break",
      input: "a = 1 # c",
      path: ["a"],
      expected: `# c\na = ${H}\n`,
    },
    {
      name: "multi-line block comment ends a file with no final line break",
      input: "a = 1 /* x\ny */",
      path: ["a"],
      expected: `/* x\ny */\na = ${H}\n`,
    },
    {
      name: "CRLF file",
      input: "a = 1 # c\r\nb = 2\r\n",
      path: ["a"],
      expected: `# c\r\na = ${H}\r\nb = 2\r\n`,
    },
    {
      name: "CRLF file, in a block",
      input: "b {\r\n  a = 1 // c\r\n}\r\n",
      path: ["b", "a"],
      expected: `b {\r\n  // c\r\n  a = ${H}\r\n}\r\n`,
    },
    {
      name: "CRLF one-line block",
      input: "b { a = 1 /* m */ }\r\n",
      path: ["b", "a"],
      expected: `b {\r\n  /* m */\r\n  a = ${H}\r\n}\r\n`,
    },
    {
      name: "CRLF one-line block with a block comment that ends on a later line",
      input: "b { a = 1 /* x\r\ny */ }\r\n",
      path: ["b", "a"],
      expected: `b {\r\n  /* x\r\ny */\r\n  a = ${H}\r\n}\r\n`,
    },
    {
      name: "CRLF file, comment last with no final line break",
      input: "x = 1\r\na = 1 # c",
      path: ["a"],
      expected: `x = 1\r\n# c\r\na = ${H}\r\n`,
    },
    // A lone CR is not a line break, so a `#` comment at the end of a file
    // with no final line break keeps it. It goes when the comment moves.
    {
      name: "comment that ends in a lone CR at the end of the file",
      input: "a = 1 # c\r",
      path: ["a"],
      expected: `# c\na = ${H}\n`,
    },
    {
      name: "CRLF file, comment that ends in a lone CR at the end of the file",
      input: "x = 1\r\na = 1 // c \r",
      path: ["a"],
      expected: `x = 1\r\n// c\r\na = ${H}\r\n`,
    },
  ];
  for (const c of CASES) it(c.name, () => check(c));
});

// From BLOKS-66: Terraform rejects a heredoc closing marker at the very end
// of the file, and one followed by blanks can't be read back by js-hcl2.
describe("BLOKS-80: heredoc replacing a value with no comment", () => {
  const CASES: Case[] = [
    {
      name: "last argument of a file with no final line break",
      input: "a = 1",
      path: ["a"],
      expected: `a = ${H}\n`,
    },
    {
      name: "same, in a CRLF file",
      input: "x = 1\r\na = 1",
      path: ["a"],
      expected: `x = 1\r\na = ${H}\r\n`,
    },
    {
      name: "blanks after the old value are dropped",
      input: "a = 1   \nb = 2\n",
      path: ["a"],
      expected: `a = ${H}\nb = 2\n`,
    },
    {
      name: "a block that ends the file with no final line break is left as it is",
      input: "b {\n  a = 1\n}",
      path: ["b", "a"],
      expected: `b {\n  a = ${H}\n}`,
    },
  ];
  for (const c of CASES) it(c.name, () => check(c));
});

describe("BLOKS-80: values that don't end in a heredoc keep the comment on the line", () => {
  it("a value that stays quoted", () => {
    const { out } = setOut("a = 1 # c\n", ["a"], "l1\nl2");
    expect(out).toBe('a = "l1\\nl2" # c\n');
  });

  it("an object holding a heredoc ends in `}`, so the comment stays after it", () => {
    const { out } = setOut("a = 1 # c\n", ["a"], { k: LINES });
    expect(out).toBe(`a = {\n  k = ${H}\n} # c\n`);
    expect(parseDocument(out).toString()).toBe(out);
  });

  it("a later edit back to a short value leaves the moved comment above", () => {
    const doc = parseDocument("a = 1 # c\n");
    doc.set(["a"], LINES);
    doc.set(["a"], 2);
    expect(doc.toString()).toBe("# c\na = 2\n");
  });
});

// Values HCL.parse hands back as Expressions print their source as it is.
// What matters is the last token: a heredoc's closing marker moves the
// comment above, a `)` keeps it on the line.
describe("BLOKS-80: Expression values", () => {
  const top = (src: string) => HCL.parse(src) as Record<string, Value>;
  const CASES: { name: string; src: string; moves: boolean }[] = [
    {
      name: "a conditional that ends in a heredoc",
      src: "c ? 1 : <<EOT\nhi ${y}\nEOT",
      moves: true,
    },
    {
      name: "a binary expression that ends in a heredoc",
      src: '"p" != <<EOT\nhi ${y}\nEOT',
      moves: true,
    },
    {
      name: "an indented `<<-EOT` heredoc",
      src: "<<-EOT\n  hi ${y}\n  EOT",
      moves: true,
    },
    {
      name: "a heredoc in parentheses ends in `)`",
      src: "(<<EOT\nhi ${y}\nEOT\n)",
      moves: false,
    },
    {
      name: "a function call ends in `)`",
      src: "upper(<<EOT\nhi ${y}\nEOT\n)",
      moves: false,
    },
  ];
  for (const c of CASES) {
    it(c.name, () => {
      const value = top(`x = ${c.src}\n`)["x"] as Expression;
      expect(isExpression(value)).toBe(true);
      const { doc, out } = setOut("a = 1 # c\n", ["a"], value);
      expect(out).toBe(c.moves ? `# c\na = ${c.src}\n` : `a = ${c.src} # c\n`);
      expect(parseDocument(out).toString()).toBe(out);
      const back = top(out)["a"];
      expect(isExpression(back) && back.kind).toBe(value.kind);
      expect(tokens(doc.body).map(shape)).toEqual(
        tokens(parseDocument(out).body).map(shape),
      );
    });
  }
});
