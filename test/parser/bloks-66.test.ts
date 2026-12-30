/**
 * BLOKS-66: inputs where js-hcl2 and Terraform (hashicorp/hcl v2.24.0)
 * disagreed on accept or reject. Every case here was checked against
 * hclsyntax.ParseConfig from hcl v2.24.0, the version Terraform 1.13 is
 * built with.
 */

import { describe, expect, it } from "vitest";
import {
  formatSnippet,
  HCLParseError,
  lex,
  parse,
  parseDocument,
} from "../../src/index.js";
import { parse as parseCst } from "../../src/parser/parser.js";
import { print } from "../../src/parser/print.js";
import { SourceFile } from "../../src/source.js";
import { isIdContinue, isIdStart } from "../../src/unicode.js";

/** Parse with bail: false and return the errors, checking the CST stays lossless. */
function errorsOf(input: string): readonly HCLParseError[] {
  const result = parseCst(new SourceFile(input), { bail: false });
  expect(print(result.body)).toBe(input);
  return result.errors;
}

function expectAccepted(input: string): void {
  expect(errorsOf(input), `errors on ${JSON.stringify(input)}`).toEqual([]);
  expect(parseDocument(input).toString()).toBe(input);
  const rejoined = lex(new SourceFile(input))
    .map((t) => t.leadingTrivia + t.lexeme + t.trailingTrivia)
    .join("");
  expect(rejoined).toBe(input);
}

function expectRejected(input: string, message?: RegExp): HCLParseError {
  expect(
    errorsOf(input).length,
    `no error on ${JSON.stringify(input)}`,
  ).toBeGreaterThan(0);
  let thrown: unknown;
  try {
    parse(input);
  } catch (e) {
    thrown = e;
  }
  expect(thrown, `parse accepted ${JSON.stringify(input)}`).toBeInstanceOf(
    HCLParseError,
  );
  const err = thrown as HCLParseError;
  if (message) expect(err.message).toMatch(message);
  return err;
}

describe("heredoc closing marker followed by white space (item 1)", () => {
  it.each([
    ["spaces after an indented marker", "a = <<EOT\nx\n  EOT \n"],
    ["a space", "a = <<EOT\nx\nEOT \n"],
    ["a tab", "a = <<EOT\nx\nEOT\t\n"],
    ["a tab, <<- form", "a = <<-EOT\nx\nEOT\t\n"],
    ["mixed spaces and tabs, <<- form", "a = <<-EOT\n  x\n  EOT  \t \n"],
    ["spaces before CRLF", "a = <<EOT\r\nx\r\nEOT  \r\n"],
    ["a following argument", "a = <<EOT\nx\nEOT \nb = 1\n"],
    ["inside brackets", "a = [<<EOT\nx\nEOT \n, 1]\n"],
    ["inside a block", "b {\n  a = <<EOT\n  x\n  EOT  \n}\n"],
    ["a vertical tab", "a = <<EOT\nx\nEOT\v\n"],
    ["a form feed", "a = <<EOT\nx\nEOT\f\n"],
    ["a no-break space", "a = <<EOT\nx\nEOT\u00a0\n"],
    ["an ideographic space", "a = <<EOT\nx\nEOT\u3000\n"],
    ["a line separator", "a = <<EOT\nx\nEOT\u2028\n"],
    ["a no-break space before the marker", "a = <<EOT\nx\n\u00a0EOT\n"],
    ["a vertical tab before the marker", "a = <<EOT\nx\n\vEOT\n"],
    ["a next-line character on both sides", "a = <<EOT\nx\n\u0085EOT\u0085\n"],
  ])("accepts %s", (_ctx, input) => {
    expectAccepted(input);
  });

  it("keeps the heredoc's value and parses what follows", () => {
    expect(parse("a = <<EOT\nx\nEOT \nb = 1\n")).toEqual({ a: "x\n", b: 1 });
    expect(parse("a = <<-EOT\n  x\n  EOT\t\n")).toHaveProperty("a");
  });

  it("puts the whole marker line, up to the line break, in the closing token", () => {
    const close = lex(new SourceFile("a = <<EOT\nx\n  EOT \t\nb = 1\n")).find(
      (t) => t.kind === "HEREDOC_END",
    );
    expect(close?.lexeme).toBe("  EOT \t");
    expect(close?.trailingTrivia).toBe("");
  });

  it.each([
    ["a comment after the marker", "a = <<EOT\nx\nEOT # c\n"],
    ["a word after the marker", "a = <<EOT\nx\nEOT x\n"],
    ["a zero-width space after the marker", "a = <<EOT\nx\nEOT\u200b\n"],
    ["a zero-width space before the marker", "a = <<EOT\nx\n\u200bEOT\n"],
    ["a byte order mark after the marker", "a = <<EOT\nx\nEOT\ufeff\n"],
    ["a lone CR after the marker", "a = <<EOT\nx\nEOT\r\r\n"],
    ["a separator control after the marker", "a = <<EOT\nx\nEOT\u001f\n"],
  ])("still does not close the heredoc at %s", (_ctx, input) => {
    expectRejected(input);
  });

  it("still lets a line that only starts with the marker be body text", () => {
    expect(parse("a = <<EOT\nEOT x\nEOTX\nEOT\n")).toEqual({
      a: "EOT x\nEOTX\n",
    });
  });
});

