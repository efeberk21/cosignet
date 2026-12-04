// Canonical mandate bytes + hash. Same bytes go on chain (setMetadata) and get compared by signer and seller.
import { createHash } from "node:crypto";
import { deflateRawSync, inflateRawSync } from "node:zlib";
import type { Mandate } from "./policy.ts";

export const MANDATE_KEY = "cosignet.mandate.v1";
export const STATUS_KEY = "cosignet.status"; // "frozen" = owner's on-chain kill switch; anything else = active

// RFC 8785-style canonical JSON for our value types (strings, safe integers, booleans, arrays, objects):
// sorted keys, no whitespace.
export function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (v && typeof v === "object") {
    return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical((v as any)[k])}`).join(",")}}`;
  }
  if (typeof v === "number" && !Number.isSafeInteger(v)) throw new Error(`non-integer number in mandate: ${v}`);
  return JSON.stringify(v);
}

export const mandateBytes = (m: Mandate) => Buffer.from(canonical(m), "utf8");
export const mandateHash = (m: Mandate) => createHash("sha256").update(mandateBytes(m)).digest("hex");

// On-chain value = "z1:" + base64(deflate(canonical JSON)). The testnet registry rejects metadata
// containing '"' (InvalidMetadata -7208) and setMetadata caps its parameter near 512 bytes (values
// >~478 B fail to parse; probed 2 Dec), so the mandate is compressed. The hash is always over the
// canonical JSON, never over this encoding. Plain base64 (v1 values) is still readable.
export const encodeOnChain = (m: Mandate) => Buffer.from("z1:" + deflateRawSync(mandateBytes(m), { level: 9 }).toString("base64"), "utf8");
export function decodeOnChain(value: Buffer): Mandate {
  const s = value.toString("utf8");
  const raw = s.startsWith("z1:") ? inflateRawSync(Buffer.from(s.slice(3), "base64")) : Buffer.from(s, "base64");
  return JSON.parse(raw.toString("utf8"));
}
