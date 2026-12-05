// Owner CLI: put the agent and its Cosignet mandate on the CIS-8004 Agent Registry (testnet).
// Signs with the OWNER key (and the agent key once, to prove the agent wallet).
//   node --env-file=.env src/pin.ts register   mint the agent NFT with the mandate as metadata
//   node --env-file=.env src/pin.ts wallet     bind the agent account as the agent wallet
//   node --env-file=.env src/pin.ts card       write registry/agent-card.json (then commit + push it)
//   node --env-file=.env src/pin.ts uri        pin the published card's URL + SHA-256 on chain
//   node --env-file=.env src/pin.ts mandate    re-pin registry/mandate.json after editing it
//   node --env-file=.env src/pin.ts freeze     on-chain kill switch (sellers refuse the agent); unfreeze to lift
//   node --env-file=.env src/pin.ts show       print what the chain says
//   node --env-file=.env src/pin.ts pull       copy the on-chain mandate into registry/mandate.json (after a dashboard edit)
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { EXPLORER_TX, NET_NAME, NETWORK, REGISTRY, loadWallet } from "./chain.ts";
import { mcp, simulate, submit } from "./registry.ts";
import { MANDATE_KEY, STATUS_KEY, decodeOnChain, encodeOnChain, mandateHash } from "./mandate.ts";
import { validateMandate, type Mandate } from "./policy.ts";

// PIN_ROLE=seller registers the demo seller as its own badged agent (self-owned, wallet = itself, no mandate),
// so mandates can say "pay any Verified-by-Concordium seller".
const SELLER = process.env.PIN_ROLE === "seller";
const NAME = SELLER ? "seller" : "agent";
const AGENT_FILE = `registry/${NAME}.json`, CARD_FILE = `registry/${NAME}-card.json`, MANDATE_FILE = "registry/mandate.json";
const CARD_URI = `https://raw.githubusercontent.com/efeberk21/cosignet/main/${CARD_FILE}`;
const REG = `${NETWORK}:${REGISTRY.index}.${REGISTRY.subindex}`;

const owner = loadWallet(SELLER ? "SELLER_WALLET_FILE" : "OWNER_WALLET_FILE");
const agent = SELLER ? owner : loadWallet("AGENT_WALLET_FILE");
const tokenId = () => (JSON.parse(readFileSync(AGENT_FILE, "utf8")) as { tokenId: string }).tokenId;
const loadMandate = (): Mandate => {
  const m = JSON.parse(readFileSync(MANDATE_FILE, "utf8"));
  const errs = validateMandate(m);
  if (errs.length) throw new Error(`invalid mandate: ${errs.join("; ")}`);
  if (m.agent !== agent.address) throw new Error("mandate.agent is not the agent account");
  return m;
};

async function send(label: string, built: any) {
  const sim = await simulate(owner, built);
  if (!sim.ok) throw new Error(`${label} would be rejected: ${sim.reason?.rejectReason}`);
  const r = await submit(owner, built);
  console.log(`${label}: ${EXPLORER_TX(r.hash)}`);
  return r;
}

