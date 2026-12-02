// Tughra daemon: the only holder of the agent's key. Agents ask it to fetch paid URLs;
// it pays over x402 only within the owner's mandate.
// Run: node --env-file=.env src/tughra.ts
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { randomBytes, randomUUID } from "node:crypto";
import { ExactConcordiumScheme as Client } from "@x402/concordium/exact/client";
import { decodePaymentRequiredHeader, decodePaymentResponseHeader, encodePaymentSignatureHeader } from "@x402/core/http";
import { EXPLORER_TX, GRPC_URL, NETWORK, loadWallet } from "./chain.ts";
import { decide, periodStart, validateMandate, type Mandate, type Spend } from "./policy.ts";

const PORT = Number(process.env.TUGHRA_PORT ?? 4020);
const DATA = process.env.TUGHRA_DATA ?? "data";
const MAX_TIMEOUT_S = 300; // refuse sellers asking for long-lived signed payloads (they could broadcast late)
const OWNER_TOKEN = process.env.TUGHRA_OWNER_TOKEN ?? randomBytes(16).toString("hex");

type Status = "paid" | "pending" | "denied" | "cancelled" | "failed";
type Entry = {
  id: string; url: string; payee: string; amount: string; status: Status; at: number;
  releaseAt?: number | null; // pending: unix s for delay tier, null = waits for owner approval
  reason?: string; tx?: string; body?: unknown;
};
type State = { frozen: boolean; entries: Entry[] };

mkdirSync(DATA, { recursive: true });
const agent = loadWallet("AGENT_WALLET_FILE");
const mandate: Mandate = JSON.parse(readFileSync(`${DATA}/mandate.json`, "utf8"));
const errs = validateMandate(mandate);
if (errs.length) throw new Error(`invalid mandate: ${errs.join("; ")}`);
const statePath = `${DATA}/state.json`;
const state: State = existsSync(statePath) ? JSON.parse(readFileSync(statePath, "utf8")) : { frozen: false, entries: [] };
const save = () => writeFileSync(statePath, JSON.stringify(state, null, 2));
const now = () => Math.floor(Date.now() / 1000);
const client = new Client({ accountAddress: agent.accountAddress, signer: agent.signer }, { grpcUrl: GRPC_URL, useTls: true });

// Paid and pending (reserved) entries count against the budget.
const spends = (except?: string): Spend[] =>
  state.entries.filter((e) => (e.status === "paid" || e.status === "pending") && e.id !== except)
    .map((e) => ({ amount: BigInt(e.amount), at: e.at }));

// One signature at a time: Concordium nonces are sequential.
let lock: Promise<unknown> = Promise.resolve();
const serial = <T>(fn: () => Promise<T>): Promise<T> => { const p = lock.then(fn, fn); lock = p.catch(() => {}); return p; };

async function quote(url: string) {
  const r = await fetch(url);
  if (r.status !== 402) return { free: true as const, status: r.status, body: await r.json().catch(() => null) };
  const header = r.headers.get("payment-required");
  const pr = header ? decodePaymentRequiredHeader(header) : await r.json();
  const req = pr.accepts.find((a: any) => a.scheme === "exact" && a.network === NETWORK && (a.asset ?? "CCD").toUpperCase() === "CCD");
  if (!req) throw new Error("seller offers no CCD exact payment on Concordium testnet");
  if (req.maxTimeoutSeconds > MAX_TIMEOUT_S) throw new Error(`seller maxTimeoutSeconds ${req.maxTimeoutSeconds} > ${MAX_TIMEOUT_S}`);
  return { free: false as const, req };
}

// Sign at the moment of payment only, then retry the request with the payment attached.
async function pay(e: Entry, req: any) {
  return serial(async () => {
    const partial = await client.createPaymentPayload(2, req);
    const payload = { ...partial, accepted: req, resource: { url: e.url, description: e.url, mimeType: "application/json" } };
    const r = await fetch(e.url, { headers: { "PAYMENT-SIGNATURE": encodePaymentSignatureHeader(payload as any) } });
    const body = await r.json().catch(() => null);
    const pres = r.headers.get("payment-response");
    if (r.ok && pres) Object.assign(e, { status: "paid", tx: decodePaymentResponseHeader(pres).transaction, body, at: now() });
    else Object.assign(e, { status: "failed", reason: `seller returned ${r.status}: ${JSON.stringify(body)}` });
    save();
  });
}

