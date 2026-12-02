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
import { mandateHash } from "./mandate.ts";
import { accountBadged, agentSpending, onChainFrozen, onChainMandate, recentTransfers } from "./verify.ts";
import { grpc, mcp } from "./registry.ts";

const PORT = Number(process.env.TUGHRA_PORT ?? 4020);
const DATA = process.env.TUGHRA_DATA ?? "data";
const MAX_TIMEOUT_S = 300; // refuse sellers asking for long-lived signed payloads (they could broadcast late)
const OWNER_TOKEN = process.env.TUGHRA_OWNER_TOKEN ?? randomBytes(16).toString("hex");
// /fetch spends money, so it needs its own secret: a web page can POST to 127.0.0.1 (CORS "simple"
// request), but it can't add a custom header without a preflight we never answer.
const AGENT_TOKEN = process.env.TUGHRA_AGENT_TOKEN ?? randomBytes(16).toString("hex");

// releasing = being paid right now; unsettled = signature left our hands but the outcome is unknown,
// so the seller may still broadcast it until expiry → keep it reserved.
type Status = "paid" | "pending" | "releasing" | "unsettled" | "denied" | "cancelled" | "failed";
const RESERVED: Status[] = ["paid", "pending", "releasing", "unsettled"];
type Entry = {
  id: string; url: string; payee: string; amount: string; status: Status; at: number;
  releaseAt?: number | null; // pending: unix s for delay tier, null = waits for owner approval
  reason?: string; tx?: string; body?: unknown;
  signedAt?: number; signedUntil?: number; // window in which our signed payload could land on chain
};
type State = { frozen: boolean; entries: Entry[] };

mkdirSync(DATA, { recursive: true });
const agent = loadWallet("AGENT_WALLET_FILE");
const mandate: Mandate = JSON.parse(readFileSync(process.env.TUGHRA_MANDATE ?? "registry/mandate.json", "utf8"));
const errs = validateMandate(mandate);
if (errs.length) throw new Error(`invalid mandate: ${errs.join("; ")}`);
const reg: { tokenId: string; badge: string } = JSON.parse(readFileSync(process.env.TUGHRA_AGENT ?? "registry/agent.json", "utf8"));
const LOCAL_HASH = mandateHash(mandate);
const statePath = `${DATA}/state.json`;
const state: State = existsSync(statePath) ? JSON.parse(readFileSync(statePath, "utf8")) : { frozen: false, entries: [] };
const save = () => writeFileSync(statePath, JSON.stringify(state, null, 2));
// A crash mid-payment leaves "releasing" entries whose signature may be out there.
for (const e of state.entries) if (e.status === "releasing") Object.assign(e, { status: "unsettled", reason: "daemon restarted mid-payment", signedAt: e.signedAt ?? e.at, signedUntil: e.signedUntil ?? e.at + MAX_TIMEOUT_S });
const now = () => Math.floor(Date.now() / 1000);
const client = new Client({ accountAddress: agent.accountAddress, signer: agent.signer }, { grpcUrl: GRPC_URL, useTls: true });

