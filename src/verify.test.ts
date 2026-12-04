import { test } from "node:test";
import assert from "node:assert/strict";
import { agentSpending } from "./verify.ts";
import type { Mandate } from "./policy.ts";

const AGENT = "agent", OWNER = "owner", SELLER = "seller";
const now = Date.parse("2026-12-05T12:00:00Z") / 1000;
const m = { limits: { perPayment: "3000000", perPeriod: "10000000", periodSeconds: 86400, total: "50000000" }, issuedAt: "2026-12-03T00:00:00Z" } as Mandate;
// Shaped like wallet-proxy entries: subtotal = the agent's net balance change (fee excluded).
const tx = (at: string, amount: number, to = SELLER, outcome = "success", from = AGENT, type = "transfer") => ({
  id: Math.random(), blockTime: Date.parse(at) / 1000,
  subtotal: String(outcome !== "success" ? 0 : from === AGENT ? -amount : amount),
  details: { type, outcome, transferSource: from, transferDestination: to, transferAmount: String(amount) },
});

test("agentSpending: counts outgoing payments only, from issuedAt, with a UTC-day window", async (t) => {
  const history = [ // wallet-proxy returns newest first
    tx("2026-12-05T11:00:00Z", 2_000_000),                // today → period + total
    tx("2026-12-05T10:30:00Z", 1_500_000, SELLER, "success", AGENT, "transferWithMemo"), // other tx types count too
    tx("2026-12-05T10:00:00Z", 19_000_000_000, OWNER),     // float swept back to the owner → ignored
    tx("2026-12-05T09:00:00Z", 1_000_000, SELLER, "reject"), // failed → ignored
    tx("2026-12-05T08:00:00Z", 500_000, AGENT, "success", "someone"), // incoming → ignored
    tx("2026-12-04T15:00:00Z", 3_000_000),                // yesterday → total only
    tx("2026-12-02T15:00:00Z", 9_000_000),                // before issuedAt → stop
  ];
  t.mock.method(globalThis, "fetch", async () => new Response(JSON.stringify({ transactions: history })));
  const s = await agentSpending(AGENT, OWNER, m, now);
  assert.equal(s.period, 3_500_000n);
  assert.equal(s.total, 6_500_000n);
});
