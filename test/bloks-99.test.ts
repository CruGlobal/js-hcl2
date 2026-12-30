/**
 * BLOKS-99: the Value projection wrote keys with `obj[key] = v` and read
 * them with `obj[key]`. For a key with the same name as an
 * Object.prototype member, that went wrong:
 *
 *   1. Writing `"__proto__"` set the result's prototype instead of
 *      adding a key, so the value went missing from the result
 *      (attributes, object literal keys, block types, block labels).
 *   2. Reading `"__proto__"` found the inherited member instead of an
 *      own key, so a block like `resource "__proto__" "x" {}` did not
 *      nest under its own `"__proto__"` key.
 *   3. Reading an inherited name like `constructor` or `toString`
 *      found the inherited function, so a block with that name came
 *      back as `[<function>, body]` instead of its body.
 *   4. With a frozen Object.prototype, writing an inherited name like
 *      `toString` threw a TypeError.
 *
 * Every key is now an own key, read and written as one. `isExpression`
 * also reads `__hcl` as an own key.
 */

import * as fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";
import { isExpression, parse, parseDocument, stringify } from "../src/index.js";
import type { Value } from "../src/index.js";

type Obj = { [key: string]: Value };

/** Every name an ordinary object inherits, `__proto__` included. */
const INHERITED = Object.getOwnPropertyNames(Object.prototype);

/** Object.prototype as it was before any test ran. */
const PROTO_BEFORE = new Map(
  INHERITED.map((k) => [
    k,
    Object.getOwnPropertyDescriptor(Object.prototype, k),
  ]),
);

/**
 * Guard: parsing never touches built-in prototypes. Fails the test if
 * Object.prototype gained, lost or changed a member, then puts it back
 * so one failure does not spill into later tests.
 */
function expectPrototypeUnchanged(): void {
  const now = Object.getOwnPropertyNames(Object.prototype);
  const added = now.filter((k) => !PROTO_BEFORE.has(k));
  const changed = INHERITED.filter((k) => {
    const before = PROTO_BEFORE.get(k);
    const after = Object.getOwnPropertyDescriptor(Object.prototype, k);
    return (
      after === undefined ||
      before?.value !== after.value ||
      before?.get !== after.get ||
      before?.set !== after.set
    );
  });
  for (const k of added) {
    delete (Object.prototype as Record<string, unknown>)[k];
  }
  for (const k of changed) {
    Object.defineProperty(Object.prototype, k, PROTO_BEFORE.get(k)!);
  }
  expect({ added, changed }).toEqual({ added: [], changed: [] });
}

afterEach(() => {
  expectPrototypeUnchanged();
});

/** Parse both ways and check they agree, since they share one projection. */
function parseBoth(src: string): Obj {
  const v = parse(src) as Obj;
  const d = parseDocument(src).toValue() as Obj;
  expect(d).toEqual(v);
  return v;
}

