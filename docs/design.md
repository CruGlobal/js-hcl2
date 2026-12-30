# js-hcl2 — Design Document

## 1. Purpose & Scope

`@cruglobal/js-hcl2` is a TypeScript library that **parses and encodes** HashiCorp
Configuration Language v2 (HCL2). Unlike every existing npm package in this
space, it supports **both directions**: reading HCL into JS values *and*
emitting HCL from JS values, with an optional lossless round-trip mode that
preserves comments and formatting.

The public shape mirrors the built-in `JSON` and community `YAML` modules:

```ts
import * as HCL from "@cruglobal/js-hcl2";

const value = HCL.parse(source);           // HCL text -> JS value
const text  = HCL.stringify(value);        // JS value -> HCL text
```

A second, higher-fidelity API operates on a concrete syntax tree (the
**Document**):

```ts
const doc  = HCL.parseDocument(source);    // HCL text -> Document (CST)
const text = doc.toString();               // Document -> HCL text (lossless)
```

### In scope for v1.0

- HCL2 **native syntax** lexing and parsing (the `hclsyntax` subset of the
  official spec). JSON-syntax HCL is out of scope until v1.1.
- **Structural** parsing: config files, bodies, blocks, attributes, literal
  values, collections, templates, heredocs.
- **Expressions parsed-but-not-evaluated.** Every expression becomes an
  `Expression` AST node that preserves the original source text and a
  structural tree; callers that only need to read/write configuration do not
  need an evaluator. See §6.
- **Canonical stringify** from plain JS values (JSON-style).
- **Lossless round-trip** via `parseDocument` / `Document.toString` that
  preserves comments, trailing whitespace, attribute ordering, and block
  ordering. Edits made through the Document API preserve surrounding trivia.
- Pure TypeScript, zero runtime dependencies, ships ESM + CJS + `.d.ts`.
  Runs in Node.js, Bun, Deno, and modern browsers.

### Out of scope for v1.0 (planned follow-ups)

- **Expression evaluation** (arithmetic, conditionals, `for`, splat, function
  calls). Tracked as a future milestone; AST nodes are designed so the
  evaluator can be layered on without a breaking API change.
- **Built-in function library** (`file()`, `jsonencode()`, etc.).
- **JSON-syntax HCL** (the `.tf.json` dialect).
- **Type inference / schema decoding** (the Go `gohcl`/`hcldec` equivalents).
- **Source maps** for emitted HCL.

### Non-goals

- We do **not** try to be a drop-in replacement for the Go parser's internal
  APIs. We target idiomatic TS ergonomics.
- We do **not** provide Terraform-specific semantics (provider resolution,
  state, etc.). This is a *syntax* library.

---

## 2. Why pure TypeScript (vs WASM / native)

Considered alternatives:

| Approach                               | Pros                                         | Cons                                                        |
| -------------------------------------- | -------------------------------------------- | ----------------------------------------------------------- |
| WASM port of `hashicorp/hcl` (Go)      | Spec-accurate by construction                | Large `.wasm` blob, Go toolchain dep, JS↔WASM marshalling, still need a custom emitter, awkward in browsers |
| Native N-API binding                   | Fastest                                      | Node-only, per-platform prebuilds, blocks browser/Deno use  |
| Fork existing JS parser                | Fast start                                   | Inherits incomplete AST; existing ASTs lack trivia, blocking round-trip goals |
| **Pure TS, hand-written** *(chosen)*   | Works everywhere; zero deps; full control over CST/trivia; clean TS types | Must implement the spec ourselves; must keep up with upstream spec changes |

The decisive factor is the **lossless round-trip requirement**. No existing
JS parser retains trivia (comments, blank lines, whitespace between tokens),
and neither does the Go `hclsyntax` AST by default — it exposes `Range`s but
discards inter-token trivia. We need a concrete syntax tree designed
specifically for faithful re-printing, so we build it ourselves.

---

## 3. Public API

All names live under the default export and are also available as named
exports.

### 3.1 `HCL.parse(source, options?) => Value`

```ts
function parse(source: string, options?: ParseOptions): Value;

interface ParseOptions {
  /** File name used in error messages. Default: "<input>". */
  filename?: string;
  /** Throw on the first error (true) or collect all errors (false). Default: true. */
  bail?: boolean;
}
```

`Value` is a recursive union representing the parsed configuration in a
shape that is convenient for JS consumers:

```ts
type Value =
  | null | boolean | number | string
  | Value[]
  | { [key: string]: Value }
  | Expression;             // opaque, preserves source for any non-literal expression

interface Expression {
  readonly __hcl: "expression";
  readonly source: string;  // verbatim original text
  readonly kind:
    | "literal" | "template" | "tuple" | "object"
    | "variable" | "traversal" | "function-call"
    | "for" | "conditional" | "binary" | "unary"
    | "splat" | "parens";
  readonly ast: ExprNode;   // full structural AST (see §6)
}
```

Design notes:

- **Literal** values (strings, numbers, booleans, null, and collections
  containing only literal children) are returned as plain JS primitives, so
  `HCL.parse('name = "foo"')` yields `{ name: "foo" }` — matching user
  intuition from JSON.
