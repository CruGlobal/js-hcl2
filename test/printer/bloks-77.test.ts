/**
 * BLOKS-77: a value nested in a multi-line tuple or object literal is
 * indented one level past the line it starts on, the way `terraform fmt`
 * indents it. Before, its own items and closing bracket were written at
 * the outer value's indent.
 *
 * Every expected output below was checked with `terraform fmt` 1.13.2:
 * it changes nothing but the `=` alignment, which canonical output leaves
 * out on purpose (design.md section 8), except in the Expression test,
 * whose own lines are kept as written on purpose. hcl v2.24.0 accepts
 * them all.
 */

import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { isExpression, parse, stringify } from "../../src/index.js";
import type { Value } from "../../src/index.js";
import { misIndented } from "../bloks-77-indent.js";

const A = "a".repeat(30);
const B = "b".repeat(30);
const C = "c".repeat(30);
const QA = JSON.stringify(A);
const QB = JSON.stringify(B);
const QC = JSON.stringify(C);

/** Drop the AST so Values with Expressions compare by kind and source. */
function normalize(v: Value): unknown {
  if (v === null || typeof v !== "object") return v;
  if (Array.isArray(v)) return v.map(normalize);
  if (isExpression(v)) return { kind: v.kind, source: v.source };
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(v)) {
    out[k] = normalize((v as Record<string, Value>)[k]!);
  }
  return out;
}

/** stringify, check the text reads back to the value, return the text. */
function print(v: Record<string, Value>, indent?: number): string {
  const text = stringify(v, indent === undefined ? {} : { indent });
  expect(normalize(parse(text))).toEqual(normalize(v));
  return text;
}

const lines = (...ls: string[]) => ls.join("\n") + "\n";

describe("BLOKS-77: stringify indents nested multi-line values", () => {
  it("indents a multi-line tuple inside a tuple", () => {
    expect(print({ x: [[A, B, C], "z"] })).toBe(
      lines(
        "x = [",
        "  [",
        `    ${QA},`,
        `    ${QB},`,
        `    ${QC},`,
        "  ],",
        '  "z",',
        "]",
      ),
    );
  });

  it("indents it inside a block too", () => {
    expect(print({ b: { x: [[A, B, C]] } })).toBe(
      lines(
        "b {",
        "  x = [",
        "    [",
        `      ${QA},`,
        `      ${QB},`,
        `      ${QC},`,
        "    ],",
        "  ]",
        "}",
      ),
    );
  });

  it("indents a multi-line object and tuple inside an object literal", () => {
    const v = {
      m: { "a.b": { "c.d": A, "e.f": B, "g.h": C }, "i.j": [A, B, C] },
    };
    expect(print(v)).toBe(
      lines(
        "m = {",
        '  "a.b" = {',
        `    "c.d" = ${QA}`,
        `    "e.f" = ${QB}`,
        `    "g.h" = ${QC}`,
        "  }",
        '  "i.j" = [',
        `    ${QA},`,
        `    ${QB},`,
        `    ${QC},`,
        "  ]",
        "}",
      ),
    );
  });

  it("indents objects inside a multi-line tuple", () => {
    const v = { l: [{ "k.1": A, "k.2": B, "k.3": C }, { "k.4": A }] };
    expect(print(v)).toBe(
      lines(
        "l = [",
        "  {",
        `    "k.1" = ${QA}`,
        `    "k.2" = ${QB}`,
        `    "k.3" = ${QC}`,
        "  },",
        `  { "k.4" = ${QA} },`,
        "]",
      ),
    );
  });

  it("indents a tuple in an object in a tuple, in a block", () => {
    const v = { b: { t: [{ "x.y": [A, B, C] }] } };
    expect(print(v)).toBe(
      lines(
        "b {",
        "  t = [",
        "    {",
        '      "x.y" = [',
        `        ${QA},`,
        `        ${QB},`,
        `        ${QC},`,
        "      ]",
        "    },",
        "  ]",
        "}",
      ),
    );
  });

  it("keeps a heredoc's body and closing marker as they were", () => {
    // fmt leaves heredoc lines alone, so the closing marker stays at the
    // attribute's indent and the body keeps its exact characters.
    const v = { b: { o: [{ "h.k": "l1\n  l2\nl3\n", "z.z": 1 }] } };
    expect(print(v)).toBe(
      lines(
        "b {",
        "  o = [",
        "    {",
        '      "h.k" = <<EOT',
        "l1",
        "  l2",
        "l3",
        "  EOT",
        '      "z.z" = 1',
        "    },",
        "  ]",
        "}",
      ),
    );
  });

  it("uses the indent option for each level", () => {
    expect(print({ b: { x: [[A, B, C]] } }, 4)).toBe(
      lines(
        "b {",
        "    x = [",
        "        [",
        `            ${QA},`,
        `            ${QB},`,
        `            ${QC},`,
        "        ],",
        "    ]",
        "}",
      ),
    );
  });
});

