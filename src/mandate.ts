// Canonical mandate bytes + hash. Same bytes go on chain (setMetadata) and get compared by signer and seller.
import { createHash } from "node:crypto";
import type { Mandate } from "./policy.ts";

export const MANDATE_KEY = "tughra.mandate.v1";
export const STATUS_KEY = "tughra.status"; // "frozen" = owner's on-chain kill switch; anything else = active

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

// On-chain value = base64(canonical JSON): the testnet registry rejects metadata containing '"'
// (InvalidMetadata -7208; probed 2 Dec), but takes 4000+ bytes, so the whole mandate fits.
export const encodeOnChain = (m: Mandate) => Buffer.from(mandateBytes(m).toString("base64"), "utf8");
export const decodeOnChain = (value: Buffer): Mandate => JSON.parse(Buffer.from(value.toString("utf8"), "base64").toString("utf8"));
