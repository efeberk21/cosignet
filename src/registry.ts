// CIS-8004 Agent Registry access. Reads and payload building go through Concordium's hosted
// Agent Registry MCP; signed transactions are submitted directly over gRPC.
import { ConcordiumGRPCNodeClient, credentials } from "@concordium/web-sdk/nodejs";
import {
  AccountTransactionType, CcdAmount, ContractAddress, Energy, Parameter, ReceiveName,
  TransactionExpiry, signTransaction, type AccountAddress, type AccountSigner,
} from "@concordium/web-sdk";
import { GRPC, NET_NAME, REGISTRY } from "./chain.ts";

const MCP = process.env.REGISTRY_MCP_URL ?? "https://agent-registry-mcp.concordium.com/mcp";
export const grpc = () => new ConcordiumGRPCNodeClient(GRPC.host, GRPC.port, credentials.createSsl());

let rpcId = 0;
export async function mcp<T = any>(name: string, args: Record<string, unknown>): Promise<T> {
  const r = await fetch(MCP, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method: "tools/call", params: { name, arguments: { network: NET_NAME, ...args } } }),
    signal: AbortSignal.timeout(20_000),
  });
  const text = await r.text();
  const msg = JSON.parse(text.match(/\{.*\}/s)?.[0] ?? "null"); // plain JSON or one SSE "data:" frame
  if (!msg?.result) throw new Error(`MCP ${name}: ${text.slice(0, 300)}`);
  const out = msg.result.content?.[0]?.text ?? "null";
  if (msg.result.isError) throw new Error(`MCP ${name}: ${out}`);
  return JSON.parse(out);
}

type Built = { receive_name: string; parameter_hex: string; suggested_energy: number };
type Wallet = { accountAddress: AccountAddress.Type; signer: AccountSigner };

function updatePayload(b: Built) {
  return {
    amount: CcdAmount.zero(),
    address: ContractAddress.create(REGISTRY.index, REGISTRY.subindex),
    receiveName: ReceiveName.fromString(b.receive_name),
    message: Parameter.fromHexString(b.parameter_hex),
    maxContractExecutionEnergy: Energy.create(BigInt(b.suggested_energy) * 2n),
  };
}

// Dry run on chain (no fee). Returns the reject reason if the call would fail.
export async function simulate(w: Wallet, b: Built) {
  const p = updatePayload(b);
  const r = await grpc().invokeContract({ invoker: w.accountAddress, contract: p.address, method: p.receiveName, parameter: p.message, energy: p.maxContractExecutionEnergy });
  return r.tag === "success" ? { ok: true as const } : { ok: false as const, reason: r.reason };
}

// Sign as `w`, submit, wait for finalization. Throws if the contract rejects.
export async function submit(w: Wallet, b: Built) {
  const c = grpc();
  const { nonce } = await c.getNextAccountNonce(w.accountAddress);
  const tx = { header: { sender: w.accountAddress, nonce, expiry: TransactionExpiry.futureMinutes(5) }, payload: updatePayload(b), type: AccountTransactionType.Update };
  const hash = await c.sendAccountTransaction(tx, await signTransaction(tx, w.signer));
  const outcome: any = await c.waitForTransactionFinalization(hash);
  const summary = outcome.summary;
  if (summary.transactionType === "failed") throw new Error(`${b.receive_name} rejected: ${JSON.stringify(summary.failedTransactionType ?? summary.rejectReason, (_, v) => (typeof v === "bigint" ? String(v) : v))}`);
  return { hash: hash.toString(), summary };
}