describe("heredoc closing marker at the end of the file (item 2)", () => {
  it.each([
    ["<<EOT", "a = <<EOT\nx\nEOT"],
    ["<<-EOT", "a = <<-EOT\nx\n  EOT"],
    ["an empty heredoc", "a = <<EOT\nEOT"],
    ["CRLF line breaks", "a = <<EOT\r\nx\r\nEOT"],
    ["trailing spaces", "a = <<EOT\nx\nEOT  "],
    ["a nested block", "b {\n  a = <<EOT\nx\nEOT"],
  ])("rejects a marker with no line break after it: %s", (_ctx, input) => {
    expectRejected(input, /unterminated template string/);
  });

  it("names the marker and says it needs a line break", () => {
    const err = expectRejected("a = <<EOT\nx\nEOT");
    expect(err.message).toMatch(/"EOT"/);
    expect(err.message).toMatch(/line break/);
    expect([err.line, err.column]).toEqual([3, 4]);
  });

  it("still accepts the marker followed by a final line break", () => {
    expectAccepted("a = <<EOT\nx\nEOT\n");
    expectAccepted("a = <<EOT\nx\nEOT\r\n");
    expectAccepted("a = <<EOT\nEOT\n");
  });
});

describe("chained legacy index (item 3)", () => {
  it.each([
    "x.0.1",
    "x.0.1.2",
    "x.1.5",
    "x.1.0e1",
    "x.0.1e2",
    "x.1e2.0",
    "x.1.e2",
    "x.1..2",
    "x.0e1.5",
    "x.1.x.2.3",
    "x.*.0.1",
    "x.*.1.5",
    "x[*].0.1",
    "x[*].1e2.0",
    "x[*].*.0.1",
    "x[*][*].0.1",
    "x.*[0].1.2",
    "x.y[0].1.2",
    "x[0].0.1",
    "f(x).0.1",
    "(x).0.1",
    "{a = 1}.a.0.1",
    "x.0.1 + 1",
  ])("rejects a = %s", (expr) => {
    expectRejected(`a = ${expr}\n`, /invalid legacy index syntax/);
  });

  it("rejects one inside a template interpolation", () => {
    expectRejected('a = "${x.0.1}"\n', /invalid legacy index syntax/);
  });

  it("suggests the bracket form", () => {
    const err = expectRejected("a = x.0.1\n");
    expect(err.message).toMatch(/\[0\]\[1\]/);
    expect([err.line, err.column]).toEqual([1, 7]);
    expect(expectRejected("a = x.*.0.1\n").message).toMatch(/full splat/);
  });

  it.each([
    "x.0",
    "x.0.y",
    "x.y.0",
    "x.y.0.z",
    "x.0.y.1",
    "x.0[1]",
    "x[0].1",
    "x.*.0",
    "x.*.y.0",
    "x.*.0.y",
    "x.*.0[1].2",
    "x[*].0",
    "x[*].y.0",
    "x[*].0.y",
    "x[*].0[1]",
    "x[*].0[*].1",
    "x.1e2",
    "x.1e+2",
    "x.5e-1",
    "x.00",
    "x.007",
    "x.0 .1",
    "x.0. 1",
    "x . 0 . 1",
    "x.0.*",
    "x.0[*]",
    "x.0.*.1",
    "x.0.true",
    "[1].0",
  ])("accepts a = %s", (expr) => {
    expectAccepted(`a = ${expr}\n`);
  });
});

