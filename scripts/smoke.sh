#!/usr/bin/env bash
# End-to-end smoke test on testnet: every feature, live. Uses a throwaway ledger (data/smoke).
# Spends ~6.5 test CCD from the agent float (+ sponsor fees). Run from the repo root: bash scripts/smoke.sh
set -u
cd "$(dirname "$0")/.."
export COSIGNET_PORT=4040 COSIGNET_DATA=data/smoke SELLER_PORT=4041
rm -rf data/smoke && mkdir -p data/smoke
TOK=$(grep '^COSIGNET_OWNER_TOKEN=' .env | cut -d= -f2)
AT=$(grep '^COSIGNET_AGENT_TOKEN=' .env | cut -d= -f2)
D=http://127.0.0.1:$COSIGNET_PORT S=http://localhost:$SELLER_PORT
pass=0 fail=0
check() { if [ "$2" = "$3" ]; then echo "  ✔ $1"; pass=$((pass+1)); else echo "  ✖ $1 — expected '$3', got '$2'"; fail=$((fail+1)); fi; }
field() { node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{try{const j=JSON.parse(d);console.log(process.argv[1].split(".").reduce((o,k)=>o?.[k],j)??"")}catch{console.log("BAD_JSON")}})' "$1"; }
buy() { curl -s -m 120 -X POST $D/fetch -H "x-agent-token: $AT" -H 'content-type: application/json' -d "{\"url\":\"$S/reports/$1\"${2:+,\"maxAmount\":\"$2\"}}"; }
own() { curl -s -m 120 -X POST "$D/owner/$1" ${2:+-H "x-owner-token: $2"}; }

echo "== unit tests"; npm test 2>&1 | grep -q "ℹ fail 0" && check "policy + mandate unit tests" ok ok || check "unit tests" fail ok

# The ledger here is throwaway, so the seller's on-chain budget audit is checked separately below
# (it would otherwise refuse once real on-chain spending today exceeds the daily cap).
SELLER_CHAIN_AUDIT=false node --env-file=.env src/seller.ts > data/smoke/seller.log 2>&1 & SP=$!
SELLER_PORT=4043 SELLER_PAYEE_ENV=OTHER_WALLET_FILE node --env-file=.env src/seller.ts > data/smoke/other.log 2>&1 & OP=$!
node --env-file=.env src/cosignet.ts > data/smoke/cosignet.log 2>&1 & TP=$!
trap 'kill $SP $OP $TP 2>/dev/null' EXIT
for i in $(seq 1 30); do curl -s $D/status >/dev/null && curl -s $S/ >/dev/null && curl -s http://localhost:4043/ >/dev/null && break; sleep 1; done

echo "== registry (on chain)"
SHOW=$(node --env-file=.env src/pin.ts show 2>/dev/null)
echo "$SHOW" | grep -q "badge_valid: true" && check "badge valid" ok ok || check "badge valid" no ok
echo "$SHOW" | grep -q "matchesLocal: true" && check "on-chain mandate matches local" ok ok || check "mandate match" no ok

echo "== payments"
check "instant 0.5 CCD paid (seller verified badge + mandate)" "$(buy weather | field status)" paid
check "5 CCD refused: over per-payment" "$(buy whale | field reason)" over_per_payment
check "agent's own maxAmount respected" "$(buy market 1000000 | field reason)" over_agent_max_amount
DID=$(buy market | field id); check "2 CCD queued (delay tier)" "$(curl -s $D/status | field pending.0.id)" "$DID"
AID=$(buy deep-dive | field id)
check "approve without token refused" "$(own approve/$AID | field error)" "owner token required"
check "3 CCD paid after owner approval" "$(own approve/$AID $TOK | field status)" paid
CID=$(buy weather >/dev/null; buy market | field id)
check "owner cancels a queued payment" "$(own cancel/$CID $TOK | field status)" cancelled
echo "  … waiting for the delay tier to auto-release"; sleep 25
check "delayed 2 CCD auto-paid" "$(curl -s $D/status | node -e "let d='';process.stdin.on('data',c=>d+=c).on('end',()=>console.log(JSON.parse(d).recent.find(e=>e.id==='$DID')?.status))")" paid
# Spent 6 of 10 today; a pending 3 CCD approval reserves 3 more, so the next 2 CCD must hit the period cap.
RID=$(buy deep-dive | field id)
check "period budget enforced (pending reserves budget)" "$(buy market | field reason)" over_period_budget
own cancel/$RID $TOK >/dev/null

