// Keep the agent's float small: worst-case loss = what sits in the agent account.
// Sends everything above KEEP back to the owner (signed by the agent key; Tughra holds it anyway).
// Run: node --env-file=.env src/float.ts [keepCcd=40]
import { AccountTransactionType, CcdAmount, TransactionExpiry, signTransaction } from "@concordium/web-sdk";
import { EXPLORER_TX, loadWallet } from "./chain.ts";
import { grpc } from "./registry.ts";

const keep = BigInt(Math.round(Number(process.argv[2] ?? 40) * 1e6));
const agent = loadWallet("AGENT_WALLET_FILE"), owner = loadWallet("OWNER_WALLET_FILE");
const c = grpc();
const balance = (await c.getAccountInfo(agent.accountAddress)).accountAmount.microCcdAmount;
const fee = 1_000_000n; // headroom for the transfer fee itself
const amount = balance - keep - fee;
if (amount <= 0n) { console.log(`agent holds ${Number(balance) / 1e6} CCD; nothing to sweep`); process.exit(0); }
const { nonce } = await c.getNextAccountNonce(agent.accountAddress);
const tx = {
  header: { sender: agent.accountAddress, nonce, expiry: TransactionExpiry.futureMinutes(5) },
  payload: { amount: CcdAmount.fromMicroCcd(amount), toAddress: owner.accountAddress },
  type: AccountTransactionType.Transfer,
};
const hash = await c.sendAccountTransaction(tx, await signTransaction(tx, agent.signer));
await c.waitForTransactionFinalization(hash);
const after = (await c.getAccountInfo(agent.accountAddress)).accountAmount.microCcdAmount;
console.log(`swept ${Number(amount) / 1e6} CCD to owner: ${EXPLORER_TX(hash.toString())}\nagent float now ${Number(after) / 1e6} CCD`);
process.exit(0);