describe("number literals read the way Terraform reads them (item 3)", () => {
  it.each([
    "1.2.3",
    "1e2.0",
    "1.2e3.4",
    "1e+2.5",
    "1.2.3.4",
    "1..2",
    "[1.2.3]",
    "x[1.2.3]",
  ])("rejects a = %s", (expr) => {
    expectRejected(`a = ${expr}\n`, /invalid number literal/);
  });

  it("reads 1.e2 as one number, as Terraform does", () => {
    expect(parse("a = 1.e2\n")).toEqual({ a: 100 });
    expect(parse("a = 1.E-2\n")).toEqual({ a: 0.01 });
  });

  it.each(["1.x", "1.2.y", "1e2.x", "1.5.e", "1. 2", "1 .2", "1.0. x"])(
    "accepts a = %s",
    (expr) => {
      expectAccepted(`a = ${expr}\n`);
    },
  );
});

describe("commas in an object (item 4)", () => {
  it.each([
    ["a comma at the start of the next line", "a = {\n  b = 1\n  , c = 2\n}\n"],
    ["two commas", "a = { b = 1,, c = 2 }\n"],
    ["two trailing commas", "a = { b = 1,, }\n"],
    ["a comma on its own line", "a = {\n  b = 1\n  ,\n  c = 2\n}\n"],
    [
      "a comma, then a comma on its own line",
      "a = {\n  b = 1,\n  ,\n  c = 2\n}\n",
    ],
    ["a comma before the closing brace's line", "a = {\n  b = 1\n,}\n"],
    ["a trailing comma on its own line", "a = {\n  b = 1\n  ,\n}\n"],
    ["a comma after a blank line", "a = {\n  b = 1\n\n  ,c = 2\n}\n"],
    ["a comma after a comment", "a = {b = 1 # x\n, c = 2}\n"],
    [
      "a comma after a nested object",
      "a = {\n  b = {\n    c = 1\n  }\n  , d = 2\n}\n",
    ],
    ["an object in parentheses", "a = ({\n b = 1\n , c = 2\n})\n"],
    ["an object in a tuple", "a = [{\n b = 1\n , c = 2\n}]\n"],
    ["an object in an interpolation", 'a = "${ {b = 1,, c = 2} }"\n'],
  ])("rejects %s", (_ctx, input) => {
    expectRejected(input, /expected expression, got COMMA/);
  });

  it.each([
    ["a trailing comma", "a = { b = 1, }\n"],
    ["commas at line ends", "a = {\n  b = 1,\n  c = 2,\n}\n"],
    ["a comma then a blank line", "a = {\n  b = 1,\n\n  c = 2\n}\n"],
    ["a comma with a space before it", "a = {b = 1 , c = 2}\n"],
    ["a comma, then a line break", "a = {b = 1 ,\nc = 2}\n"],
    ["a comment after a comma", "a = {b = 1, # x\n c = 2}\n"],
    ["a block comment before a comma", "a = {b = 1 /* x */ , c = 2}\n"],
    ["a comma, then a comment line", "a = {b = 1,\n# x\n c = 2}\n"],
  ])("accepts %s", (_ctx, input) => {
    expectAccepted(input);
  });

  it("leaves tuples as they were: a comma may start a line there", () => {
    expectAccepted("a = [\n  1\n  , 2\n]\n");
    expectRejected("a = [1,, 2]\n");
  });
});