async function fetchPaid(url: string, maxAmount?: string) {
  const q = await quote(url);
  if (q.free) return { status: "free", body: q.body };
  const amount = BigInt(q.req.amount);
  const e: Entry = { id: randomUUID().slice(0, 8), url, payee: q.req.payTo, amount: q.req.amount, status: "pending", at: now() };
  const d = maxAmount && amount > BigInt(maxAmount)
    ? { kind: "deny" as const, reason: "over_agent_max_amount" }
    : decide(mandate, { frozen: state.frozen, spends: spends() }, { payee: e.payee, amount, payeeBadged: false, now: now() }); // shortcut: payeeBadged=false until registry lookup lands (Sat)
  state.entries.push(e);
  if (d.kind === "deny") Object.assign(e, { status: "denied", reason: d.reason });
  else if (d.kind === "delay") e.releaseAt = d.releaseAt;
  else if (d.kind === "require_approval") e.releaseAt = null;
  save();
  if (d.kind === "allow") await pay(e, q.req);
  return view(e);
}

// Release a queued payment: fresh quote, re-check policy (tiers already satisfied), then pay.
async function release(e: Entry) {
  e.releaseAt = undefined; // stop the timer picking it up twice
  try {
    const q = await quote(e.url);
    if (q.free) return Object.assign(e, { status: "cancelled", reason: "resource became free" }), save();
    if (BigInt(q.req.amount) > BigInt(e.amount) || q.req.payTo !== e.payee) return Object.assign(e, { status: "denied", reason: "price_or_payee_changed" }), save();
    const d = decide(mandate, { frozen: state.frozen, spends: spends(e.id) }, { payee: e.payee, amount: BigInt(e.amount), payeeBadged: false, now: now() });
    if (d.kind === "deny") return Object.assign(e, { status: "denied", reason: d.reason }), save();
    await pay(e, q.req);
  } catch (err) {
    Object.assign(e, { status: "failed", reason: (err as Error).message }); save();
  }
}

setInterval(() => {
  if (state.frozen) return;
  for (const e of state.entries) if (e.status === "pending" && e.releaseAt && e.releaseAt <= now()) void release(e);
}, 1000);

function status() {
  const L = mandate.limits, s = spends(), from = periodStart(now(), L.periodSeconds);
  const period = s.filter((x) => x.at >= from).reduce((a, x) => a + x.amount, 0n);
  const total = s.reduce((a, x) => a + x.amount, 0n);
  return {
    agent: agent.address, mandate: mandate.id, frozen: state.frozen, expiresAt: mandate.expiresAt,
    periodRemaining: String(BigInt(L.perPeriod) - period), totalRemaining: String(BigInt(L.total) - total),
    pending: state.entries.filter((e) => e.status === "pending").map(view),
    recent: state.entries.slice(-10).reverse().map(view),
  };
}

const view = (e: Entry) => ({ ...e, explorer: e.tx ? EXPLORER_TX(e.tx) : undefined });

function owner(req: IncomingMessage) {
  const origin = req.headers.origin;
  return req.headers["x-owner-token"] === OWNER_TOKEN && (!origin || origin === `http://127.0.0.1:${PORT}`);
}

createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", `http://127.0.0.1:${PORT}`);
  const [, a, b, id] = url.pathname.split("/");
  try {
    if (req.method === "POST" && a === "fetch") {
      const { url: target, maxAmount } = JSON.parse(await body(req));
      if (typeof target !== "string" || !/^https?:\/\//.test(target)) return send(res, 400, { error: "url required" });
      return send(res, 200, await fetchPaid(target, maxAmount));
    }
    if (req.method === "GET" && a === "status") return send(res, 200, status());
    if (req.method === "POST" && a === "owner") {
      if (!owner(req)) return send(res, 401, { error: "owner token required" });
      if (b === "freeze") { state.frozen = true; for (const e of state.entries) if (e.status === "pending") Object.assign(e, { status: "cancelled", reason: "frozen" }); save(); return send(res, 200, status()); }
      if (b === "unfreeze") { state.frozen = false; save(); return send(res, 200, status()); }
      const e = state.entries.find((x) => x.id === id && x.status === "pending");
      if (!e) return send(res, 404, { error: "no pending entry with that id" });
      if (b === "cancel") { Object.assign(e, { status: "cancelled", reason: "owner" }); save(); return send(res, 200, view(e)); }
      if (b === "approve") { await release(e); return send(res, 200, view(e)); }
    }
    send(res, 404, { error: "not found" });
  } catch (err) {
    send(res, 500, { error: (err as Error).message });
  }
}).listen(PORT, "127.0.0.1", () => {
  console.log(`tughra: agent ${agent.address}, mandate ${mandate.id}, http://127.0.0.1:${PORT}`);
  if (!process.env.TUGHRA_OWNER_TOKEN) console.log(`owner token (this run only): ${OWNER_TOKEN}`);
});

function body(req: IncomingMessage): Promise<string> {
  return new Promise((ok, fail) => { let s = ""; req.on("data", (c) => (s += c)).on("end", () => ok(s || "{}")).on("error", fail); });
}
function send(res: ServerResponse, code: number, b: unknown) {
  res.writeHead(code, { "content-type": "application/json" }).end(JSON.stringify(b));
}
