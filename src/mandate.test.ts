import { test } from "node:test";
import assert from "node:assert/strict";
import { canonical, decodeOnChain, encodeOnChain, mandateHash } from "./mandate.ts";

test("on-chain encoding round-trips and contains no double quotes", () => {
  const m: any = { id: "m", version: 1, payees: { allow: ["x"], anyBadged: true }, expiresAt: "2026-12-31T23:59:59Z" };
  const v = encodeOnChain(m);
  assert.ok(!v.includes(0x22));
  assert.equal(mandateHash(decodeOnChain(v)), mandateHash(m));
});

test("canonical JSON sorts keys at every level and drops whitespace", () => {
  assert.equal(canonical({ b: 1, a: { d: [2, "x"], c: true } }), '{"a":{"c":true,"d":[2,"x"]},"b":1}');
  assert.equal(canonical({ a: 1, b: 2 }), canonical({ b: 2, a: 1 }));
});

test("canonical JSON rejects floats", () => {
  assert.throws(() => canonical({ x: 1.5 }));
});