describe("one error for a broken object item, as in Terraform (item 4)", () => {
  it.each([
    [
      "a comma at the start of the next line",
      "a = {\n  b = 1\n  , c = 2\n}\nd = 3\n",
      [3, 3],
    ],
    ["two commas", "a = { b = 1,, c = 2 }\nd = 3\n", [1, 13]],
    ["two trailing commas", "a = { b = 1,, }\nd = 3\n", [1, 13]],
    [
      "a comma on its own line",
      "a = {\n  b = 1\n  ,\n  c = 2\n}\nd = 3\n",
      [3, 3],
    ],
    ["a comma first", "a = {, b = 1 }\nd = 3\n", [1, 6]],
    ["only a comma", "a = {,}\nd = 3\n", [1, 6]],
    ["only two commas", "a = {,,}\nd = 3\n", [1, 6]],
    ["a comma alone on a line", "a = {\n  ,\n}\nd = 3\n", [2, 3]],
    ["more commas on later lines", "a = {,, b = 1\n,c = 2\n}\nd = 3\n", [1, 6]],
    [
      "a nested object after it",
      "a = { b = 1,, c = { d = 1 } e = 2 }\nd = 3\n",
      [1, 13],
    ],
    ["brackets after it", "a = {, b = [1, {c = 2}] }\nd = 3\n", [1, 6]],
    [
      "a heredoc holding a brace after it",
      "a = {, k = <<EOT\n}\nEOT\n}\nd = 3\n",
      [1, 6],
    ],
    ["an object in a tuple", "a = [{, ]\nd = 3\n", [1, 7]],
    ["an object in a call", "a = f({, 1})\nd = 3\n", [1, 8]],
    [
      "an object in an interpolation",
      'a = "${ {b = 1,, c = 2} }"\nd = 3\n',
      [1, 16],
    ],
    ["an object in a block", "x {\n  a = {,\n  }\n}\nd = 3\n", [2, 8]],
  ])("reports %s once", (_ctx, input, at) => {
    expect(errorsOf(input).map((e) => [e.line, e.column, e.message])).toEqual([
      [...at, "expected expression, got COMMA"],
    ]);
  });

  it("reads the arguments after the object", () => {
    const input = "a = {\n  b = 1\n  , c = 2\n}\nd = 3\n";
    const result = parseCst(new SourceFile(input), { bail: false });
    expect(result.body.attributes.map((a) => a.name)).toEqual(["a", "d"]);
  });

  it("still reports a character Terraform cannot read in the skipped part", () => {
    const errors = errorsOf("a = { b = 1,, c = @ }\nd = 3\n");
    expect(errors.map((e) => [e.line, e.column])).toEqual([
      [1, 13],
      [1, 19],
    ]);
    expect(errors[1]!.message).toMatch(/unexpected character/);
  });

  it.each([
    ["on one line", "a = { b = 1 c = 2 }\nd = 3\n", [1, 13]],
    [
      "on a later line",
      "a = {\n  b = 1\n  c = 2 d = 3\n  e = 4\n}\nf = 5\n",
      [3, 9],
    ],
  ])("reports a missing separator %s once", (_ctx, input, at) => {
    const errors = errorsOf(input);
    expect(errors.map((e) => [e.line, e.column])).toEqual([at]);
    expect(errors[0]!.message).toMatch(
      /^expected ',' or newline between object items/,
    );
  });
});

