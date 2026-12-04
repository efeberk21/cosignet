// What anyone can check about a paying agent from the chain alone: badge, agent wallet, the on-chain
// Cosignet mandate, the owner's on-chain kill switch, and the agent's actual spending history.
// Registry reads go through Concordium's hosted Agent Registry MCP; history through the wallet-proxy.
// Used by sellers before settling (verifyPayer) and by the Cosignet signer before signing.
import { mcp } from "./registry.ts";
import { MANDATE_KEY, STATUS_KEY, decodeOnChain, mandateHash } from "./mandate.ts";
import { periodStart, type Mandate } from "./policy.ts";
import { REGISTRY } from "./chain.ts";

const WALLET_PROXY = process.env.WALLET_PROXY_URL ?? "https://wallet-proxy.testnet.concordium.com";

export type Verdict =
  | { ok: true; mandate: Mandate; badge: string; spent: { period: string; total: string } }
  | { ok: false; reason: string };

// Badge validity (card fetch + hash) changes rarely; cache it briefly. Mandate, status and spending are always re-read.
const badgeCache = new Map<string, { at: number; valid: boolean }>();
async function badgeValid(id: string): Promise<boolean> {
  const hit = badgeCache.get(id);
  if (hit && Date.now() - hit.at < 30_000) return hit.valid;
  const r = await mcp("check_badge", { id });
  // A badge id returns {badge_valid}; an account returns {summary:{valid}} over the agents it OWNS.
  // shortcut: a payee counts as badged only if it owns a valid agent NFT (not if it's only an agent wallet). Upgrade: reverse wallet lookup via the indexer.
  const valid = r?.summary ? r.summary.valid > 0 : r?.badge_valid === true;
  badgeCache.set(id, { at: Date.now(), valid });
  return valid;
}

export async function onChainMandate(tokenId: string): Promise<Mandate | null> {
  const md = await mcp("get_metadata", { token_id: tokenId, key: MANDATE_KEY });
  return md?.value_hex ? decodeOnChain(Buffer.from(md.value_hex, "hex")) : null;
}

// The owner's kill switch: metadata cosignet.status = "frozen" stops every verifying seller,
// even if the Cosignet signer itself is compromised.
export async function onChainFrozen(tokenId: string): Promise<boolean> {
  const md = await mcp("get_metadata", { token_id: tokenId, key: STATUS_KEY });
  return md?.value_text === "frozen";
}

// The agent's real spending from the chain: every CCD that left the account (any transaction type:
// transfer, transfer with memo, contract call…, via the wallet-proxy's net `subtotal`, fees excluded),
// except money sent back to the owner (float sweeps). Period = current UTC window; total = since mandate.issuedAt.
export async function agentSpending(agent: string, owner: string, m: Mandate, now = Date.now() / 1000) {
  const since = m.issuedAt ? Date.parse(m.issuedAt) / 1000 : 0;
  const from = Math.max(periodStart(now, m.limits.periodSeconds), since); // same rule as policy.decide
  let period = 0n, total = 0n, cursor: number | undefined;
  for (let page = 0; page < 20; page++) { // shortcut: caps at 20k transactions, far beyond any mandate period
    const q = new URLSearchParams({ limit: "1000", order: "descending", ...(cursor ? { from: String(cursor) } : {}) });
    const r = await fetch(`${WALLET_PROXY}/v1/accTransactions/${agent}?${q}`, { signal: AbortSignal.timeout(15_000) });
    if (!r.ok) throw new Error(`wallet-proxy ${r.status}`);
    const { transactions } = (await r.json()) as { transactions: any[] };
    for (const t of transactions) {
      if (t.blockTime < since) return { period, total };
      const out = -BigInt(t.subtotal ?? "0"); // negative subtotal = CCD left the account; failed txs move nothing
      if (out <= 0n || t.details?.transferDestination === owner) continue;
      total += out;
      if (t.blockTime >= from) period += out;
    }
    if (transactions.length < 1000) break;
    cursor = transactions.at(-1).id;
  }
  return { period, total };
}

// Recent successful outgoing CCD transfers of an account (newest first).
export async function recentTransfers(account: string, limit = 200) {
  const r = await fetch(`${WALLET_PROXY}/v1/accTransactions/${account}?limit=${limit}&order=descending`, { signal: AbortSignal.timeout(15_000) });
  if (!r.ok) throw new Error(`wallet-proxy ${r.status}`);
  const { transactions } = (await r.json()) as { transactions: any[] };
  return transactions
    .filter((t) => t.details?.type === "transfer" && t.details.outcome === "success" && t.details.transferSource === account)
    .map((t) => ({ hash: t.transactionHash as string, to: t.details.transferDestination as string, amount: String(t.details.transferAmount), at: t.blockTime as number }));
}

// Seller side: is `payer` the wallet of a valid, badged, unfrozen agent whose on-chain mandate allows
// paying `amount` microCCD to `payee` right now, given what the agent has already spent on chain?
export async function verifyPayer(a: { badge: string; payer: string; payee: string; amount: bigint; payeeBadged?: boolean; now?: number; audit?: boolean }): Promise<Verdict> {
  const now = a.now ?? Date.now() / 1000;
  const parsed = await mcp("parse_token_address", { token_address: a.badge }).catch(() => null);
  const tokenId = String(parsed?.token_id ?? "");
  if (!tokenId || BigInt(parsed?.contract_index ?? -1) !== REGISTRY.index) return { ok: false, reason: "badge_not_in_trusted_registry" };
  const ag = await mcp("agent_of", { token_id: tokenId });
  if (!ag) return { ok: false, reason: "agent_not_found" };
  if (ag.status !== "Active") return { ok: false, reason: "agent_revoked" };
  if (ag.agent_wallet !== a.payer) return { ok: false, reason: "payer_is_not_agent_wallet" };
  if (ag.owner_account === a.payer) return { ok: false, reason: "agent_owns_its_own_registry_entry" }; // it could rewrite its own limits
  if (!(await badgeValid(a.badge))) return { ok: false, reason: "badge_invalid" };
  if (await onChainFrozen(tokenId)) return { ok: false, reason: "frozen_on_chain" };
  const m = await onChainMandate(tokenId);
  if (!m) return { ok: false, reason: "no_mandate" };
  if (m.agent !== a.payer) return { ok: false, reason: "mandate_for_other_agent" };
  if (now >= Date.parse(m.expiresAt) / 1000) return { ok: false, reason: "mandate_expired" };
  if (a.amount > BigInt(m.limits.perPayment)) return { ok: false, reason: "over_mandate_per_payment" };
  if (!(m.payees.allow.includes(a.payee) || (m.payees.anyBadged && a.payeeBadged))) return { ok: false, reason: "payee_not_in_mandate" };
  // Independent audit: don't take the signer's word for the budgets.
  if (a.audit === false) return { ok: true, mandate: m, badge: a.badge, spent: { period: "unchecked", total: "unchecked" } };
  const spent = await agentSpending(a.payer, ag.owner_account, m, now);
  if (spent.period + a.amount > BigInt(m.limits.perPeriod)) return { ok: false, reason: "over_period_budget_on_chain" };
  if (spent.total + a.amount > BigInt(m.limits.total)) return { ok: false, reason: "over_total_budget_on_chain" };
  return { ok: true, mandate: m, badge: a.badge, spent: { period: String(spent.period), total: String(spent.total) } };
}

// Does this account own a valid badge? (payee rule "anyBadged")
export const accountBadged = (account: string) => badgeValid(account).catch(() => false);

export { mandateHash };
