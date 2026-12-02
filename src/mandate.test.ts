import { test } from "node:test";
import assert from "node:assert/strict";
import { canonical, decodeOnChain, encodeOnChain, mandateHash } from "./mandate.ts";

test("on-chain encoding round-trips and contains no double quotes", () => {
  const m: any = { id: "m", version: 1, payees: { allow: ["x"], anyBadged: true }, expiresAt: "2026-12-31T23:59:59Z" };
  const v = encodeOnChain(m);
  assert.ok(!v.includes(0x22));
  assert.equal(mandateHash(decodeOnChain(v)), mandateHash(m));
  // v1 values on chain were plain base64 of the canonical JSON
  assert.equal(mandateHash(decodeOnChain(Buffer.from(Buffer.from(canonical(m)).toString("base64")))), mandateHash(m));
});

test("the real mandate fits setMetadata's ~478-byte value limit", async () => {
  const { readFileSync } = await import("node:fs");
  const m = JSON.parse(readFileSync(new URL("../registry/mandate.json", import.meta.url), "utf8"));
  assert.ok(encodeOnChain(m).length <= 450, `encoded ${encodeOnChain(m).length} B`);
});

test("canonical JSON sorts keys at every level and drops whitespace", () => {
  assert.equal(canonical({ b: 1, a: { d: [2, "x"], c: true } }), '{"a":{"c":true,"d":[2,"x"]},"b":1}');
  assert.equal(canonical({ a: 1, b: 2 }), canonical({ b: 2, a: 1 }));
});

test("canonical JSON rejects floats", () => {
  assert.throws(() => canonical({ x: 1.5 }));
});