describe("a block header with '=' after its labels (item 5)", () => {
  it("reports Terraform's error and keeps the next line out of the block", () => {
    const input = 'b "x" = 1\nc = 2\n';
    const result = parseCst(new SourceFile(input), { bail: false });
    expect(print(result.body)).toBe(input);
    expect(result.errors.map((e) => [e.line, e.column, e.message])).toEqual([
      [
        1,
        7,
        'invalid block definition: the equals sign "=" indicates an argument ' +
          "definition, and must not be used when defining a block",
      ],
    ]);
    expect(result.body.attributes.map((a) => a.name)).toEqual(["c"]);
    expect(result.body.blocks).toEqual([]);
  });

  it.each([
    ["an unquoted label then '='", "b x = 1\n", [1, 5], /equals sign/],
    [
      "a line break before '{'",
      'b "x"\n{\n}\nc = 2\n',
      [1, 6],
      /starting on the same line/,
    ],
    [
      "a number after the label",
      'b "x" 1 {\n  a = 1\n}\nc = 2\n',
      [1, 7],
      /quoted string block label/,
    ],
    [
      "a blank line before '{'",
      'b "x"\n\n{\n}\nc = 2\n',
      [1, 6],
      /starting on the same line/,
    ],
    [
      "two labels, then '{' on the next line",
      'b "x" y\n{\n  a = 1\n}\nc = 2\n',
      [1, 8],
      /starting on the same line/,
    ],
    [
      "a one-line body on the next line",
      'b "x"\n{ a = 1 }\nc = 2\n',
      [1, 6],
      /starting on the same line/,
    ],
    [
      "a line break before '{' inside a block",
      'x {\n  b "x"\n  {\n  }\n  c = 2\n}\nd = 3\n',
      [2, 8],
      /starting on the same line/,
    ],
  ])("reports %s once, where Terraform does", (_ctx, input, at, message) => {
    const errors = errorsOf(input);
    expect(errors).toHaveLength(1);
    expect(errors[0]!.message).toMatch(message);
    expect([errors[0]!.line, errors[0]!.column]).toEqual(at);
    expect(errors[0]!.message).toMatch(/^invalid block definition/);
  });

  it.each([
    'b "x" 1 {\n  a = 1\n}\nc = 2\n',
    'b "x"\n{\n  a = 1\n}\nc = 2\n',
    'b "x"\n\n{\n}\nc = 2\n',
  ])("parses the arguments after a broken block header: %j", (input) => {
    const result = parseCst(new SourceFile(input), { bail: false });
    expect(result.body.attributes.map((a) => a.name)).toEqual(["c"]);
    expect(result.body.blocks).toEqual([]);
  });
});

describe("a byte order mark at the start of the file (item 6)", () => {
  it.each([
    ["a block", "\ufeffb {}\n"],
    ["an argument", "\ufeffa = 1\n"],
    ["nothing else", "\ufeff"],
    ["a line break", "\ufeff\n"],
    ["a comment", "\ufeff# c\na = 1\n"],
    ["a space", "\ufeff a = 1\n"],
    ["a heredoc", "\ufeffa = <<EOT\nx\nEOT\n"],
    ["CRLF line breaks", "\ufeffa = 1\r\nb = 2\r\n"],
  ])("accepts one before %s and round-trips it", (_ctx, input) => {
    expectAccepted(input);
  });

  it("reads the values as if it were not there", () => {
    const text = "a = 1\nb {\n  c = 2\n}\n";
    expect(parse(`\ufeff${text}`)).toEqual(parse(text));
    expect(parse("\ufeffa = 1\n")).toEqual({ a: 1 });
  });

  it("keeps it as leading trivia of the first token", () => {
    const [first] = lex(new SourceFile("\ufeffa = 1\n"));
    expect(first?.leadingTrivia).toBe("\ufeff");
    expect(first?.lexeme).toBe("a");
  });

  it("does not count it in columns, like Terraform", () => {
    const source = new SourceFile("\ufeffa = 1\n");
    expect(source.positionOf(1)).toEqual({ line: 1, column: 1, offset: 1 });
    expect(source.positionOf(3)).toEqual({ line: 1, column: 3, offset: 3 });
    expect(source.positionOf(7)).toEqual({ line: 2, column: 1, offset: 7 });
    const err = expectRejected("\ufeff = 1\n");
    expect([err.line, err.column, err.offset]).toEqual([1, 2, 2]);
    expect(err.snippet).toBe("  1 |  = 1\n    |  ^");
  });

  it("leaves it out of the error snippet", () => {
    const source = new SourceFile("\ufeffa = @\n");
    const at = source.positionOf(5);
    expect(
      formatSnippet(source, { start: at, end: source.positionOf(6) }),
    ).toBe("  1 | a = @\n    |     ^");
  });

  it.each([
    ["a second one", "\ufeff\ufeffa = 1\n", [1, 1]],
    ["one on a later line", "a = 1\n\ufeffb = 2\n", [2, 1]],
    ["one after the first token", "a\ufeff = 1\n", [1, 2]],
  ])("still rejects %s", (_ctx, input, at) => {
    const err = expectRejected(input);
    expect([err.line, err.column]).toEqual(at);
  });
});

