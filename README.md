<p align="center"><img src="assets/banner.png" alt="Cosignet: your agent's seal of authority, with limits you set" width="100%"></p>

# Cosignet

> **Your agent's seal of authority — with limits you set.**

[**Demo video**](https://youtu.be/1Adxaa4grB8) · [**Live demo**](https://cosignet.vercel.app/mainpage) (read-only console, a snapshot of the real signer) · [**First sponsored payment on CCDExplorer**](https://ccdexplorer.io/testnet/transaction/b1c219c7a3aa7373cbe104eea5caeb2ffeebded0b7e35a1d446eb7e6f86060fa) · [**Mandate spec**](spec/mandate-extension-v1.md) · [**Agent badge check**](https://agent-registry-mcp.concordium.com/v1/check-badge/JyP9WHRqdgpnQ3Ut26w9b?network=testnet)

A *signet* is the seal that made a decree valid and hard to forge. **Cosignet** makes you the co-signer of every payment your AI agent makes: the agent signs, and your mandate on chain decides whether that signature counts.

**Concordium proves *who* your agent is. Cosignet enforces *what it may spend* — and publishes the limits on chain, so every seller can check them.**

Built for the Concordium Trusted Agents Hackathon (Encode Club). Runs live on **Concordium testnet**.

---

## The problem

An agent that can pay is useful. An agent holding its own wallet key has no spending limit: one bad prompt, one compromised tool, and the wallet is gone. Approving every payment by hand defeats the point of an agent. Today's middle ground is a spending policy enforced inside a custodial or vendor server, which the seller can't see and the owner can't prove.

## What Cosignet does

- **The owner writes a mandate** in the dashboard and signs it with **Concordium Wallet** (browser extension): per-payment limit, daily and total budgets, which sellers may be paid (a list, or *any seller with a Verified by Concordium badge*), expiry, and approval tiers — *instant*, *delayed and cancellable*, *needs my OK*.
- **The mandate lives on chain**, as metadata on the agent's NFT in the Concordium **Agent Registry (CIS-8004)**. Only the owner's account can write it; anyone can read it ([spec](spec/mandate-extension-v1.md)). The signer reads it from the chain and follows each new version; it never holds the owner key.
- **Cosignet holds the agent's key** and signs an **x402 CCD payment** only when the mandate allows it. The agent is never given the key; it asks Cosignet over **MCP** (Claude Desktop or any MCP client) or HTTP, with its own agent token.
- **Sellers verify before they settle**, using public chain data: the agent's **Verified by Concordium badge**, that the payer *is* that agent's registered wallet, the on-chain mandate, the owner's on-chain kill switch, and the agent's **real on-chain spending** against the budgets. Payments that fail these checks are never broadcast. The seller's reason to check: it only takes money that an accountable owner authorised, never from a hijacked or frozen agent, and it gets a reason code for every refusal.
- **The owner stays in control**: approve or cancel queued payments and freeze from the local dashboard, and export the **audit log** (every request, decision, reason code, mandate hash and CCDExplorer link, as CSV or JSON); pull the **on-chain kill switch** from the dashboard (signed in Concordium Wallet, or `npm run pin freeze`), which stops every verifying seller even if the signer were compromised.
- **The owner's money sits in a vault contract**, not in the agent's account. The **Cosignet vault** (Rust smart contract) refills the agent's account to one period's budget and never sends it more than that per period; anyone may trigger a refill, but the CCD only go to the agent. So the worst case is set by the chain: **the agent's float + what's left of today's allowance**, until the owner freezes the vault from the wallet.

**Not in this submission:** mainnet or real funds; stablecoin (PLT) mandates; guarantees at sellers that don't run the check; protection against an agent with full shell access to the owner's machine beyond the float.

```mermaid
sequenceDiagram
  autonumber
  participant O as Owner
  participant R as Agent Registry (CIS-8004)
  participant A as AI agent (e.g. Claude)
  participant T as Cosignet signer
  participant S as Seller (x402)
  O->>R: pin mandate + kill switch under the agent NFT (owner-only)
  A->>T: cosignet_fetch(url)  [MCP]
  T->>S: GET url
  S-->>T: 402 Payment Required (CCD, sponsored)
  T->>T: policy: limits, payee, budget (own ledger + on-chain spending), tier
  alt instant (or later, when a delayed / approved payment is released)
    T->>R: on-chain mandate == mine? not frozen?
    T->>S: retry with signed payment + X-Concordium-Badge
    S->>R: badge valid? payer = agent wallet? mandate allows? not frozen?
    S->>S: audit agent's on-chain spending vs budgets
    S->>S: settle (sponsor pays the fee) → finalized
    S-->>T: 200 + content + tx
    T-->>A: content
  else delay / approval
    T-->>A: pending (owner can cancel / approve in dashboard)
  else deny
    T-->>A: denied + reason
  end
```

## Who enforces what

| Concern | Enforced by | Trust needed |
|---|---|---|
| Agent identity, owner, agent wallet | **Chain** (CIS-8004 registry + Verified by Concordium badge) | none |
| Mandate contents | **Chain** — owner-only `setMetadata`, signed in the owner's wallet; the signer reads it from chain and won't sign a payment decided under a superseded version | none |
| Kill switch (`cosignet.status = frozen`) | **Chain**, checked by the signer and by every verifying seller | none, at sellers that verify |
| Per-payment limit, payee rule, expiry | **Seller** (from chain) and **signer** | none, at sellers that verify |
| Daily and total budgets | **Seller** audits on-chain spending; **signer** uses the larger of its ledger and the chain, plus pending reservations | none, at sellers that verify |
| Instant / delay / approval tiers, cancel | **Signer** | the signer you run |
| Worst-case loss | **Chain**: the agent account's balance + the vault's remaining allowance this period (vault contract) | none |

Reads go through Concordium's hosted Agent Registry MCP and wallet-proxy; a seller that wants no hosted dependency can read the same contract and history from its own node. Even a compromised signer loses at most the float plus the rest of the period's vault allowance, and a verifying seller still refuses anything outside the on-chain mandate, over the on-chain budget, or after an on-chain freeze.

**Why the badge means an accountable person.** Every Concordium account is opened from an identity issued by an independent identity provider. The badge ties the agent's NFT to its owner's account, so a Cosignet mandate is a public commitment by an identifiable person — without revealing who that is.

## Why this design

- **A vault that refills, not a contract wallet that pays.** x402 on Concordium is a plain account transfer the seller's sponsor co-signs, so payments must come from an account; a contract that paid sellers would need a custom scheme every seller and facilitator understands, and couldn't run "wait 20 s / ask me" tiers without the owner online. So the contract does what only a contract can — hold the owner's money and release at most one period's budget per period to the agent's account — and Cosignet does the per-payment policy. Concordium's protocol-level spending locks are where the vault moves later.
- **Not a separate mandate contract.** Registry metadata is already owner-gated, already readable through Concordium's registry MCP, and attached to the badge sellers already check — one place to trust and discover. The cost is a value-size limit, handled by compression ([spec](spec/mandate-extension-v1.md)).
- **Not only an off-chain policy server.** That's the status quo: the seller can't see the limits and the owner can't prove them.
- **Not facilitator-side only.** The sponsor sees every payment and could enforce the mandate, but no public Concordium x402 facilitator exists yet, so each seller runs its own; the guard runs there. A hosted facilitator running the same check is on the mainnet path.

## Concordium components used

| Component | How Cosignet uses it | Code |
|---|---|---|
| **Agent Registry (CIS-8004)** | Agent and seller registered as NFTs; mandate and kill switch stored as metadata (`cosignet.mandate.v1`, `cosignet.status`); agent wallet bound with `setAgentWallet` (signed by the agent key); Agent Cards pinned with `setAgentURI` | [`src/pin.ts`](src/pin.ts), [`src/registry.ts`](src/registry.ts) |
| **Verified by Concordium badge** | Sent on every paid request (`X-Concordium-Badge`) and checked by sellers; also the payee rule *"any badged seller"* | [`src/verify.ts`](src/verify.ts), [`src/guard.ts`](src/guard.ts) |
| **ERC-8004 / A2A Agent Card** | Built with the registry MCP's `build_agent_card`, plus a Cosignet extension pointing at the [mandate spec](spec/mandate-extension-v1.md) | [`registry/agent-card.json`](registry/agent-card.json) |
| **x402 payments (`@x402/concordium`)** | `exact` scheme, native CCD, **sponsored transactions** (protocol v10): the agent signs only its transfer, the seller's sponsor pays the fee | [`src/cosignet.ts`](src/cosignet.ts), [`src/seller.ts`](src/seller.ts) |
| **Hosted Agent Registry MCP** | Every registry read and transaction builder (`agent_of`, `get_metadata`, `check_badge`, `build_register`, `build_set_metadata`, …) | [`src/registry.ts`](src/registry.ts) |
| **MCP** | Cosignet's own MCP server lets any agent buy within its mandate (`cosignet_fetch`, `cosignet_status`); owner actions are deliberately not exposed | [`src/mcp.ts`](src/mcp.ts) |
| **Smart contract** (Rust, `concordium-std` 11) | The Cosignet vault `<13258,0>`: owner's funds, capped refills of the agent float, owner freeze / withdraw; tested on a simulated chain with `concordium-smart-contract-testing` | [`vault/src/lib.rs`](vault/src/lib.rs), [`src/vault.ts`](src/vault.ts) |
| **Concordium Wallet for Web** (browser wallet API) | The owner signs mandate edits and the kill switch in the dashboard; the signer only prepares the unsigned registry update and dry-runs it | [`src/dashboard.html`](src/dashboard.html) |
| **Wallet-proxy** (account history) | Sellers audit an agent's real spending; the signer counts it in its budget and reconciles payments a seller never confirmed | [`src/verify.ts`](src/verify.ts) |

## Live on testnet

| Item | Value |
|---|---|
| Agent | token **1663**, badge [`JyP9WHRqdgpnQ3Ut26w9b`](https://agent-registry-mcp.concordium.com/v1/check-badge/JyP9WHRqdgpnQ3Ut26w9b?network=testnet) (valid) |
| Seller | token **1665**, badge [`JyP9WKcoVjpe4HxYLGfh9`](https://agent-registry-mcp.concordium.com/v1/check-badge/JyP9WKcoVjpe4HxYLGfh9?network=testnet) (valid) |
| Registry | CIS-8004 `<12802,0>` (contract index, subindex) |
| Mandate | [`registry/mandate.json`](registry/mandate.json) — v8 (same limits as v7; edit it from the dashboard, signed in Concordium Wallet; a v6 edit is linked below) |
| Vault | contract `<13258,0>` ([`registry/vault.json`](registry/vault.json)): 10 CCD per UTC day to the agent, until 31 Dec |

Transactions (CCDExplorer): first sponsored x402 payment [`b1c219c7…`](https://ccdexplorer.io/testnet/transaction/b1c219c7a3aa7373cbe104eea5caeb2ffeebded0b7e35a1d446eb7e6f86060fa) · agent registered [`69731f30…`](https://ccdexplorer.io/testnet/transaction/69731f3090efb4ecd448c179cdfea611bf085e8873b30b344d99b8a7dd4b383b) · agent wallet bound [`96564f7e…`](https://ccdexplorer.io/testnet/transaction/96564f7ea002c2b5c19a7024bbf0ea2101fa00608ea638e5c29069d175ed108e) · Agent Card pinned [`f50123e4…`](https://ccdexplorer.io/testnet/transaction/f50123e46a3260a6a35bdf4a81983e6840872083e909598df36197225fa505e0) · mandate v5 pinned (CLI) [`6366b573…`](https://ccdexplorer.io/testnet/transaction/6366b573a20d989bc5a9abf14429abf656a1a5586b5a9cbfb57e724cf7a67d05) · **mandate v6 signed in Concordium Wallet** [`5f7396b3…`](https://ccdexplorer.io/testnet/transaction/5f7396b3c7a3fac4d7ac9d0d6f37fcef602b3469cf618ebd160e3035658933e3) · **on-chain kill switch set from the wallet** [`100f0259…`](https://ccdexplorer.io/testnet/transaction/100f025944cb4939afa5dbc18533e3e796d3a35d79d3927f2a3edc0abb619569) and lifted [`64d3296e…`](https://ccdexplorer.io/testnet/transaction/64d3296e00076f3d7b4809107c5d312be817b0964c93e74b762d2061cad0e8aa) · vault module deployed [`c130684e…`](https://ccdexplorer.io/testnet/transaction/c130684e522b265063ab424c7c207ea2586a9182f2324dd9d42d03e10d282431) · vault created [`7f0e5409…`](https://ccdexplorer.io/testnet/transaction/7f0e540906f537f511ce094c6a38a4e6c6794842885fb32d0b6efeed8da85327) · 34.5 CCD deposited [`fbedaad0…`](https://ccdexplorer.io/testnet/transaction/fbedaad09a4f55abc3eaf7e601c07096cb82cb27570605dfdd917c70abdaaf76) · from the dashboard via Concordium Wallet: **vault frozen** [`818f33db…`](https://ccdexplorer.io/testnet/transaction/818f33dba4018daf29ffe04a8aaf53a9713c118950ab10cc458396edbad1bd63) and resumed [`aa3e9d99…`](https://ccdexplorer.io/testnet/transaction/aa3e9d99c3db91438de6df7731ed655f459204a169153a1c4e532a0949f5af4f) · seller registered [`07a13d93…`](https://ccdexplorer.io/testnet/transaction/07a13d932bdac6acb48a36513dfdb9bbbd1b24b99141cab17e920ebcf5a0d475) · payment accepted after seller verification [`e95c86de…`](https://ccdexplorer.io/testnet/transaction/e95c86de4b9e7f6779d2cb178f3f0163466c2f72b74cdfc477ede214311e7ab4) · payment released after owner approval [`0ccaef18…`](https://ccdexplorer.io/testnet/transaction/0ccaef18fd97e0595af01d21d609995490f0ab9d41321b047cd23058ac880fc0) · **demo recording (8 Dec):** mandate v8 pinned [`2ff172e8…`](https://ccdexplorer.io/testnet/transaction/2ff172e80b66fbdf96c55f9e8e6fe3016c193436af5c0629f0875a10a4c6461f) · instant payment [`8910ebe3…`](https://ccdexplorer.io/testnet/transaction/8910ebe382b82ef6a03f0206db6ec00b9dcd65d3d0864b49cc9b22731a2d5807) · delayed payment [`cb3a3a8f…`](https://ccdexplorer.io/testnet/transaction/cb3a3a8fdf9681185f1ada4b512c0fb57797615a0fed9809d26c0694a78c0700) · owner-approved payment [`ec8d263c…`](https://ccdexplorer.io/testnet/transaction/ec8d263c8c6a0633e8004fd5d7c5b2858e099d110853c15296caab25dec947ce) · **kill switch set from the wallet** [`0d2fc3cb…`](https://ccdexplorer.io/testnet/transaction/0d2fc3cbbca8244b2478d0a5c78124b6912624cdfb67a7479f65f171f93e680e) and lifted [`2433635e…`](https://ccdexplorer.io/testnet/transaction/2433635e2df2ee06fce95430138271ef5994eef7ce90c57fa2cc932441392cc6) · **vault frozen from the wallet** [`1cf8dea7…`](https://ccdexplorer.io/testnet/transaction/1cf8dea7ab0a7372b73b8de261824d6f116d5e7b90b2cac755dbc02d98a551dc) and resumed [`a9839a38…`](https://ccdexplorer.io/testnet/transaction/a9839a388637b5f8e09563594b2662fbadfb38c97f0ac0e4fd52e26269083558) · vault refill [`e8a3e71b…`](https://ccdexplorer.io/testnet/transaction/e8a3e71b8708c3c108c03df803122ce5d67213bc8312208b2676dbbacefae2c3)

## Run it

**Requirements:** Node ≥ 23.6 (runs TypeScript directly). Rust only to rebuild or test the vault: `cd vault && cargo concordium build --schema-embed --out dist/module.wasm.v1 --schema-base64-out dist/schema.b64 && cargo test` (cargo-concordium 5, target `wasm32v1-none`). Five Concordium testnet accounts from Concordium Wallet for Web, each funded once from the wallet's *Request CCD* faucet (20,000 test CCD): **owner** (registry writes), **agent** (the float), **seller** (receives payments), **sponsor** (pays fees, ~5 test CCD per payment), **other** (only for the impostor and unbadged-seller tests). Export each with *Export to file* and keep the files **outside** the repo.

```bash
npm install
cp .env.example .env          # wallet export paths + COSIGNET_AGENT_TOKEN (random secret); COSIGNET_OWNER_TOKEN only if scripts need owner actions
npm test                      # unit tests
```

The repo is wired to the author's agent (1663) and seller (1665). To use your own accounts, register them first — the Agent Card must be served from a public URL, so fork the repo and update the card URL in `src/pin.ts`:

```bash
npm run pin register && npm run pin wallet && npm run pin card    # then commit + push registry/agent-card.json
npm run pin uri                                                   # pins the card's URL + SHA-256
PIN_ROLE=seller npm run pin register && PIN_ROLE=seller npm run pin card   # push, then: PIN_ROLE=seller npm run pin uri
npm run vault deploy && npm run vault init 40                     # the vault (module in vault/dist), funded with 40 CCD
npm run float                                                     # refill the agent float from the vault (sponsor pays the fee)
```

Then run it:

```bash
npm run seller                # demo seller on :4021 (x402, facilitator + sponsor in-process)
npm run cosignet                # signer on 127.0.0.1:4020 — console at http://cosignet.localhost:4020/

curl -X POST 127.0.0.1:4020/fetch -H "x-agent-token: $COSIGNET_AGENT_TOKEN" -H 'content-type: application/json' \
     -d '{"url":"http://localhost:4021/reports/weather"}'
```

The audit log is at `127.0.0.1:4020/audit?format=csv` (or `json`, or the dashboard's *Export* buttons).

With the demo mandate (instant ≤ 1 CCD, delay ≤ 2 CCD for 20 s, approval ≤ 3 CCD, 10 CCD a day): `/reports/weather` (0.5 CCD) pays at once, `/reports/market` (2) waits 20 s, `/reports/deep-dive` (3) needs your OK, `/reports/whale` (5) is refused. Try to cheat with `npm run impostor` (a stranger claims our badge → the seller refuses) or `npm run pin freeze` (on-chain kill switch; `npm run pin unfreeze` lifts it). To change the limits, click **Edit mandate** in the dashboard and sign with the owner account in Concordium Wallet for Web (testnet); within seconds the signer enforces the new version. The CLI does the same from [`registry/mandate.json`](registry/mandate.json): `npm run pin mandate`. `npm run pin show` prints what the chain says; `npm run pin pull` copies a dashboard edit back into the repo file.

End-to-end check against live testnet: `bash scripts/smoke.sh` — 35 checks, ~7 min; spends ~6.5 test CCD of the agent's daily budget (so once per UTC day per mandate), ~40 CCD of sponsor fees and two owner transactions.

## Use it from Claude (or any MCP agent)

Add to Claude Desktop's config (Settings → Developer → Edit Config), with the signer running and Node ≥ 23.6 on the PATH:

```json
{
  "mcpServers": {
    "cosignet": {
      "command": "node",
      "args": ["/absolute/path/to/cosignet/src/mcp.ts"],
      "env": { "COSIGNET_AGENT_TOKEN": "<same as in .env>" }
    }
  }
}
```

Claude gets `cosignet_fetch` and `cosignet_status` — nothing that could approve, cancel or unfreeze. `COSIGNET_URL` overrides the signer address (default `http://127.0.0.1:4020`).

## Protect your own x402 seller (one hook)

```ts
import { cosignetGuard } from "./src/guard.ts";

resourceServer.onAfterVerify(cosignetGuard());   // @x402/core x402ResourceServer
```

After the facilitator verifies a payment and before it settles, the guard checks badge, payer = agent wallet, kill switch, on-chain mandate and on-chain spending, and aborts settlement otherwise. [`src/guard-example.ts`](src/guard-example.ts) runs it inside the official resource server. For custom servers, call `cosignetCheck(badge, payer, requirements)`. Network and registry come from [`src/chain.ts`](src/chain.ts).

## Security notes and limits

- **Testnet only.** No real funds, no real identities.
- `/fetch` needs the agent token and refuses browser requests, so a web page can't make the agent pay. Owner actions (approve, decline, pause) need a console session. The console at `cosignet.localhost` opens one by itself, and the signer accepts that only from that exact page origin, so another web page can't approve anything. A program on the same machine could, but it could also read the agent key; the float caps that loss. Wallet-signed unlock (a one-time message checked against the owner's keys on chain) and a one-time pairing link stay in the code for a console on another machine. Sessions live in memory for 12 hours; `COSIGNET_OWNER_TOKEN` is optional, for scripts only. Mandate edits and the kill switch are signed in the owner's browser wallet, so the owner key needn't be on the agent's machine at all (the CLI needs it only for registration and float top-ups). An agent with full shell access to that machine could still read the agent key (and the owner token, if you set one) — that's why the float is one period's budget, and the vault contract keeps it there.
- *Any badged seller* means **accountable, not trustworthy**: anyone can register a badged seller, so a prompt-injected agent could pay an attacker's badged seller within the instant tier until the daily budget runs out. Use an explicit allow list for tighter control. A payee counts as badged only if it owns a valid agent NFT.
- Fails closed: if the signer can't read the mandate, the kill switch or the agent's on-chain spending it doesn't sign, and if a seller's checks can't complete it doesn't settle.
- Freezing stops new payments; a signature already handed to a seller stays valid until it expires (≤ 5 min, the seller's `maxTimeoutSeconds`, capped by the signer).
- A seller sees only finalized spending, so two payments racing inside one finality window (~10 s) could both pass its audit; the signer's own budget counts pending payments and still holds.
- Payments a seller never confirms stay reserved until their signature expires, then are settled from chain history.
- The mandate's size is limited by registry metadata (~478 bytes after compression; an explicit allow list fits a handful of addresses). Details in the [spec](spec/mandate-extension-v1.md).

## Path to mainnet

1. **Stablecoin mandates via Protocol-Level Tokens.** `@x402/concordium` already supports PLT transfers (EURR, USDR); mandates gain an `asset` per limit.
2. **Protocol-level custody.** Today the vault contract bounds what reaches the agent. With protocol-level spending locks the agent account itself gets the limit, and the vault becomes optional. On mainnet a refill costs about a cent, so the signer can refill with the agent key instead of a keeper.
3. **Everything the owner does, from the wallet.** Mandate edits, the kill switch and the vault are already wallet-signed; next, float top-ups, so nothing owner-side lives on the agent's machine. `CONCORDIUM_NETWORK=mainnet` already switches every address (registry `<10082,0>`, gRPC, wallet proxy, explorer).
4. **Sellers.** No public Concordium x402 facilitator exists yet: a hosted facilitator + sponsor that runs `cosignet-guard` makes the check independent of each seller. Publish the guard for other x402 server adapters. A sponsored transfer is 635 NRG — about 5 test CCD on testnet, around one euro cent on mainnet — so micro-prices need batching under the mandate.
5. **Fleets and attributes.** One owner, many agents (CIS-8 binds external keys to an account), one mandate each; sellers may additionally ask the owner for zero-knowledge attribute proofs (age, residence).
6. **Audit trail for EU AI Act record-keeping**: today's local CSV/JSON export, signed by the signer and anchored on chain, so an auditor needn't trust the operator's file.

## Repository (main files)

```
src/policy.ts        mandate rules → allow | delay | require_approval | deny (+ reason)
src/cosignet.ts      signer daemon: key, queue, ledger, owner API, dashboard, reconcile
src/dashboard.html   owner console
src/mcp.ts           MCP server for agents (cosignet_fetch, cosignet_status)
src/verify.ts        on-chain checks: badge, wallet, mandate, kill switch, spending audit
src/guard.ts         cosignet-guard for x402 sellers (+ guard-example.ts)
src/seller.ts        demo x402 seller (facilitator + sponsor in-process)
src/pin.ts           owner CLI for the registry;  src/float.ts  keeps the agent float (refills from the vault)
vault/               Cosignet vault smart contract (Rust) + tests;  src/vault.ts  owner CLI;  src/vault-chain.ts  shared access
src/mandate.ts       canonical JSON, hash, on-chain encoding;  src/chain.ts / registry.ts  network + registry access
src/impostor.ts      demo attack: a stranger claiming our badge
spec/                Cosignet mandate extension v1
registry/            public agent + seller cards, mandate, token ids, vault address
scripts/smoke.sh     live end-to-end test
```

## Glossary

- **Mandate** — the owner's written spending rules for one agent ([spec](spec/mandate-extension-v1.md)).
- **Badge** — *Verified by Concordium*: the address of the agent's CIS-8004 NFT; valid when the registry entry is active and its Agent Card matches the hash on chain. Its owner is an identity-backed Concordium account.
- **Agent wallet** — the account the registry says pays for the agent; Cosignet holds its key.
- **x402** — HTTP 402 payments: the seller answers "pay this", the client retries with a signed payment; a **facilitator** verifies and submits it.
- **Sponsored transaction** — the seller's sponsor account pays the network fee (in **NRG**, Concordium's energy unit); the agent signs only its transfer.
- **Wallet-proxy** — Concordium's public service for account transaction history.
- **Float** — the balance kept in the agent account; the worst-case loss.

## License

MIT