- **Any expression that references variables, calls functions, or uses
  operators** is returned as an `Expression` object. Callers can inspect
  `.source` for display, or `.ast` for structural manipulation.
  For a value from `parse`, `.source` runs from the expression's first
  token to the end of its last token's trailing trivia, so it keeps a
  same-line comment: `parse("a = [x] # note\n").a.source` is
  `"[x] # note"`. `exprToValue` on a node inside another expression
  can also start with the trivia before that node, such as the line
  break and comment before a tuple item on its own line
  (`"\n  # lead\n  var.a"`). The printer drops that leading trivia,
  and trims the comment where more text follows on the line (§8.1).
- **Block grouping.** HCL allows repeated blocks with the same labels
  (`resource "aws_s3_bucket" "a" {...}` and `resource "aws_s3_bucket" "b"
  {...}`). `parse` returns repeated blocks as an array:
  `{ resource: { aws_s3_bucket: { a: {...}, b: {...} } } }`. When a block
  appears only once, it is still nested by label. This matches the
  convention used by `hcl2-json-parser` and Terraform's JSON output.
- **Labels are decoded.** A quoted label is read the way Terraform reads
  it, with its escapes applied: `b "\u00e9" {}` nests under `é`, and
  `b "$${x}" {}` under `${x}`. `parse`, `Document.toValue()` and
  `Document.get` all use the decoded text; the CST keeps the source.
- **Every key is an own key.** Objects in a `Value` are ordinary objects
  (their prototype is `Object.prototype`), and every attribute name,
  object key, block type and label in them is a plain own property,
  even a name that objects inherit. So `__proto__ = 1` gives an own
  `"__proto__"` key holding `1`, the same as `JSON.parse` makes for
  `{"__proto__":1}`, and a `constructor` or `toString` block nests like
  any other block. A parse never changes a result's prototype, and it
  works when `Object.prototype` is frozen. Dot access on a key that is
  absent still finds the inherited member (`v.constructor` is `Object`
  when there is no `constructor` key), so test for a key with
  `Object.hasOwn(v, key)`, not `key in v`. Copy a result with spread
  (`{ ...v }`) or `structuredClone`, not `Object.assign` or a loop that
  assigns key by key: assigning `"__proto__"` sets the copy's prototype
  instead of adding the key. `isExpression` likewise needs `__hcl` as
  an own key.

### 3.2 `HCL.stringify(value, options?) => string`

```ts
function stringify(value: Value, options?: StringifyOptions): string;

interface StringifyOptions {
  /** Spaces per indent. Default: 2. */
  indent?: number;
  /** Preferred quote style for strings. Default: "double". */
  quotes?: "double";
  /**
   * If true, emit a trailing newline. Default: true. If false, the
   * final line break is dropped, except after a heredoc's closing
   * marker, which must end its line.
   */
  trailingNewline?: boolean;
  /** Sort object keys alphabetically. Default: false (preserves insertion order). */
  sortKeys?: boolean;
  /**
   * Override how a specific JS value is encoded (like JSON.stringify's
   * replacer). Called once with key "" for the root, then once for every
   * key of every object, block labels included, before anything is
   * printed. Tuple items are not passed to it.
   */
  replacer?: (key: string, value: unknown) => unknown;
}
```

The root must be a plain object, or `stringify` throws a `TypeError`.
Every root key that gets written must be a valid identifier, since a
body can only hold bare attribute and block names. So
`stringify({ "has space": 1 })` throws a `TypeError` rather than print
`"has space" = 1`, which no parser accepts. A root key whose value is
`undefined`, or that the replacer drops, is not written, so it is not
checked.

Canonical, opinionated output. Round-trips are *not* guaranteed to be
byte-identical, but `parse(stringify(parse(x))) === parse(x)` (structural
equality) *is* guaranteed for any well-formed input.

### 3.3 `HCL.parseDocument(source, options?) => Document`

```ts
function parseDocument(source: string, options?: ParseOptions): Document;

class Document {
  toString(): string;                 // re-emit; byte-identical when unmodified
  toValue(): Value;                   // same shape as HCL.parse
  get(path: string | string[]): Node | undefined;
  set(path: string | string[], value: Value | Node): void;
  delete(path: string | string[]): boolean;
  readonly body: BodyNode;            // mutable CST root
}
```

Guarantees:

- `parseDocument(s).toString() === s` for any valid input (exact byte
  preservation — including comments, blank lines, tab/space mixes, CRLF line
  endings, and attribute/block ordering).
- Edits through `set`/`delete` preserve surrounding trivia: deleting one
  attribute in a block leaves comments on adjacent attributes intact.
- New nodes inserted via `set` are pretty-printed using `stringify`-style
  rules and placed with sensible default trivia (a single newline before,
  indentation matching the surrounding block).

### 3.4 Errors

All parse failures throw (or collect) `HCLParseError`:

```ts
class HCLParseError extends Error {
  filename: string;
  line: number;      // 1-based
  column: number;    // 1-based, in characters (not bytes)
  offset: number;    // 0-based byte offset
  snippet: string;   // one line of source with a caret marker
  errors: HCLParseError[]; // only populated when options.bail = false
}
```

---

## 4. Architecture

The pipeline is a straight-through chain, with the CST as the single source
of truth:

```
source text
   │
   ▼
┌─────────┐   tokens (with leading trivia attached)
│  Lexer  │──────────────────────────────┐
└─────────┘                              │
                                         ▼
                                  ┌────────────┐
                                  │   Parser   │
                                  └────────────┘
                                         │
                       ┌─────────────────┴─────────────────┐
                       ▼                                   ▼
               ┌──────────────┐                    ┌──────────────┐
               │ Document/CST │──── toValue() ────▶│  Value (JS)  │
               │ (trivia-aware)│                   │  (no trivia) │
               └──────────────┘                    └──────────────┘
                       │                                   │
                       │ toString()                        │ stringify()
                       ▼                                   ▼
                  HCL text (lossless)             HCL text (canonical)
```

