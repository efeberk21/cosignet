// MCP server (stdio) that lets any agent — e.g. Claude Desktop — buy through Cosignet.
// A thin shim: the long-lived daemon (src/cosignet.ts) holds the key, queue and ledger.
// Owner actions (approve/cancel/freeze) are deliberately NOT exposed: an agent must not approve itself.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const DAEMON = process.env.COSIGNET_URL ?? "http://127.0.0.1:4020";
const AGENT_TOKEN = process.env.COSIGNET_AGENT_TOKEN ?? ""; // must match the daemon's; given to the agent, never the owner token
const server = new McpServer({ name: "cosignet", version: "0.1.0" });

const text = (v: unknown) => ({ content: [{ type: "text" as const, text: typeof v === "string" ? v : JSON.stringify(v, null, 2) }] });
const ccd = (micro?: string) => (micro === undefined ? undefined : `${Number(micro) / 1e6} CCD`);

server.registerTool("cosignet_fetch", {
  description:
    "Fetch a URL that may require an x402 payment in CCD. Cosignet pays only if the owner's on-chain mandate allows it. " +
    "Returns the content when paid, 'pending' when the payment waits for a delay or the owner's approval (check later with cosignet_status), " +
    "or 'denied' with a reason. Never retry a denied request.",
  inputSchema: {
    url: z.string().url().describe("The resource to fetch"),
    maxCcd: z.number().positive().optional().describe("Refuse if the price is above this many CCD"),
  },
}, async ({ url, maxCcd }) => {
  const r = await fetch(`${DAEMON}/fetch`, {
    method: "POST", headers: { "content-type": "application/json", "x-agent-token": AGENT_TOKEN },
    body: JSON.stringify({ url, maxAmount: maxCcd === undefined ? undefined : String(Math.round(maxCcd * 1e6)) }),
  });
  const e = await r.json();
  if (!r.ok) return { ...text(`Cosignet error: ${e.error}`), isError: true };
  if (e.status === "free") return text(e.body);
  if (e.status === "paid") return text({ status: "paid", price: ccd(e.amount), content: e.body?.report ?? e.body, transaction: e.explorer });
  if (e.status === "pending") return text({ status: "pending", id: e.id, price: ccd(e.amount), waitsFor: e.releaseAt ? `auto-release at ${new Date(e.releaseAt * 1000).toISOString()} unless the owner cancels` : "owner approval" });
  return text({ status: e.status, price: ccd(e.amount), reason: e.reason });
});

server.registerTool("cosignet_status", {
  description: "Show the agent's remaining budget, whether spending is frozen, pending payments, and recent payments (with content of paid ones).",
  inputSchema: { id: z.string().optional().describe("A pending/paid request id to look up") },
}, async ({ id }) => {
  const s = await (await fetch(`${DAEMON}/status`)).json();
  const all = [...s.pending, ...s.recent];
  if (id) return text(all.find((e: any) => e.id === id) ?? `no recent request ${id}`);
  return text({
    frozen: s.frozen, mandate: s.mandate, expiresAt: s.expiresAt,
    periodRemaining: ccd(s.periodRemaining), totalRemaining: ccd(s.totalRemaining),
    pending: s.pending.map((e: any) => ({ id: e.id, url: e.url, price: ccd(e.amount), waitsFor: e.releaseAt ? "delay" : "owner approval" })),
    recent: s.recent.map((e: any) => ({ id: e.id, url: e.url, price: ccd(e.amount), status: e.status, reason: e.reason })),
  });
});

await server.connect(new StdioServerTransport());
console.error(`cosignet MCP connected to ${DAEMON}`); // stdout is the protocol channel
