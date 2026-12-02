# Plenipo

> **Your agent's plenipotentiary — with limits you set.**

Concordium proves *who* your agent is. Plenipo proves *what it's allowed to spend*.

An owner writes a signed spending **mandate** for their agent (budgets, per-payment limit, allowed payees / badge-only payees, expiry, approval tiers). The mandate's hash is pinned in the agent's Agent Card on the Concordium Agent Registry (CIS-8004). The agent pays sellers over **x402 in CCD** (testnet, sponsored fees) only within the mandate; sellers verify the agent's Verified by Concordium badge and mandate before accepting. The owner can approve, cancel, or freeze at any time.

Built for the Concordium Trusted Agents Hackathon (Encode Club). **Testnet only.**

## Status
Work in progress — setup and demo instructions coming soon.

## Honesty note
In the MVP, limits are enforced by the Plenipo policy engine. On-chain: badge, Agent Card, mandate hash, and payments.