// Budget view = what already left the account + what is reserved. "Already paid" is the larger of our
// ledger and the chain (the same history verifying sellers audit), so a lost or reset ledger can't
// reset the budget, and wallet-proxy indexing lag can't hide a payment we just made.
const ownerAccount: string = (await mcp("agent_of", { token_id: reg.tokenId })).owner_account;
let chainSpent = { period: 0n, total: 0n };
async function refreshSpent() {
  // shortcut: if the history read fails we keep the last value; sellers that audit still re-check. Upgrade: fail closed.
  try { chainSpent = await agentSpending(agent.address, ownerAccount, mandate); } catch { /* keep last */ }
}
function spends(except?: string): Spend[] {
  const t = now(), issued = mandate.issuedAt ? Date.parse(mandate.issuedAt) / 1000 : 0;
  const from = Math.max(periodStart(t, mandate.limits.periodSeconds), issued);
  const mine = state.entries.filter((e) => RESERVED.includes(e.status) && e.id !== except);
  const reserved = mine.filter((e) => e.status !== "paid").map((e) => ({ amount: BigInt(e.amount), at: e.at }));
  const paid = mine.filter((e) => e.status === "paid" && e.at >= issued);
  const sum = (xs: Entry[]) => xs.reduce((a, e) => a + BigInt(e.amount), 0n);
  const max = (a: bigint, b: bigint) => (a > b ? a : b);
  const P = max(sum(paid.filter((e) => e.at >= from)), chainSpent.period);
  const T = max(sum(paid), chainSpent.total);
  return [...reserved, { amount: P, at: t }, ...(T > P ? [{ amount: T - P, at: from - 1 }] : [])];
}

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
  e.status = "releasing"; save();
  return serial(async () => {
    if (state.frozen) return Object.assign(e, { status: "denied", reason: "frozen" }), save(); // frozen while waiting for the lock
    // Fail closed: sign only if the limits we enforce are exactly the ones the owner pinned on chain.
    const pinned = await onChainMandate(reg.tokenId).catch(() => null);
    if (!pinned || mandateHash(pinned) !== LOCAL_HASH) return Object.assign(e, { status: "denied", reason: pinned ? "mandate_mismatch" : "mandate_unreadable" }), save();
    if (await onChainFrozen(reg.tokenId).catch(() => true)) return Object.assign(e, { status: "denied", reason: "frozen_on_chain" }), save();
    let partial;
    try { partial = await client.createPaymentPayload(2, req); }
    catch (err) { return Object.assign(e, { status: "failed", reason: `signing: ${(err as Error).message}` }), save(); } // nothing signed left us
    Object.assign(e, { signedAt: now(), signedUntil: now() + req.maxTimeoutSeconds }); save();
    const payload = { ...partial, accepted: req, resource: { url: e.url, description: e.url, mimeType: "application/json" } };
    try {
      const r = await fetch(e.url, { headers: { "PAYMENT-SIGNATURE": encodePaymentSignatureHeader(payload as any), "X-Concordium-Badge": reg.badge }, signal: AbortSignal.timeout(100_000) });
      const body = await r.json().catch(() => null);
      const pres = r.headers.get("payment-response");
      if (r.ok && pres) Object.assign(e, { status: "paid", tx: decodePaymentResponseHeader(pres).transaction, body, at: now() });
      // We can't tell yet whether the seller broadcast it: keep it reserved until reconcile() decides from the chain.
      else Object.assign(e, { status: "unsettled", reason: `seller returned ${r.status}: ${JSON.stringify(body)}` });
    } catch (err) {
      Object.assign(e, { status: "unsettled", reason: `no seller response: ${(err as Error).message}` });
    }
    save();
  });
}

