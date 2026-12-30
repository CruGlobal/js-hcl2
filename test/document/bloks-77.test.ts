// BLOKS-77: Document.set writes a multi-line value (a long list or object)
// with its items one level past the argument's line and its closing
// bracket at that line's indent, at any block depth, the way
// `terraform fmt` does. Before, the items sat at column 2 and the closing
// bracket at column 0, whatever the depth. A level is the file's own
// indent step: two or four spaces, or a tab.
//
// Every expected output below was checked with hcl v2.24.0 (the version
// in Terraform 1.13.2): it accepts them all. `terraform fmt` changes
// nothing in the 2-space ones but the `=` alignment (design.md section 8
// leaves that out on purpose). In the 4-space and tab ones it changes
// only the indent, to its own two spaces, for the whole file alike.
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import HCL, { isExpression, parseDocument } from "../../src/index.js";
import type { PathSegment, Value } from "../../src/index.js";
import type { Node } from "../../src/parser/nodes.js";
import type { Token } from "../../src/lexer/token.js";
import { misIndented } from "../bloks-77-indent.js";

const A = "a".repeat(30);
const B = "b".repeat(30);
const C = "c".repeat(30);
const QA = JSON.stringify(A);
const QB = JSON.stringify(B);
const QC = JSON.stringify(C);
const LIST = [A, B, C];

/** Drop the AST so Values with Expressions compare by kind and source. */
function normalize(v: unknown): unknown {
  if (v === null || typeof v !== "object") return v;
  if (Array.isArray(v)) return v.map(normalize);
  if (isExpression(v)) return { kind: v.kind, source: v.source };
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(v)) {
    out[k] = normalize((v as Record<string, unknown>)[k]);
  }
  return out;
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

/** set, check the output reads back and matches a fresh parse, return it. */
function setOut(input: string, path: PathSegment[], value: Value): string {
  const doc = parseDocument(input);
  doc.set(path, value);
  const out = doc.toString();
  expect(parseDocument(out).toString()).toBe(out);
  expect(normalize(valueAt(HCL.parse(out), path))).toEqual(normalize(value));
  expect(tokens(doc.body).map(shape)).toEqual(
    tokens(parseDocument(out).body).map(shape),
  );
  return out;
}

/** Like setOut, for several edits in a row. */
function editsOut(input: string, edits: [PathSegment[], Value][]): string {
  const doc = parseDocument(input);
  for (const [path, value] of edits) doc.set(path, value);
  const out = doc.toString();
  expect(parseDocument(out).toString()).toBe(out);
  expect(normalize(HCL.parse(out))).toEqual(normalize(doc.toValue()));
  for (const [path, value] of edits) {
    expect(normalize(valueAt(HCL.parse(out), path))).toEqual(normalize(value));
  }
  expect(tokens(doc.body).map(shape)).toEqual(
    tokens(parseDocument(out).body).map(shape),
  );
  return out;
}

const NESTED = "a {\n  b {\n    x = 1\n  }\n}\n";

