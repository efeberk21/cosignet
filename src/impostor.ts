// Demo scene: an impostor with its own funded key claims our agent's badge and tries to buy a report.
// The seller checks the chain and refuses before settling: the payer isn't the badge's agent wallet.
// Run: node --env-file=.env src/impostor.ts [url]
import { readFileSync } from "node:fs";
import { ExactConcordiumScheme as Client } from "@x402/concordium/exact/client";
import { decodePaymentRequiredHeader, encodePaymentSignatureHeader } from "@x402/core/http";
import { GRPC_URL, loadWallet } from "./chain.ts";

const url = process.argv[2] ?? "http://localhost:4021/reports/weather";
const impostor = loadWallet("OTHER_WALLET_FILE");
const { badge } = JSON.parse(readFileSync("registry/agent.json", "utf8"));

const pr = decodePaymentRequiredHeader((await fetch(url)).headers.get("payment-required")!);
const req = pr.accepts[0];
const client = new Client({ accountAddress: impostor.accountAddress, signer: impostor.signer }, { grpcUrl: GRPC_URL, useTls: true });
const payload = { ...(await client.createPaymentPayload(2, req as any)), accepted: req, resource: pr.resource };
const r = await fetch(url, { headers: { "PAYMENT-SIGNATURE": encodePaymentSignatureHeader(payload as any), "X-Concordium-Badge": badge } });
console.log(`impostor ${impostor.address} claiming badge ${badge}: HTTP ${r.status}`, await r.json());
process.exit(0);
