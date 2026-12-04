// Example + live check: cosignet-guard inside @x402/core's official x402ResourceServer.
// Builds a real payment from our agent and one from an impostor claiming the agent's badge, then asks
// the resource server to verify both. Nothing is settled, so nothing is spent.
// Run: node --env-file=.env src/guard-example.ts
import { readFileSync } from "node:fs";
import { x402ResourceServer } from "@x402/core/server";
import { ExactConcordiumScheme as ServerScheme } from "@x402/concordium/exact/server";
import { ExactConcordiumScheme as ClientScheme } from "@x402/concordium/exact/client";
import { ExactConcordiumScheme as FacilitatorScheme } from "@x402/concordium/exact/facilitator";
import { toConcordiumFacilitatorSigner } from "@x402/concordium";
import { GRPC, GRPC_URL, NETWORK, loadWallet } from "./chain.ts";
import { BADGE_HEADER, cosignetGuard } from "./guard.ts";

const seller = loadWallet("SELLER_WALLET_FILE"), sponsor = loadWallet("SPONSOR_WALLET_FILE");
const agent = loadWallet("AGENT_WALLET_FILE"), impostor = loadWallet("OTHER_WALLET_FILE");
const { badge } = JSON.parse(readFileSync("registry/agent.json", "utf8"));

// In-process facilitator exposed through the FacilitatorClient interface (no public Concordium facilitator exists).
const fac = new FacilitatorScheme({ signer: toConcordiumFacilitatorSigner(sponsor.address, sponsor.signer, { ...GRPC, network: NETWORK }) });
const facilitatorClient = {
  verify: (p: any, r: any) => fac.verify(p, r),
  settle: (p: any, r: any) => fac.settle(p, r),
  getSupported: async () => ({ kinds: [{ x402Version: 2, scheme: "exact", network: NETWORK, extra: { feePayer: sponsor.address } }], extensions: [], signers: {} }),
};

// ── the integration a seller writes ────────────────────────────────────────────
const server = new x402ResourceServer(facilitatorClient as any).register(NETWORK, new ServerScheme());
server.onAfterVerify(cosignetGuard({ audit: false })); // ← the one line
await server.initialize();
// ───────────────────────────────────────────────────────────────────────────────

const requirements = { scheme: "exact", network: NETWORK, asset: "CCD", amount: "500000", payTo: seller.address, maxTimeoutSeconds: 120, extra: { feePayer: sponsor.address } };
const http = (headers: Record<string, string>) => ({ request: { adapter: { getHeader: (n: string) => headers[n.toLowerCase()] }, path: "/reports/weather", method: "GET" } });

async function attempt(label: string, w: ReturnType<typeof loadWallet>) {
  const client = new ClientScheme({ accountAddress: w.accountAddress, signer: w.signer }, { grpcUrl: GRPC_URL, useTls: true });
  const payload = { ...(await client.createPaymentPayload(2, requirements as any)), accepted: requirements, resource: { url: "http://example/reports/weather", description: "weather", mimeType: "application/json" } };
  const r: any = await server.verifyPayment(payload as any, requirements as any, undefined, http({ [BADGE_HEADER]: badge }));
  console.log(`${label}: ${r.isValid ? "accepted" : `refused (${r.invalidReason})`}`);
}

await attempt("agent", agent);
await attempt("impostor", impostor);
process.exit(0);