describe("BLOKS-77: output that was already fmt clean does not change", () => {
  it("keeps a one-level multi-line tuple and one-line nested tuples", () => {
    expect(
      print({
        x: [A, B, C],
        y: [
          [1, 2],
          [3, 4],
        ],
      }),
    ).toBe(
      lines(
        "x = [",
        `  ${QA},`,
        `  ${QB},`,
        `  ${QC},`,
        "]",
        "y = [[1, 2], [3, 4]]",
      ),
    );
  });

  it("decides one line or many the same way as before", () => {
    // The width test counts the attribute's indent, not the deeper line
    // a nested value now starts on, so this 78-column tuple stays on one
    // line even though its line now runs to column 83.
    const q = JSON.stringify("s".repeat(35));
    const text = print({ b: { x: [["s".repeat(35), "s".repeat(35)], A, B] } });
    expect(text.split("\n")[2]).toBe(`    [${q}, ${q}],`);
  });

  it("leaves the lines of a multi-line Expression in a tuple as they were", () => {
    // An Expression's `.source` reads back exactly, so its own lines are
    // not re-indented (design.md section 8.1). The tuple reads back as
    // one Expression, so this checks the text only.
    const expr = (parse("y = foo(\n  1,\n)\n") as Record<string, Value>).y!;
    const text = stringify({ x: [expr, A, B, C] });
    expect(text).toBe(
      lines(
        "x = [",
        "  foo(",
        "  1,",
        "),",
        `  ${QA},`,
        `  ${QB},`,
        `  ${QC},`,
        "]",
      ),
    );
  });
});

describe("BLOKS-77: an indent option that no line uses", () => {
  it("writes flat output for a negative or infinite indent, as before", () => {
    // Nothing here is indented, so the indent option is never used, and
    // 0.1.6 wrote this text for any indent value.
    for (const indent of [-1, -Infinity, Infinity]) {
      expect(stringify({ a: 1, b: [1, 2] }, { indent })).toBe(
        "a = 1\nb = [1, 2]\n",
      );
    }
  });
});

/** Keys: identifiers, plus keys that force an object literal. */
const key = fc.constantFrom("a", "b_c", "d-e", "a.b", "has space", "x/y");

/** Strings long enough that a few of them make a tuple wrap. */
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

describe("BLOKS-77 property: nested values are indented like terraform fmt", () => {
  it("holds for random values, at the top level and in blocks", async () => {
    await fc.assert(
      fc.property(value, value, fc.constantFrom(2, 4), (v, w, indent) => {
        const root = { top: v, blk: { inner: { deep: w } } };
        const text = stringify(root, { indent });
        expect(misIndented(text, " ".repeat(indent))).toEqual([]);
        expect(normalize(parse(text))).toEqual(normalize(root));
      }),
      { numRuns: 400 },
    );
  });
});

describe("BLOKS-77: the misIndented test helper", () => {
  it("passes a quoted string inside an interpolation", () => {
    expect(
      misIndented('x = "${f("a")}"\nb {\n  y = [\n    1,\n  ]\n}\n'),
    ).toEqual([]);
  });

  it("checks a line that starts with a heredoc, but not its body", () => {
    const text = "x = [\n<<EOT\n  any\nEOT\n  ,\n]\n";
    expect(misIndented(text)).toEqual(['line 2: "<<EOT"']);
    expect(misIndented(text.replace("\n<<EOT", "\n  <<EOT"))).toEqual([]);
  });

  it("adds one level for a line that opens two brackets", () => {
    // fmt indents by whole lines: `b { x = [` adds one level, `] }`
    // drops it.
    expect(misIndented("a {\n  b { x = [\n    1,\n  ] }\n}\n")).toEqual([]);
    expect(misIndented("a {\n  b { x = [\n      1,\n  ] }\n}\n")).toEqual([
      'line 3: "      1,"',
    ]);
  });

  it("flags a closing bracket at the wrong indent", () => {
    expect(misIndented("x = [\n  1,\n  ]\n", "  ")).toEqual(['line 3: "  ]"']);
  });
});
