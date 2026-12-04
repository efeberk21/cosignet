# Tughra

> **Your agent's seal of authority — with limits you set.**

**Demo video** (coming) · [**First sponsored payment on CCDExplorer**](https://ccdexplorer.io/testnet/transactions/b1c219c7a3aa7373cbe104eea5caeb2ffeebded0b7e35a1d446eb7e6f86060fa) · [**Mandate spec**](spec/mandate-extension-v1.md) · [**Agent badge check**](https://agent-registry-mcp.concordium.com/v1/check-badge/JyP9WHRqdgpnQ3Ut26w9b?network=testnet)

A *tughra* was the Ottoman sultan's calligraphic seal: it made a decree valid and hard to forge. Tughra puts that seal on an AI agent's spending authority.

**Concordium proves *who* your agent is. Tughra enforces *what it may spend* — and publishes the limits on chain, so every seller can check them.**

Built for the Concordium Trusted Agents Hackathon (Encode Club). Runs live on **Concordium testnet**.

---

## The problem

An agent that can pay is useful. An agent holding its own wallet key has no spending limit: one bad prompt, one compromised tool, and the wallet is gone. Approving every payment by hand defeats the point of an agent. Today's middle ground is a spending policy enforced inside a custodial or vendor server, which the seller can't see and the owner can't prove.

## What Tughra does

- **The owner writes a mandate** in the dashboard and signs it with **Concordium Wallet** (browser extension): per-payment limit, daily and total budgets, which sellers may be paid (a list, or *any seller with a Verified by Concordium badge*), expiry, and approval tiers — *instant*, *delayed and cancellable*, *needs my OK*.
- **The mandate lives on chain**, as metadata on the agent's NFT in the Concordium **Agent Registry (CIS-8004)**. Only the owner's account can write it; anyone can read it ([spec](spec/mandate-extension-v1.md)). The signer reads it from the chain and follows each new version; it never holds the owner key.
- **Tughra holds the agent's key** and signs an **x402 CCD payment** only when the mandate allows it. The agent is never given the key; it asks Tughra over **MCP** (Claude Desktop or any MCP client) or HTTP, with its own agent token.
- **Sellers verify before they settle**, using public chain data: the agent's **Verified by Concordium badge**, that the payer *is* that agent's registered wallet, the on-chain mandate, the owner's on-chain kill switch, and the agent's **real on-chain spending** against the budgets. Payments that fail these checks are never broadcast. The seller's reason to check: it only takes money that an accountable owner authorised, never from a hijacked or frozen agent, and it gets a reason code for every refusal.
- **The owner stays in control**: approve or cancel queued payments and freeze from the local dashboard, and export the **audit log** (every request, decision, reason code, mandate hash and CCDExplorer link, as CSV or JSON); pull the **on-chain kill switch** from the dashboard (signed in Concordium Wallet, or `npm run pin freeze`), which stops every verifying seller even if the signer were compromised.
- **The owner's money sits in a vault contract**, not in the agent's account. The **Tughra vault** (Rust smart contract) refills the agent's account to one period's budget and never sends it more than that per period; anyone may trigger a refill, but the CCD only go to the agent. So the worst case is set by the chain: **the agent's float + what's left of today's allowance**, until the owner freezes the vault from the wallet.

**Not in this submission:** mainnet or real funds; stablecoin (PLT) mandates; approving queued payments from the wallet (approve/cancel use a local owner token); guarantees at sellers that don't run the check; protection against an agent with full shell access to the owner's machine beyond the float.

```mermaid
sequenceDiagram
  autonumber
  participant O as Owner
  participant R as Agent Registry (CIS-8004)
  participant A as AI agent (e.g. Claude)
  participant T as Tughra signer
  participant S as Seller (x402)
  O->>R: pin mandate + kill switch under the agent NFT (owner-only)
  A->>T: tughra_fetch(url)  [MCP]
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
| Kill switch (`tughra.status = frozen`) | **Chain**, checked by the signer and by every verifying seller | none, at sellers that verify |
| Per-payment limit, payee rule, expiry | **Seller** (from chain) and **signer** | none, at sellers that verify |
| Daily and total budgets | **Seller** audits on-chain spending; **signer** uses the larger of its ledger and the chain, plus pending reservations | none, at sellers that verify |
| Instant / delay / approval tiers, cancel | **Signer** | the signer you run |
| Worst-case loss | **Chain**: the agent account's balance + the vault's remaining allowance this period (vault contract) | none |

Reads go through Concordium's hosted Agent Registry MCP and wallet-proxy; a seller that wants no hosted dependency can read the same contract and history from its own node. Even a compromised signer loses at most the float plus the rest of the period's vault allowance, and a verifying seller still refuses anything outside the on-chain mandate, over the on-chain budget, or after an on-chain freeze.

**Why the badge means an accountable person.** Every Concordium account is opened from an identity issued by an independent identity provider. The badge ties the agent's NFT to its owner's account, so a Tughra mandate is a public commitment by an identifiable person — without revealing who that is.

## Why this design

- **A vault that refills, not a contract wallet that pays.** x402 on Concordium is a plain account transfer the seller's sponsor co-signs, so payments must come from an account; a contract that paid sellers would need a custom scheme every seller and facilitator understands, and couldn't run "wait 20 s / ask me" tiers without the owner online. So the contract does what only a contract can — hold the owner's money and release at most one period's budget per period to the agent's account — and Tughra does the per-payment policy. Concordium's protocol-level spending locks are where the vault moves later.
- **Not a separate mandate contract.** Registry metadata is already owner-gated, already readable through Concordium's registry MCP, and attached to the badge sellers already check — one place to trust and discover. The cost is a value-size limit, handled by compression ([spec](spec/mandate-extension-v1.md)).
- **Not only an off-chain policy server.** That's the status quo: the seller can't see the limits and the owner can't prove them.
- **Not facilitator-side only.** The sponsor sees every payment and could enforce the mandate, but no public Concordium x402 facilitator exists yet, so each seller runs its own; the guard runs there. A hosted facilitator running the same check is on the mainnet path.

## Concordium components used

| Component | How Tughra uses it | Code |
|---|---|---|
| **Agent Registry (CIS-8004)** | Agent and seller registered as NFTs; mandate and kill switch stored as metadata (`tughra.mandate.v1`, `tughra.status`); agent wallet bound with `setAgentWallet` (signed by the agent key); Agent Cards pinned with `setAgentURI` | [`src/pin.ts`](src/pin.ts), [`src/registry.ts`](src/registry.ts) |
| **Verified by Concordium badge** | Sent on every paid request (`X-Concordium-Badge`) and checked by sellers; also the payee rule *"any badged seller"* | [`src/verify.ts`](src/verify.ts), [`src/guard.ts`](src/guard.ts) |
| **ERC-8004 / A2A Agent Card** | Built with the registry MCP's `build_agent_card`, plus a Tughra extension pointing at the [mandate spec](spec/mandate-extension-v1.md) | [`registry/agent-card.json`](registry/agent-card.json) |
| **x402 payments (`@x402/concordium`)** | `exact` scheme, native CCD, **sponsored transactions** (protocol v10): the agent signs only its transfer, the seller's sponsor pays the fee | [`src/tughra.ts`](src/tughra.ts), [`src/seller.ts`](src/seller.ts) |
| **Hosted Agent Registry MCP** | Every registry read and transaction builder (`agent_of`, `get_metadata`, `check_badge`, `build_register`, `build_set_metadata`, …) | [`src/registry.ts`](src/registry.ts) |
| **MCP** | Tughra's own MCP server lets any agent buy within its mandate (`tughra_fetch`, `tughra_status`); owner actions are deliberately not exposed | [`src/mcp.ts`](src/mcp.ts) |
| **Smart contract** (Rust, `concordium-std` 11) | The Tughra vault `<13256,0>`: owner's funds, capped refills of the agent float, owner freeze / withdraw; tested on a simulated chain with `concordium-smart-contract-testing` | [`vault/src/lib.rs`](vault/src/lib.rs), [`src/vault.ts`](src/vault.ts) |
| **Concordium Wallet for Web** (browser wallet API) | The owner signs mandate edits and the kill switch in the dashboard; the signer only prepares the unsigned registry update and dry-runs it | [`src/dashboard.html`](src/dashboard.html) |
| **Wallet-proxy** (account history) | Sellers audit an agent's real spending; the signer counts it in its budget and reconciles payments a seller never confirmed | [`src/verify.ts`](src/verify.ts) |

## Live on testnet

| Item | Value |
|---|---|
| Agent | token **1663**, badge [`JyP9WHRqdgpnQ3Ut26w9b`](https://agent-registry-mcp.concordium.com/v1/check-badge/JyP9WHRqdgpnQ3Ut26w9b?network=testnet) (valid) |
| Seller | token **1665**, badge [`JyP9WKcoVjpe4HxYLGfh9`](https://agent-registry-mcp.concordium.com/v1/check-badge/JyP9WKcoVjpe4HxYLGfh9?network=testnet) (valid) |
| Registry | CIS-8004 `<12802,0>` (contract index, subindex) |
| Mandate | [`registry/mandate.json`](registry/mandate.json) — v4, signed in Concordium Wallet from the dashboard |
| Vault | contract `<13256,0>` ([`registry/vault.json`](registry/vault.json)): 10 CCD per UTC day to the agent, until 31 Dec |

Transactions (CCDExplorer): first sponsored x402 payment [`b1c219c7…`](https://ccdexplorer.io/testnet/transactions/b1c219c7a3aa7373cbe104eea5caeb2ffeebded0b7e35a1d446eb7e6f86060fa) · agent registered [`69731f30…`](https://ccdexplorer.io/testnet/transactions/69731f3090efb4ecd448c179cdfea611bf085e8873b30b344d99b8a7dd4b383b) · agent wallet bound [`96564f7e…`](https://ccdexplorer.io/testnet/transactions/96564f7ea002c2b5c19a7024bbf0ea2101fa00608ea638e5c29069d175ed108e) · Agent Card pinned [`0f196513…`](https://ccdexplorer.io/testnet/transactions/0f19651363dc811dde0e847220ade1871a0cdd2b07b501bf223e5d9c0220a5e6) · mandate v3 pinned (CLI) [`447aec80…`](https://ccdexplorer.io/testnet/transactions/447aec80daa7168a4817a91bef5b5bf5dd27f122dbf7a3697ec7a72125117e8e) · **mandate v4 signed in Concordium Wallet** [`9e1a9e49…`](https://ccdexplorer.io/testnet/transactions/9e1a9e49142a956a538277a6ad751d668ee8d79b082efc7d60ac8830ae5a359b) · **on-chain kill switch set from the wallet** [`2dde0cbe…`](https://ccdexplorer.io/testnet/transactions/2dde0cbe013e4686863e0ed5f1165a87cb042ee8a79c29a5e7f91a1ce0d7b442) and lifted [`2766e7db…`](https://ccdexplorer.io/testnet/transactions/2766e7dbc91f89b89bd3a8e1e5648a30b42ded5a258d5d139ca6e172ad3da9ce) · vault module deployed [`83375809…`](https://ccdexplorer.io/testnet/transactions/83375809d631c7499f0a0f8bac88f9df3bb0b4354759cc163f47ff5b4c955df9) · vault created with 40 CCD [`46723f62…`](https://ccdexplorer.io/testnet/transactions/46723f629aea1b06b713fac90a0e8db3391c5f4dae6ab26c38d4892864983976) · **agent float refilled by the vault** (3.5 → 10 CCD) [`abca7463…`](https://ccdexplorer.io/testnet/transactions/abca746319316b6a8cc720e0e8e6f8001fdb50b982125881a6e0d19a8df1525a) · from the dashboard via Concordium Wallet: vault deposit [`36854435…`](https://ccdexplorer.io/testnet/transactions/36854435e9f10c81b22ed28e3ed1f82755ba39682830be48b5c2acfa275cb6a5), **vault frozen** [`5d4c2d51…`](https://ccdexplorer.io/testnet/transactions/5d4c2d51db2242c3f4f9c5262053517197cea081629e49f77be923fe23ca00ac) and resumed [`8341f9cd…`](https://ccdexplorer.io/testnet/transactions/8341f9cdb471f99b10f55e302d88f8474e687aeb61ac4c009c622e890ee29e38) · seller registered [`07a13d93…`](https://ccdexplorer.io/testnet/transactions/07a13d932bdac6acb48a36513dfdb9bbbd1b24b99141cab17e920ebcf5a0d475) · payment accepted after seller verification [`e95c86de…`](https://ccdexplorer.io/testnet/transactions/e95c86de4b9e7f6779d2cb178f3f0163466c2f72b74cdfc477ede214311e7ab4) · payment released after owner approval [`0ccaef18…`](https://ccdexplorer.io/testnet/transactions/0ccaef18fd97e0595af01d21d609995490f0ab9d41321b047cd23058ac880fc0)

## Run it

**Requirements:** Node ≥ 23.6 (runs TypeScript directly). Rust only to rebuild or test the vault: `cd vault && cargo concordium build --schema-embed --out dist/module.wasm.v1 --schema-base64-out dist/schema.b64 && cargo test` (cargo-concordium 5, target `wasm32v1-none`). Five Concordium testnet accounts from Concordium Wallet for Web, each funded once from the wallet's *Request CCD* faucet (20,000 test CCD): **owner** (registry writes), **agent** (the float), **seller** (receives payments), **sponsor** (pays fees, ~5 test CCD per payment), **other** (only for the impostor and unbadged-seller tests). Export each with *Export to file* and keep the files **outside** the repo.

```bash
npm install
cp .env.example .env          # wallet export paths + two random secrets: TUGHRA_OWNER_TOKEN, TUGHRA_AGENT_TOKEN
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
npm run tughra                # signer on 127.0.0.1:4020 — dashboard at http://127.0.0.1:4020/ (paste the owner token)

curl -X POST 127.0.0.1:4020/fetch -H "x-agent-token: $TUGHRA_AGENT_TOKEN" -H 'content-type: application/json' \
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
    "tughra": {
      "command": "node",
      "args": ["/absolute/path/to/tughra/src/mcp.ts"],
      "env": { "TUGHRA_AGENT_TOKEN": "<same as in .env>" }
    }
  }
}
```

Claude gets `tughra_fetch` and `tughra_status` — nothing that could approve, cancel or unfreeze. `TUGHRA_URL` overrides the signer address (default `http://127.0.0.1:4020`).

