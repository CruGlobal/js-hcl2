/**
 * BLOKS-79: stringify wrote HCL that does not read back to the same
 * value in five places (plus one found while fixing them):
 *
 *   1. A multi-line string in a tuple printed as a heredoc followed by
 *      `,` on the closing marker's line (`EOT,`). Document.set hit the
 *      same printer path.
 *   2. A heredoc did not escape `${`, so a literal `${` read back as an
 *      interpolation.
 *   3. An Expression's same-line comment (it is part of `.source`)
 *      commented out the rest of the line inside a tuple or object.
 *   4. A root key that needs quotes printed `"has space" = 1`, which no
 *      parser accepts. It is now a TypeError.
 *   5. The replacer was not called for keys that become block labels.
 *   6. A string with a lone CR printed as a heredoc, where a lone CR is
 *      not allowed.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import {
  exprToValue,
  isExpression,
  parse,
  parseDocument,
  stringify,
} from "../../src/index.js";
import type { Expression, TupleNode, Value } from "../../src/index.js";
import type * as LexerModule from "../../src/lexer/lexer.js";
import type * as PrinterModule from "../../src/printer/canonical.js";
import { TokenKind } from "../../src/lexer/token.js";
import type { SourceFile } from "../../src/source.js";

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

function roundTrip(v: Value): unknown {
  return normalize(parse(stringify(v)));
}

function expr(source: string): Expression {
  const v = parse(`x = ${source}\n`) as Record<string, Value>;
  const e = v["x"];
  if (!isExpression(e)) throw new Error(`not an expression: ${source}`);
  return e;
}

/** The items of a tuple Expression, each with its trivia trimmed. */
function tupleItems(e: Value): unknown[] {
  if (!isExpression(e) || e.kind !== "tuple") {
    throw new Error("expected a tuple expression");
  }
  return (e.ast as TupleNode).items.map((item) => {
    const v = exprToValue(item);
    return isExpression(v) ? { kind: v.kind, source: v.source.trim() } : v;
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// 1. Multi-line strings and heredocs inside a tuple
// ─────────────────────────────────────────────────────────────────────────────

describe("BLOKS-79 item 1: heredoc inside a tuple", () => {
  it("reads back a parsed tuple that holds a heredoc", () => {
    const v = parse('x = [<<EOT\na\nb\nc\nEOT\n, "z"]\n');
    expect(v).toEqual({ x: ["a\nb\nc\n", "z"] });
    const out = stringify(v);
    expect(out).toBe('x = ["a\\nb\\nc\\n", "z"]\n');
    expect(parse(out)).toEqual(v);
  });

  it("quotes multi-line strings in a tuple that wraps over lines", () => {
    const long = "line\n".repeat(5);
    const v = { x: [long, long, long, "z"] };
    const out = stringify(v);
    expect(out).not.toContain("<<");
    expect(parse(out)).toEqual(v);
  });

  it("quotes a long single-line string that ends in a newline", () => {
    const v = { x: ["y".repeat(100) + "\n", 1] };
    const out = stringify(v);
    expect(out).not.toContain("<<");
    expect(parse(out)).toEqual(v);
  });

  it("quotes multi-line strings in nested tuples", () => {
    const v = { x: [["a\nb\nc\nd\n"], [1, ["e\nf\ng\nh\n"]]] };
    expect(parse(stringify(v))).toEqual(v);
  });

  it("keeps a heredoc in an object literal, where it reads back", () => {
    const v = { x: { "a b": "l1\nl2\nl3\nl4\n", c: 1 } };
    const out = stringify(v);
    expect(out).toContain("<<EOT");
    expect(parse(out)).toEqual(v);
  });

  it("reads back an object literal with a heredoc inside a tuple", () => {
    const v = { x: [{ "a b": "l1\nl2\nl3\nl4\n" }, 1] };
    expect(parse(stringify(v))).toEqual(v);
  });

  it("puts the comma on its own line after an Expression that ends in a heredoc", () => {
    const e = expr("<<EOT\n${a}\nb\nEOT\n");
    const out = stringify({ y: [e, "z"] });
    expect(out).toBe('y = [\n  <<EOT\n${a}\nb\nEOT\n  ,\n  "z",\n]\n');
    const back = parse(out) as Record<string, Value>;
    expect(tupleItems(back["y"]!)).toEqual([
      { kind: "template", source: e.source },
      "z",
    ]);
  });

  it("puts the comma on its own line when the heredoc Expression is last", () => {
    const e = expr("<<-EOT\n  ${a}\n  EOT\n");
    const out = stringify({ y: [1, e] });
    expect(out).toBe("y = [\n  1,\n  <<-EOT\n  ${a}\n  EOT\n  ,\n]\n");
    const back = parse(out) as Record<string, Value>;
    expect(tupleItems(back["y"]!)).toEqual([
      1,
      { kind: "template", source: e.source },
    ]);
  });

  it("Document.set replaces a value with a list that holds a multi-line string", () => {
    const doc = parseDocument("a = 1\n");
    doc.set(["a"], ["l1\nl2\nl3\nl4\n", "z"]);
    expect(parse(doc.toString())).toEqual({ a: ["l1\nl2\nl3\nl4\n", "z"] });
  });

  it("Document.set inserts a list that holds a multi-line string", () => {
    const doc = parseDocument('b "x" {\n  c = 1\n}\n');
    doc.set(["b", "x", "d"], ["l1\nl2\nl3\nl4\n"]);
    expect(parse(doc.toString())).toEqual({
      b: { x: { c: 1, d: ["l1\nl2\nl3\nl4\n"] } },
    });
  });

  it("Document.set takes a list that holds a heredoc Expression", () => {
    const e = expr("<<EOT\n${a}\nEOT\n");
    const doc = parseDocument("a = 1\n");
    doc.set(["a"], [e, "z"]);
    const back = parse(doc.toString()) as Record<string, Value>;
    expect(tupleItems(back["a"]!)).toEqual([
      { kind: "template", source: e.source },
      "z",
    ]);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 2. Template markers in heredocs and quoted strings
// ─────────────────────────────────────────────────────────────────────────────

describe("BLOKS-79 item 2: template markers in a heredoc", () => {
  it("escapes ${ in a heredoc so it reads back as text", () => {
    const v = parse("x = <<EOT\n$${a}\nb\nc\nEOT\n");
    expect(v).toEqual({ x: "${a}\nb\nc\n" });
    const out = stringify(v);
    expect(out).toBe("x = <<EOT\n$${a}\nb\nc\nEOT\n");
    expect(parse(out)).toEqual(v);
  });

  it("escapes %{ in a heredoc so it reads back as text", () => {
    const v = { x: "%{if a}\nb\nc\nd\n" };
    const out = stringify(v);
    expect(out).toContain("%%{if a}");
    expect(parse(out)).toEqual(v);
  });

  it("reads back markers that are already doubled in a heredoc", () => {
    for (const line of ["$${a}", "%%{a}", "$$${a}", "a$${", "${", "%{"]) {
      const v = { x: `${line}\nb\nc\nd\n` };
      expect(stringify(v), JSON.stringify(line)).toContain("<<EOT");
      expect(parse(stringify(v)), JSON.stringify(line)).toEqual(v);
    }
  });

  it("reads back markers in a quoted string", () => {
    for (const s of ["${a}", "%{a}", "$${a}", "%%{a}", "$$${a}", "${", "%{"]) {
      const v = { x: s };
      expect(stringify(v), JSON.stringify(s)).not.toContain("<<");
      expect(parse(stringify(v)), JSON.stringify(s)).toEqual(v);
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 3. An Expression's same-line comment
// ─────────────────────────────────────────────────────────────────────────────

describe("BLOKS-79 item 3: an Expression's same-line comment", () => {
  it("keeps the comment in .source", () => {
    expect(expr("[x] # note").source).toBe("[x] # note");
  });

  it("trims the comment inside a tuple", () => {
    const a = expr("[x] # note");
    const out = stringify({ b: [a, 1] });
    expect(out).toBe("b = [[x], 1]\n");
    expect(roundTrip({ b: [a, 1] })).toEqual({
      b: { kind: "tuple", source: "[[x], 1]" },
    });
  });

  it("trims // and /* */ comments inside a tuple", () => {
    const out = stringify({
      b: [expr("var.x // a"), expr("var.y /* b */"), 1],
    });
    expect(out).toBe("b = [var.x, var.y, 1]\n");
    expect(() => parse(out)).not.toThrow();
  });

  it("trims the comment inside a tuple that wraps over lines", () => {
    const a = expr("var.a_long_variable_name # note");
    const v = { b: [a, a, a, "y".repeat(30)] };
    const out = stringify(v);
    expect(out).not.toContain("#");
    const back = parse(out) as Record<string, Value>;
    expect(tupleItems(back["b"]!)).toEqual([
      { kind: "traversal", source: "var.a_long_variable_name" },
      { kind: "traversal", source: "var.a_long_variable_name" },
      { kind: "traversal", source: "var.a_long_variable_name" },
      "y".repeat(30),
    ]);
  });

  it("trims the comment inside an object literal", () => {
    const a = expr("[x] # note");
    const out = stringify({ b: { "k k": a, j: 1 } });
    expect(out).toBe('b = { "k k" = [x], j = 1 }\n');
    expect(() => parse(out)).not.toThrow();
  });

  it("trims the comment in an object inside a tuple", () => {
    const out = stringify({ b: [{ k: expr("var.x # note") }, 2] });
    expect(out).toBe("b = [{ k = var.x }, 2]\n");
    expect(() => parse(out)).not.toThrow();
  });

  it("keeps the comment on a body attribute, where it ends the line", () => {
    const v = parse("a = [x] # note\n");
    expect(stringify(v)).toBe("a = [x] # note\n");
    expect(normalize(parse(stringify(v)))).toEqual(normalize(v));
  });

  it("Document.set takes a list that holds an Expression with a comment", () => {
    const a = expr("var.x # note");
    const doc = parseDocument("b = 1\n");
    doc.set(["b"], [a, 1]);
    expect(doc.toString()).toBe("b = [var.x, 1]\n");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 4. A root key that needs quotes
// ─────────────────────────────────────────────────────────────────────────────

describe("BLOKS-79 item 4: a root key that needs quotes", () => {
  it("throws a TypeError that names the key", () => {
    expect(() => stringify({ "has space": 1 })).toThrow(TypeError);
    expect(() => stringify({ "has space": 1 })).toThrow(/"has space"/);
  });

  it("throws for an empty key and for a quoted key whose value is a block", () => {
    expect(() => stringify({ "": 1 })).toThrow(TypeError);
    expect(() => stringify({ "a.b": { c: 1 } })).toThrow(TypeError);
  });

  it("does not throw when the key is left out", () => {
    expect(
      stringify({ ok: 1, "has space": undefined } as unknown as Value),
    ).toBe("ok = 1\n");
    expect(
      stringify(
        { ok: 1, "has space": 2 },
        {
          replacer: (k, v) => (k === "has space" ? undefined : v),
        },
      ),
    ).toBe("ok = 1\n");
  });

  it("still quotes keys below the root", () => {
    const v = { x: { "has space": 1 } };
    expect(stringify(v)).toBe('x = { "has space" = 1 }\n');
    expect(parse(stringify(v))).toEqual(v);
  });

  it("still writes quoted keys as labels below the root", () => {
    const v = { x: { "has space": { a: 1 } } };
    expect(stringify(v)).toBe('x "has space" {\n  a = 1\n}\n');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 5. The replacer and keys that become block labels
// ─────────────────────────────────────────────────────────────────────────────

describe("BLOKS-79 item 5: replacer and block labels", () => {
  it("calls the replacer for every key, including labels", () => {
    const calls: string[] = [];
    const out = stringify(
      { resource: { aws: { x: { a: 1 } } } },
      {
        replacer: (k, v) => {
          calls.push(k);
          return v;
        },
      },
    );
    expect(out).toBe('resource "aws" "x" {\n  a = 1\n}\n');
    expect(calls).toEqual(["", "resource", "aws", "x", "a"]);
  });

  it("lets the replacer drop a label", () => {
    const v = { resource: { aws: { x: { a: 1 }, y: { b: 2 } } } };
    const out = stringify(v, {
      replacer: (k, val) => (k === "x" ? undefined : val),
    });
    expect(out).toBe('resource "aws" "y" {\n  b = 2\n}\n');
  });

  it("lets the replacer change a label's block body", () => {
    const v = { resource: { aws: { x: { a: 1 } } } };
    const out = stringify(v, {
      replacer: (k, val) => (k === "x" ? { b: 2 } : val),
    });
    expect(out).toBe('resource "aws" "x" {\n  b = 2\n}\n');
  });

  it("chooses blocks from the replaced value, so the output reads back to it", () => {
    const v = { resource: { aws: { x: { a: 1 } } } };
    const out = stringify(v, {
      replacer: (k, val) => (k === "x" ? "gone" : val),
    });
    expect(parse(out)).toEqual({ resource: { aws: { x: "gone" } } });
  });

  it("reads back when the replacer gives a label's value a quoted key", () => {
    const v = { a: { b: { c: 1 } } };
    const out = stringify(v, {
      replacer: (k, val) => (k === "b" ? { "needs quotes": 1 } : val),
    });
    expect(parse(out)).toEqual({ a: { b: { "needs quotes": 1 } } });
  });

  it("calls the replacer once per key of repeated blocks and object literals", () => {
    const calls: string[] = [];
    stringify(
      { r: [{ a: 1 }, { b: 2 }], o: { "k k": { m: 1 } }, t: [{ n: 1 }] },
      {
        replacer: (k, v) => {
          calls.push(k);
          return v;
        },
      },
    );
    expect(calls).toEqual(["", "r", "a", "b", "o", "k k", "m", "t", "n"]);
  });

  it("does not walk into an Expression", () => {
    const calls: string[] = [];
    const v = parse("a = var.x\n");
    stringify(v, {
      replacer: (k, val) => {
        calls.push(k);
        return val;
      },
    });
    expect(calls).toEqual(["", "a"]);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 6. A lone CR can't go in a heredoc
// ─────────────────────────────────────────────────────────────────────────────

describe("BLOKS-79 extra: a string with a lone CR", () => {
  it("is quoted, not written as a heredoc", () => {
    const v = { x: "a\rb\nc\nd\ne\n" };
    const out = stringify(v);
    expect(out).not.toContain("<<");
    expect(parse(out)).toEqual(v);
  });

  it("keeps CRLF strings as heredocs that read back", () => {
    const v = { x: "a\r\nb\r\nc\r\n" };
    expect(parse(stringify(v))).toEqual(v);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Review: a heredoc Expression with a lexer that matches Go
// ─────────────────────────────────────────────────────────────────────────────

describe("BLOKS-79 review: a heredoc Expression with a lexer that matches Go", () => {
  afterEach(() => {
    vi.doUnmock("../../src/lexer/lexer.js");
    vi.resetModules();
  });

  // Go only closes a heredoc at a line break, and js-hcl2's lexer does
  // the same once BLOKS-66 lands. `.source` never ends in a line break,
  // so this stands in a lexer with Go's rule: a closing marker at the
  // very end of the text is read as heredoc text, not as the marker.
  async function printerWithGoHeredocRule(): Promise<typeof PrinterModule> {
    vi.resetModules();
    vi.doMock("../../src/lexer/lexer.js", async (importOriginal) => {
      const actual = await importOriginal<typeof LexerModule>();
      return {
        ...actual,
        lex: (source: SourceFile) =>
          actual
            .lex(source)
            .map((t) =>
              t.kind === TokenKind.HEREDOC_END &&
              t.range.end.offset === source.text.length
                ? { ...t, kind: TokenKind.QUOTED_LIT }
                : t,
            ),
      };
    });
    return import("../../src/printer/canonical.js");
  }

  it("still puts the comma on its own line after the closing marker", async () => {
    const printer = await printerWithGoHeredocRule();
    const e = expr("<<EOT\n${a}\nb\nEOT\n");
    expect(printer.stringify({ y: [e, "z"] })).toBe(
      'y = [\n  <<EOT\n${a}\nb\nEOT\n  ,\n  "z",\n]\n',
    );
    const last = expr("<<-EOT\n  ${a}\n  EOT\n");
    expect(printer.stringify({ y: [1, last] })).toBe(
      "y = [\n  1,\n  <<-EOT\n  ${a}\n  EOT\n  ,\n]\n",
    );
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Review: trailingNewline false when the output ends with a heredoc
// ─────────────────────────────────────────────────────────────────────────────

describe("BLOKS-79 review: trailingNewline false after a heredoc", () => {
  const noNewline = { trailingNewline: false };

  it("keeps the line break after a closing marker that ends the output", () => {
    expect(stringify({ x: "a\nb\nc\nd\n" }, noNewline)).toBe(
      "x = <<EOT\na\nb\nc\nd\nEOT\n",
    );
  });

  it("keeps it after an Expression that ends with a heredoc", () => {
    const e = expr("<<EOT\n${a}\nEOT\n");
    expect(stringify({ y: 1, x: e }, noNewline)).toBe(
      "y = 1\nx = <<EOT\n${a}\nEOT\n",
    );
  });

  it("keeps it when the keys after the heredoc are left out", () => {
    const v = { x: "a\nb\nc\nd\n", y: 1, z: undefined };
    expect(
      stringify(v as unknown as Value, {
        ...noNewline,
        replacer: (k, val) => (k === "y" ? undefined : val),
      }),
    ).toBe("x = <<EOT\na\nb\nc\nd\nEOT\n");
  });

  it("still drops it when something else ends the output", () => {
    expect(stringify({ x: "a\nb\nc\nd\n", y: 1 }, noNewline)).toBe(
      "x = <<EOT\na\nb\nc\nd\nEOT\ny = 1",
    );
    expect(stringify({ b: { x: "a\nb\nc\nd\n" } }, noNewline)).toBe(
      "b {\n  x = <<EOT\na\nb\nc\nd\n  EOT\n}",
    );
    expect(stringify({ x: ["a\nb\nc\nd\n"] }, noNewline)).toBe(
      'x = ["a\\nb\\nc\\nd\\n"]',
    );
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Review: an Expression whose .source starts with trivia
// ─────────────────────────────────────────────────────────────────────────────

describe("BLOKS-79 review: an Expression whose source starts with trivia", () => {
  /** exprToValue of each item of the tuple assigned to `x`. */
  function rawItems(src: string): Expression[] {
    const x = (parse(src) as Record<string, Value>)["x"];
    if (!isExpression(x) || x.kind !== "tuple") {
      throw new Error("expected a tuple expression");
    }
    return (x.ast as TupleNode).items.map((item) => {
      const v = exprToValue(item);
      if (!isExpression(v)) throw new Error("expected an expression");
      return v;
    });
  }

  const [lead, last] = rawItems("x = [\n  # lead\n  var.a,\n  var.z,\n]\n");

  it("comes from exprToValue on an item that starts its own line", () => {
    expect(lead!.source).toBe("\n  # lead\n  var.a");
    expect(last!.source).toBe("\n  var.z");
  });

  it("drops the leading trivia on a body attribute", () => {
    const out = stringify({ y: lead!, w: last! });
    expect(out).toBe("y = var.a\nw = var.z\n");
    expect(normalize(parse(out))).toEqual({
      y: { kind: "traversal", source: "var.a" },
      w: { kind: "traversal", source: "var.z" },
    });
  });

  it("keeps the same-line comment after it on a body attribute", () => {
    const [a] = rawItems("x = [\n  // lead\n  var.a # note\n  , var.z]\n");
    expect(a!.source).toBe("\n  // lead\n  var.a # note");
    expect(stringify({ y: a! })).toBe("y = var.a # note\n");
  });

  it("drops a leading block comment on its own line", () => {
    const [a] = rawItems("x = [\n  /* c */\n  var.a, var.z]\n");
    expect(stringify({ y: a! })).toBe("y = var.a\n");
  });

  it("Document.set takes it", () => {
    const doc = parseDocument("a = 1\n");
    doc.set(["a"], lead!);
    expect(doc.toString()).toBe("a = var.a\n");
  });
});
