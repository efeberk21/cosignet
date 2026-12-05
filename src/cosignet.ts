// Cosignet daemon: the only holder of the agent's key. Agents ask it to fetch paid URLs;
// it pays over x402 only within the owner's mandate.
// Run: node --env-file=.env src/cosignet.ts
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { ExactConcordiumScheme as Client } from "@x402/concordium/exact/client";
import { decodePaymentRequiredHeader, decodePaymentResponseHeader, encodePaymentSignatureHeader } from "@x402/core/http";
import { EXPLORER, EXPLORER_TX, GRPC_URL, NET_NAME, NETWORK, NETWORK_LABEL, loadWallet } from "./chain.ts";
import { decide, periodStart, validateMandate, type Mandate, type Spend } from "./policy.ts";
import { MANDATE_KEY, STATUS_KEY, encodeOnChain, mandateHash } from "./mandate.ts";
import { accountBadged, agentSpending, onChainFrozen, onChainMandate, recentTransfers } from "./verify.ts";
import { grpc, mcp, simulate } from "./registry.ts";
import { AccountAddress, verifyMessageSignature } from "@concordium/web-sdk";
import { REGISTRY } from "./chain.ts";
import { dryRun, unsignedUpdate, vaultRef, vaultView, type VaultView } from "./vault-chain.ts";

const PORT = Number(process.env.COSIGNET_PORT ?? 4020);
const DATA = process.env.COSIGNET_DATA ?? "data";
const MAX_TIMEOUT_S = 300; // refuse sellers asking for long-lived signed payloads (they could broadcast late)
// Optional, for scripts and the CLI only (never shown in the console). Unset = owner actions need a console session.
const ENV_OWNER_TOKEN = process.env.COSIGNET_OWNER_TOKEN || null;
// The console has its own name (Chrome sends *.localhost to this computer), so Concordium Wallet keeps a
// connection for it apart from any other app that ran on 127.0.0.1 or localhost.
const ORIGIN = `http://cosignet.localhost:${PORT}`;
// /fetch spends money, so it needs its own secret: a web page can POST to 127.0.0.1 (CORS "simple"
// request), but it can't add a custom header without a preflight we never answer.
const AGENT_TOKEN = process.env.COSIGNET_AGENT_TOKEN ?? randomBytes(16).toString("hex");

// releasing = being paid right now; unsettled = signature left our hands but the outcome is unknown,
// so the seller may still broadcast it until expiry → keep it reserved.
type Status = "paid" | "pending" | "releasing" | "unsettled" | "denied" | "cancelled" | "failed";
const RESERVED: Status[] = ["paid", "pending", "releasing", "unsettled"];
type Entry = {
  id: string; url: string; payee: string; amount: string; status: Status; at: number;
  releaseAt?: number | null; // pending: unix s for delay tier, null = waits for owner approval
  reason?: string; tx?: string; body?: unknown;
  signedAt?: number; signedUntil?: number; // window in which our signed payload could land on chain
  decision?: "allow" | "delay" | "require_approval" | "deny"; mandateHash?: string; // audit trail
};
type State = { frozen: boolean; entries: Entry[] };

mkdirSync(DATA, { recursive: true });
const agent = loadWallet("AGENT_WALLET_FILE");
const reg: { tokenId: string; badge: string } = JSON.parse(readFileSync(process.env.COSIGNET_AGENT ?? "registry/agent.json", "utf8"));