/** An object with `key` as a plain own key (a computed key would do too). */
function own(key: string, value: Value, rest: Obj = {}): Obj {
  const out: Obj = {};
  Object.defineProperty(out, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
  for (const k of Object.keys(rest)) out[k] = rest[k]!;
  return out;
}

/** Checks an object is plain and holds `key` as an own key. */
function expectOwn(obj: Value | undefined, key: string): Value {
  expect(typeof obj).toBe("object");
  expect(obj).not.toBeNull();
  expect(Object.getPrototypeOf(obj)).toBe(Object.prototype);
  expect(Object.hasOwn(obj as object, key)).toBe(true);
  return Object.getOwnPropertyDescriptor(obj, key)!.value as Value;
}

describe("BLOKS-99: a __proto__ key is an own key", () => {
  it("as an attribute name", () => {
    const v = parseBoth("__proto__ = { inner = true }\n");
    expect(expectOwn(v, "__proto__")).toEqual({ inner: true });
    expect(Reflect.ownKeys(v)).toEqual(["__proto__"]);
    expect("inner" in v).toBe(false);
    expect(v).toEqual(own("__proto__", { inner: true }));
  });

  it("as an object literal key, bare or quoted", () => {
    for (const key of ["__proto__", '"__proto__"']) {
      const v = parseBoth(`x = { ${key} = 1, a = 2 }\n`);
      const x = v.x as Obj;
      expect(expectOwn(x, "__proto__")).toBe(1);
      expect(Object.keys(x)).toEqual(["__proto__", "a"]);
      expect(x).toEqual(own("__proto__", 1, { a: 2 }));
    }
  });

  it("in a nested object literal and an object inside a tuple", () => {
    const v = parseBoth(
      "x = { y = { __proto__ = { z = 1 } } }\nt = [{ __proto__ = 1 }, 2]\n",
    );
    const y = (v.x as Obj).y as Obj;
    expect(expectOwn(y, "__proto__")).toEqual({ z: 1 });
    const t = v.t as Value[];
    expect(expectOwn(t[0], "__proto__")).toBe(1);
    expect(t[1]).toBe(2);
  });

  it("as a block type", () => {
    const v = parseBoth("__proto__ {\n  b = 1\n}\n");
    expect(expectOwn(v, "__proto__")).toEqual({ b: 1 });
    expect(v).toEqual(own("__proto__", { b: 1 }));
  });

  it("as a repeated block type, collected into a list", () => {
    const v = parseBoth("__proto__ {\n  b = 1\n}\n__proto__ {\n  b = 2\n}\n");
    expect(expectOwn(v, "__proto__")).toEqual([{ b: 1 }, { b: 2 }]);
  });

  it("as a first label", () => {
    const v = parseBoth('resource "__proto__" "x" {\n  c = 1\n}\n');
    expect(expectOwn(v.resource, "__proto__")).toEqual({ x: { c: 1 } });
  });

  it("as a block type followed by a label", () => {
    const v = parseBoth('__proto__ "x" {\n  d = 1\n}\n');
    expect(expectOwn(v, "__proto__")).toEqual({ x: { d: 1 } });
  });

  it("as a middle label", () => {
    const v = parseBoth('a "b" "__proto__" "x" {\n}\n');
    expect(expectOwn((v.a as Obj).b, "__proto__")).toEqual({ x: {} });
  });

  it("as a label written with an escape", () => {
    // \u005f is "_", so the label decodes to __proto__.
    const v = parseBoth('a "\\u005f_proto__" "x" {\n}\n');
    expect(expectOwn(v.a, "__proto__")).toEqual({ x: {} });
  });

  it("as an attribute, then a block type with a label", () => {
    // Later content wins on a path collision, as for any other name.
    const v = parseBoth('__proto__ = 1\n__proto__ "y" {\n}\n');
    expect(v).toEqual(own("__proto__", { y: {} }));
  });

  it("as a last label", () => {
    const v = parseBoth('resource "a" "__proto__" {\n  c = 1\n}\n');
    const a = (v.resource as Obj).a;
    expect(expectOwn(a, "__proto__")).toEqual({ c: 1 });
  });

  it("as a last label after one block type, on its own", () => {
    const v = parseBoth('resource "__proto__" {\n  a = 1\n}\n');
    expect(expectOwn(v.resource, "__proto__")).toEqual({ a: 1 });
  });

  it("as a first label followed by an inherited name", () => {
    const v = parseBoth('a "__proto__" "toString" {\n  z = 1\n}\n');
    const mid = expectOwn(v.a, "__proto__");
    expect(expectOwn(mid, "toString")).toEqual({ z: 1 });
  });

  it("merges blocks that share a __proto__ label", () => {
    const v = parseBoth(
      'resource "__proto__" "x" {\n  c = 1\n}\n' +
        'resource "__proto__" "y" {\n  c = 2\n}\n' +
        'resource "__proto__" "x" {\n  c = 3\n}\n',
    );
    expect(expectOwn(v.resource, "__proto__")).toEqual({
      x: [{ c: 1 }, { c: 3 }],
      y: { c: 2 },
    });
  });

  // Node's --disable-proto flag removes Object.prototype.__proto__
  // ("delete") or makes any use of it throw ("throw"). Parse must not
  // need it in either mode.
  it.each(["delete", "throw"] as const)(
    "with __proto__ disabled (%s)",
    (mode) => {
      const before = Object.getOwnPropertyDescriptor(
        Object.prototype,
        "__proto__",
      )!;
      const fail = (): never => {
        throw new TypeError("__proto__ is disabled");
      };
      let v: Value;
      if (mode === "delete") {
        Reflect.deleteProperty(Object.prototype, "__proto__");
      } else {
        Object.defineProperty(Object.prototype, "__proto__", {
          get: fail,
          set: fail,
        });
      }
      try {
        v = parse(
          "__proto__ = 1\nx = { __proto__ = 2 }\n" +
            'r "__proto__" "y" {\n}\nr "y" "__proto__" {\n}\n',
        );
      } finally {
        Object.defineProperty(Object.prototype, "__proto__", before);
      }
      expect(expectOwn(v, "__proto__")).toBe(1);
      expect(expectOwn((v as Obj).x, "__proto__")).toBe(2);
      const r = expectOwn(v, "r") as Obj;
      expect(expectOwn(r, "__proto__")).toEqual({ y: {} });
      expect(expectOwn(r.y, "__proto__")).toEqual({});
    },
  );

  it("serializes as a JSON key", () => {
    const v = parseBoth('__proto__ = 1\nx = { "__proto__" = { a = 2 } }\n');
    const json = JSON.stringify(v);
    expect(json).toBe('{"__proto__":1,"x":{"__proto__":{"a":2}}}');
    // JSON.parse also makes "__proto__" an own key, so the two agree.
    expect(v).toEqual(JSON.parse(json));
  });
});

describe("BLOKS-99: other inherited names", () => {
  // `constructor`, `toString`, `hasOwnProperty`, `valueOf`, and the rest.
  const names = INHERITED.filter((k) => k !== "__proto__");

  it("covers the names the item lists", () => {
    for (const k of ["constructor", "toString", "hasOwnProperty", "valueOf"]) {
      expect(names).toContain(k);
    }
  });

  it.each(names)("%s as an attribute and an object key", (name) => {
    const v = parseBoth(
      `${name} = 1\nx = { ${name} = 2 }\ny = { "${name}" = 3 }\n`,
    );
    expect(expectOwn(v, name)).toBe(1);
    expect(expectOwn(v.x, name)).toBe(2);
    expect(expectOwn(v.y, name)).toBe(3);
  });

  it.each(names)("%s as a block type and a label", (name) => {
    const v = parseBoth(
      `${name} {\n  a = 1\n}\n` +
        `r "${name}" "x" {\n  a = 2\n}\n` +
        `r "y" "${name}" {\n  a = 3\n}\n`,
    );
    expect(expectOwn(v, name)).toEqual({ a: 1 });
    const r = v.r as Obj;
    expect(expectOwn(r, name)).toEqual({ x: { a: 2 } });
    expect(expectOwn(r.y, name)).toEqual({ a: 3 });
  });

  it.each(names)("%s as a repeated block type", (name) => {
    const v = parseBoth(`${name} {\n  a = 1\n}\n${name} {\n  a = 2\n}\n`);
    expect(expectOwn(v, name)).toEqual([{ a: 1 }, { a: 2 }]);
  });

  it("prototype is not special on a plain object", () => {
    const v = parseBoth("prototype {\n  a = 1\n}\nx = { prototype = 2 }\n");
    expect(v).toEqual({ prototype: { a: 1 }, x: { prototype: 2 } });
  });

  // A frozen Object.prototype (Object.freeze, or SES lockdown with
  // overrideTaming "min") has read-only members, and in strict code
  // `obj[name] = v` then throws for an inherited name. Making one member
  // read-only here does the same, and can be undone after the test.
  it.each(names)("%s when Object.prototype is read-only", (name) => {
    const before = Object.getOwnPropertyDescriptor(Object.prototype, name)!;
    let first: Value, second: Value;
    Object.defineProperty(Object.prototype, name, { writable: false });
    try {
      first = parse(
        `${name} = 1\nx = { ${name} = 2 }\n` +
          `r "${name}" "y" {\n}\nr "y" "${name}" {\n}\n`,
      );
      second = parse(`${name} {\n  a = 1\n}\n${name} {\n  a = 2\n}\n`);
    } finally {
      Object.defineProperty(Object.prototype, name, before);
    }
    const r = expectOwn(first, "r") as Obj;
    expect(expectOwn(first, name)).toBe(1);
    expect(expectOwn((first as Obj).x, name)).toBe(2);
    expect(expectOwn(r, name)).toEqual({ y: {} });
    expect(expectOwn(r.y, name)).toEqual({});
    expect(expectOwn(second, name)).toEqual([{ a: 1 }, { a: 2 }]);
  });
});

describe("BLOKS-99: stringify then parse keeps the keys", () => {
  const cases: [string, Obj][] = [
    ["attribute", own("__proto__", 1)],
    ["object literal key", { x: own("__proto__", 1, { a: 2 }) }],
    ["block", own("__proto__", { b: 1 })],
    ["repeated block", own("__proto__", [{ b: 1 }, { b: 2 }])],
    ["first label", { resource: own("__proto__", { x: { c: 1 } }) }],
    ["last label", { resource: { a: own("__proto__", { c: 1 }) } }],
    [
      "inherited names",
      { constructor: { a: 1 }, toString: 1, r: { valueOf: { a: 2 } } },
    ],
  ];

  it.each(cases)("%s", (_name, value) => {
    const text = stringify(value);
    expect(parseBoth(text)).toEqual(value);
  });

  it("for random values with inherited-name keys", async () => {
    const key = fc.oneof(
      fc.constantFrom(...INHERITED),
      fc
        .stringMatching(/^[a-z][a-z0-9_]{0,5}$/)
        .filter(
          (s) => !["true", "false", "null", "for", "if", "in"].includes(s),
        ),
    );
    const leaf = fc.oneof(
      fc.boolean(),
      fc.constant(null),
      fc.integer({ min: 0, max: 1000 }),
      fc.string({
        unit: fc.constantFrom("a", "b", " ", "_", "1"),
        maxLength: 6,
      }),
      fc.array(fc.integer({ min: 0, max: 9 }), { maxLength: 3 }),
    );
    // Build objects key by key with own-key writes, so a generated
    // "__proto__" key is a key, the same as in the parsed value.
    const obj = (inner: fc.Arbitrary<Value>): fc.Arbitrary<Obj> =>
      fc
        .uniqueArray(fc.tuple(key, inner), {
          maxLength: 4,
          selector: ([k]) => k,
        })
        .map((entries) => {
          const out: Obj = {};
          for (const [k, v] of entries) {
            Object.defineProperty(out, k, {
              value: v,
              enumerable: true,
              writable: true,
              configurable: true,
            });
          }
          return out;
        });
    const value = fc.letrec<{ v: Value }>((tie) => ({
      v: fc.oneof(
        { depthSize: "small", withCrossShrink: true },
        leaf,
        obj(tie("v")),
      ),
    })).v;

    await fc.assert(
      fc.property(obj(value), (root) => {
        const text = stringify(root);
        const back = parse(text);
        expect(back).toEqual(root);
        expect(parseDocument(text).toValue()).toEqual(back);
        expect(Object.getPrototypeOf(back)).toBe(Object.prototype);
        expectPrototypeUnchanged();
      }),
      { numRuns: 300 },
    );
  });
});

describe("BLOKS-99: isExpression reads __hcl as an own key", () => {
  it("does not count an inherited __hcl", () => {
    const inherited: unknown = Object.create({
      __hcl: "expression",
      kind: "variable",
      source: "x",
    });
    expect(isExpression(inherited)).toBe(false);
  });

  it("still counts the wrappers parse makes", () => {
    const v = parse("x = var.a\ny = [var.b]\n") as Obj;
    expect(isExpression(v.x)).toBe(true);
    expect(isExpression(v.y)).toBe(true);
  });
});
