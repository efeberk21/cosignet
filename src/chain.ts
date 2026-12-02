// Concordium testnet constants and wallet loading. The only module that reads key files.
import { readFileSync } from "node:fs";
import { AccountAddress, buildAccountSigner, parseWallet } from "@concordium/web-sdk";
import { CONCORDIUM_TESTNET_CAIP2 } from "@x402/concordium";

export const NETWORK = CONCORDIUM_TESTNET_CAIP2; // ccd:4221332d34e1694168c2a0c0b3fd0f27
export const GRPC = { host: process.env.CCD_GRPC_HOST ?? "grpc.testnet.concordium.com", port: Number(process.env.CCD_GRPC_PORT ?? 20000), useTls: true };
export const GRPC_URL = `${GRPC.host}:${GRPC.port}`;
export const REGISTRY = { index: 12802n, subindex: 0n }; // testnet CIS-8004
export const EXPLORER_TX = (hash: string) => `https://ccdexplorer.io/testnet/transactions/${hash}`;

// Loads a "Concordium Wallet for Web" export (Export to file). Path comes from an env var.
export function loadWallet(envVar: string) {
  const path = process.env[envVar];
  if (!path) throw new Error(`${envVar} is not set (path to a Concordium Wallet for Web export file)`);
  const w = parseWallet(readFileSync(path, "utf8"));
  return { address: w.value.address, accountAddress: AccountAddress.fromBase58(w.value.address), signer: buildAccountSigner(w) };
}
