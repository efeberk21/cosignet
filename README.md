# Tughra

> **Your agent's seal of authority — with limits you set.**

A *tughra* was the Ottoman sultan's calligraphic seal: it made a decree valid and hard to forge. Tughra puts that seal on your AI agent's spending authority.

Concordium proves *who* your agent is. Tughra enforces *what it may spend* — and publishes the limits so anyone can check them.

The owner writes a spending **mandate** for their agent: per-payment limit, period and total budgets, allowed payees (or "Verified by Concordium agents only"), expiry, and approval tiers. The mandate is pinned on the Concordium Agent Registry (CIS-8004) under the agent's NFT. Tughra runs on the owner's machine, holds the agent account's key, and signs **x402 CCD payments** only within the mandate. Sellers verify the agent's badge and mandate on chain before accepting. The owner can approve, cancel, or freeze at any time.

Built for the Concordium Trusted Agents Hackathon (Encode Club). **Testnet only.**

## Status
Work in progress — setup and demo instructions coming soon.

## Honesty note
Limits are enforced by the Tughra signer. On chain: badge, Agent Card, mandate, and payments. The agent account holds only a small float, so the worst-case loss is bounded on chain.
