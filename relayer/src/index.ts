#!/usr/bin/env node
/**
 * dead-drop-relayer — autonomous muxed-payment crediting (Stellar testnet).
 *
 * Watches the escrow instance's SAC for `transfer` events into the escrow
 * contract carrying `to_muxed_id = invoice_id`, verifies each against
 * `get_invoice` (exists, Open, exact amount, not expired),
 * and calls `admin_credit_muxed_payment` signed by the admin key.
 * Idempotent: rescans, restarts, and duplicate events cannot
 * double-credit (see core.ts for the layered argument).
 *
 * The admin secret comes ONLY from the DEAD_DROP_ADMIN_SECRET env var —
 * never a CLI flag (shell history / process list), never hardcoded.
 * --dry-run needs no secret and submits nothing.
 *
 * Usage:
 *   DEAD_DROP_ADMIN_SECRET=S... node dist/index.js --once
 *   DEAD_DROP_ADMIN_SECRET=S... node dist/index.js            # watch mode
 *   node dist/index.js --once --dry-run
 *
 * Flags: --once --dry-run --contract C... --asset XLM|CODE:ISSUER
 *        --rpc <url> --start-ledger <n> --lookback <ledgers>
 *        --overlap <ledgers> --poll-seconds <n> --state-file <path>
 * Env:   DEAD_DROP_ADMIN_SECRET DEAD_DROP_CONTRACT DEAD_DROP_ASSET
 *        DEAD_DROP_RPC_URL DEAD_DROP_STATE_FILE DEAD_DROP_POLL_SECONDS
 */
import { Keypair } from "@stellar/stellar-sdk";
import { processPayments } from "./core.js";
import { loadState, saveState } from "./state.js";
import { DEFAULT_ESCROW_ID, DEFAULT_RPC_URL, RelayerChain, sacIdForAsset } from "./stellar.js";

interface Config {
  once: boolean;
  dryRun: boolean;
  contractId: string;
  assetSpec: string;
  rpcUrl: string;
  startLedger?: number;
  lookback: number;
  overlap: number;
  pollSeconds: number;
  stateFile: string;
  adminSecret?: string;
}

function log(level: "info" | "warn" | "error", msg: string, fields?: Record<string, unknown>): void {
  const line = { ts: new Date().toISOString(), level, msg, ...(fields ?? {}) };
  const text = JSON.stringify(line);
  if (level === "error") console.error(text);
  else console.log(text);
}

function parseConfig(argv: string[]): Config {
  const flags = new Map<string, string>();
  const booleans = new Set<string>();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--help" || arg === "-h") {
      console.log(
        "dead-drop-relayer [--once] [--dry-run] [--contract C...] [--asset XLM|CODE:ISSUER]\n" +
          "  [--rpc <url>] [--start-ledger <n>] [--lookback <ledgers>] [--overlap <ledgers>]\n" +
          "  [--poll-seconds <n>] [--state-file <path>]\n" +
          "Admin secret via DEAD_DROP_ADMIN_SECRET env only. See relayer/README.md.",
      );
      process.exit(0);
    }
    if (!arg.startsWith("--")) throw new Error(`unexpected argument: ${arg} (see --help)`);
    const eq = arg.indexOf("=");
    const name = eq === -1 ? arg.slice(2) : arg.slice(2, eq);
    if (name === "once" || name === "dry-run") {
      booleans.add(name);
    } else if (eq !== -1) {
      flags.set(name, arg.slice(eq + 1));
    } else {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("--")) throw new Error(`flag --${name} requires a value`);
      flags.set(name, next);
      i++;
    }
  }
  const allowed = new Set(["contract", "asset", "rpc", "start-ledger", "lookback", "overlap", "poll-seconds", "state-file"]);
  for (const name of flags.keys()) {
    if (!allowed.has(name)) throw new Error(`unknown flag --${name} (see --help)`);
  }
  const num = (name: string, fallback: number): number => {
    const raw = flags.get(name);
    if (raw === undefined) return fallback;
    const n = Number(raw);
    if (!Number.isInteger(n) || n < 0) throw new Error(`--${name} must be a non-negative integer, got: ${raw}`);
    return n;
  };
  const env = process.env;
  const dryRun = booleans.has("dry-run");
  const adminSecret = env["DEAD_DROP_ADMIN_SECRET"]?.trim() || undefined;
  if (!dryRun && !adminSecret) {
    throw new Error(
      "DEAD_DROP_ADMIN_SECRET is required (or pass --dry-run to verify without submitting). " +
        "The secret is read from the environment only, never from a flag or file in this repo.",
    );
  }
  if (adminSecret) {
    try {
      Keypair.fromSecret(adminSecret);
    } catch {
      throw new Error("DEAD_DROP_ADMIN_SECRET is not a valid Stellar secret key (S...)");
    }
  }
  const startLedgerRaw = flags.get("start-ledger");
  return {
    once: booleans.has("once"),
    dryRun,
    contractId: flags.get("contract") ?? env["DEAD_DROP_CONTRACT"] ?? DEFAULT_ESCROW_ID,
    assetSpec: flags.get("asset") ?? env["DEAD_DROP_ASSET"] ?? "XLM",
    rpcUrl: flags.get("rpc") ?? env["DEAD_DROP_RPC_URL"] ?? DEFAULT_RPC_URL,
    ...(startLedgerRaw !== undefined ? { startLedger: num("start-ledger", 0) } : {}),
    lookback: num("lookback", 10_000),
    overlap: num("overlap", 200),
    pollSeconds: num("poll-seconds", Number(env["DEAD_DROP_POLL_SECONDS"] ?? 10) || 10),
    stateFile: flags.get("state-file") ?? env["DEAD_DROP_STATE_FILE"] ?? "./relayer.state.json",
    ...(adminSecret ? { adminSecret } : {}),
  };
}

