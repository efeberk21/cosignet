# Cosignet mandate extension v1

How an agent's spending mandate and kill switch are published on the Concordium Agent Registry (CIS-8004), so any seller can read and enforce them. Referenced from the agent's Agent Card as the extension `https://github.com/efeberk21/cosignet/blob/main/spec/mandate-extension-v1.md`.

## Where it lives

Two metadata keys on the agent's CIS-8004 token. Only the token's owner can write them (`setMetadata`).

| Key | Value |
|---|---|
| `cosignet.mandate.v1` | The mandate, encoded as below |
| `cosignet.status` | UTF-8 `frozen` = owner's kill switch is on. Anything else, or missing, = active |

The agent's paying account is the token's registered **agent wallet** (`setAgentWallet`, which the wallet's own key must sign). The owner account must not be the agent wallet, or the agent could rewrite its own limits.

## Mandate fields

All amounts are **microCCD as decimal strings** (`"3000000"` = 3 CCD). Times are ISO 8601 UTC.

| Field | Meaning |
|---|---|
| `id`, `version` | Mandate identifier and revision |
| `agent` | The agent wallet this mandate is for (must equal the payer) |
| `asset` | `"CCD"` |
| `limits.perPayment` | Max amount of one payment |
| `limits.perPeriod`, `limits.periodSeconds` | Budget per period; periods are epoch-aligned (`86400` = UTC days) |
| `limits.total` | Budget over the mandate's life |
| `payees.allow` | Account addresses that may be paid |
| `payees.anyBadged` | Also allow any payee that owns a valid Verified-by-Concordium agent NFT |
| `tiers.instantMax` | Up to this: pay at once |
| `tiers.delayMax`, `tiers.delaySeconds` | Up to this: wait, owner may cancel; above it (≤ `perPayment`): owner must approve |
| `expiresAt` | No payments at or after this time |
| `issuedAt` | Spending is counted from here (re-issuing resets the budgets) |

Valid mandates satisfy `instantMax ≤ delayMax ≤ perPayment ≤ perPeriod ≤ total`.

## Encoding

`value = "z1:" + base64(deflateRaw(canonicalJSON(mandate)))`

- **Canonical JSON**: keys sorted at every level, no whitespace, integers only.
- Why not plain JSON: the testnet registry rejects metadata values containing `"` (`InvalidMetadata`, -7208) and `setMetadata` fails to parse values larger than about 478 bytes. Deflate keeps a typical mandate near 350 bytes.
- The mandate's identity is `sha256(canonicalJSON(mandate))`, never the hash of the encoded value.
- Readers also accept plain `base64(canonicalJSON)` (v1 values written before compression).

## How a seller verifies a payment

Before settling an x402 payment whose request carries `X-Concordium-Badge: <badge>`:

1. The badge resolves to a token in the trusted CIS-8004 registry, the agent is Active and its badge is valid.
2. The verified payer equals the token's agent wallet, and is not the token's owner.
3. `cosignet.status` is not `frozen`.
4. The mandate decodes, is for this payer and hasn't expired. The amount is ≤ `perPayment`, and the payee is allowed.
5. All CCD that left the agent's account since `issuedAt`, by any transaction type, fees excluded (excluding transfers back to the owner), plus this amount, stay within `perPeriod` for the current period and within `total`.

Reference implementation: [`src/verify.ts`](../src/verify.ts) and the x402 hook [`src/guard.ts`](../src/guard.ts).
