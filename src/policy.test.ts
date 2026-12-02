import { test } from "node:test";
import assert from "node:assert/strict";
import { decide, validateMandate, type Mandate, type State } from "./policy.ts";

const CCD = 1_000_000n;
const now = Date.parse("2026-12-05T12:00:00Z") / 1000;
const SELLER = "seller";

const m: Mandate = {
  id: "m1",
  version: 1,
  agent: "agent",
  asset: "CCD",
  limits: { perPayment: String(3n * CCD), perPeriod: String(10n * CCD), periodSeconds: 86400, total: String(50n * CCD) },
  payees: { allow: [SELLER], anyBadged: false },
  tiers: { instantMax: String(1n * CCD), delayMax: String(2n * CCD), delaySeconds: 30 },
  expiresAt: "2026-12-31T23:59:59Z",
};
const fresh: State = { frozen: false, spends: [] };
const req = (amount: bigint, extra: Partial<{ payee: string; payeeBadged: boolean; now: number }> = {}) => ({
  payee: SELLER, amount, payeeBadged: false, now, ...extra,
});

test("tiers: instant, delay, approval", () => {
  assert.deepEqual(decide(m, fresh, req(1n * CCD)), { kind: "allow" });
  assert.deepEqual(decide(m, fresh, req(2n * CCD)), { kind: "delay", releaseAt: now + 30 });
  assert.deepEqual(decide(m, fresh, req(3n * CCD)), { kind: "require_approval" });
});

test("deny order: frozen beats everything", () => {
  assert.deepEqual(decide(m, { ...fresh, frozen: true }, req(1n)), { kind: "deny", reason: "frozen" });
});

test("expired, bad amount, per-payment", () => {
  assert.equal((decide(m, fresh, req(1n, { now: Date.parse("2027-01-01T00:00:00Z") / 1000 })) as any).reason, "expired");
  assert.equal((decide(m, fresh, req(0n)) as any).reason, "invalid_amount");
  assert.equal((decide(m, fresh, req(3n * CCD + 1n)) as any).reason, "over_per_payment");
});

test("payee rules: allowlist or badged", () => {
  assert.equal((decide(m, fresh, req(1n, { payee: "other", payeeBadged: true })) as any).reason, "payee_not_allowed");
  const badgedOk = { ...m, payees: { allow: [], anyBadged: true } };
  assert.equal(decide(badgedOk, fresh, req(1n, { payee: "other", payeeBadged: true })).kind, "allow");
  assert.equal((decide(badgedOk, fresh, req(1n, { payee: "other" })) as any).reason, "payee_not_allowed");
});

test("period budget counts pending reservations and resets at UTC midnight", () => {
  const s: State = { frozen: false, spends: [{ amount: 9n * CCD, at: now - 60 }] };
  assert.equal((decide(m, s, req(2n * CCD)) as any).reason, "over_period_budget");
  const yesterday: State = { frozen: false, spends: [{ amount: 9n * CCD, at: now - 86400 }] };
  assert.equal(decide(m, yesterday, req(1n * CCD)).kind, "allow");
});

test("spending before issuedAt doesn't count against a newly issued mandate", () => {
  const s: State = { frozen: false, spends: [{ amount: 9n * CCD, at: now - 3600 }] };
  assert.equal((decide(m, s, req(2n * CCD)) as any).reason, "over_period_budget");
  const reissued = { ...m, issuedAt: new Date((now - 60) * 1000).toISOString() };
  assert.equal(decide(reissued, s, req(2n * CCD)).kind, "delay");
});

test("total budget across periods", () => {
  const s: State = { frozen: false, spends: [{ amount: 50n * CCD, at: now - 10 * 86400 }] };
  assert.equal((decide(m, s, req(1n)) as any).reason, "over_total_budget");
});

test("validateMandate catches unreachable tiers and bad numbers", () => {
  assert.deepEqual(validateMandate(m), []);
  assert.ok(validateMandate({ ...m, tiers: { ...m.tiers, delayMax: String(4n * CCD) } }).includes("delayMax must be <= perPayment"));
  assert.ok(validateMandate({ ...m, limits: { ...m.limits, total: "1.5" } }).length > 0);
});