describe("Document edits keep a byte order mark at the start (item 6)", () => {
  type Doc = ReturnType<typeof parseDocument>;
  const HEREDOC = "x\ny\nz\nw\n";
  const edits: Array<[string, string, (d: Doc) => void]> = [
    ["delete the first argument", "a = 1\nb = 2\n", (d) => d.delete("a")],
    ["delete the only argument", "a = 1\n", (d) => d.delete("a")],
    [
      "delete the first block",
      "x {\n  y = 1\n}\nb = 2\n",
      (d) => d.delete("x"),
    ],
    ["delete after a comment", "# c\na = 1\nb = 2\n", (d) => d.delete("a")],
    ["delete the second argument", "a = 1\nb = 2\n", (d) => d.delete("b")],
    [
      "delete from a one-line block",
      "x { y = 1 }\n",
      (d) => d.delete(["x", "y"]),
    ],
    ["set the first argument", "a = 1\nb = 2\n", (d) => d.set("a", 5)],
    ["add an argument", "a = 1\n", (d) => d.set("c", 5)],
    ["add one to a block", "x {\n  y = 1\n}\n", (d) => d.set(["x", "z"], 5)],
    ["add one to an empty file", "", (d) => d.set("c", 5)],
    ["add one after a line break", "\n", (d) => d.set("c", 5)],
    ["add one after a space", " ", (d) => d.set("c", 5)],
    ["add one after a comment", "# c", (d) => d.set("c", 5)],
    ["add one after a comment line", "# c\n", (d) => d.set("c", 5)],
    ["add one after a block comment", "/* c */", (d) => d.set("c", 5)],
    ["add one with no final line break", "a = 1", (d) => d.set("c", 5)],
    ["add one with CRLF", "a = 1\r\n", (d) => d.set("c", 5)],
    [
      "delete, then add",
      "a = 1\n",
      (d) => {
        d.delete("a");
        d.set("c", 5);
      },
    ],
    ["set an object", "a = 1\n", (d) => d.set("a", { b: 1 })],
    ["set a heredoc", "a = 1\n", (d) => d.set("a", HEREDOC)],
    [
      "set a heredoc before a comment",
      "a = 1 # c\n",
      (d) => d.set("a", HEREDOC),
    ],
  ];

  it.each(edits)(
    "%s: same as without it, with it in front",
    (_ctx, text, edit) => {
      const withBom = parseDocument(`\ufeff${text}`);
      expect(withBom.toString()).toBe(`\ufeff${text}`);
      expect(withBom.toValue()).toEqual(parse(`\ufeff${text}`));
      const plain = parseDocument(text);
      edit(withBom);
      edit(plain);
      expect(withBom.toString()).toBe(`\ufeff${plain.toString()}`);
    },
  );

  it("keeps the BOM when the first argument is deleted", () => {
    const doc = parseDocument("\ufeffa = 1\nb = 2\n");
    doc.delete("a");
    expect(doc.toString()).toBe("\ufeffb = 2\n");
    expect(parse(doc.toString())).toEqual({ b: 2 });
  });

  it.each(["\ufeff", "\ufeff ", "\ufeff# c", "\ufeff/* c */"])(
    "writes an argument added to %j after the BOM, where it still parses",
    (text) => {
      const doc = parseDocument(text);
      doc.set("c", 5);
      const out = doc.toString();
      expect(out.startsWith("\ufeff")).toBe(true);
      expect(out.indexOf("\ufeff", 1)).toBe(-1);
      expect(parse(out)).toEqual({ c: 5 });
    },
  );
});

