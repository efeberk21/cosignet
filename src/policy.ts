// Cosignet policy engine: decides what happens to one payment request under a mandate.
// Pure function, no I/O. Amounts are microCCD as bigint.

export type Mandate = {
  id: string;
  version: number;
  agent: string; // agent account address
  asset: "CCD";
  limits: { perPayment: string; perPeriod: string; periodSeconds: number; total: string }; // microCCD strings
  payees: { allow: string[]; anyBadged: boolean }; // allowed if listed, or (anyBadged && payee is badged)
  tiers: { instantMax: string; delayMax: string; delaySeconds: number }; // above delayMax → owner approval
  expiresAt: string; // ISO 8601
  issuedAt?: string; // ISO 8601; the total budget counts on-chain spending from here (seller audit)
};

// A ledger entry that counts against the budget: paid, or pending (reserved).
export type Spend = { amount: bigint; at: number }; // at = unix seconds

export type State = { frozen: boolean; spends: Spend[] };

export type Request = { payee: string; amount: bigint; payeeBadged: boolean; now: number };

export type Decision =
  | { kind: "allow" }
  | { kind: "delay"; releaseAt: number }
  | { kind: "require_approval" }
  | { kind: "deny"; reason: DenyReason };

export type DenyReason =
  | "frozen"
  | "expired"
  | "payee_not_allowed"
  | "over_per_payment"
  | "over_period_budget"
  | "over_total_budget"
  | "invalid_amount";

export function periodStart(now: number, periodSeconds: number): number {
  return Math.floor(now / periodSeconds) * periodSeconds; // epoch-aligned, so "1d" = UTC day
}

export function decide(m: Mandate, s: State, r: Request): Decision {
  const L = m.limits;
  if (s.frozen) return deny("frozen");
  if (r.now >= Date.parse(m.expiresAt) / 1000) return deny("expired");
  if (r.amount <= 0n) return deny("invalid_amount");
  if (!(m.payees.allow.includes(r.payee) || (m.payees.anyBadged && r.payeeBadged))) return deny("payee_not_allowed");
  if (r.amount > BigInt(L.perPayment)) return deny("over_per_payment");

  // A newly issued mandate starts counting from issuedAt (the owner re-sets the budget by re-issuing).
  const issued = m.issuedAt ? Date.parse(m.issuedAt) / 1000 : 0;
  const counted = s.spends.filter((x) => x.at >= issued);
  const from = Math.max(periodStart(r.now, L.periodSeconds), issued);
  if (sum(counted.filter((x) => x.at >= from)) + r.amount > BigInt(L.perPeriod)) return deny("over_period_budget");
  if (sum(counted) + r.amount > BigInt(L.total)) return deny("over_total_budget");

  if (r.amount <= BigInt(m.tiers.instantMax)) return { kind: "allow" };
  if (r.amount <= BigInt(m.tiers.delayMax)) return { kind: "delay", releaseAt: r.now + m.tiers.delaySeconds };
  return { kind: "require_approval" };
}

// Rejects mandates whose tiers can't all be reached or whose numbers are malformed.
export function validateMandate(m: Mandate): string[] {
  const errs: string[] = [];
  const nums = { ...m.limits, instantMax: m.tiers.instantMax, delayMax: m.tiers.delayMax };
  for (const [k, v] of Object.entries(nums)) {
    if (k === "periodSeconds") continue;
    if (typeof v !== "string" || !/^\d+$/.test(v)) errs.push(`${k} must be a microCCD integer string`);
  }
  if (errs.length) return errs;
  const b = (v: string) => BigInt(v);
  if (!(Number.isInteger(m.limits.periodSeconds) && m.limits.periodSeconds > 0)) errs.push("periodSeconds must be > 0");
  if (!(m.tiers.delaySeconds >= 0)) errs.push("delaySeconds must be >= 0");
  if (b(m.tiers.instantMax) > b(m.tiers.delayMax)) errs.push("instantMax must be <= delayMax");
  if (b(m.tiers.delayMax) > b(m.limits.perPayment)) errs.push("delayMax must be <= perPayment");
  if (b(m.limits.perPayment) > b(m.limits.perPeriod)) errs.push("perPayment must be <= perPeriod");
  if (b(m.limits.perPeriod) > b(m.limits.total)) errs.push("perPeriod must be <= total");
  if (Number.isNaN(Date.parse(m.expiresAt))) errs.push("expiresAt must be ISO 8601");
  if (m.issuedAt !== undefined && !(Date.parse(m.issuedAt) < Date.parse(m.expiresAt))) errs.push("issuedAt must be ISO 8601 and before expiresAt");
  return errs;
}

const deny = (reason: DenyReason): Decision => ({ kind: "deny", reason });
const sum = (xs: Spend[]) => xs.reduce((a, x) => a + x.amount, 0n);
