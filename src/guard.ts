// cosignet-guard: drop-in seller protection for any x402 resource server on Concordium.
//
//   import { cosignetGuard } from "./guard.ts";
//   resourceServer.onAfterVerify(cosignetGuard());   // @x402/core x402ResourceServer
//
// After the facilitator verifies a payment and BEFORE it is settled, the guard checks on chain that
// the payer is the wallet of a Verified-by-Concordium agent (badge sent in X-Concordium-Badge),
// not frozen by its owner, whose Cosignet mandate allows this amount to this payee, and whose real
// on-chain spending leaves room in the mandate's budgets. Otherwise settlement is aborted:
// nothing is broadcast, nobody pays a fee.
import { accountBadged, verifyPayer, type Verdict } from "./verify.ts";

export const BADGE_HEADER = "x-concordium-badge";
export type GuardOptions = { audit?: boolean }; // audit=false skips the on-chain spending re-check

// Core check, usable from any server: the badge header value, the verified payer, the accepted requirements.
export async function cosignetCheck(badge: string | undefined, payer: string | undefined, req: { payTo: string; amount: string }, opts: GuardOptions = {}): Promise<Verdict> {
  if (!badge) return { ok: false, reason: "no_badge_header" };
  if (!payer) return { ok: false, reason: "no_verified_payer" };
  return verifyPayer({ badge, payer, payee: req.payTo, amount: BigInt(req.amount), payeeBadged: await accountBadged(req.payTo), audit: opts.audit });
}

// AfterVerifyHook for @x402/core's x402ResourceServer.
export function cosignetGuard(opts: GuardOptions = {}) {
  return async (ctx: { requirements: { payTo: string; amount: string }; result: { payer?: string }; transportContext?: any }) => {
    const badge = ctx.transportContext?.request?.adapter?.getHeader?.(BADGE_HEADER);
    const v = await cosignetCheck(badge, ctx.result.payer, ctx.requirements, opts);
    if (!v.ok) return { abort: true as const, reason: `cosignet:${v.reason}`, message: `Refused by Cosignet guard: ${v.reason.replaceAll("_", " ")}` };
  };
}