// The mandate is read from the chain, never from a local file: the owner edits it on chain (dashboard +
// Concordium Wallet, or the pin CLI) and the signer adopts each new version.
async function readPinned(): Promise<{ m: Mandate } | { reason: string }> {
  const m = await onChainMandate(reg.tokenId).catch(() => undefined);
  if (m === undefined) return { reason: "mandate_unreadable" };
  if (!m) return { reason: "no_mandate" };
  if (validateMandate(m).length || m.agent !== agent.address) return { reason: "mandate_invalid" };
  return { m };
}
const first = await readPinned();
if ("reason" in first) throw new Error(`cannot start: on-chain mandate for token ${reg.tokenId}: ${first.reason}`);
let mandate: Mandate = first.m;
let HASH = mandateHash(mandate);
let mandateProblem: string | null = null; // set while the chain holds no usable mandate → every payment is refused
// Re-read the chain's mandate. problem = why we can't pay now; changed = a new version was adopted.
async function syncMandate(): Promise<{ problem: string | null; changed: boolean }> {
  const r = await readPinned();
  if ("reason" in r) { if (r.reason !== "mandate_unreadable") mandateProblem = r.reason; return { problem: r.reason, changed: false }; }
  mandateProblem = null;
  const h = mandateHash(r.m);
  if (h === HASH) return { problem: null, changed: false };
  console.log(`adopted on-chain mandate ${r.m.id} v${r.m.version} (${h.slice(0, 12)}…)`);
  mandate = r.m; HASH = h;
  return { problem: null, changed: true };
}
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
// false = the chain history couldn't be read; callers deciding a payment then refuse (fail closed).
async function refreshSpent(): Promise<boolean> {
  try { chainSpent = await agentSpending(agent.address, ownerAccount, mandate); return true; } catch { return false; }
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
  if (!req) throw new Error("seller offers no CCD exact payment on this Concordium network");
  if (req.maxTimeoutSeconds > MAX_TIMEOUT_S) throw new Error(`seller maxTimeoutSeconds ${req.maxTimeoutSeconds} > ${MAX_TIMEOUT_S}`);
  return { free: false as const, req };
}

