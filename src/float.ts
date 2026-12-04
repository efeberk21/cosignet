// Keep the agent's float at one period's budget: the worst-case loss if the signer were compromised.
// Above the target: sweep the excess back to the owner (signed by the agent key, which Cosignet holds).
// Below it: if the owner has a vault (registry/vault.json), refill from the vault — the contract caps it at one
// period's budget per period, and the keeper (sponsor account) pays the fee, so no owner key is needed.
// Without a vault: top up from the owner (signed by the owner key) — only with --top-up.
// Run: npm run float [-- <targetCcd>] [--top-up]      (default target = mandate perPeriod)
import { readFileSync } from "node:fs";
import { AccountTransactionType, CcdAmount, TransactionExpiry, signTransaction } from "@concordium/web-sdk";
import { EXPLORER_TX, loadWallet } from "./chain.ts";
import { grpc } from "./registry.ts";
import { sendUpdate, vaultRef } from "./vault-chain.ts";

const args = process.argv.slice(2);
const mandate = JSON.parse(readFileSync("registry/mandate.json", "utf8"));
const numArg = args.find((a) => /^\d+(\.\d+)?$/.test(a));
const target = numArg ? BigInt(Math.round(Number(numArg) * 1e6)) : BigInt(mandate.limits.perPeriod);
const agent = loadWallet("AGENT_WALLET_FILE");
const owner = () => loadWallet("OWNER_WALLET_FILE"); // only for sweeps back / top-ups without a vault
const vault = vaultRef()?.index ? vaultRef()! : null;
const c = grpc();
const balanceOf = async (w: { accountAddress: typeof agent.accountAddress }) => (await c.getAccountInfo(w.accountAddress)).accountAmount.microCcdAmount;
const fee = 5_000_000n; // testnet transfer fee headroom (~4 CCD observed)

async function transfer(from: typeof agent, to: { accountAddress: typeof agent.accountAddress }, amount: bigint) {
  const { nonce } = await c.getNextAccountNonce(from.accountAddress);
  const tx = { header: { sender: from.accountAddress, nonce, expiry: TransactionExpiry.futureMinutes(5) }, payload: { amount: CcdAmount.fromMicroCcd(amount), toAddress: to.accountAddress }, type: AccountTransactionType.Transfer };
  const hash = await c.sendAccountTransaction(tx, await signTransaction(tx, from.signer));
  await c.waitForTransactionFinalization(hash);
  return EXPLORER_TX(hash.toString());
}

const ccd = (m: bigint) => `${Number(m) / 1e6} CCD`;
const before = await balanceOf(agent);
if (before > target + fee) {
  console.log(`swept ${ccd(before - target - fee)} back to owner: ${await transfer(agent, owner(), before - target - fee)}`);
} else if (before < target && vault) {
  const keeper = loadWallet(process.env.VAULT_KEEPER_ENV ?? "SPONSOR_WALLET_FILE");
  console.log(`refilled from vault <${vault.index},${vault.subindex}>: ${EXPLORER_TX(await sendUpdate(keeper, vault, "refill"))}`);
} else if (before < target && args.includes("--top-up")) {
  const o = owner();
  console.log(`topped up ${ccd(target - before)} from owner: ${await transfer(o, agent, target - before)}`);
} else if (before < target) {
  console.log(`agent holds ${ccd(before)} < target ${ccd(target)}; run with --top-up to refill from the owner`);
} else {
  console.log(`agent holds ${ccd(before)}, target ${ccd(target)}: nothing to do`);
}
console.log(`agent float now ${ccd(await balanceOf(agent))} (target = ${ccd(target)}, mandate perPeriod = ${ccd(BigInt(mandate.limits.perPeriod))})`);
process.exit(0);
