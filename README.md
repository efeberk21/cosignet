# Tughra

> **Your agent's seal of authority — with limits you set.**

A *tughra* was the Ottoman sultan's calligraphic seal: it made a decree valid and hard to forge. Tughra puts that seal on an AI agent's spending authority.

**Concordium proves *who* your agent is. Tughra enforces *what it may spend* — and publishes the limits on chain, so every seller can check them.**

Built for the Concordium Trusted Agents Hackathon (Encode Club). Runs live on **Concordium testnet**.

---

## The problem

An agent that can pay is useful. An agent holding its own wallet key has no spending limit: one bad prompt, one compromised tool, and the wallet is gone. Approving every payment by hand defeats the point of an agent. Today's middle ground is a spending policy hidden inside some server, which the seller on the other side can't see and the owner can't prove.

## What Tughra does

- **The owner writes a mandate**: per-payment limit, daily and total budgets, which sellers may be paid (a list, or *any Verified-by-Concordium seller*), expiry, and approval tiers — *instant*, *delayed and cancellable*, *needs my OK*.
- **The mandate lives on chain.** It's stored under the agent's NFT in the Concordium **Agent Registry (CIS-8004)**, written by the owner's account only. Anyone can read it.
- **Tughra holds the agent's key** and signs an **x402 CCD payment** only when the mandate allows it. The agent itself never touches a key; it asks Tughra over **MCP** (Claude Desktop or any MCP client) or HTTP.
- **Sellers verify before they settle**, from the chain alone: the agent's **Verified by Concordium badge**, that the payer *is* that agent's registered wallet, the on-chain mandate, the owner's on-chain kill switch, and the agent's **real on-chain spending** against the budgets. Payments that fail are never broadcast.
- **The owner stays in control**: approve or cancel queued payments, freeze instantly (locally or **on chain** — which stops every verifying seller even if the signer were compromised), all from a local dashboard.
- **The worst case is bounded on chain**: the agent account only ever holds a small float.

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
  T->>R: on-chain mandate == local? not frozen?
  T->>T: policy: limits, payee, budget, tier
  alt instant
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

| | Enforced by | Trust needed |
|---|---|---|
| Agent identity, owner, agent wallet | **Chain** (CIS-8004 registry + Verified by Concordium badge) | none |
| Mandate contents (limits, payees, expiry, tiers) | **Chain** — owner-only `setMetadata`; signer refuses to sign if its copy differs | none |
| Kill switch (`tughra.status = frozen`) | **Chain** + every verifying seller | none |
| Per-payment limit, payee rule, expiry | **Seller** (from chain) and **signer** | none |
| Daily and total budgets | **Seller** audits the agent's on-chain spending; **signer** enforces locally (incl. pending reservations) | none, for sellers that verify |
| Instant / delay / approval tiers, cancel | **Signer** | the signer you run |
| Worst-case loss | **Chain**: the agent account's balance (a small float) | none |

The signer is software the owner runs locally, open source. Even if it were compromised, the damage is capped by the float, and a verifying seller still refuses anything outside the on-chain mandate, over the on-chain budget, or after an on-chain freeze.

## Concordium components used

| Component | How Tughra uses it | Code |
|---|---|---|
| **Agent Registry (CIS-8004)** | Agent and seller registered as NFTs; the mandate and kill switch stored as on-chain metadata (`tughra.mandate.v1`, `tughra.status`); agent wallet bound with `setAgentWallet` (signed by the agent key); Agent Cards pinned with `setAgentURI` | [`src/pin.ts`](src/pin.ts), [`src/registry.ts`](src/registry.ts) |
| **Verified by Concordium badge** | Sent by the agent on every paid request (`X-Concordium-Badge`); checked by sellers; also the payee rule *"any badged seller"* | [`src/verify.ts`](src/verify.ts), [`src/guard.ts`](src/guard.ts) |
| **ERC-8004 / A2A Agent Card** | Generated with the registry MCP's `build_agent_card`, plus a Tughra extension pointing at the on-chain mandate key | [`registry/agent-card.json`](registry/agent-card.json) |
| **x402 payments (`@x402/concordium`)** | `exact` scheme, native CCD, **sponsored transactions** (protocol v10): the agent signs only its transfer, the seller's sponsor pays the fee | [`src/tughra.ts`](src/tughra.ts), [`src/seller.ts`](src/seller.ts) |
| **Hosted Agent Registry MCP** | Every registry read and transaction builder (`agent_of`, `get_metadata`, `check_badge`, `build_register`, `build_set_metadata`, …) | [`src/registry.ts`](src/registry.ts) |
| **MCP** | Tughra's own MCP server lets any agent buy within its mandate (`tughra_fetch`, `tughra_status`); owner actions are deliberately not exposed | [`src/mcp.ts`](src/mcp.ts) |
| **Wallet-proxy history** | Sellers audit an agent's real spending; the signer reconciles payments a seller never confirmed | [`src/verify.ts`](src/verify.ts) |

