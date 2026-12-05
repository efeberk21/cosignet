// Concordium network constants and wallet loading. The only module that reads key files.
// CONCORDIUM_NETWORK=mainnet switches every address below; the default is testnet.
import { readFileSync } from "node:fs";
import { AccountAddress, buildAccountSigner, parseWallet } from "@concordium/web-sdk";
import { CONCORDIUM_MAINNET_CAIP2, CONCORDIUM_TESTNET_CAIP2 } from "@x402/concordium";

const NETS = {
  testnet: { caip2: CONCORDIUM_TESTNET_CAIP2, grpc: "grpc.testnet.concordium.com", registry: { index: 12802n, subindex: 0n },
    explorer: "https://ccdexplorer.io/testnet", walletProxy: "https://wallet-proxy.testnet.concordium.com", label: "Concordium testnet" },
  mainnet: { caip2: CONCORDIUM_MAINNET_CAIP2, grpc: "grpc.mainnet.concordium.software", registry: { index: 10082n, subindex: 0n },
    explorer: "https://ccdexplorer.io/mainnet", walletProxy: "https://wallet-proxy.mainnet.concordium.software", label: "Concordium mainnet" },
} as const;
export const NET_NAME = (process.env.CONCORDIUM_NETWORK ?? "testnet") as keyof typeof NETS;
if (!(NET_NAME in NETS)) throw new Error(`CONCORDIUM_NETWORK must be testnet or mainnet, not "${NET_NAME}"`);
const NET = NETS[NET_NAME];

export const NETWORK = NET.caip2; // CAIP-2, e.g. ccd:4221332d34e1694168c2a0c0b3fd0f27 (testnet)
export const NETWORK_LABEL = NET.label;
export const GRPC = { host: process.env.CCD_GRPC_HOST ?? NET.grpc, port: Number(process.env.CCD_GRPC_PORT ?? 20000), useTls: true };
export const GRPC_URL = `${GRPC.host}:${GRPC.port}`;
export const REGISTRY = NET.registry; // CIS-8004 Agent Registry
export const WALLET_PROXY = process.env.WALLET_PROXY_URL ?? NET.walletProxy;
export const EXPLORER = NET.explorer;
export const EXPLORER_TX = (hash: string) => `${EXPLORER}/transaction/${hash}`;

// Loads a "Concordium Wallet for Web" export (Export to file). Path comes from an env var.
export function loadWallet(envVar: string) {
  const path = process.env[envVar];
  if (!path) throw new Error(`${envVar} is not set (path to a Concordium Wallet for Web export file)`);
  const w = parseWallet(readFileSync(path, "utf8"));
  return { address: w.value.address, accountAddress: AccountAddress.fromBase58(w.value.address), signer: buildAccountSigner(w) };
}
