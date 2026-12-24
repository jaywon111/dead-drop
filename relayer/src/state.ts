/**
 * Relayer state file: last scanned ledger + terminally-processed event
 * keys. This is an optimization and an audit trail, NOT a safety
 * mechanism — safety comes from the on-chain invoice status check, so
 * losing this file causes rescans, never double-credits.
 */
import { readFileSync, renameSync, writeFileSync } from "node:fs";

export interface RelayerState {
  version: 1;
  contractId: string;
  sacId: string;
  /** Highest ledger fully scanned (exclusive upper bound of last scan). */
  lastScannedLedger: number;
  /** Terminal event keys, oldest first, capped. */
  processed: string[];
}

const MAX_PROCESSED = 10_000;

export function loadState(path: string, contractId: string, sacId: string): RelayerState {
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as Partial<RelayerState>;
    if (
      raw.version === 1 &&
      raw.contractId === contractId &&
      raw.sacId === sacId &&
      typeof raw.lastScannedLedger === "number" &&
      Array.isArray(raw.processed)
    ) {
      return {
        version: 1,
        contractId,
        sacId,
        lastScannedLedger: raw.lastScannedLedger,
        processed: raw.processed.filter((k): k is string => typeof k === "string"),
      };
    }
    // State for a different escrow/asset: start fresh rather than
    // trusting another instance's cursor.
  } catch {
    // Missing or corrupt state file: start fresh (safe, see header).
  }
  return { version: 1, contractId, sacId, lastScannedLedger: 0, processed: [] };
}

export function saveState(path: string, state: RelayerState): void {
  const trimmed: RelayerState = {
    ...state,
    processed: state.processed.slice(-MAX_PROCESSED),
  };
  // Write-then-rename so a crash mid-write can't corrupt the state.
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, JSON.stringify(trimmed, null, 2) + "\n", "utf8");
  renameSync(tmp, path);
}