## Live on testnet

| | |
|---|---|
| Agent | token **1663**, badge [`JyP9WHRqdgpnQ3Ut26w9b`](https://agent-registry-mcp.concordium.com/v1/check-badge/JyP9WHRqdgpnQ3Ut26w9b?network=testnet) (badge valid) |
| Seller | token **1665**, badge [`JyP9WKcoVjpe4HxYLGfh9`](https://agent-registry-mcp.concordium.com/v1/check-badge/JyP9WKcoVjpe4HxYLGfh9?network=testnet) (badge valid) |
| Registry | CIS-8004 `<12802,0>` on testnet |
| Mandate | [`registry/mandate.json`](registry/mandate.json) — v2, pinned on chain |

Transactions (CCDExplorer):
- First sponsored x402 CCD payment — [`b1c219c7…`](https://ccdexplorer.io/testnet/transactions/b1c219c7a3aa7373cbe104eea5caeb2ffeebded0b7e35a1d446eb7e6f86060fa)
- Agent registered with its mandate — [`69731f30…`](https://ccdexplorer.io/testnet/transactions/69731f3090efb4ecd448c179cdfea611bf085e8873b30b344d99b8a7dd4b383b)
- Agent wallet bound (`setAgentWallet`) — [`96564f7e…`](https://ccdexplorer.io/testnet/transactions/96564f7ea002c2b5c19a7024bbf0ea2101fa00608ea638e5c29069d175ed108e)
- Agent Card pinned (`setAgentURI`) — [`9750a288…`](https://ccdexplorer.io/testnet/transactions/9750a288e04fc881ff328c4c9e6747430af11e9ee936eaccac3ff344587de25e)
- Mandate v2 pinned (`setMetadata`) — [`534b202c…`](https://ccdexplorer.io/testnet/transactions/534b202ce273777e2175e246a4fcc54ffbad1258ddc943ddc02d8a2d27037912)
- Seller registered — [`07a13d93…`](https://ccdexplorer.io/testnet/transactions/07a13d932bdac6acb48a36513dfdb9bbbd1b24b99141cab17e920ebcf5a0d475)
- Payment accepted after seller-side verification — [`e95c86de…`](https://ccdexplorer.io/testnet/transactions/e95c86de4b9e7f6779d2cb178f3f0163466c2f72b74cdfc477ede214311e7ab4)
- Payment released after owner approval — [`0ccaef18…`](https://ccdexplorer.io/testnet/transactions/0ccaef18fd97e0595af01d21d609995490f0ab9d41321b047cd23058ac880fc0)

## Run it

Requirements: Node ≥ 23.6 (runs TypeScript directly, no build step), five Concordium testnet accounts exported from Concordium Wallet for Web (owner, agent, seller, sponsor, other). Keep the export files **outside** the repo.

```bash
npm install
cp .env.example .env          # point the *_WALLET_FILE paths at your exports, set TUGHRA_OWNER_TOKEN
npm test                      # unit tests

npm run seller                # demo seller on :4021 (x402, facilitator + sponsor in-process)
npm run tughra                # signer on 127.0.0.1:4020 — dashboard at http://127.0.0.1:4020/
```

Buy something as the agent:

```bash
curl -X POST 127.0.0.1:4020/fetch -H 'content-type: application/json' \
     -d '{"url":"http://localhost:4021/reports/weather"}'     # 0.5 CCD → paid instantly
# /reports/market (2 CCD) waits 20 s, /reports/deep-dive (3 CCD) needs your OK, /reports/whale (5 CCD) is refused
```

Try to cheat:

```bash
npm run impostor              # a funded stranger claims our agent's badge → seller refuses, nothing settles
npm run pin freeze            # owner's on-chain kill switch → signer and sellers refuse; `npm run pin unfreeze`
```

Owner setup for your own agent (`npm run pin <cmd>`): `register` → `wallet` → `card` (commit + push the card) → `uri`; edit [`registry/mandate.json`](registry/mandate.json) then `mandate`; `show` prints what the chain says.

End-to-end check against the live testnet (28 checks, ~6 min, spends ~7 test CCD):

```bash
bash scripts/smoke.sh
```

## Use it from Claude (or any MCP agent)

Add to Claude Desktop's config (Settings → Developer → Edit Config), with the Tughra signer running:

```json
{
  "mcpServers": {
    "tughra": { "command": "node", "args": ["C:/path/to/tughra/src/mcp.ts"] }
  }
}
```

Then ask Claude to fetch a report. It gets `tughra_fetch` and `tughra_status` — nothing that could approve, cancel or unfreeze.

## Protect your own x402 seller (one line)

```ts
import { tughraGuard } from "./src/guard.ts";

resourceServer.onAfterVerify(tughraGuard());   // @x402/core x402ResourceServer
```

After the facilitator verifies a payment and before it settles, the guard checks the badge, payer = agent wallet, kill switch, on-chain mandate and on-chain spending, and aborts settlement otherwise. [`src/guard-example.ts`](src/guard-example.ts) runs it inside the official resource server. For custom servers, call `tughraCheck(badge, payer, requirements)`.

## Security notes and honest limits

- **Testnet only.** No real funds, no real identities.
- The signer and the agent may share a machine. The signer binds to `127.0.0.1`, owner actions need a token the agent never receives through MCP, and the dashboard never embeds it. An agent with full shell access to the owner's machine could still read files; that's why the float is small and sellers re-check everything on chain.
- The registry rejects metadata containing `"` and caps `setMetadata` values near 478 bytes, so mandates are stored as `z1:` + base64(deflate(canonical JSON)). The SHA-256 is always over the canonical JSON.
- A seller sees only finalized spending; two payments racing inside one finality window (~10 s) could both pass the on-chain audit. The signer's local budget, which counts pending payments, still holds.
- When a seller never confirms a payment, the signer keeps the amount reserved until the signature expires, then reconciles from chain history (matched by payee, amount and time window, since the final hash includes the sponsor's signature).
- Mandate edits, freeze and registration are signed with the owner key from a CLI. A browser-wallet flow is on the roadmap.

## Path to mainnet

1. **Stablecoin mandates via Protocol-Level Tokens.** `@x402/concordium` already supports PLT transfers (EURR, USDR); mandates gain an `asset` per limit.
2. **Protocol-Level Locks for custody.** Today the bound is the agent float. With Locks, the owner keeps custody at the protocol layer and Tughra releases only within the mandate, turning the float into a protocol guarantee.
3. **Owner signs from Concordium Wallet.** Mandate edits, kill switch and approvals signed in the browser wallet instead of a CLI.
4. **Sellers.** Publish `tughra-guard` as a package for `@x402/express` and friends; a hosted facilitator + sponsor so sellers don't run their own. On testnet a sponsored transfer costs ~5 test CCD; on mainnet the same 635 NRG costs around one euro cent, so micro-prices must clear that.
5. **Fleets.** One owner, many agents (CIS-8 external keys), one mandate per agent, one dashboard.
6. **Audit export** for EU AI Act record-keeping: every decision already carries a reason and a CCDExplorer link.

## Repository

```
src/policy.ts        mandate rules → allow | delay | require_approval | deny (+ reason)
src/tughra.ts        signer daemon: key, queue, ledger, owner API, dashboard, reconcile
src/dashboard.html   owner console
src/mcp.ts           MCP server for agents (tughra_fetch, tughra_status)
src/verify.ts        on-chain checks: badge, wallet, mandate, kill switch, spending audit
src/guard.ts         tughra-guard for x402 sellers
src/seller.ts        demo x402 seller (facilitator + sponsor in-process)
src/pin.ts           owner CLI for the registry
src/mandate.ts       canonical JSON, hash, on-chain encoding
registry/            public agent + seller cards, mandate, token ids
scripts/smoke.sh     live end-to-end test (28 checks)
```

## Glossary

- **Mandate** — the owner's written spending rules for one agent.
- **Badge** — *Verified by Concordium*: the agent's CIS-8004 NFT address; proves a verified human stands behind it.
- **Agent wallet** — the account the registry says pays for the agent; Tughra holds its key.
- **x402** — HTTP 402 payments: the seller answers "pay this", the client retries with a signed payment.
- **Sponsored transaction** — the seller's sponsor account pays the network fee; the agent signs only its transfer.
- **Float** — the small balance kept in the agent account; the worst-case loss.

## License

MIT