async function fetchPaid(url: string, maxAmount?: string) {
  const q = await quote(url);
  if (q.free) return { status: "free", body: q.body };
  const amount = BigInt(q.req.amount);
  const e: Entry = { id: randomUUID().slice(0, 8), url, payee: q.req.payTo, amount: q.req.amount, status: "pending", at: now() };
  await refreshSpent();
  const d = maxAmount && amount > BigInt(maxAmount)
    ? { kind: "deny" as const, reason: "over_agent_max_amount" }
    : decide(mandate, { frozen: state.frozen, spends: spends() }, { payee: e.payee, amount, payeeBadged: mandate.payees.anyBadged && await accountBadged(e.payee), now: now() });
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
  if (e.status !== "pending") return; // timer and owner approve can race; only one wins
  e.status = "releasing"; e.releaseAt = undefined; save();
  try {
    const q = await quote(e.url);
    if (q.free) return Object.assign(e, { status: "cancelled", reason: "resource became free" }), save();
    if (BigInt(q.req.amount) > BigInt(e.amount) || q.req.payTo !== e.payee) return Object.assign(e, { status: "denied", reason: "price_or_payee_changed" }), save();
    e.amount = q.req.amount; // price may have dropped
    await refreshSpent();
    const d = decide(mandate, { frozen: state.frozen, spends: spends(e.id) }, { payee: e.payee, amount: BigInt(e.amount), payeeBadged: mandate.payees.anyBadged && await accountBadged(e.payee), now: now() });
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

// Settle "unsettled" entries from the chain: if a matching agent → payee transfer landed inside the
// signature's validity window it was paid; once the window has passed without one, the signature is
// dead and the reserved budget is released.
// shortcut: matches by payee + amount + time window (the final tx hash includes the sponsor's signature,
// so we can't predict it); two identical unsettled payments in one window could swap tx links.
async function reconcile() {
  const open = state.entries.filter((e) => e.status === "unsettled");
  if (!open.length) return;
  const known = new Set(state.entries.map((e) => e.tx).filter(Boolean));
  const landed = (await recentTransfers(agent.address)).filter((t) => !known.has(t.hash));
  for (const e of open) {
    const from = (e.signedAt ?? e.at) - 10, until = (e.signedUntil ?? e.at + MAX_TIMEOUT_S) + 10;
    const hit = landed.find((t) => t.to === e.payee && t.amount === e.amount && t.at >= from && t.at <= until && !known.has(t.hash));
    if (hit) { known.add(hit.hash); Object.assign(e, { status: "paid", tx: hit.hash, reason: "reconciled from chain (seller never confirmed)" }); }
    else if (now() > until + 20) Object.assign(e, { status: "failed", reason: "signature expired without landing on chain; budget released" });
  }
  save();
}
setInterval(() => void reconcile().catch(() => {}), 15_000);

// Chain facts for the dashboard, refreshed in the background: the agent's float (= worst-case loss)
// and whether the pinned mandate still matches the one we enforce.
const chain = { agentBalance: null as string | null, mandateOnChain: null as boolean | null, frozenOnChain: null as boolean | null };
async function refreshChain() {
  try {
    chain.agentBalance = String((await grpc().getAccountInfo(agent.accountAddress)).accountAmount.microCcdAmount);
    const p = await onChainMandate(reg.tokenId);
    chain.frozenOnChain = await onChainFrozen(reg.tokenId);
    chain.mandateOnChain = !!p && mandateHash(p) === LOCAL_HASH;
    await refreshSpent();
  } catch { /* keep last known values */ }
}
void refreshChain();
setInterval(refreshChain, 15_000);

function status() {
  const L = mandate.limits, s = spends(), from = periodStart(now(), L.periodSeconds);
  const period = s.filter((x) => x.at >= from).reduce((a, x) => a + x.amount, 0n);
  const total = s.reduce((a, x) => a + x.amount, 0n);
  return {
    agent: agent.address, mandate: mandate.id, frozen: state.frozen, expiresAt: mandate.expiresAt,
    badge: reg.badge, tokenId: reg.tokenId, mandateHash: LOCAL_HASH, limits: L, tiers: mandate.tiers, payees: mandate.payees, ...chain,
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
      if (req.headers["x-agent-token"] !== AGENT_TOKEN || req.headers.origin) return send(res, 401, { error: "agent token required" });
      const { url: target, maxAmount } = JSON.parse(await body(req));
      if (typeof target !== "string" || !/^https?:\/\//.test(target)) return send(res, 400, { error: "url required" });
      if (maxAmount !== undefined && !/^\d+$/.test(String(maxAmount))) return send(res, 400, { error: "maxAmount must be microCCD digits" });
      return send(res, 200, await fetchPaid(target, maxAmount));
    }
    if (req.method === "GET" && a === "status") return send(res, 200, status());
    if (req.method === "GET" && a === "") return void res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(readFileSync(new URL("./dashboard.html", import.meta.url)));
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
  if (!process.env.TUGHRA_AGENT_TOKEN) console.log(`agent token (this run only): ${AGENT_TOKEN}`);
});

function body(req: IncomingMessage): Promise<string> {
  return new Promise((ok, fail) => { let s = ""; req.on("data", (c) => (s += c)).on("end", () => ok(s || "{}")).on("error", fail); });
}
function send(res: ServerResponse, code: number, b: unknown) {
  res.writeHead(code, { "content-type": "application/json" }).end(JSON.stringify(b));
}