describe("a CR right after one $ or % in a heredoc, as Terraform reads it", () => {
  // hashicorp/hcl's scanner reads a `$` or `%` that does not open `${` or
  // `%{` together with the character after it. When that character is a
  // CR followed by a line break, the CR is body text, not a lone CR.
  it.each([
    ["$", "a = <<EOT\n$\r\r\nEOT\n", "$\r\r\n"],
    ["%", "a = <<EOT\n%\r\r\nEOT\n", "%\r\r\n"],
    ["text, then $", "a = <<EOT\nx$\r\r\nEOT\n", "x$\r\r\n"],
    ["a later line", "a = <<EOT\nx\n%\r\r\nEOT\n", "x\n%\r\r\n"],
    ["$ after an escaped ${", "a = <<EOT\n$${$\r\r\nEOT\n", "${$\r\r\n"],
    ["% after an escaped %{", "a = <<EOT\n%%{%\r\r\nEOT\n", "%{%\r\r\n"],
    ["$ after a space after $", "a = <<EOT\n$ $\r\r\nEOT\n", "$ $\r\r\n"],
    ["$ after a backslash", "a = <<EOT\n\\$\r\r\nEOT\n", "\\$\r\r\n"],
    ["two lines of it", "a = <<EOT\n$\r\r\n$\r\r\nEOT\n", "$\r\r\n$\r\r\n"],
    // js-hcl2 keeps a <<- body as written (design.md, "Heredoc strip form").
    ["the <<- form", "a = <<-EOT\n  $\r\r\n  EOT\n", "  $\r\r\n"],
    [
      "the <<- form, with a deeper line",
      "a = <<-EOT\n    x\n  $\r\r\n  EOT\n",
      "    x\n  $\r\r\n",
    ],
    ["CRLF line breaks", "a = <<EOT\r\n$\r\r\nEOT\r\n", "$\r\r\n"],
    [
      "a marker with blanks around it",
      "a = <<EOT\n$\r\r\n  EOT  \n",
      "$\r\r\n",
    ],
  ])("accepts %s and keeps the CR in the value", (_ctx, input, value) => {
    expectAccepted(input);
    expect(parse(input)).toEqual({ a: value });
  });

  it.each([
    ["after an interpolation", "a = <<EOT\n${x}$\r\r\nEOT\n"],
    ["in a heredoc in an interpolation", 'a = "${<<EOT\n$\r\r\nEOT\n}"\n'],
  ])("accepts one %s", (_ctx, input) => {
    expectAccepted(input);
  });

  it.each([
    ["$$", "a = <<EOT\n$$\r\r\nEOT\n", [2, 3]],
    ["%%", "a = <<EOT\n%%\r\r\nEOT\n", [2, 3]],
    ["$%", "a = <<EOT\n$%\r\r\nEOT\n", [2, 3]],
    ["$$$", "a = <<EOT\n$$$\r\r\nEOT\n", [2, 4]],
    ["an escaped ${", "a = <<EOT\n$${\r\r\nEOT\n", [2, 4]],
    ["text", "a = <<EOT\nx\r\r\nEOT\n", [2, 2]],
    ["an interpolation", "a = <<EOT\n${x}\r\r\nEOT\n", [2, 5]],
    ["$ and a space", "a = <<EOT\n$ \r\r\nEOT\n", [2, 3]],
    ["$, then a CR before text", "a = <<EOT\n$\rx\nEOT\n", [2, 2]],
    ["$, then a CR before the marker", "a = <<EOT\n$\rEOT\n", [2, 2]],
    ["$, then a CR at the end of the file", "a = <<EOT\n$\r", [2, 2]],
    ["$, then a CR before another $", "a = <<EOT\n$\r$\r\r\nEOT\n", [2, 2]],
    ["$, then two CRs before text", "a = <<EOT\n$\r\rx\nEOT\n", [2, 3]],
    [
      "$, then two CRs before a line break",
      "a = <<EOT\n$\r\r\r\nEOT\n",
      [2, 3],
    ],
  ])("still rejects a lone CR after %s", (_ctx, input, at) => {
    const err = expectRejected(input, /carriage return/);
    expect([err.line, err.column]).toEqual(at);
  });

  it.each([
    ['a = "$\r"\n', [1, 7]],
    ['a = "%\r"\n', [1, 7]],
    ['a = "x$\r"\n', [1, 8]],
    ['a = "$\r\r\n"\n', [1, 7]],
  ])("still rejects one in a quoted string: %j", (input, at) => {
    const err = expectRejected(input, /invalid multi-line string/);
    expect([err.line, err.column]).toEqual(at);
  });
});

