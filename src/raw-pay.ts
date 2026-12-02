// Day-2 gate: one live sponsored x402 CCD payment on testnet, agent → seller, no policy, no HTTP.
// Run: node --env-file=.env src/raw-pay.ts [amountMicroCcd]
import { ExactConcordiumScheme as Client } from "@x402/concordium/exact/client";
import { ExactConcordiumScheme as Facilitator } from "@x402/concordium/exact/facilitator";
import { toConcordiumFacilitatorSigner } from "@x402/concordium";
import { EXPLORER_TX, GRPC, GRPC_URL, NETWORK, loadWallet } from "./chain.ts";

const amount = process.argv[2] ?? "100000"; // 0.1 CCD
const agent = loadWallet("AGENT_WALLET_FILE");
const seller = loadWallet("SELLER_WALLET_FILE");
const sponsor = loadWallet("SPONSOR_WALLET_FILE");

const facilitator = new Facilitator({ signer: toConcordiumFacilitatorSigner(sponsor.address, sponsor.signer, { ...GRPC, network: NETWORK }) });

// What a seller's 402 would carry.
const requirements = {
  scheme: "exact", network: NETWORK, asset: "CCD", amount, payTo: seller.address,
  maxTimeoutSeconds: 120, extra: { feePayer: sponsor.address },
};

const client = new Client({ accountAddress: agent.accountAddress, signer: agent.signer }, { grpcUrl: GRPC_URL, useTls: true });
const partial = await client.createPaymentPayload(2, requirements as any);
const payload = { ...partial, accepted: requirements, resource: { url: "tughra://raw-pay", description: "raw pay test", mimeType: "text/plain" } };

const v = await facilitator.verify(payload as any, requirements as any);
console.log("verify:", v);
if (!v.isValid) process.exit(1);
const s = await facilitator.settle(payload as any, requirements as any);
console.log("settle:", s);
if (s.success) console.log("explorer:", EXPLORER_TX(s.transaction));
process.exit(s.success ? 0 : 1);
