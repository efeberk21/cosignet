// The Cosignet allowance vault on chain (vault/: Rust contract `cosignet_vault`). Shared by the owner CLI
// (src/vault.ts), the signer (dashboard data + unsigned owner transactions) and float.ts (refill).
import { existsSync, readFileSync } from "node:fs";
import {
  AccountAddress, AccountTransactionType, CcdAmount, ContractAddress, ContractName, Energy, EntrypointName, Parameter,
  ReceiveName, ReturnValue, TransactionExpiry, deserializeReceiveError, deserializeReceiveReturnValue, serializeUpdateContractParameters,
  signTransaction, type AccountSigner,
} from "@concordium/web-sdk";
import { grpc } from "./registry.ts";

export const VAULT_FILE = "registry/vault.json";
export const MODULE_FILE = "vault/dist/module.wasm.v1";
export const NAME = ContractName.fromString("cosignet_vault");
export const schema = () => Buffer.from(readFileSync("vault/dist/schema.b64", "utf8").trim(), "base64");

export type VaultRef = { moduleRef: string; index: string; subindex: string };
export const vaultRef = (): VaultRef | null => (existsSync(VAULT_FILE) ? JSON.parse(readFileSync(VAULT_FILE, "utf8")) : null);
export const contractOf = (v: VaultRef) => ContractAddress.create(BigInt(v.index), BigInt(v.subindex));
const method = (entry: string) => ReceiveName.create(NAME, EntrypointName.fromString(entry));

// Parameter bytes for an entrypoint, from its JSON form via the module's embedded schema (undefined = no parameter).
export const param = (entry: string, json?: unknown) =>
  json === undefined ? Parameter.empty() : serializeUpdateContractParameters(NAME, EntrypointName.fromString(entry), json, schema());

export type VaultView = {
  owner: string; agent: string; frozen: boolean; balance: string; sent_this_period: string;
  limits: { per_period: string; period_seconds: number; expires: string };
};
export async function vaultView(v: VaultRef): Promise<VaultView> {
  const r = await grpc().invokeContract({ contract: contractOf(v), method: method("view") });
  if (r.tag !== "success" || !r.returnValue) throw new Error("vault view failed");
  return deserializeReceiveReturnValue(ReturnValue.toBuffer(r.returnValue), schema(), NAME, EntrypointName.fromString("view"));
}

// Dry run as `invoker`. ok → energy to reserve; otherwise the vault's error name (e.g. "NothingToRefill").
export async function dryRun(v: VaultRef, invoker: string, entry: string, json?: unknown, microCcd = 0n) {
  const r = await grpc().invokeContract({
    invoker: AccountAddress.fromBase58(invoker), contract: contractOf(v), method: method(entry),
    parameter: param(entry, json), amount: CcdAmount.fromMicroCcd(microCcd),
  });
  if (r.tag === "success") return { ok: true as const, energy: Number(r.usedEnergy.value) * 2 + 1000 };
  let error = (r.reason as any)?.tag ?? "rejected";
  try { if (r.returnValue) error = Object.keys(deserializeReceiveError(ReturnValue.toBuffer(r.returnValue), schema(), NAME, EntrypointName.fromString(entry)))[0]; } catch { /* keep tag */ }
  return { ok: false as const, error };
}

// The unsigned update, in the shape the dashboard's wallet code and `submit` both use.
export function unsignedUpdate(v: VaultRef, entry: string, json: unknown, energy: number, microCcd = 0n) {
  return { contract: { index: Number(v.index), subindex: Number(v.subindex) }, receiveName: `cosignet_vault.${entry}`, parameterHex: Parameter.toHexString(param(entry, json)), energy, amount: String(microCcd) };
}

// Dry-run, sign as `w`, submit, wait for finalization.
export async function sendUpdate(w: { accountAddress: AccountAddress.Type; signer: AccountSigner; address: string }, v: VaultRef, entry: string, json?: unknown, microCcd = 0n) {
  const d = await dryRun(v, w.address, entry, json, microCcd);
  if (!d.ok) throw new Error(`vault ${entry} would fail: ${d.error}`);
  const c = grpc();
  const { nonce } = await c.getNextAccountNonce(w.accountAddress);
  const tx = {
    header: { sender: w.accountAddress, nonce, expiry: TransactionExpiry.futureMinutes(5) }, type: AccountTransactionType.Update,
    payload: { amount: CcdAmount.fromMicroCcd(microCcd), address: contractOf(v), receiveName: method(entry), message: param(entry, json), maxContractExecutionEnergy: Energy.create(d.energy) },
  };
  const hash = await c.sendAccountTransaction(tx, await signTransaction(tx, w.signer));
  const outcome: any = await c.waitForTransactionFinalization(hash);
  if (outcome.summary.transactionType === "failed") throw new Error(`vault ${entry} rejected on chain`);
  return hash.toString();
}