const cmd = process.argv[2];
if (cmd === "register") {
  if (existsSync(AGENT_FILE)) throw new Error(`${AGENT_FILE} exists; agent already registered`);
  const initial_metadata = SELLER ? [] : [{ key: MANDATE_KEY, value_hex: encodeOnChain(loadMandate()).toString("hex") }];
  const r = await send("register", await mcp("build_register", { sender: owner.address, initial_metadata }));
  // Registered event (tag 240 = 0xf0): f0 08 <token id u64 LE> ...
  const ev = r.summary.events.flatMap((e: any) => e.events ?? []).map((x: any) => x.toString()).find((h: string) => h.startsWith("f008"));
  const id = Buffer.from(ev.slice(4, 20), "hex").readBigUInt64LE().toString();
  const { token_address } = await mcp("token_address", { contract_index: Number(REGISTRY.index), token_id: id });
  writeFileSync(AGENT_FILE, JSON.stringify({ tokenId: id, badge: token_address, registry: REG }, null, 2) + "\n");
  console.log(`agent token ${id}, badge ${token_address}`);
} else if (cmd === "wallet") {
  const token_id = tokenId(), deadline_unix_ms = Date.now() + 10 * 60_000;
  const { canonical_bytes_hex } = await mcp("set_agent_wallet_canonical_bytes", { token_id, new_wallet: agent.address, deadline_unix_ms });
  const sig = (await agent.signer.sign(Buffer.from(canonical_bytes_hex, "hex")))[0][0]; // raw ed25519; the contract rejects signMessage's prefixed form
  await send("setAgentWallet", await mcp("build_set_agent_wallet", { token_id, new_wallet: agent.address, deadline_unix_ms, signature_hex: sig, sender: owner.address }));
} else if (cmd === "card") {
  const token_id = tokenId();
  const built = await mcp("build_agent_card", {
    ...(SELLER ? {
      name: "Cosignet demo seller",
      description: "A paid-report service that sells over x402 in CCD and only accepts payment from badged agents whose on-chain Cosignet mandate allows the purchase.",
      skills: [{ id: "paid-reports", name: "Paid reports", description: "Weather, market and research reports priced in CCD over x402.", tags: ["x402", "reports"] }],
    } : {
      name: "Cosignet demo agent",
      description: "An AI agent whose spending is bounded by an owner-written Cosignet mandate. It pays x402 CCD only within the limits stored on chain under metadata key cosignet.mandate.v1.",
      skills: [{ id: "paid-fetch", name: "Paid fetch", description: "Buys reports and API calls over x402 within its Cosignet mandate.", tags: ["x402", "payments"] }],
    }),
    agent_uri: CARD_URI, owner_account: owner.address, agent_wallet: agent.address, token_id,
    provider: { organization: "Cosignet", url: "https://github.com/efeberk21/cosignet" },
    documentation_url: "https://github.com/efeberk21/cosignet",
  });
  const card = JSON.parse(built.agent_card_json);
  card.x402Support = true;
  // Points at the on-chain key, not at a hash, so editing the mandate never forces a card re-pin.
  if (!SELLER) card.capabilities.extensions.push({
    uri: "https://github.com/efeberk21/cosignet/blob/main/spec/mandate-extension-v1.md",
    description: "Cosignet spending mandate: this agent only pays within the limits stored on chain under the CIS-8004 metadata key below.",
    required: false,
    params: { metadataKey: MANDATE_KEY, statusKey: STATUS_KEY, encoding: "z1: + base64(deflateRaw(canonical JSON)); identity = sha256(canonical JSON); amounts in microCCD", registry: REG, tokenId: Number(token_id) },
  });
  const body = JSON.stringify(card, null, 2) + "\n";
  writeFileSync(CARD_FILE, body);
  console.log(`wrote ${CARD_FILE} sha256 ${sha256(body)} — commit + push it, then run: pin.ts uri`);
} else if (cmd === "uri") {
  const local = readFileSync(CARD_FILE, "utf8");
  const published = await (await fetch(CARD_URI, { cache: "no-store" })).text();
  if (sha256(published) !== sha256(local)) throw new Error("published card differs from local file — push it and wait for the CDN (~5 min)");
  const q = new URLSearchParams({ metadata_hash_hex: sha256(local), agent_uri: CARD_URI, sender: owner.address, network: NET_NAME });
  const r = await fetch(`https://agent-registry-mcp.concordium.com/v1/build-set-agent-uri/${JSON.parse(readFileSync(AGENT_FILE, "utf8")).badge}?${q}`);
  if (!r.ok) throw new Error(`build-set-agent-uri: ${r.status} ${await r.text()}`);
  await send("setAgentURI", await r.json());
} else if (cmd === "mandate") {
  const m = loadMandate();
  if (!m.issuedAt) throw new Error("set issuedAt in registry/mandate.json: sellers count the total budget from it");
  await send("setMetadata", await mcp("build_set_metadata", { token_id: tokenId(), key: MANDATE_KEY, value_hex: encodeOnChain(m).toString("hex"), sender: owner.address }));
  console.log(`mandate ${m.id} v${m.version} sha256 ${mandateHash(m)}`);
} else if (cmd === "freeze" || cmd === "unfreeze") {
  // On-chain kill switch: every verifying seller refuses this agent while frozen, whatever the signer does.
  const value = Buffer.from(cmd === "freeze" ? "frozen" : "active").toString("hex");
  await send(`${cmd} (setMetadata ${STATUS_KEY})`, await mcp("build_set_metadata", { token_id: tokenId(), key: STATUS_KEY, value_hex: value, sender: owner.address }));
} else if (cmd === "pull") {
  const md = await mcp("get_metadata", { token_id: tokenId(), key: MANDATE_KEY });
  if (!md?.value_hex) throw new Error("no mandate on chain");
  const m = decodeOnChain(Buffer.from(md.value_hex, "hex"));
  const { limits: L, payees: P, tiers: T } = m; // human key order; the hash is over canonical JSON, so order doesn't matter
  const out = { id: m.id, version: m.version, agent: m.agent, asset: m.asset,
    limits: { perPayment: L.perPayment, perPeriod: L.perPeriod, periodSeconds: L.periodSeconds, total: L.total },
    payees: { allow: P.allow, anyBadged: P.anyBadged }, tiers: { instantMax: T.instantMax, delayMax: T.delayMax, delaySeconds: T.delaySeconds },
    expiresAt: m.expiresAt, issuedAt: m.issuedAt };
  writeFileSync(MANDATE_FILE, JSON.stringify(out, null, 2) + "\n");
  console.log(`wrote ${MANDATE_FILE}: ${m.id} v${m.version} sha256 ${mandateHash(m)}`);
} else if (cmd === "show") {
  const token_id = tokenId();
  const ag = await mcp("agent_of", { token_id });
  const md = await mcp("get_metadata", { token_id, key: MANDATE_KEY });
  const m = md ? decodeOnChain(Buffer.from(md.value_hex, "hex")) : null;
  const badge = await mcp("check_badge", { id: ag.token_address });
  console.log({ badge: ag.token_address, owner: ag.owner_account, wallet: ag.agent_wallet, status: ag.status, agent_uri: ag.agent_uri ?? null,
    mandate: m && { id: m.id, version: m.version, sha256: mandateHash(m), matchesLocal: mandateHash(m) === mandateHash(loadMandate()) },
    frozenOnChain: (await mcp("get_metadata", { token_id, key: STATUS_KEY }))?.value_text === "frozen",
    badge_valid: badge.badge_valid, issues: badge.issues });
} else {
  console.log("usage: pin.ts register|wallet|card|uri|mandate|freeze|unfreeze|show|pull");
}
process.exit(0);

function sha256(s: string) { return createHash("sha256").update(s).digest("hex"); }
