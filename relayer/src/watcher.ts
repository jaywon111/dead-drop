#!/usr/bin/env node
/**
 * Auto-release watcher.
 *
 * Escrow v10 stores, per invoice, only a watcher-encrypted seller payload
 * plus a creation-order index. This process scans both configured vaults,
 * decrypts payloads for due Funded invoices in memory, and calls the
 * permissionless auto_release_invoice. The contract still checks the
 * seller commitment, so a wrong/fake payload cannot divert payout.
 * Seller addresses are never logged.
 *
 * Env:
 *   DEAD_DROP_WATCHER_SECRET  Stellar secret; also derives X25519 key.
 *   DEAD_DROP_WATCH_VAULTS    Optional comma-separated vault ids.
 *                             Defaults to deployment.json instances.
 *   DEAD_DROP_RPC_URL         Optional Soroban RPC URL.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  Address,
  Contract,
  Keypair,
  Networks,
  TransactionBuilder,
  nativeToScVal,
  rpc,
  scValToNative,
} from "@stellar/stellar-sdk";
import { decryptWatcherSeller } from "./watcherCrypto.js";

const secret = process.env.DEAD_DROP_WATCHER_SECRET || process.env.DEAD_DROP_ADMIN_SECRET;
if (!secret) {
  console.error("Set DEAD_DROP_WATCHER_SECRET");
  process.exit(1);
}
const kp = Keypair.fromSecret(secret);
const server = new rpc.Server(
  process.env.DEAD_DROP_RPC_URL || "https://soroban-testnet.stellar.org",
);

function configuredVaults(): string[] {
  const fromEnv = (process.env.DEAD_DROP_WATCH_VAULTS || "")
    .split(",")
    .map((v) => v.trim())
    .filter(Boolean);
  if (fromEnv.length) return [...new Set(fromEnv)];
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(process.cwd(), "../deployment.json"),
    path.resolve(here, "../../deployment.json"),
    path.resolve(process.cwd(), "deployment.json"),
  ];
  for (const candidate of candidates) {
    if (!fs.existsSync(candidate)) continue;
    const deployment = JSON.parse(fs.readFileSync(candidate, "utf8"));
    const vaults = Object.values(deployment.instances || {})
      .map((instance: any) => instance?.contractId)
      .filter((v: unknown): v is string => typeof v === "string" && v.startsWith("C"));
    if (vaults.length) return [...new Set(vaults)];
  }
  throw new Error("No watcher vaults configured");
}

async function invoke(contract: string, fn: string, args: any[], simulate = false): Promise<any> {
  const account = await server.getAccount(kp.publicKey());
  const tx = new TransactionBuilder(account, {
    fee: "1000000",
    networkPassphrase: Networks.TESTNET,
  })
    .addOperation(new Contract(contract).call(fn, ...args))
    .setTimeout(120)
    .build();
  if (simulate) {
    const sim = await server.simulateTransaction(tx);
    if (rpc.Api.isSimulationError(sim)) throw new Error(sim.error);
    return sim.result ? scValToNative(sim.result.retval) : null;
  }
  const prepared = await server.prepareTransaction(tx);
  prepared.sign(kp);
  const sent = await server.sendTransaction(prepared);
  if (sent.status === "ERROR") throw new Error(JSON.stringify(sent));
  for (let i = 0; i < 30; i++) {
    await new Promise((resolve) => setTimeout(resolve, 2000));
    const result = await server.getTransaction(sent.hash);
    if (result.status === "SUCCESS") return sent.hash;
    if (result.status === "FAILED") throw new Error(`tx failed ${sent.hash}`);
  }
  throw new Error(`timeout ${sent.hash}`);
}

type WatchEntry = {
  invoice_id: bigint;
  status: unknown;
  delivered_at: bigint | null;
  release_after: bigint | null;
  watcher_payload: Uint8Array;
};

const now = BigInt(Math.floor(Date.now() / 1000));
let scanned = 0;
let due = 0;
let released = 0;
let skipped = 0;
let failures = 0;
let invalid = 0;

for (const vault of configuredVaults()) {
  let count: bigint;
  try {
    count = BigInt(await invoke(vault, "watch_count", [], true));
  } catch (error) {
    failures++;
    console.error(JSON.stringify({ vault, error: `watch_count failed: ${String(error)}` }));
    continue;
  }
  for (let start = 0n; start < count; start += 50n) {
    let page: WatchEntry[];
    try {
      page = await invoke(
        vault,
        "watch_page",
        [nativeToScVal(start, { type: "u64" }), nativeToScVal(50n, { type: "u64" })],
        true,
      );
    } catch (error) {
      failures++;
      console.error(JSON.stringify({ vault, start: start.toString(), error: String(error) }));
      continue;
    }
    for (const entry of page || []) {
      scanned++;
      const invoiceId = BigInt(entry.invoice_id);
      const status = Array.isArray(entry.status) ? String(entry.status[0]) : String(entry.status);
      const isDue =
        status === "Funded" &&
        entry.delivered_at !== null &&
        entry.release_after !== null &&
        BigInt(entry.release_after) <= now;
      if (!isDue) {
        skipped++;
        continue;
      }
      due++;
      try {
        const seller = decryptWatcherSeller({
          payload: entry.watcher_payload,
          vault,
          invoiceId,
          stellarSecret: secret,
        });
        const hash = await invoke(vault, "auto_release_invoice", [
          nativeToScVal(invoiceId, { type: "u64" }),
          new Address(seller).toScVal(),
        ]);
        released++;
        console.log(JSON.stringify({ vault, invoiceId: invoiceId.toString(), autoReleased: hash }));
      } catch (error) {
        const message = String(error);
        // Permanent bad rows (fake ciphertext, wrong seller) are logged
        // and skipped without turning every scheduled run red forever.
        // Transient RPC / submission errors still fail the run.
        if (/unable to authenticate|invalid watcher payload|decrypted seller|Error\(Contract, #11\)/.test(message)) {
          invalid++;
          console.error(JSON.stringify({ vault, invoiceId: invoiceId.toString(), invalidPayload: true }));
        } else {
          failures++;
          console.error(JSON.stringify({ vault, invoiceId: invoiceId.toString(), error: message }));
        }
      }
    }
  }
}

console.log(JSON.stringify({ scanned, due, released, skipped, invalid, failures }));
if (failures > 0) process.exitCode = 1;
