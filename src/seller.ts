// Demo seller: paid reports behind x402 (CCD, testnet). Runs the facilitator + sponsor in-process,
// because no public Concordium facilitator exists.
// Run: node --env-file=.env src/seller.ts
import { createServer, type ServerResponse } from "node:http";
import { ExactConcordiumScheme as Facilitator } from "@x402/concordium/exact/facilitator";
import { toConcordiumFacilitatorSigner } from "@x402/concordium";
import { decodePaymentSignatureHeader, encodePaymentRequiredHeader, encodePaymentResponseHeader } from "@x402/core/http";
import { EXPLORER_TX, GRPC, NETWORK, loadWallet } from "./chain.ts";
import { BADGE_HEADER, cosignetCheck } from "./guard.ts";

const PORT = Number(process.env.SELLER_PORT ?? 4021);
const seller = loadWallet(process.env.SELLER_PAYEE_ENV ?? "SELLER_WALLET_FILE"); // only its address is used
const sponsor = loadWallet("SPONSOR_WALLET_FILE");
const facilitator = new Facilitator({ signer: toConcordiumFacilitatorSigner(sponsor.address, sponsor.signer, { ...GRPC, network: NETWORK }) });
const REQUIRE_MANDATE = process.env.SELLER_REQUIRE_MANDATE !== "false"; // accept only badged agents with a valid Cosignet mandate
const CHAIN_AUDIT = process.env.SELLER_CHAIN_AUDIT !== "false"; // re-check the agent's budgets against its on-chain spending
const FAULT = process.env.SELLER_FAULT; // tests only: "before-settle" | "after-settle"

const CCD = 1_000_000;
const CATALOG: Record<string, { price: number; body: string }> = {
  "/reports/weather": { price: 0.5 * CCD, body: "Istanbul, 3 Dec: 11°C, light rain." },
  "/reports/market": { price: 2 * CCD, body: "CCD/EUR 24h: +1.8%, volume up 12%." },
  "/reports/deep-dive": { price: 3 * CCD, body: "Deep dive: agent payments on Concordium, Q4 2026." },
  "/reports/whale": { price: 5 * CCD, body: "Whale wallet movements, last 7 days." },
};

const requirementsFor = (price: number) => ({
  scheme: "exact", network: NETWORK, asset: "CCD", amount: String(price), payTo: seller.address,
  maxTimeoutSeconds: Number(process.env.SELLER_TIMEOUT_S ?? 120), extra: { feePayer: sponsor.address },
});

createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", `http://localhost:${PORT}`);
  const item = CATALOG[url.pathname];
  if (!item) return send(res, 404, { error: "not found", catalog: Object.keys(CATALOG) });
  const requirements = requirementsFor(item.price);
  const resource = { url: url.href, description: url.pathname, mimeType: "application/json" };

  const sig = req.headers["payment-signature"];
  if (typeof sig !== "string") {
    const pr = { x402Version: 2, error: "Payment required", resource, accepts: [requirements] };
    res.setHeader("PAYMENT-REQUIRED", encodePaymentRequiredHeader(pr as any));
    return send(res, 402, pr);
  }

  try {
    const payload = decodePaymentSignatureHeader(sig);
    if (payload.x402Version !== 2) return send(res, 400, { error: "x402Version must be 2" });
    const v = await facilitator.verify(payload, requirements as any);
    if (!v.isValid) return send(res, 402, { error: "invalid payment", reason: v.invalidReason });
    if (REQUIRE_MANDATE) {
      const badge = req.headers[BADGE_HEADER];
      const verdict = await cosignetCheck(typeof badge === "string" ? badge : undefined, v.payer, requirements, { audit: CHAIN_AUDIT });
      if (!verdict.ok) {
        console.log(`refused ${url.pathname} from ${v.payer}: ${verdict.reason}`);
        return send(res, 403, { error: "refused", reason: verdict.reason }); // nothing settled, nothing broadcast
      }
    }
    // Test-only fault injection: a seller that dies before / after broadcasting (exercises the signer's reconcile).
    if (FAULT === "before-settle") return send(res, 502, { error: "seller crashed (nothing broadcast)" });
    const s = await facilitator.settle(payload, requirements as any);
    if (FAULT === "after-settle") return send(res, 502, { error: "seller crashed (payment was broadcast)" });
    if (!s.success) return send(res, 402, { error: "settlement failed", reason: s.errorReason });
    console.log(`paid ${item.price / CCD} CCD by ${s.payer} for ${url.pathname}: ${EXPLORER_TX(s.transaction)}`);
    res.setHeader("PAYMENT-RESPONSE", encodePaymentResponseHeader(s));
    return send(res, 200, { report: item.body, tx: s.transaction });
  } catch (e) {
    return send(res, 400, { error: "bad payment", message: (e as Error).message });
  }
}).listen(PORT, () => console.log(`seller ${seller.address} on http://localhost:${PORT}`));

function send(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
}