## Protect your own x402 seller (one hook)

```ts
import { tughraGuard } from "./src/guard.ts";

resourceServer.onAfterVerify(tughraGuard());   // @x402/core x402ResourceServer
```

After the facilitator verifies a payment and before it settles, the guard checks badge, payer = agent wallet, kill switch, on-chain mandate and on-chain spending, and aborts settlement otherwise. [`src/guard-example.ts`](src/guard-example.ts) runs it inside the official resource server. For custom servers, call `tughraCheck(badge, payer, requirements)`. Network and registry come from [`src/chain.ts`](src/chain.ts).

## Security notes and limits

- **Testnet only.** No real funds, no real identities.
- `/fetch` needs the agent token and refuses browser requests, so a web page can't make the agent pay. Owner actions need a separate owner token that the agent never receives, and the dashboard never embeds it. Mandate edits and the kill switch are signed in the owner's browser wallet, so the owner key needn't be on the agent's machine at all (the CLI needs it only for registration and float top-ups). An agent with full shell access to that machine could still read the owner token and the agent key — that's why the float is one period's budget, and the vault contract keeps it there.
- *Any badged seller* means **accountable, not trustworthy**: anyone can register a badged seller, so a prompt-injected agent could pay an attacker's badged seller within the instant tier until the daily budget runs out. Use an explicit allow list for tighter control. A payee counts as badged only if it owns a valid agent NFT.
- Fails closed: if the signer can't read the mandate, the kill switch or the agent's on-chain spending it doesn't sign, and if a seller's checks can't complete it doesn't settle.
- Freezing stops new payments; a signature already handed to a seller stays valid until it expires (≤ 5 min, the seller's `maxTimeoutSeconds`, capped by the signer).
- A seller sees only finalized spending, so two payments racing inside one finality window (~10 s) could both pass its audit; the signer's own budget counts pending payments and still holds.
- Payments a seller never confirms stay reserved until their signature expires, then are settled from chain history.
- The mandate's size is limited by registry metadata (~478 bytes after compression; an explicit allow list fits a handful of addresses). Details in the [spec](spec/mandate-extension-v1.md).

## Path to mainnet

1. **Stablecoin mandates via Protocol-Level Tokens.** `@x402/concordium` already supports PLT transfers (EURR, USDR); mandates gain an `asset` per limit.
2. **Protocol-level custody.** Today the vault contract bounds what reaches the agent. With protocol-level spending locks the agent account itself gets the limit, and the vault becomes optional. On mainnet a refill costs about a cent, so the signer can refill with the agent key instead of a keeper.
3. **Everything the owner does, from the wallet.** Mandate edits and the kill switch are already wallet-signed; next, approvals (a wallet-signed message instead of the owner token) and float top-ups, so nothing owner-side lives on the agent's machine.
4. **Sellers.** No public Concordium x402 facilitator exists yet: a hosted facilitator + sponsor that runs `tughra-guard` makes the check independent of each seller. Publish the guard for other x402 server adapters. A sponsored transfer is 635 NRG — about 5 test CCD on testnet, around one euro cent on mainnet — so micro-prices need batching under the mandate.
5. **Fleets and attributes.** One owner, many agents (CIS-8 binds external keys to an account), one mandate each; sellers may additionally ask the owner for zero-knowledge attribute proofs (age, residence).
6. **Audit trail for EU AI Act record-keeping**: today's local CSV/JSON export, signed by the signer and anchored on chain, so an auditor needn't trust the operator's file.

## Repository (main files)

```
src/policy.ts        mandate rules → allow | delay | require_approval | deny (+ reason)
src/tughra.ts        signer daemon: key, queue, ledger, owner API, dashboard, reconcile
src/dashboard.html   owner console
src/mcp.ts           MCP server for agents (tughra_fetch, tughra_status)
src/verify.ts        on-chain checks: badge, wallet, mandate, kill switch, spending audit
src/guard.ts         tughra-guard for x402 sellers (+ guard-example.ts)
src/seller.ts        demo x402 seller (facilitator + sponsor in-process)
src/pin.ts           owner CLI for the registry;  src/float.ts  keeps the agent float (refills from the vault)
vault/               Tughra vault smart contract (Rust) + tests;  src/vault.ts  owner CLI;  src/vault-chain.ts  shared access
src/mandate.ts       canonical JSON, hash, on-chain encoding;  src/chain.ts / registry.ts  network + registry access
src/impostor.ts      demo attack: a stranger claiming our badge
spec/                Tughra mandate extension v1
registry/            public agent + seller cards, mandate, token ids, vault address
scripts/smoke.sh     live end-to-end test
```

## Glossary

- **Mandate** — the owner's written spending rules for one agent ([spec](spec/mandate-extension-v1.md)).
- **Badge** — *Verified by Concordium*: the address of the agent's CIS-8004 NFT; valid when the registry entry is active and its Agent Card matches the hash on chain. Its owner is an identity-backed Concordium account.
- **Agent wallet** — the account the registry says pays for the agent; Tughra holds its key.
- **x402** — HTTP 402 payments: the seller answers "pay this", the client retries with a signed payment; a **facilitator** verifies and submits it.
- **Sponsored transaction** — the seller's sponsor account pays the network fee (in **NRG**, Concordium's energy unit); the agent signs only its transfer.
- **Wallet-proxy** — Concordium's public service for account transaction history.
- **Float** — the balance kept in the agent account; the worst-case loss.

## License

MIT