// Sign at the moment of payment only, then retry the request with the payment attached.
async function pay(e: Entry, req: any) {
  e.status = "releasing"; save();
  return serial(async () => {
    if (state.frozen) return Object.assign(e, { status: "denied", reason: "frozen" }), save(); // frozen while waiting for the lock
    // Fail closed: sign only if the mandate this payment was decided under is still the one pinned on chain.
    const sync = await syncMandate();
    if (sync.problem || sync.changed) return Object.assign(e, { status: "denied", reason: sync.problem ?? "mandate_changed" }), save();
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
  const e: Entry = { id: randomUUID().slice(0, 8), url, payee: q.req.payTo, amount: q.req.amount, status: "pending", at: now(), mandateHash: HASH };
  const payeeBadged = mandate.payees.anyBadged && await accountBadged(e.payee);
  const fresh = await refreshSpent();
  // No await from here to push(): concurrent requests must each see the others' reservations.
  const d = maxAmount && amount > BigInt(maxAmount) ? { kind: "deny" as const, reason: "over_agent_max_amount" }
    : mandateProblem ? { kind: "deny" as const, reason: mandateProblem }
    : !fresh ? { kind: "deny" as const, reason: "spending_unreadable" }
    : decide(mandate, { frozen: state.frozen, spends: spends() }, { payee: e.payee, amount, payeeBadged, now: now() });
  e.decision = d.kind;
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
    const payeeBadged = mandate.payees.anyBadged && await accountBadged(e.payee);
    if (mandateProblem) return Object.assign(e, { status: "denied", reason: mandateProblem }), save();
    if (!(await refreshSpent())) return Object.assign(e, { status: "denied", reason: "spending_unreadable" }), save();
    // No await between this decision and pay() marking the entry: it stays "releasing" (= reserved) throughout.
    const d = decide(mandate, { frozen: state.frozen, spends: spends(e.id) }, { payee: e.payee, amount: BigInt(e.amount), payeeBadged, now: now() });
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
// and whether the chain holds a usable mandate (adopting a new version if the owner re-pinned it).
const chain = { agentBalance: null as string | null, mandateOnChain: null as boolean | null, frozenOnChain: null as boolean | null, vault: null as (VaultView & { address: string }) | null };
const VAULT = vaultRef()?.index ? vaultRef() : null; // registry/vault.json, written by `npm run vault init`
async function refreshChain() {
  try {
    chain.agentBalance = String((await grpc().getAccountInfo(agent.accountAddress)).accountAmount.microCcdAmount);
    await syncMandate();
    chain.frozenOnChain = await onChainFrozen(reg.tokenId);
    chain.mandateOnChain = !mandateProblem;
    if (VAULT) { const v = await vaultView(VAULT); chain.vault = { ...v, limits: { ...v.limits, period_seconds: Number(v.limits.period_seconds) }, address: `<${VAULT.index},${VAULT.subindex}>` }; }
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
    network: { name: NET_NAME, label: NETWORK_LABEL, caip2: NETWORK, explorer: EXPLORER },
    badge: reg.badge, tokenId: reg.tokenId, owner: ownerAccount, mandateHash: HASH, mandateDoc: mandate, mandateProblem, limits: L, tiers: mandate.tiers, payees: mandate.payees, ...chain,
    periodRemaining: String(BigInt(L.perPeriod) - period), totalRemaining: String(BigInt(L.total) - total),
    pending: state.entries.filter((e) => e.status === "pending").map(view),
    recent: state.entries.slice(-10).reverse().map(view),
  };
}

const view = (e: Entry) => ({ ...e, explorer: e.tx ? EXPLORER_TX(e.tx) : undefined });

// Audit log: every request the agent made, the policy decision and its reason, the outcome, the mandate
// it was decided under and the on-chain transaction. Content bodies are left out.
const AUDIT_COLS = ["id", "time", "url", "payee", "amountMicroCcd", "decision", "status", "reason", "tx", "explorer", "mandateHash"] as const;
const auditRows = () => state.entries.map((e) => ({
  id: e.id, time: new Date(e.at * 1000).toISOString(), url: e.url, payee: e.payee, amountMicroCcd: e.amount,
  decision: e.decision ?? "", status: e.status, reason: e.reason ?? "", tx: e.tx ?? "", explorer: e.tx ? EXPLORER_TX(e.tx) : "", mandateHash: e.mandateHash ?? "",
}));
const csvCell = (v: string) => (/[",\n\r]/.test(v) ? `"${v.replaceAll('"', '""')}"` : /^[=+\-@]/.test(v) ? `'${v}` : v); // quoting + no spreadsheet formulas
function audit(res: ServerResponse, format: string | null) {
  const rows = auditRows();
  if (format === "csv") {
    const csv = [AUDIT_COLS.join(","), ...rows.map((r) => AUDIT_COLS.map((c) => csvCell(r[c])).join(","))].join("\r\n") + "\r\n";
    return void res.writeHead(200, { "content-type": "text/csv; charset=utf-8", "content-disposition": 'attachment; filename="cosignet-audit.csv"' }).end(csv);
  }
  res.writeHead(200, { "content-type": "application/json", "content-disposition": 'attachment; filename="cosignet-audit.json"' })
    .end(JSON.stringify({ agent: agent.address, badge: reg.badge, tokenId: reg.tokenId, mandate: mandate.id, mandateHash: HASH, exportedAt: new Date().toISOString(), entries: rows }, null, 2));
}

// ── Owner transactions signed in Concordium Wallet ─────────────────────────────────────────────────
// The signer never holds the owner key. It only prepares an unsigned registry update (via the hosted
// registry MCP), dry-runs it, and the dashboard hands it to the owner's browser wallet to sign.
const MAX_VALUE_BYTES = 478; // setMetadata fails to parse larger values (probed 2 Dec)
async function unsignedSetMetadata(key: string, value: Buffer) {
  const b = await mcp("build_set_metadata", { token_id: reg.tokenId, key, value_hex: value.toString("hex"), sender: ownerAccount });
  const sim = await simulate({ accountAddress: AccountAddress.fromBase58(ownerAccount) } as any, b);
  if (!sim.ok) throw new Error(`the registry would reject this update: ${(sim.reason as any)?.rejectReason ?? "rejected"}`);
  return { sender: ownerAccount, contract: { index: Number(REGISTRY.index), subindex: Number(REGISTRY.subindex) }, receiveName: b.receive_name as string, parameterHex: b.parameter_hex as string, energy: Number(b.suggested_energy) * 2 };
}

// The owner's edit → the next mandate version. Identity, agent, asset and period length stay fixed.
const isoSeconds = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
function nextMandate(p: any): Mandate {
  const allow: string[] = Array.isArray(p?.payees?.allow) ? p.payees.allow.map((x: unknown) => String(x).trim()).filter(Boolean) : [];
  for (const a of allow) try { AccountAddress.fromBase58(a); } catch { throw new Error(`not a Concordium account address: ${a}`); }
  const exp = Date.parse(p?.expiresAt);
  if (!(exp > Date.now())) throw new Error("expiresAt must be a future date");
  if (!Number.isSafeInteger(p?.tiers?.delaySeconds)) throw new Error("delaySeconds must be a whole number");
  const m: Mandate = {
    id: mandate.id, version: mandate.version + 1, agent: agent.address, asset: "CCD",
    limits: { perPayment: String(p?.limits?.perPayment), perPeriod: String(p?.limits?.perPeriod), periodSeconds: mandate.limits.periodSeconds, total: String(p?.limits?.total) },
    payees: { allow, anyBadged: p?.payees?.anyBadged === true },
    tiers: { instantMax: String(p?.tiers?.instantMax), delayMax: String(p?.tiers?.delayMax), delaySeconds: p.tiers.delaySeconds },
    expiresAt: isoSeconds(exp),
    issuedAt: p?.resetBudgets || !mandate.issuedAt ? isoSeconds(Date.now()) : mandate.issuedAt, // a new issuedAt restarts budget counting
  };
  const errs = validateMandate(m);
  if (errs.length) throw new Error(errs.join("; "));
  if (encodeOnChain(m).length > MAX_VALUE_BYTES) throw new Error(`mandate too large for registry metadata (${encodeOnChain(m).length} > ${MAX_VALUE_BYTES} bytes): shorten the allow list`);
  return m;
}

// Who may approve, decline and pause. The console opens a session in one of two ways:
//  1. the owner account signs a one-time message in Concordium Wallet (checked against its keys on chain), or
//  2. the one-time pairing link the signer prints when it starts (for a browser without the wallet).
// Scripts may use COSIGNET_OWNER_TOKEN instead. Sessions live in memory only: a restart locks the console.
// None of this can move money beyond the mandate: approvals still pass every budget check, and the on-chain
// rules, kill switch and vault need the owner's wallet signature.
const SESSION_MS = 12 * 3600_000, CHALLENGE_MS = 5 * 60_000, MAX_CHALLENGES = 20;
const sessions = new Map<string, number>(); // session token → expires (ms)
const challenges = new Map<string, number>(); // exact message the wallet signs → expires (ms)
let pairCode = randomBytes(16).toString("hex");
const same = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
const fromConsole = (req: IncomingMessage) => req.headers.origin === ORIGIN; // the console page itself, nothing else
const noForeignOrigin = (req: IncomingMessage) => !req.headers.origin || fromConsole(req); // CLI/scripts send none
function sweep() {
  const now = Date.now();
  for (const [k, exp] of sessions) if (exp <= now) sessions.delete(k);
  for (const [k, exp] of challenges) if (exp <= now) challenges.delete(k);
}
function owner(req: IncomingMessage) {
  const t = req.headers["x-owner-token"];
  if (typeof t !== "string" || !t || !noForeignOrigin(req)) return false;
  sweep();
  return (ENV_OWNER_TOKEN !== null && same(t, ENV_OWNER_TOKEN)) || sessions.has(t);
}
function openSession() {
  const token = randomBytes(24).toString("hex"), expires = Date.now() + SESSION_MS;
  sessions.set(token, expires);
  return { token, expiresAt: new Date(expires).toISOString() };
}
function newChallenge() {
  sweep();
  if (challenges.size >= MAX_CHALLENGES) return null;
  const until = new Date(Date.now() + CHALLENGE_MS).toISOString().replace(/\.\d{3}Z$/, "Z");
  const message = [
    `Cosignet: unlock owner actions for agent #${reg.tokenId} at ${ORIGIN}`,
    "Approve, decline and pause payments from this browser for 12 hours.",
    "Nothing is sent to the chain and no fee is charged.",
    `Valid until ${until} · code ${randomBytes(12).toString("hex")}`,
  ].join("\n");
  challenges.set(message, Date.now() + CHALLENGE_MS);
  return message;
}
// verifyAccountSignature counts keys with Number(), so "0" and "00" would count twice: accept canonical indices only.
const canonical = (o: unknown): o is Record<string, Record<string, string>> => !!o && typeof o === "object" &&
  Object.entries(o).every(([k, v]) => /^(0|[1-9]\d{0,2})$/.test(k) && !!v && typeof v === "object" &&
    Object.entries(v).every(([i, sig]) => /^(0|[1-9]\d{0,2})$/.test(i) && typeof sig === "string" && /^[0-9a-f]{128}$/i.test(sig)));
async function walletSession(message: unknown, signature: unknown) {
  if (typeof message !== "string" || !challenges.has(message)) return { error: "expired" };
  const live = (challenges.get(message) ?? 0) > Date.now();
  challenges.delete(message); // one use, even when the signature is wrong
  if (!live) return { error: "expired" };
  if (!canonical(signature)) return { error: "not_owner" };
  const info = await grpc().getAccountInfo(AccountAddress.fromBase58(ownerAccount));
  if (!(await verifyMessageSignature(message, signature, info).catch(() => false))) return { error: "not_owner" };
  return openSession();
}
function pairSession(code: unknown) {
  if (typeof code !== "string" || !same(code, pairCode)) return null;
  pairCode = randomBytes(16).toString("hex"); // one use; the next one is printed for another browser
  console.log(`pairing link used. Next one-time link: ${ORIGIN}/#pair=${pairCode}`);
  return openSession();
}

createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", `http://127.0.0.1:${PORT}`);
  const [, a, b, id] = url.pathname.split("/");
  // Only this computer's names for the signer: a web page that rebinds its own domain to 127.0.0.1 is refused.
  const host = req.headers.host ?? "";
  if (![`127.0.0.1:${PORT}`, `localhost:${PORT}`, `cosignet.localhost:${PORT}`].includes(host)) return send(res, 421, { error: "unknown host" });
  // One address for the console, so the wallet connection and the session are both kept for it.
  if (`http://${host}` !== ORIGIN && req.method === "GET" && a === "") return void res.writeHead(302, { location: `${ORIGIN}/` }).end();
  try {
    if (req.method === "POST" && a === "fetch") {
      if (req.headers["x-agent-token"] !== AGENT_TOKEN || req.headers.origin) return send(res, 401, { error: "agent token required" });
      const { url: target, maxAmount } = JSON.parse(await body(req));
      if (typeof target !== "string" || !/^https?:\/\//.test(target)) return send(res, 400, { error: "url required" });
      if (maxAmount !== undefined && !/^\d+$/.test(String(maxAmount))) return send(res, 400, { error: "maxAmount must be microCCD digits" });
      return send(res, 200, await fetchPaid(target, maxAmount));
    }
    if (req.method === "GET" && a === "status") return send(res, 200, status());
    if (req.method === "GET" && a === "audit") return audit(res, url.searchParams.get("format"));
    if (req.method === "GET" && a === "") return void res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" }).end(readFileSync(new URL("./dashboard.html", import.meta.url)));
    if (req.method === "GET" && a === "vendor" && b === "concordium.web.min.js") {
      // The Concordium web SDK, served from our own node_modules (no CDN on the owner's console).
      return void res.writeHead(200, { "content-type": "text/javascript; charset=utf-8", "cache-control": "max-age=86400" })
        .end(readFileSync(new URL("../node_modules/@concordium/web-sdk/lib/min/concordium.web.min.js", import.meta.url)));
    }
    if (req.method === "POST" && a === "chain") {
      // Unsigned payloads only: harmless without the owner's wallet signature. Still refuse other web pages.
      if (!noForeignOrigin(req)) return send(res, 403, { error: "foreign origin" });
      if (b === "refresh") { await refreshChain(); return send(res, 200, status()); }
      const p = JSON.parse(await body(req));
      if (b === "build" && id === "status") return send(res, 200, await unsignedSetMetadata(STATUS_KEY, Buffer.from(p.frozen ? "frozen" : "active")));
      if (b === "build" && id === "vault") {
        // Owner's vault actions, signed in the wallet: freeze / unfreeze refills, or deposit CCD.
        if (!VAULT) return send(res, 400, { error: "no vault (run npm run vault deploy + init)" });
        const [entry, json, micro] = p.action === "deposit" ? ["deposit", undefined, BigInt(/^\d+$/.test(String(p.microCcd)) ? p.microCcd : 0)]
          : p.action === "freeze" || p.action === "unfreeze" ? ["setFrozen", p.action === "freeze", 0n] : [null, null, 0n];
        if (!entry) return send(res, 400, { error: "action must be freeze, unfreeze or deposit" });
        if (entry === "deposit" && micro <= 0n) return send(res, 400, { error: "deposit amount required" });
        const d = await dryRun(VAULT, ownerAccount, entry, json, micro);
        if (!d.ok) return send(res, 400, { error: `the vault would refuse: ${d.error}` });
        return send(res, 200, { sender: ownerAccount, ...unsignedUpdate(VAULT, entry, json, d.energy, micro) });
      }
      if (b === "build" && id === "mandate") {
        let m: Mandate;
        try { m = nextMandate(p); } catch (err) { return send(res, 400, { error: (err as Error).message }); }
        return send(res, 200, { ...(await unsignedSetMetadata(MANDATE_KEY, encodeOnChain(m))), mandate: m, mandateHash: mandateHash(m) });
      }
    }
    if (req.method === "POST" && a === "owner" && ["local", "challenge", "session", "pair", "logout"].includes(b)) {
      // Only the console page opens or closes sessions.
      if (!fromConsole(req)) return send(res, 403, { error: "foreign origin" });
      // The console on this computer opens a session by itself: only a page served from 127.0.0.1:PORT
      // (or a program on this machine, which could read the agent key anyway) can send this Origin.
      if (b === "local") return send(res, 200, openSession());
      if (b === "challenge") {
        const message = newChallenge();
        return message ? send(res, 200, { account: ownerAccount, message }) : send(res, 429, { error: "too many unlock attempts, try again in a few minutes" });
      }
      const p = JSON.parse((await body(req)) || "{}");
      if (b === "logout") { if (typeof req.headers["x-owner-token"] === "string") sessions.delete(req.headers["x-owner-token"]); return send(res, 200, { ok: true }); }
      if (b === "pair") { const r = pairSession(p.code); return r ? send(res, 200, r) : send(res, 401, { error: "pairing link already used or from an earlier run" }); }
      const r = await walletSession(p.message, p.signature);
      return "token" in r ? send(res, 200, r) : send(res, 401, { error: r.error === "expired" ? "unlock request expired" : "signature is not from the owner account" });
    }
    if (req.method === "POST" && a === "owner") {
      if (!owner(req)) return send(res, 401, { error: "owner token required" });
      if (b === "check") return send(res, 200, { ok: true, expiresAt: sessions.has(String(req.headers["x-owner-token"])) ? new Date(sessions.get(String(req.headers["x-owner-token"]))!).toISOString() : null }); // changes nothing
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
  console.log(`cosignet: agent ${agent.address}, mandate ${mandate.id}, http://127.0.0.1:${PORT}`);
  console.log(`owner console: ${ORIGIN}/  (unlock with Concordium Wallet, or open this one-time link: ${ORIGIN}/#pair=${pairCode})`);
  if (!process.env.COSIGNET_AGENT_TOKEN) console.log(`agent token (this run only): ${AGENT_TOKEN}`);
});

function body(req: IncomingMessage): Promise<string> {
  return new Promise((ok, fail) => { let s = ""; req.on("data", (c) => (s += c)).on("end", () => ok(s || "{}")).on("error", fail); });
}
function send(res: ServerResponse, code: number, b: unknown) {
  res.writeHead(code, { "content-type": "application/json" }).end(JSON.stringify(b));
}