echo "== freeze"
check "freeze" "$(own freeze $TOK | field frozen)" true
check "payment while frozen refused" "$(buy weather | field reason)" frozen
check "unfreeze" "$(own unfreeze $TOK | field frozen)" false

echo "== payee rule: only Verified-by-Concordium sellers"
check "unbadged seller refused by the signer" "$(curl -s -m 60 -X POST $D/fetch -H "x-agent-token: $AT" -H 'content-type: application/json' -d '{"url":"http://localhost:4043/reports/weather"}' | field reason)" payee_not_allowed

echo "== seller's independent on-chain audit"
# The audit must see this run's ≥6 CCD on chain, and refuse exactly when real spending + amount exceeds the daily cap.
AUDIT=$(node --env-file=.env -e '
import("./src/verify.ts").then(async ({ verifyPayer, agentSpending }) => {
  const fs = require("fs"), a = JSON.parse(fs.readFileSync("registry/agent.json","utf8")), m = JSON.parse(fs.readFileSync("registry/mandate.json","utf8"));
  const AG = "3k3YJ4GCcNJDdp7qN4Hd9KjkE11djnJXAW25SjRGeFvn7etdBW", amount = 1000000n;
  const s = await agentSpending(AG, "3atTs2xKoZ4BWBTsnDMUsm7XNaNksqU7bHxV8an8b8coWXh71K", m);
  const v = await verifyPayer({ badge: a.badge, payer: AG, payee: "3o4S2qdd8zM2Tp2TkPiTeSepkCYHjxSRgkvmRd4h5GcP5rZZfF", amount, payeeBadged: true });
  const over = s.period + amount > BigInt(m.limits.perPeriod);
  const consistent = over ? v.reason === "over_period_budget_on_chain" : v.ok;
  console.log(s.period >= 6000000n && consistent ? "consistent" : `period=${s.period} verdict=${v.ok ? "ok" : v.reason}`); process.exit(0);
});' 2>/dev/null)
check "audit sees on-chain spending and refuses exactly at the daily cap" "$AUDIT" consistent

echo "== on-chain kill switch"
node --env-file=.env src/pin.ts freeze >/dev/null 2>&1
check "signer refuses while frozen on chain" "$(buy weather | field reason)" frozen_on_chain
SELLER_SIDE=$(node --env-file=.env -e '
import("./src/verify.ts").then(async ({ verifyPayer }) => {
  const a = JSON.parse(require("fs").readFileSync("registry/agent.json","utf8"));
  const v = await verifyPayer({ badge: a.badge, payer: "3k3YJ4GCcNJDdp7qN4Hd9KjkE11djnJXAW25SjRGeFvn7etdBW", payee: "3o4S2qdd8zM2Tp2TkPiTeSepkCYHjxSRgkvmRd4h5GcP5rZZfF", amount: 1n, payeeBadged: true, audit: false });
  console.log(v.ok ? "accepted" : v.reason); process.exit(0);
});' 2>/dev/null)
check "sellers refuse while frozen on chain" "$SELLER_SIDE" frozen_on_chain
node --env-file=.env src/pin.ts unfreeze >/dev/null 2>&1

echo "== attacks"
check "web page can't make the agent pay (no agent token)" "$(curl -s -X POST $D/fetch -H 'content-type: text/plain' -d "{\"url\":\"$S/reports/weather\"}" | field error)" "agent token required"
check "browser request refused even with the token (Origin set)" "$(curl -s -X POST $D/fetch -H "x-agent-token: $AT" -H 'Origin: https://evil.example' -d "{\"url\":\"$S/reports/weather\"}" | field error)" "agent token required"
check "impostor claiming our badge refused by seller" "$(node --env-file=.env src/impostor.ts $S/reports/weather 2>/dev/null | grep -o payer_is_not_agent_wallet)" payer_is_not_agent_wallet
M=$(curl -s $D/status | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{const m=JSON.parse(d).mandateDoc;console.log(JSON.stringify({limits:m.limits,tiers:m.tiers,payees:m.payees,expiresAt:m.expiresAt}))})')
check "owner tx builder: registry accepts the next mandate version (dry run)" "$(curl -s -X POST $D/chain/build/mandate -d "$M" | field receiveName)" CIS-8004.setMetadata
check "owner tx builder refuses unreachable tiers" "$(curl -s -X POST $D/chain/build/mandate -d "$(echo "$M" | sed 's/"instantMax":"[0-9]*"/"instantMax":"9000000"/')" | field error)" "instantMax must be <= delayMax"
check "owner tx builder refuses other web pages" "$(curl -s -X POST $D/chain/build/status -H 'Origin: https://evil.example' -d '{}' | field error)" "foreign origin"
if [ -f registry/vault.json ]; then
  VA=$(node --env-file=.env -e 'import("./src/vault-chain.ts").then(async m=>{const r=await m.dryRun(m.vaultRef(),require("./registry/mandate.json").agent,"setFrozen",true);console.log(r.ok?"ok":r.error);process.exit(0)})' 2>/dev/null)
  check "vault: only the owner can freeze it (agent refused by the contract, dry run)" "$VA" OnlyOwner
  check "vault: daily refill cap = mandate's daily budget" "$(curl -s -X POST $D/chain/refresh | field vault.limits.per_period)" "$(node -p 'require("./registry/mandate.json").limits.perPeriod')"
fi

echo "== unsettled payments are reconciled from the chain"
SELLER_PORT=4044 SELLER_FAULT=after-settle SELLER_CHAIN_AUDIT=false SELLER_TIMEOUT_S=30 node --env-file=.env src/seller.ts > data/smoke/fault-a.log 2>&1 & FA=$!
SELLER_PORT=4048 SELLER_FAULT=before-settle SELLER_CHAIN_AUDIT=false SELLER_TIMEOUT_S=30 node --env-file=.env src/seller.ts > data/smoke/fault-b.log 2>&1 & FB=$!
for i in $(seq 1 30); do curl -s http://localhost:4044/ >/dev/null && curl -s http://localhost:4048/ >/dev/null && break; sleep 1; done
UA=$(curl -s -m 120 -X POST $D/fetch -H "x-agent-token: $AT" -H 'content-type: application/json' -d '{"url":"http://localhost:4044/reports/weather"}' | field id)
UB=$(curl -s -m 120 -X POST $D/fetch -H "x-agent-token: $AT" -H 'content-type: application/json' -d '{"url":"http://localhost:4048/reports/weather"}' | field id)
st() { curl -s $D/status | node -e "let d='';process.stdin.on('data',c=>d+=c).on('end',()=>console.log(JSON.parse(d).recent.find(e=>e.id==='$1')?.status))"; }
check "seller crashed after broadcast → unsettled (budget kept)" "$(st $UA)" unsettled
echo "  … waiting for the signatures to expire and reconcile to run"; sleep 85
check "…then found on chain → paid" "$(st $UA)" paid
check "seller crashed before broadcast → budget released after expiry" "$(st $UB)" failed
kill $FA $FB 2>/dev/null

echo "== cosignet-guard inside the official @x402/core resource server"
G=$(node --env-file=.env src/guard-example.ts 2>/dev/null | tr '\n' ' ')
check "agent accepted, impostor refused (no settlement)" "$G" "agent: accepted impostor: refused (cosignet:payer_is_not_agent_wallet) "

echo "== MCP + dashboard"
MCP=$(COSIGNET_URL=$D node -e '
import("@modelcontextprotocol/sdk/client/index.js").then(async ({ Client }) => {
  const { StdioClientTransport } = await import("@modelcontextprotocol/sdk/client/stdio.js");
  const c = new Client({ name: "smoke", version: "0" });
  await c.connect(new StdioClientTransport({ command: "node", args: ["src/mcp.ts"], env: { ...process.env } }));
  const tools = (await c.listTools()).tools.map(t => t.name).sort().join(",");
  const r = await c.callTool({ name: "cosignet_status", arguments: {} });
  console.log(tools, JSON.parse(r.content[0].text).mandate); await c.close(); process.exit(0);
});' 2>/dev/null)
check "MCP exposes only fetch + status" "$MCP" "cosignet_fetch,cosignet_status cosignet-0001"
check "dashboard served" "$(curl -s $D/ | grep -o 'Owner console' | head -1)" "Owner console"
check "audit export (CSV)" "$(curl -s "$D/audit?format=csv" | head -1 | cut -d, -f1-6)" "id,time,url,payee,amountMicroCcd,decision"
check "dashboard shows on-chain match" "$(sleep 2; curl -s $D/status | field mandateOnChain)" true

echo; echo "passed $pass, failed $fail"; [ $fail -eq 0 ]