describe("identifier characters match hcl's Unicode 9.0 tables (item 7)", () => {
  it.each([
    ["ZWJ", "a\u200db = 1\n"],
    ["ZWNJ", "a\u200cb = 1\n"],
    ["a letter added in Unicode 11 (U+0560)", "a\u0560 = 1\n"],
    ["a letter added in Unicode 10 (U+0860), at the start", "\u0860 = 1\n"],
    ["a CJK ideograph added in Unicode 13 (U+30000)", "\u{30000} = 1\n"],
  ])("rejects %s in an identifier", (_ctx, input) => {
    expectRejected(input);
  });

  it("still accepts letters that Unicode 9.0 has", () => {
    expect(parse("caf\u00e9 = 1\n\u4e2d\u6587 = 2\n_x-y\u0301 = 3\n")).toEqual({
      "caf\u00e9": 1,
      "\u4e2d\u6587": 2,
      "_x-y\u0301": 3,
    });
  });

  it("classifies ZWJ and ZWNJ as not identifier characters", () => {
    for (const cp of [0x200c, 0x200d]) {
      expect(isIdStart(cp)).toBe(false);
      expect(isIdContinue(cp)).toBe(false);
    }
  });
});

describe("long lines lex in linear time", () => {
  it.each([
    ["a run of dots", "a = x" + ".".repeat(100_000) + "\n"],
    ["a long tuple", "a = [" + "1,".repeat(50_000) + "]\n"],
  ])("lexes %s on one line quickly", (_ctx, input) => {
    const t0 = performance.now();
    lex(new SourceFile(input));
    expect(performance.now() - t0).toBeLessThan(2000);
  });

  it("gives the same positions in any order of calls", () => {
    const text = '\ufeffa = "😀x"\r\nb = [1,\u{1F600}, 2]\rc\n😀😀 = 3\n';
    const offsets = Array.from({ length: text.length + 1 }, (_, i) => i);
    const fresh = offsets.map((o) => new SourceFile(text).positionOf(o));
    const shared = new SourceFile(text);
    expect(offsets.map((o) => shared.positionOf(o))).toEqual(fresh);
    const order = [...offsets]
      .reverse()
      .concat(offsets.filter((o) => o % 3 === 0));
    for (const o of order) expect(shared.positionOf(o)).toEqual(fresh[o]);
  });
});