async function main(): Promise<number> {
  const cfg = parseConfig(process.argv.slice(2));
  const { sacId, label } = sacIdForAsset(cfg.assetSpec);
  const chain = new RelayerChain(cfg.rpcUrl);

  // Startup verification: refuse to run against a mismatched instance.
  // Crediting invoice ids from the wrong asset's SAC (or with the wrong
  // admin key) is exactly the failure this prevents.
  const [onChainAdmin, onChainToken] = await Promise.all([
    chain.contractAdmin(cfg.contractId),
    chain.contractToken(cfg.contractId),
  ]);
  if (onChainToken !== sacId) {
    throw new Error(
      `asset mismatch: escrow ${cfg.contractId} token() is ${onChainToken}, ` +
        `but --asset ${cfg.assetSpec} derives SAC ${sacId}. ` +
        `One escrow instance = one asset; point --contract/--asset at the same instance.`,
    );
  }
  const adminPublic = cfg.adminSecret ? Keypair.fromSecret(cfg.adminSecret).publicKey() : undefined;
  if (adminPublic && adminPublic !== onChainAdmin) {
    throw new Error(
      `admin mismatch: DEAD_DROP_ADMIN_SECRET controls ${adminPublic}, ` +
        `but escrow ${cfg.contractId} admin() is ${onChainAdmin}. Refusing to start.`,
    );
  }
  log("info", "relayer starting", {
    contract: cfg.contractId,
    asset: label,
    sac: sacId,
    admin: onChainAdmin,
    mode: cfg.once ? "once" : "watch",
    dryRun: cfg.dryRun,
    rpc: cfg.rpcUrl,
  });

  const state = loadState(cfg.stateFile, cfg.contractId, sacId);
  const seen = new Set(state.processed);
  let failures = 0;
  let stopping = false;
  const onSignal = () => {
    stopping = true;
    log("info", "shutdown requested; finishing current scan");
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);

  for (;;) {
    try {
      const [latest, oldest] = await Promise.all([chain.latestLedger(), chain.oldestLedger()]);
      const endLedger = latest + 1; // exclusive
      let startLedger: number;
      if (cfg.startLedger !== undefined && state.lastScannedLedger === 0) {
        startLedger = cfg.startLedger;
      } else if (state.lastScannedLedger > 0) {
        // Overlap rescan: events that were retry/failure last time (or
        // landed while we were down) are seen again; `seen` + on-chain
        // status make the rescan safe.
        startLedger = Math.max(1, state.lastScannedLedger - cfg.overlap);
      } else {
        startLedger = Math.max(1, latest - cfg.lookback);
      }
      startLedger = Math.max(startLedger, oldest);
      if (startLedger < endLedger) {
        const payments = await chain.fetchMuxedPayments({
          sacId,
          escrowId: cfg.contractId,
          startLedger,
          endLedger,
        });
        const summary = await processPayments(payments, {
          escrowId: cfg.contractId,
          sacId,
          dryRun: cfg.dryRun,
          seen,
          getInvoice: (id) => chain.getInvoice(cfg.contractId, id),
          credit: (payment) => {
            if (!cfg.adminSecret) throw new Error("no admin secret (dry-run should not reach credit)");
            return chain.creditMuxedPayment({
              escrowId: cfg.contractId,
              adminSecret: cfg.adminSecret,
              invoiceId: payment.invoiceId,
              buyer: payment.from,
            });
          },
          log,
        });
        failures += summary.failures;
        log("info", "scan complete", {
          fromLedger: startLedger,
          toLedger: latest,
          ...summary,
          credits: summary.credits,
        });
        if (!cfg.dryRun) {
          state.lastScannedLedger = endLedger;
          state.processed = [...seen];
          saveState(cfg.stateFile, state);
        }
      } else {
        log("info", "nothing new to scan", { latest });
      }
    } catch (err) {
      failures++;
      log("error", "scan failed", { error: err instanceof Error ? err.message : String(err) });
      if (cfg.once) return 1;
    }
    if (cfg.once || stopping) break;
    await new Promise((resolve) => setTimeout(resolve, cfg.pollSeconds * 1000));
    if (stopping) break;
  }
  log("info", "relayer stopped", { failures });
  return failures > 0 ? 1 : 0;
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (err: unknown) => {
    log("error", err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  },
);