describe("BLOKS-77: Document.set indents a multi-line value", () => {
  it("inserts a long list two blocks deep", () => {
    expect(setOut(NESTED, ["a", "b", "y"], LIST)).toBe(
      "a {\n  b {\n    x = 1\n    y = [\n" +
        `      ${QA},\n      ${QB},\n      ${QC},\n` +
        "    ]\n  }\n}\n",
    );
  });

  it("replaces a value with a long list two blocks deep", () => {
    expect(setOut(NESTED, ["a", "b", "x"], LIST)).toBe(
      "a {\n  b {\n    x = [\n" +
        `      ${QA},\n      ${QB},\n      ${QC},\n` +
        "    ]\n  }\n}\n",
    );
  });

  it("keeps a same-line comment after the closing bracket", () => {
    const input = "a {\n  x = 1 # c\n  z = 2\n}\n";
    expect(setOut(input, ["a", "x"], LIST)).toBe(
      "a {\n  x = [\n" +
        `    ${QA},\n    ${QB},\n    ${QC},\n` +
        "  ] # c\n  z = 2\n}\n",
    );
  });

  it("writes a top-level list at the top level", () => {
    expect(setOut("x = 1\n", ["y"], LIST)).toBe(
      `x = 1\ny = [\n  ${QA},\n  ${QB},\n  ${QC},\n]\n`,
    );
  });

  it("indents nested lists and objects three blocks deep, heredoc kept", () => {
    const input = "a {\n  b {\n    c {\n      x = 1\n    }\n  }\n}\n";
    const v = { "k.1": LIST, "k.2": "l1\n  l2\nl3\n", "k.3": { "m.n": LIST } };
    expect(setOut(input, ["a", "b", "c", "y"], v)).toBe(
      [
        "a {",
        "  b {",
        "    c {",
        "      x = 1",
        "      y = {",
        '        "k.1" = [',
        `          ${QA},`,
        `          ${QB},`,
        `          ${QC},`,
        "        ]",
        '        "k.2" = <<EOT',
        "l1",
        "  l2",
        "l3",
        "EOT",
        '        "k.3" = {',
        '          "m.n" = [',
        `            ${QA},`,
        `            ${QB},`,
        `            ${QC},`,
        "          ]",
        "        }",
        "      }",
        "    }",
        "  }",
        "}",
        "",
      ].join("\n"),
    );
  });

  it("indents objects inside a list", () => {
    const v = [{ "k.1": A, "k.2": B, "k.3": C }, { "k.4": [A, B, C] }];
    expect(setOut("a {\n  x = 1\n}\n", ["a", "x"], v)).toBe(
      [
        "a {",
        "  x = [",
        "    {",
        `      "k.1" = ${QA}`,
        `      "k.2" = ${QB}`,
        `      "k.3" = ${QC}`,
        "    },",
        "    {",
        '      "k.4" = [',
        `        ${QA},`,
        `        ${QB},`,
        `        ${QC},`,
        "      ]",
        "    },",
        "  ]",
        "}",
        "",
      ].join("\n"),
    );
  });

  it("uses four spaces a level in a 4-space file", () => {
    const input = "a {\n    b {\n        x = 1\n    }\n}\n";
    expect(setOut(input, ["a", "b", "y"], LIST)).toBe(
      "a {\n    b {\n        x = 1\n        y = [\n" +
        `            ${QA},\n            ${QB},\n            ${QC},\n` +
        "        ]\n    }\n}\n",
    );
  });

  it("uses tabs in a tab-indented file", () => {
    const input = "a {\n\tb {\n\t\tx = 1\n\t}\n}\n";
    expect(setOut(input, ["a", "b", "x"], LIST)).toBe(
      "a {\n\tb {\n\t\tx = [\n" +
        `\t\t\t${QA},\n\t\t\t${QB},\n\t\t\t${QC},\n` +
        "\t\t]\n\t}\n}\n",
    );
  });

  it("finds the file's step for a top-level argument", () => {
    const four = "a {\n    x = 1\n}\nz = 1\n";
    expect(setOut(four, ["y"], { "k.1": LIST })).toBe(
      four +
        'y = {\n    "k.1" = [\n' +
        `        ${QA},\n        ${QB},\n        ${QC},\n` +
        "    ]\n}\n",
    );
    const tab = "a {\n\tx = 1\n}\n";
    expect(setOut(tab, ["y"], LIST)).toBe(
      tab + `y = [\n\t${QA},\n\t${QB},\n\t${QC},\n]\n`,
    );
  });

  it("indents the same way in a CRLF file", () => {
    // The line breaks around the argument follow the file; the value's
    // own line breaks are LF (design.md section 7.2).
    const input = "a {\r\n  b {\r\n    x = 1\r\n  }\r\n}\r\n";
    expect(setOut(input, ["a", "b", "y"], LIST)).toBe(
      "a {\r\n  b {\r\n    x = 1\r\n    y = [\n" +
        `      ${QA},\n      ${QB},\n      ${QC},\n` +
        "    ]\r\n  }\r\n}\r\n",
    );
  });

  it("indents from the block's line in a one-line block", () => {
    const input = "a {\n  b { x = 1 }\n}\n";
    expect(setOut(input, ["a", "b", "x"], LIST)).toBe(
      "a {\n  b { x = [\n" +
        `    ${QA},\n    ${QB},\n    ${QC},\n` +
        "  ] }\n}\n",
    );
  });

  it("follows the file's step in a one-line block in a 4-space file", () => {
    // The argument's line is the block's line, so it adds nothing to it:
    // the step comes from the rest of the file.
    const input = "a {\n    b { x = 1 }\n}\n";
    expect(setOut(input, ["a", "b", "x"], LIST)).toBe(
      "a {\n    b { x = [\n" +
        `        ${QA},\n        ${QB},\n        ${QC},\n` +
        "    ] }\n}\n",
    );
  });

  it("follows the file's step in a one-line block in a tab file", () => {
    const input = "a {\n\tb { x = 1 }\n}\n";
    expect(setOut(input, ["a", "b", "x"], LIST)).toBe(
      "a {\n\tb { x = [\n" +
        `\t\t${QA},\n\t\t${QB},\n\t\t${QC},\n` +
        "\t] }\n}\n",
    );
    // A top-level one-line block's line has no indent to end in a tab.
    const top = "a {\n\tx = 1\n}\nb { y = 1 }\n";
    expect(setOut(top, ["b", "y"], LIST)).toBe(
      "a {\n\tx = 1\n}\nb { y = [\n" +
        `\t${QA},\n\t${QB},\n\t${QC},\n` +
        "] }\n",
    );
  });

  it("finds the step in a nested block when a top-level body is not indented", () => {
    const input = "a {\nb {\n    x = 1\n}\n}\nc { y = 1 }\n";
    expect(setOut(input, ["c", "y"], LIST)).toBe(
      "a {\nb {\n    x = 1\n}\n}\nc { y = [\n" +
        `    ${QA},\n    ${QB},\n    ${QC},\n` +
        "] }\n",
    );
  });

  it("indents from where a block comment before the argument starts", () => {
    // The comment ends on the argument's line, but the line it starts on
    // sets the indent, as in terraform fmt.
    expect(setOut("/* c\n   d */ x = 1\n", ["x"], LIST)).toBe(
      `/* c\n   d */ x = [\n  ${QA},\n  ${QB},\n  ${QC},\n]\n`,
    );
    expect(setOut("a {\n  /* c\n*/ x = 1\n}\n", ["a", "x"], LIST)).toBe(
      "a {\n  /* c\n*/ x = [\n" +
        `    ${QA},\n    ${QB},\n    ${QC},\n` +
        "  ]\n}\n",
    );
  });

  it("takes a block's indent from where a comment before it starts", () => {
    const input = "a {\n  /* c\n   d */ b {\n    x = 1\n  }\n}\n";
    expect(setOut(input, ["a", "b", "x"], LIST)).toBe(
      "a {\n  /* c\n   d */ b {\n    x = [\n" +
        `      ${QA},\n      ${QB},\n      ${QC},\n` +
        "    ]\n  }\n}\n",
    );
    const top = "/* c\n   d */ a {\n    x = 1\n}\ny = 1\n";
    expect(setOut(top, ["y"], LIST)).toBe(
      "/* c\n   d */ a {\n    x = 1\n}\ny = [\n" +
        `    ${QA},\n    ${QB},\n    ${QC},\n` +
        "]\n",
    );
  });

  it("inserts into an empty or one-line block one file step in", () => {
    // In a tab or 4-space file, the inserted argument and its value both
    // follow the file's step, not two spaces.
    const tab = "a {\n\tx = 1\n}\nb {}\n";
    expect(setOut(tab, ["b", "z"], LIST)).toBe(
      "a {\n\tx = 1\n}\nb {\n\tz = [\n" +
        `\t\t${QA},\n\t\t${QB},\n\t\t${QC},\n` +
        "\t]\n}\n",
    );
    const four = "a {\n    x = 1\n}\nb { y = 1 }\n";
    expect(setOut(four, ["b", "z"], LIST)).toBe(
      "a {\n    x = 1\n}\nb {\n    y = 1\n    z = [\n" +
        `        ${QA},\n        ${QB},\n        ${QC},\n` +
        "    ]\n}\n",
    );
    expect(setOut("a {\n    b {}\n}\n", ["a", "b", "y"], 1)).toBe(
      "a {\n    b {\n        y = 1\n    }\n}\n",
    );
  });

  it("splits a block after a block comment from where the comment starts", () => {
    expect(setOut("/* c\n   d */ b {}\n", ["b", "z"], 1)).toBe(
      "/* c\n   d */ b {\n  z = 1\n}\n",
    );
  });

  it("splits a one-line block for a heredoc one file step in", () => {
    const input = "a {\n    b { x = 1 }\n}\n";
    expect(setOut(input, ["a", "b", "x"], "l1\nl2\nl3\n")).toBe(
      "a {\n    b {\n        x = <<EOT\nl1\nl2\nl3\nEOT\n    }\n}\n",
    );
  });

  it("moves a multi-line value with its argument when a block is split", () => {
    // The list goes one level past the one-line block's line; once an
    // insert splits the block, its argument and all its lines move one
    // level in.
    const input = "a {\n  b { x = 1 }\n}\n";
    expect(
      editsOut(input, [
        [["a", "b", "x"], LIST],
        [["a", "b", "y"], 1],
      ]),
    ).toBe(
      "a {\n  b {\n    x = [\n" +
        `      ${QA},\n      ${QB},\n      ${QC},\n` +
        "    ]\n    y = 1\n  }\n}\n",
    );
  });

  it("moves a value's lines but not its heredoc's when a block is split", () => {
    const input = "a {\n    b { x = 1 }\n}\n";
    const v = { "h.k": "l1\n  l2\nl3\n", "n.k": LIST };
    expect(
      editsOut(input, [
        [["a", "b", "x"], v],
        [["a", "b", "y"], 1],
      ]),
    ).toBe(
      [
        "a {",
        "    b {",
        "        x = {",
        '            "h.k" = <<EOT',
        "l1",
        "  l2",
        "l3",
        "EOT",
        '            "n.k" = [',
        `                ${QA},`,
        `                ${QB},`,
        `                ${QC},`,
        "            ]",
        "        }",
        "        y = 1",
        "    }",
        "}",
        "",
      ].join("\n"),
    );
  });

  it("moves the lines of a literal written by hand, but not inside a comment", () => {
    const input = "b { x = [\n  1, # c\n  /* d\ne */ 2,\n\n] }\n";
    expect(editsOut(input, [[["b", "y"], 1]])).toBe(
      "b {\n  x = [\n    1, # c\n    /* d\ne */ 2,\n\n  ]\n  y = 1\n}\n",
    );
  });

  it("keeps an Expression's lines as written when a block is split", () => {
    // design.md section 8.1: `.source` reads back exactly.
    const input = "b { x = foo(\n  1,\n) }\n";
    expect(editsOut(input, [[["b", "y"], 1]])).toBe(
      "b {\n  x = foo(\n  1,\n)\n  y = 1\n}\n",
    );
  });

  it("indents a list inserted into an empty nested block", () => {
    const input = "a {\n  b {}\n}\n";
    expect(setOut(input, ["a", "b", "y"], LIST)).toBe(
      "a {\n  b {\n    y = [\n" +
        `      ${QA},\n      ${QB},\n      ${QC},\n` +
        "    ]\n  }\n}\n",
    );
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Property: random values set at depths 0 to 3, in files indented with two
// spaces, four spaces or tabs, with LF or CRLF line breaks.
// ─────────────────────────────────────────────────────────────────────────────

const key = fc.constantFrom("a", "b_c", "d-e", "a.b", "has space", "x/y");

const str = fc.oneof(
  fc.string({ maxLength: 4 }),
  fc.constantFrom(A, B, C, "l1\nl2\nl3\n", "x\n  y\n\tz\n"),
);

const value: fc.Arbitrary<Value> = fc.letrec<{ v: Value }>((tie) => ({
  v: fc.oneof(
    { depthSize: "small", maxDepth: 4 },
    str,
    fc.nat(99),
    fc.constantFrom(true, null),
    fc.array(tie("v"), { maxLength: 4 }),
    fc.dictionary(key, tie("v"), { maxKeys: 4 }),
  ),
})).v;

const BLOCKS = ["a", "b", "c"];

/**
 * A file with an argument `x<d>`, a one-line block `o<d>` and a block at
 * each depth d up to 3, plus `z<d>` after the block, so an edit has text
 * on both sides.
 */
function makeFile(step: string, nl: string): string {
  const out: string[] = [];
  const open = (d: number) => {
    const pad = step.repeat(d);
    out.push(`${pad}x${d} = 1`);
    out.push(`${pad}o${d} { x = 1 }`);
    if (d < 3) {
      out.push(`${pad}${BLOCKS[d]} {`);
      open(d + 1);
      out.push(`${pad}}`);
    }
    out.push(`${pad}z${d} = 2`);
  };
  open(0);
  return out.join(nl) + nl;
}

describe("BLOKS-77 property: Document.set indents like terraform fmt", () => {
  it("holds for inserts and replaces at depths 0 to 3", async () => {
    await fc.assert(
      fc.property(
        value,
        fc.constantFrom("  ", "    ", "\t"),
        fc.constantFrom("\n", "\r\n"),
        fc.integer({ min: 0, max: 3 }),
        fc.constantFrom("insert", "replace", "one-line", "split"),
        (v, step, nl, depth, op) => {
          const input = makeFile(step, nl);
          const blocks = BLOCKS.slice(0, depth);
          const path =
            op === "insert"
              ? [...blocks, "y"]
              : op === "replace"
                ? [...blocks, `x${depth}`]
                : [...blocks, `o${depth}`, "x"];
          // "split": then insert into the one-line block, which splits it.
          const out =
            op === "split"
              ? editsOut(input, [
                  [path, v],
                  [[...blocks, `o${depth}`, "y"], 1],
                ])
              : setOut(input, path, v);
          expect(misIndented(out, step)).toEqual([]);
          // Every byte outside the edited argument is the same: an insert
          // goes after `z<d>`, the last line of its body, and a replace
          // keeps all of `x<d> = 1`'s line but the value. In the one-line
          // block, a value that ends in a heredoc splits the block, as
          // does a later insert, so only the text up to `{` and after the
          // line is kept.
          const pad = step.repeat(depth);
          const line =
            op === "insert"
              ? `${pad}z${depth} = 2`
              : op === "replace"
                ? `${pad}x${depth} = 1`
                : `${pad}o${depth} { x = 1 }`;
          const start = input.startsWith(line + nl)
            ? 0
            : input.indexOf(nl + line + nl) + nl.length;
          const end = start + line.length;
          const [cut, rest] =
            op === "insert"
              ? [end + nl.length, end + nl.length]
              : op === "replace"
                ? [start, end]
                : [start + `${pad}o${depth} {`.length, end];
          const before = input.slice(0, cut);
          const after = input.slice(rest);
          expect(out.startsWith(before)).toBe(true);
          expect(out.endsWith(after)).toBe(true);
          expect(out.length).toBeGreaterThan(before.length + after.length);
        },
      ),
      { numRuns: 600 },
    );
  });
});
