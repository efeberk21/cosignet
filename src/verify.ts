// What anyone can check about a paying agent from the chain alone (via Concordium's hosted
// Agent Registry MCP): badge, agent wallet, and the on-chain Tughra mandate.
// Used by sellers before settling (verifyPayer) and by the Tughra signer before signing (onChainMandate).
import { mcp } from "./registry.ts";
import { MANDATE_KEY, decodeOnChain, mandateHash } from "./mandate.ts";
import type { Mandate } from "./policy.ts";

export type Verdict = { ok: true; mandate: Mandate; badge: string } | { ok: false; reason: string };

// Badge validity (card fetch + hash) changes rarely; cache it briefly. The mandate is always re-read.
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

// Seller side: is `payer` the wallet of a valid, badged agent whose on-chain mandate allows paying
// `amount` microCCD to `payee` right now? Spending history is the signer's job (see README trust table).
export async function verifyPayer(a: { badge: string; payer: string; payee: string; amount: bigint; payeeBadged?: boolean; now?: number }): Promise<Verdict> {
  const now = a.now ?? Date.now() / 1000;
  const parsed = await mcp("parse_token_address", { token_address: a.badge }).catch(() => null);
  const tokenId = String(parsed?.token_id ?? "");
  if (!tokenId || Number(parsed?.contract_index) !== 12802) return { ok: false, reason: "badge_not_in_trusted_registry" };
  const ag = await mcp("agent_of", { token_id: tokenId });
  if (!ag) return { ok: false, reason: "agent_not_found" };
  if (ag.status !== "Active") return { ok: false, reason: "agent_revoked" };
  if (ag.agent_wallet !== a.payer) return { ok: false, reason: "payer_is_not_agent_wallet" };
  if (ag.owner_account === a.payer) return { ok: false, reason: "agent_owns_its_own_registry_entry" }; // it could rewrite its own limits
  if (!(await badgeValid(a.badge))) return { ok: false, reason: "badge_invalid" };
  const m = await onChainMandate(tokenId);
  if (!m) return { ok: false, reason: "no_mandate" };
  if (m.agent !== a.payer) return { ok: false, reason: "mandate_for_other_agent" };
  if (now >= Date.parse(m.expiresAt) / 1000) return { ok: false, reason: "mandate_expired" };
  if (a.amount > BigInt(m.limits.perPayment)) return { ok: false, reason: "over_mandate_per_payment" };
  if (!(m.payees.allow.includes(a.payee) || (m.payees.anyBadged && a.payeeBadged))) return { ok: false, reason: "payee_not_in_mandate" };
  return { ok: true, mandate: m, badge: a.badge };
}

// Does this account own a valid badge? (payee rule "anyBadged")
export const accountBadged = (account: string) => badgeValid(account).catch(() => false);

export { mandateHash };
