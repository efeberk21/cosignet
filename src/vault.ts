// Owner CLI for the Cosignet allowance vault (vault/, testnet).
//   npm run vault deploy             deploy vault/dist/module.wasm.v1 (build it first: see vault/README)
//   npm run vault init [ccd]         create the vault for our agent, limits from registry/mandate.json, optional first deposit
//   npm run vault deposit <ccd>      add funds (owner)
//   npm run vault withdraw <ccd>     take funds back (owner)
//   npm run vault freeze|unfreeze    stop / resume refills (owner)
//   npm run vault limits             re-sync per-period budget + expiry from registry/mandate.json (owner)
//   npm run vault refill             top the agent up to one period's budget (anyone; the keeper pays the fee)
//   npm run vault show               print the vault's state
import { readFileSync, writeFileSync } from "node:fs";
import { AccountTransactionType, CcdAmount, Energy, ModuleReference, TransactionExpiry, serializeInitContractParameters, signTransaction } from "@concordium/web-sdk";
import { EXPLORER_TX, loadWallet } from "./chain.ts";
import { grpc } from "./registry.ts";
import { MODULE_FILE, NAME, VAULT_FILE, schema, sendUpdate, vaultRef, vaultView } from "./vault-chain.ts";

const [cmd, arg] = process.argv.slice(2);
const mandate = JSON.parse(readFileSync("registry/mandate.json", "utf8"));
const limits = { per_period: mandate.limits.perPeriod, period_seconds: mandate.limits.periodSeconds, expires: mandate.expiresAt };
const micro = (ccd?: string) => { if (!ccd || !/^\d+(\.\d{1,6})?$/.test(ccd)) throw new Error("give an amount in CCD"); return BigInt(Math.round(Number(ccd) * 1e6)); };
const ccd = (m: string | bigint) => `${Number(m) / 1e6} CCD`;
const need = () => { const v = vaultRef(); if (!v?.index) throw new Error(`${VAULT_FILE} has no vault yet: run deploy, then init`); return v; };

async function submit(w: ReturnType<typeof loadWallet>, type: AccountTransactionType, payload: any) {
  const c = grpc();
  const { nonce } = await c.getNextAccountNonce(w.accountAddress);
  const tx = { header: { sender: w.accountAddress, nonce, expiry: TransactionExpiry.futureMinutes(5) }, type, payload };
  const hash = await c.sendAccountTransaction(tx, await signTransaction(tx, w.signer));
  const outcome: any = await c.waitForTransactionFinalization(hash);
  if (outcome.summary.transactionType === "failed") throw new Error(`rejected: ${JSON.stringify(outcome.summary.rejectReason ?? outcome.summary, (_, x) => (typeof x === "bigint" ? String(x) : x))}`);
  console.log(EXPLORER_TX(hash.toString()));
  return outcome.summary;
}

if (cmd === "deploy") {
  const owner = loadWallet("OWNER_WALLET_FILE");
  const s = await submit(owner, AccountTransactionType.DeployModule, { source: readFileSync(MODULE_FILE) });
  const moduleRef = s.moduleDeployed?.contents ?? s.moduleDeployed?.moduleRef;
  if (!moduleRef) throw new Error(`no module ref in summary: ${Object.keys(s)}`);
  writeFileSync(VAULT_FILE, JSON.stringify({ moduleRef: String(moduleRef.moduleRef ?? moduleRef) }, null, 2) + "\n");
  console.log(`module ${String(moduleRef.moduleRef ?? moduleRef)} → ${VAULT_FILE}`);
} else if (cmd === "init") {
  const owner = loadWallet("OWNER_WALLET_FILE");
  const v = vaultRef();
  if (!v?.moduleRef) throw new Error("deploy first");
  if (v.index) throw new Error(`${VAULT_FILE} already has a vault`);
  const s = await submit(owner, AccountTransactionType.InitContract, {
    amount: CcdAmount.fromMicroCcd(arg ? micro(arg) : 0n), moduleRef: ModuleReference.fromHexString(v.moduleRef), initName: NAME,
    param: serializeInitContractParameters(NAME, { agent: mandate.agent, limits }, schema()), maxContractExecutionEnergy: Energy.create(30_000),
  });
  const a = s.contractInitialized?.address;
  if (!a) throw new Error(`no contract address in summary: ${Object.keys(s)}`);
  writeFileSync(VAULT_FILE, JSON.stringify({ moduleRef: v.moduleRef, index: String(a.index), subindex: String(a.subindex) }, null, 2) + "\n");
  console.log(`vault <${a.index},${a.subindex}> for agent ${mandate.agent} → ${VAULT_FILE}`);
} else if (["deposit", "withdraw", "freeze", "unfreeze", "limits"].includes(cmd)) {
  const owner = loadWallet("OWNER_WALLET_FILE"), v = need();
  const hash = cmd === "deposit" ? await sendUpdate(owner, v, "deposit", undefined, micro(arg))
    : cmd === "withdraw" ? await sendUpdate(owner, v, "withdraw", String(micro(arg)))
    : cmd === "limits" ? await sendUpdate(owner, v, "setLimits", limits)
    : await sendUpdate(owner, v, "setFrozen", cmd === "freeze");
  console.log(`${cmd}: ${EXPLORER_TX(hash)}`);
} else if (cmd === "refill") {
  const keeper = loadWallet(process.env.VAULT_KEEPER_ENV ?? "SPONSOR_WALLET_FILE"); // anyone may call; it pays the fee
  console.log(`refill: ${EXPLORER_TX(await sendUpdate(keeper, need(), "refill"))}`);
} else if (cmd === "show" || !cmd) {
  const v = need(), s = await vaultView(v);
  console.log({ vault: `<${v.index},${v.subindex}>`, ...s, balance: ccd(s.balance), sent_this_period: ccd(s.sent_this_period), per_period: ccd(s.limits.per_period) });
} else {
  console.log("usage: vault deploy|init [ccd]|deposit <ccd>|withdraw <ccd>|freeze|unfreeze|limits|refill|show");
}
process.exit(0);