Key architectural decisions:

1. **One parser, two views.** The parser always builds a CST. The plain-JS
   `Value` view is a lightweight projection over the CST. This avoids having
   to maintain two separate parse paths and guarantees `HCL.parse` and
   `HCL.parseDocument().toValue()` agree by construction.
2. **Trivia is attached to tokens, not nodes.** Each `Token` carries its
   `leadingTrivia` (whitespace + comments that precede it). This is the same
   model used by `roslyn`, `libsyntax` (Rust), and `tree-sitter`, and it is
   what makes lossless re-printing tractable.
3. **No external runtime deps.** Lexer and parser are hand-written. The only
   dev-time deps are TypeScript, a test runner (`vitest`), and a bundler
   (`tsup`).

---

## 5. Lexer

The lexer is a mode-tracking state machine over a Unicode code-point stream.
It emits a flat array of `Token`s; each token carries its kind, lexeme
(verbatim source slice), trivia, and `Range` (start/end offset, line,
column).

### 5.1 Token kinds

Grouped to match the HCL2 spec:

- **Literals**: `NUMBER`, `IDENT`. A `NUMBER` is read as hashicorp/hcl's
  scanner reads it: a digit, then any run of digits, dots and exponents
  (`e` or `E`, an optional sign, a digit) that does not end in a dot. So
  `1.2.3` and `1e2.0` are each one token, which the parser rejects as
  "invalid number literal" (Terraform's error), and `1.e2` is the number
  100. An `IDENT` matches hashicorp/hcl's
  scanner rule `(ID_Start | '_') (ID_Continue | '-')*`: UAX #31 plus a
  leading `_` and a continuing `-`. The prose spec leaves out the `_`, but
  the reference scanner (and so Terraform) accepts it, for example
  `aws_route53_record._46fe` or `for _, v in xs`. `ID_Start` and
  `ID_Continue` come from Unicode 9.0.0, the version hashicorp/hcl builds
  its scanner tables from, not the latest Unicode: a newer version would
  accept characters Terraform rejects, such as ZWJ and ZWNJ (U+200D,
  U+200C, `ID_Continue` since Unicode 15.1) and letters added after 9.0.
- **Punctuation**: `LBRACE`, `RBRACE`, `LBRACK`, `RBRACK`, `LPAREN`,
  `RPAREN`, `COMMA`, `DOT`, `ELLIPSIS`, `COLON`, `DOUBLE_COLON` (`::`,
  always one token, as in HCL's scanner; `:::` is `::` then `:`),
  `QUESTION`, `FATARROW`.
- **Operators**: `PLUS`, `MINUS`, `STAR`, `SLASH`, `PERCENT`, `EQ`, `NEQ`,
  `LT`, `LE`, `GT`, `GE`, `AND`, `OR`, `BANG`, `ASSIGN` (`=`).
- **Template structure**: `OQUOTE`, `CQUOTE`, `QUOTED_LIT`, `TEMPLATE_INTERP`
  (`${`), `TEMPLATE_CONTROL` (`%{`), `TEMPLATE_SEQ_END` (`}` closing
  interpolation/control), `TEMPLATE_STRIP` (`~`), `HEREDOC_BEGIN`,
  `HEREDOC_END`. Heredoc body content uses the same `QUOTED_LIT` /
  `TEMPLATE_INTERP` / `TEMPLATE_CONTROL` vocabulary as quoted strings —
  there is no separate per-line heredoc token, because interpolations can
  appear mid-line.
- **Structural**: `NEWLINE`, `EOF`.
- **Synthetic**: `INVALID` (carries an error message for recovery).

### 5.2 Modes

The lexer tracks a stack of modes to handle context-sensitive tokens:

1. `NORMAL` — default. Parses identifiers, numbers, operators, etc.
2. `TEMPLATE` — inside a `"..."` quoted string or heredoc body. Most
   characters become template-literal text; `${`, `%{`, `\"`, `\n`,
   `\uNNNN`, `\\` are special. In a quoted string a backslash must start
   one of the escapes HCL defines: `\n \r \t \" \\`, `\u` + 4 hex digits,
   or `\U` + 8 hex digits naming a Unicode character. Any other backslash
   sequence becomes an `INVALID` token, and the parser reports its error,
   matching Terraform's "Invalid escape sequence". Heredoc bodies treat `\`
   as plain text. A raw line break (LF, CRLF or a lone CR) in quoted-string
   text is an error too, as in Terraform ("Invalid multi-line string"):
   each run of line breaks becomes one `INVALID` token and the string
   continues after it. Heredoc bodies, and the insides of `${ }` and
   `%{ }`, may span lines; in a heredoc body a lone CR is an `INVALID`
   token ("invalid character", see §5.3).
3. `TEMPLATE_INTERP` — inside a `${ ... }`. Same as `NORMAL` but `}` pops
   back to `TEMPLATE`. As in HCL, `~` is a `TEMPLATE_STRIP` only right
   after the `${` or right before a `}`; anywhere else it is an `INVALID`
   token ("unsupported operator", HCL's bitwise NOT).
4. `TEMPLATE_CONTROL` — inside a `%{ ... }`. Same as `NORMAL` plus the
   keywords `if`/`else`/`endif`/`for`/`endfor`, and the same `~` rule.

Heredocs are handled by detecting `<<IDENT` / `<<-IDENT` in `NORMAL` mode;
the body is scanned line-by-line in `TEMPLATE` mode until a line that
holds the delimiter and nothing else but white space is found, for `<<`
and `<<-` alike. As in hashicorp/hcl, that white space may come before or
after the delimiter, and is what Go's `unicode.IsSpace` matches (spaces,
tabs, vertical tabs, form feeds, no-break spaces and the other Unicode
space characters), less a lone CR, which is an invalid character there.
The opener must be followed by LF or CRLF, and so must the closing line:
a closing delimiter at the very end of the file, with no line break after
it, does not close the heredoc, and the parser reports it as Terraform
does ("unterminated template string"). The `HEREDOC_END` token's lexeme
is the whole closing line up to its line break, white space included. The
lexer preserves the exact indentation so the parser can later compute the
strip amount required by `<<-`.

### 5.3 Newlines and statement termination

HCL is newline-sensitive at the top level of a body: `foo = 1 bar = 2` is
illegal, but `foo = 1\nbar = 2` is fine. The lexer emits explicit `NEWLINE`
tokens, and the parser requires one after every statement (§6.1).

A byte order mark (U+FEFF) at the very start of the file is trivia: it
goes in the first token's leading trivia, so it round-trips, and columns
on the first line do not count it, as in Terraform, which drops it before
scanning. Anywhere else it is an invalid character. `Document` takes it
out of the first token's trivia when it is built and puts it back in
front in `toString`, so edits that move that trivia (deleting the first
argument, adding one to an empty file) keep it first.

Only LF and CRLF are line breaks, as in HCL's scanner. A CR on its own is
an `INVALID` token ("invalid character") outside strings and comments;
inside a quoted string it is "invalid multi-line string" (§5.2), and it
does not end a `#` or `//` comment, which runs on to the next LF.
In a heredoc body it is "invalid character" too, with one exception
that copies a quirk of HCL's scanner: that scanner reads a `$` or `%`
that does not open `${` or `%{` together with the character after it,
so a CR right after a single `$` or `%` (one with no `$` or `%` just
before it) and right before a CR or LF is body text. `$` then a CR then
a line break parses, and the value keeps the CR; `$$` then the same, or
`$` then a CR then other text, does not.
`SourceFile` counts lines the same way, so positions after a lone CR
match Terraform's; an error snippet shows a lone CR as a space. A `/*`
with no `*/` after it is not trivia: it and the rest of the file become
one `INVALID` token ("unterminated comment").

The lexer **suppresses** `NEWLINE`s inside `()` and `[]`, inside a `{}`
that opens a for expression, and inside the `${ }` and `%{ }` of a
template, but not inside an object's `{}` opened within any of those,
where they separate object items again (`"${ {a = 1\nb = 2}.a }"` is
valid). As in hclsyntax, line breaks are whitespace anywhere in a for
expression: a `{` whose next tokens, past whitespace, line breaks and
comments, are `for <name> [, <name>] in` opens one, unless it comes right
after a block header (a name or a quoted label), which makes it a block
body. One exception keeps line breaks significant: a `[*]` splat marker
opened where they count, so `x[*\n]` is an error there, as in hclsyntax.
Matching is tracked with a bracket stack. Each `${ }` / `%{ }`
owns the brackets opened inside it: a stray `)` or `]` there cannot close
a bracket opened outside it, and brackets it leaves open are dropped when
it ends, so an error inside one does not change how later lines are read.
Block bodies (`{...}` directly after a block header) are distinguished
from object constructors by the parser, so the lexer conservatively emits
newlines and the parser ignores them where appropriate.

### 5.4 Trivia

Every `NEWLINE`, whitespace run, and comment attaches as `leadingTrivia` to
the next non-trivia token. Trailing trivia (same-line comments) attaches to
the *preceding* token. This asymmetric rule is what lets the printer keep
same-line comments with their attribute:

```hcl
foo = 1  # this stays on the foo line
```

---

## 6. Parser & AST

Hand-written recursive-descent parser. No generator.

### 6.1 Top-level grammar

Directly transcribes the HCL2 grammar:

```
ConfigFile := Body
Body       := (Attribute | Block)*
Attribute  := IDENT "=" Expression (NEWLINE | EOF)
Block      := IDENT (StringLit | IDENT)* "{" (NEWLINE Body)? "}" (NEWLINE | EOF)
           |  IDENT (StringLit | IDENT)* "{" IDENT "=" Expression "}" (NEWLINE | EOF)   -- one-liner
```

If a block's labels are not followed by `{`, the parser reports
Terraform's "invalid block definition" and, as hclsyntax does, skips the
rest of the line, so the lines after it are not read into the broken
block (`b "x" = 1` is an argument written as a block). If the `{` is on
a later line, the braces and what they hold are skipped too, so the `{`
is not reported a second time.

The parser enforces the line breaks, with Terraform's errors: "missing
newline after argument" (or "unexpected comma after argument") and
"missing newline after block definition". A block whose first argument is
on the same line as its `{` is a one-liner: like hclsyntax, it holds one
argument and no nested block ("argument definition required") and must
close on that line ("invalid single-argument block definition"). If the
line ends first, the error is reported and the rest of the block is read
as an ordinary body.

An argument may be set only once per body. Every repeat is reported at
its name ("attribute redefined: the argument "a" was already set at line
1, column 1; each argument may be set only once"); blocks may repeat.
This check lives in the parser, not a later validation pass, because
hclsyntax reports it while parsing a body, so `terraform fmt` rejects
the file, and because `parse()` would otherwise keep only the last value
without a word.

### 6.2 Expression parser

A standard Pratt parser over these productions:

```
Expression := Conditional
Conditional:= BinaryOr ("?" Expression ":" Expression)?
BinaryOr   := BinaryAnd ("||" BinaryAnd)*
BinaryAnd  := Equality  ("&&" Equality)*
Equality   := Comparison (("=="|"!=") Comparison)*
Comparison := Additive  (("<"|"<="|">"|">=") Additive)*
Additive   := Multiplicative (("+"|"-") Multiplicative)*
Multiplicative := Unary (("*"|"/"|"%") Unary)*
Unary      := ("-"|"!") Unary | Postfix
Postfix    := Primary (GetAttr | Index | Splat)*
GetAttr    := "." (IDENT | NUMBER)          -- NUMBER: legacy `a.0`; no dot in it
Splat      := "." "*" GetAttr*              -- attribute-only splat
           |  "[" "*" "]" (GetAttr | Index | Splat)*  -- full splat
Primary    := Literal | CollectionCtor | TemplateExpr | ForExpr
           |  FunctionCall | IDENT | "(" Expression ")"
FunctionCall := IDENT ("::" IDENT)* "(" Arguments? ")"
```

Splats nest the way hclsyntax builds them. After `.*` only attribute
names follow, so in `x.*.y[0]` the index applies to the splat's result
(a traversal over the splat), a `[*]` after it (`x.*[*]`) is a full
splat over it, and another `.*` inside it is an error ("nested splat
expression not allowed"). A full splat `[*]` runs every later step on
each element, later splats included: `x[*].y[*].z` is one splat over
`x` whose element chain is `.y[*].z` (for
`x = [{y = [{z = 1}, {z = 2}]}, {y = [{z = 3}]}]` that is
`[[1, 2], [3]]`). The node keeps the attribute and index steps right
after the `[*]` in `each`; when a later splat follows, `inner` holds the
rest of the chain, built on a zero-width `SplatItem` node that stands for
each element (hclsyntax's `AnonSymbolExpr`). A `.` followed by anything
but a name is "invalid attribute name", and the token after the dot is
left for the caller.

The legacy index form `a.0` takes one index per dot. Because a number
token can hold dots, `a.0.1` is `a`, `.`, `0.1`, and as in hclsyntax a
number with a dot in it after a `.` is "invalid legacy index syntax"
(write `a[0][1]`). This applies inside splats too (`a.*.0.1`,
`a[*].0.1`); `a.0.b`, `a.*.0` and `a[*].0[1]` are fine.

Object items are separated as in hclsyntax: after an item comes one comma
or line break, then any number of blank lines. So a trailing comma is
fine, but a second comma (`{ a = 1,, b = 2 }`) or a comma that starts a
line is not; the parser reads it as the start of the next item and
reports "expected expression". Tuples and call arguments take line
breaks as white space, so a comma may start a line there. After an item
that cannot start, or a missing separator, the parser skips to the
object's `}`, as hclsyntax does, so the rest of the object is not read
as more broken items: one error, as in Terraform. The skipped tokens stay
in the CST.

An identifier followed by `(` or `::` always starts a call, even a
keyword (`true(1)` is a call named `true`, as in HCL). The `::` form is a
Terraform provider-defined function (`provider::aws::arn_parse(x)`); any
number of segments is allowed, with spaces around `::`. Like Terraform,
the parser reports "missing function name" when `::` is not followed by
an identifier and "missing open parenthesis" when the name is not
followed by `(`.

### 6.3 AST node shapes

```ts
type ExprNode =
  | LiteralNode          // { kind: "literal", value: string|number|boolean|null }
  | TemplateNode         // { kind: "template", parts: TemplatePart[] }
  | TupleNode            // { kind: "tuple", items: ExprNode[] }
  | ObjectNode           // { kind: "object", items: ObjectItem[] }
  | VariableNode         // { kind: "variable", name: string }
  | TraversalNode        // { kind: "traversal", source: ExprNode, steps: Step[] }
  | FunctionCallNode     // { kind: "call", name: string, args: ExprNode[], expandFinal: boolean }
                         //   name joins `::` segments ("provider::aws::arn_parse");
                         //   nameToken is the first segment's token
  | ForNode              // tuple-for or object-for; see §6.4
  | ConditionalNode      // { kind: "conditional", cond, then, else }
  | BinaryOpNode         // { kind: "binary", op, left, right }
  | UnaryOpNode          // { kind: "unary", op, operand }
  | SplatNode            // { kind: "splat", source, each: Step[], style: "attr" | "full",
                         //   inner: ExprNode | null }; see §6.2
  | SplatItemNode        // { kind: "splat-item" }: each element inside a splat's `inner`
  | ParensNode;          // { kind: "parens", inner }
```

Each node also carries a `range: Range` and a reference to the first and
last underlying `Token` so the printer can emit the exact lexemes when
round-tripping.

### 6.4 Expression scope in v1.0

v1.0 **parses** all of the above but does not **evaluate** any of them.
That means:

- `HCL.parse('x = 1 + 2')` yields `{ x: Expression { source: "1 + 2", ... } }`,
  **not** `{ x: 3 }`.
- `HCL.parse('x = "a"')` yields `{ x: "a" }` — string templates with no
  interpolation evaluate to their literal value, since that is a purely
  lexical operation.
- `HCL.parse('x = "hello ${name}"')` yields
  `{ x: Expression { source: "\"hello ${name}\"", kind: "template", ... } }`.
- Collections that contain only literal children are returned as plain
  arrays/objects; any non-literal child promotes the whole collection to an
  `Expression` node.

This boundary is what lets v1.0 ship without an evaluator while still being
useful: the parse tree is complete, re-printable, and easy to reason about.

### 6.5 Error recovery

In `bail: false` mode, the parser synchronizes on `NEWLINE` and block
boundaries, records an `HCLParseError`, and continues. The tokens it
skips stay in the body's CST, and a `}` with no block to close is kept
and stepped over, so recovery always moves forward. When a statement's
line has more on it, the rest of the line is skipped, but a `}` that
closes the enclosing block still closes it. A template directive whose
end marker is missing ends at its template's closing quote or heredoc
marker ("unexpected end of template"), and one that meets the wrong
marker ends there, as in hclsyntax, so recovery never runs past the end
of the string. A token the lexer could not read (`INVALID`) is reported
once, with its own message, however many rules trip over it. This powers
editor-friendly use cases (LSP implementations, config validators) without
requiring every downstream tool to tolerate exceptions.

---

## 7. CST (Document model)

The CST is a tree of `Node`s, each wrapping one or more `Token`s and/or
child `Node`s. Unlike the AST, the CST owns trivia and is designed for
mutation + reprint.

```ts
interface Node {
  kind: NodeKind;
  range: Range;
  // children + tokens are laid out in source order in a single array, so
  // reprint is a flat walk that emits trivia-then-lexeme for each token.
  parts: ReadonlyArray<Node | Token>;
}
```

Node kinds include `BodyNode`, `AttributeNode`, `BlockNode`,
`BlockLabelsNode`, `ExpressionNode` (wrapper around `ExprNode`),
`TemplateNode`, and so on.

### 7.1 Lossless re-printing

```
function print(node: Node): string {
  let out = "";
  for (const part of node.parts) {
    if (isToken(part)) {
      out += part.leadingTrivia;
      out += part.lexeme;
      out += part.trailingTrivia;
    } else {
      out += print(part);
    }
  }
  return out;
}
```

By construction, `print(parseDocument(s).root) === s`.

### 7.2 Editing API

`Document.set(path, value)` implements the following contract:

- If `path` resolves to an existing attribute, replace its value node. The
  new value is formatted via the canonical printer (see §8), indented as
  below, but inherits the old attribute's leading trivia (comments above
  it) and trailing trivia (same-line comments).
- A heredoc's closing marker has to end its line (`<<EOT # c` is not
  valid HCL either: the opener must be followed by a line break). So when
  the new value ends in a heredoc, a comment that followed the old value
  on its line (a block comment that runs onto later lines too) moves onto
  its own line just above the attribute, at its indent (`a = 1 # c`
  becomes `# c`, then `a = <<EOT`). From then on it is an ordinary
  comment line, the same as if the file had been written that way: a
  later `delete` of the attribute leaves it in place. Blanks after the
  old value are dropped, and an attribute that ends a file with no final
  line break gets one. These line breaks follow the same CRLF rule as an
  insert, below.
- One level of indent, wherever an edit adds one, is the file's own
  step. For a multi-line value in a block, it is what the argument's
  line adds to the block's line. Otherwise (a top-level argument, a
  one-line block, an empty block) it is what the first statement on its
  own line in a block adds to that block's line, from the first block
  in the file where that is more. In a file with no such block, it is
  two spaces, or a tab when the line it is added to is indented with
  tabs. A line's indent is where the line starts: a block comment that
  runs over lines and ends just before a statement does not change it.
- If `path` does not exist, insert a new `AttributeNode` at the end of the
  enclosing body, with indentation matching the body's first existing
  statement. In an empty block body it is one level past the block's
  own line. A newline is inserted before it so it does not fuse with
  the preceding token. The line breaks around the new argument are CRLF
  when the file's first line break is, LF otherwise. A multi-line
  value's own line breaks (a long list or object, a heredoc) are always
  LF.
- A multi-line list or object, inserted or replacing a value, is
  indented the way `terraform fmt` does it at any depth: each item one
  level past the argument's line (in a one-line block, the block's
  line), and the closing bracket at that line's indent. A heredoc's
  body is written as given and its closing marker at column 0, at any
  depth, since `terraform fmt` leaves heredoc lines alone (`stringify`
  puts the marker at its attribute's indent instead, §8 rule 1). An
  `Expression`'s own lines are kept as they are (§8.1).
- A block that opens and closes on one line (`b {}`, `b { a = 1 }`) can
  hold only that one argument, so inserting into it first splits it the
  way `terraform fmt` writes a block: a line break after `{`, the existing
  argument on its own line one level past the block's line, and `}` on
  its own line at the block's indent. The blanks that padded the braces
  go; comments stay where they were. When the argument's value spans
  lines and is all literals (a list or object that `set` wrote, say),
  its later lines move in one level too. Lines inside a heredoc, a
  quoted string or a comment stay as they are, and so do all the lines
  of a value that holds an `Expression` (§8.1). Replacing the value of
  a one-line block's argument leaves it on one line, unless the new
  value prints as a heredoc: a heredoc's closing marker has to end its
  line, so the block is split the same way.
- `delete(path)` removes the node *and* its leading trivia up to (but not
  including) the preceding newline, so deleting the second attribute of
  three does not leave a blank gap.

---

## 8. Canonical printer (stringify)

A small, opinionated printer used by both `HCL.stringify` and
`Document.set` when inserting new subtrees.

Rules:

1. **Indentation**: `options.indent` spaces per nesting level. Tabs are not
   emitted (`Document.set` follows the file's own step instead, §7.2).
   In a multi-line tuple or object, each item goes one level past the
   line the tuple or object starts on, and the closing bracket at that
   line's indent, at every nesting level, the way `terraform fmt`
   indents. A heredoc's closing marker stays at its attribute's indent
   (at column 0 for `Document.set`, §7.2), since fmt leaves heredoc
   lines alone.
2. **Blocks**: `label1 "label2" {\n  body\n}`. One space between labels; one
   space before `{`. Opening brace at end of header line; closing brace on
   its own line at the parent indent.
3. **Attributes**: `name = value`. Single space around `=`. When multiple
   attributes appear in a body, the `=` signs are **not** column-aligned in
   v1.0 (matches `terraform fmt` behavior: alignment is done per-group with
   blank-line separators, which is a rabbit hole; canonical output uses
   single-space alignment). Attribute and block names are never quoted,
   so a root key that is not an identifier is a `TypeError` (§3.2).
4. **Strings**: double-quoted with minimal escaping. Newlines inside become
   `\n`. If a string contains more than two `\n`s or is longer than 80
   columns, and ends with `\n`, the printer emits a heredoc. `${` and `%{`
   are written as `$${` and `%%{` in both forms, so they read back as
   text. A string is always quoted in two cases: inside a tuple, where a
   comma follows it, and when it holds a CR that is not part of a CRLF,
   which a heredoc body can't hold.
5. **Numbers**: printed with `toString()`; no locale formatting. Non-finite
   numbers (`NaN`, `Infinity`) are encoded as `null` by default (configurable
   via `replacer`).
6. **Tuples**: `[a, b, c]` on one line if total width < 80 cols, otherwise
   one item per line with trailing commas. The width counted is the
   attribute's indent plus the one-line text, at every nesting level
   (and the attribute's indent is 0 for `Document.set`), so nesting does
   not change which values go on one line. After an `Expression` that
   ends with a heredoc's closing marker, the comma goes on the next line,
   since the marker must end its line (`terraform fmt` keeps this shape).
7. **Objects**: same wrapping rule as tuples. Keys that are valid HCL
   identifiers are emitted bare (`foo = 1`); keys that are not are emitted
   as quoted strings (`"foo.bar" = 1`). `for` and `null` are quoted too:
   `{ for = 1 }` starts a for expression and `{ null = 1 }` has a null
   key. HCL's `=` vs `:` ambiguity: the printer always uses `=` for
   object literals, matching `terraform fmt`.
8. **Block grouping**: a `Value` does not record whether an object came
   from a block or an attribute, so the printer picks a form that parses
   back to the same value, preferring blocks (the inverse of the
   parse-time grouping from §3.1):
   - **Labels.** When every value of an object can itself be written as
     blocks, each key becomes one more block label
     (`resource "type" "name" {}`). Labels are quoted, so any key works,
     including `""`.
   - **Block.** Otherwise, an object whose keys are all identifiers
     becomes a block, and each entry in it is chosen the same way.
   - **Repeated blocks.** An array of two or more objects whose keys are
     all identifiers becomes one block per item, with the same type and
     labels. An item's keys are never peeled into more labels: that would
     group the blocks under those keys instead of into the list.
   - **Attribute.** Anything else is an attribute. A block body can only
     hold bare names, so an object with a key that needs quotes
     (`"roles/viewer"`) is written as an object literal. One block parses
     as an object, not a one-item list, so a one-item array of objects is
     written as a tuple.
9. **Replacer**: runs over the whole tree before anything is printed, the
   way `JSON.stringify` does, so the block-or-attribute choice above is
   made on the replaced values and the output reads back to them. Keys
   that become block labels are passed to it like any other key.

### 8.1 Expression round-trip

When an `Expression` object appears in the input to `stringify`, the
printer emits its `.source` verbatim from its first token on where the
expression ends its line: an attribute in a body, or the whole value
given to `Document.set`. It does not re-indent multi-line expressions:
heredoc bodies are whitespace-sensitive, and `.source` has to read back
exactly. This means `stringify(parse(x))` preserves every user-written
expression exactly, along with a same-line comment after an attribute's
expression. Trivia before the first token is dropped: after `y =` it
would leave nothing on the attribute's line. `parse` never puts any
there, but `exprToValue` on an inner node can (§3.1).

The cost of not re-indenting: when an expression lands at another depth
than it was written at (a label peel by rule 8, or a value moved with
`Document.set`), its later lines keep their old indent, which
`terraform fmt` would change.

Inside a tuple or object literal, more text follows on the line, so the
printer trims the trivia before the expression's first token and after
its last, including the same-line comment that `.source` keeps
(`[x] # note` prints as `[x]`). If the expression ends with a heredoc's
closing marker, the comma after it goes on the next line (rule 6).

The trim lives in the printer, not in the Value projection, for three
reasons. `.source` stays the parser's text, so `HCL.parse` and
`parseDocument().toValue()`, which share one projection, are unchanged
and still agree. Only the printer knows whether more text follows on
the line. And an `Expression` built by hand gets the same treatment.

---

## 9. Testing strategy

1. **Lexer unit tests** — one token kind per test, including edge cases
   (identifiers with hyphens, heredocs with strip markers, nested templates,
   Unicode identifiers).
2. **Parser unit tests** — one grammar production per test, positive and
   negative.
3. **Corpus tests** — vendored from `hashicorp/hcl`'s testdata directory
   and `terraform`'s config fixtures. For each file `f`:
   - `parse(f)` does not throw.
   - `parse(stringify(parse(f)))` is structurally equal to `parse(f)`.
   - `parseDocument(f).toString() === f` (byte equality).
4. **Property-based tests** (`fast-check`) — generate random `Value`s and
   assert `parse(stringify(v))` is structurally equal to `v`. Also generate
   random HCL text `t` (labels and keys that need quotes, repeated blocks)
   and assert `parse(stringify(parse(t)))` is structurally equal to
   `parse(t)`.
5. **Browser smoke test** — one Playwright test that imports the ESM build
   in a headless Chromium page and parses a Terraform fixture.
6. **Compatibility cross-check** — for a subset of the corpus, compare
   `parse(f)` against `hcl2-json-parser`'s output to catch regressions in
   our interpretation of block grouping.

---

## 10. Packaging & distribution

- **Language**: TypeScript 5.x, `strict: true`.
- **Module formats**: dual ESM + CJS via `tsup` bundler, with `.d.ts` for
  both entry points.
- **Targets**: ES2022. Uses only standard lib types (no Node-specific APIs
  in the library; tests may use Node).
- **Toolchain management**: the development Node.js version is pinned
  in a committed `.tool-versions` file at the repo root (`nodejs 24.x`
  — latest `24.*` LTS minor at pin time). Locally, contributors use
  [`asdf`](https://asdf-vm.com/) to read that file (`asdf install`).
  In CI, `actions/setup-node` consumes the same file via its
  `node-version-file` input, so local and CI resolve identically
  without a separate pin. Node.js 24.x is the **development** runtime;
  the shipped library remains runtime-agnostic (see "Targets" above).
- **Package name**: `@cruglobal/js-hcl2`, published under the
  [`cruglobal`](https://www.npmjs.com/org/cruglobal) npm organization. The
  repo directory name (`js-hcl2`) mirrors the unscoped portion.
- **Entry points**:
  - `import { parse, stringify, parseDocument } from "@cruglobal/js-hcl2"`
  - `import HCL from "@cruglobal/js-hcl2"` (default export exposing the same)
- **Semver**: pre-1.0 until the AST shape stabilizes and a full corpus
  passes; post-1.0 the AST is part of the public contract.
- **License**: BSD-3-Clause. HCL2 is a *specification*, not a software
  library we link against — implementing it from scratch in TypeScript does
  not make this project a derivative work of the MPL-2.0-licensed
  `hashicorp/hcl` source. Vendored test fixtures under
  `test/corpus/hashicorp-hcl/` retain their original MPL-2.0 notice and are
  isolated from the shipped library (excluded from the published npm
  tarball via `files` / `.npmignore`).

---

## 11. Future milestones (post-v1.0)

Tracked in detail in `docs/milestones.md`; summary:

- **v1.1** — JSON-syntax HCL (`.tf.json`) support in the same `parse` /
  `stringify` entry points, with a `syntax: "json" | "native"` option.
- **v1.2** — Expression *evaluator*: optional `HCL.evaluate(expr, ctx)` that
  resolves variables, performs arithmetic/conditionals/for, and runs a
  pluggable function table. `HCL.parse(src, { evaluate: ctx })` returns
  fully-evaluated primitives when `ctx` is provided.
- **v1.3** — Built-in standard library of functions matching
  `hashicorp/hcl/ext/funcs` (e.g. `jsonencode`, `length`, `lookup`).
- **v1.4** — Schema-directed decoding (`HCL.decode(src, schema)`), analogous
  to Go's `gohcl`, emitting typed TS objects with good error messages.
- **v1.5** — LSP-quality incremental re-parsing for editor integrations,
  plus source-maps from emitted HCL back to input JS object paths.
- **Exploratory** — consider a WASM-backed "strict" parser that wraps
  `hashicorp/hcl` as an optional peer-dependency for users who need
  bit-for-bit spec compatibility. Only pursued if real-world divergences
  are reported against the hand-written parser.

---

## 12. Risks & open questions

- **Spec drift.** HCL2 is a living spec in `hashicorp/hcl`. We pin to a
  specific commit for v1.0 and add a CI job that diffs the spec file on a
  schedule, opening an issue when upstream changes.
- **Block-grouping ambiguity.** Some HCL users rely on ordered lists of
  blocks (for `terraform` `provisioner` sequences). The v1.0 `Value` layer
  groups by label and then collects duplicates into an array — which is
  lossy for blocks that have no labels *and* repeat (rare, but exists in
  `dynamic` blocks). The `Document` layer is always lossless; the `Value`
  layer documents this limitation explicitly.
- **Heredoc indentation.** The `<<-` strip rule requires two-pass
  processing (scan all lines to find the minimum common indent, then strip
  that from each). The printer must decide whether to re-emit as `<<-` or
  `<<` based on whether the value's lines have a common prefix of
  whitespace; an explicit `hcl.heredoc(...)` helper in the API lets callers
  force one or the other.
- **Unicode identifiers.** UAX #31 requires shipping a small Unicode table.
  We embed a precomputed, compressed range set (≈4 KB gzipped); no runtime
  dependency on `Intl` or ICU.
