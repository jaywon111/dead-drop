/**
 * Pure decision logic for the Dead-Drop relayer.
 *
 * The relayer's whole job: a buyer pays the muxed address
 * W(escrow_contract, invoice_id) with a plain SAC transfer. That does not
 * invoke the escrow contract — the tokens land in the contract's pooled
 * balance and the SAC emits a `transfer` event whose data map carries
 * `to_muxed_id = invoice_id`. The invoice stays `Open` until the admin
 * attests the payment via `admin_credit_muxed_payment(invoice_id, buyer)`.
 *
 * This module decides, for one observed payment event, whether that
 * attestation is truthful. It credits ONLY when every check passes:
 *   - the event came from the escrow instance's own SAC token contract,
 *   - the event's `to` is this escrow contract (not some other contract
 *     that happens to share an invoice id),
 *   - the invoice exists and is still `Open`,
 *   - the amount equals the invoice amount exactly (no partial credit —
 *     the contract credits the full amount, so crediting a partial payment
 *     would pay the difference out of other invoices' pooled funds),
 *   - the payment landed before the invoice's `refund_after` timelock
 *     (crediting an expired payment would make it instantly refundable
 *     and start a claim/refund race the seller never agreed to).
 *
 * Everything here is deterministic and unit-tested; network I/O lives in
 * stellar.ts / index.ts.
 */
import { scValToNative, type xdr } from "@stellar/stellar-sdk";

/** One observed SAC transfer event that carried a `to_muxed_id`. */
export interface MuxedPayment {
  /** RPC event id when available; otherwise a synthesized stable key. */
  eventId: string;
  txHash: string;
  ledger: number;
  /** Ledger close time, unix seconds, when the RPC provides it. */
  ledgerClosedAtSec?: number;
  /** Payer address (G.../C...) from event topic[1]. */
  from: string;
  /** Destination base contract (C...) from event topic[2] — never W... */
  to: string;
  /** Emitting contract: the SAC that moved the tokens. */
  sacId: string;
  amount: bigint;
  invoiceId: bigint;
}

/** The slice of an on-chain invoice the relayer needs to decide. */
export interface InvoiceView {
  status: string; // "Open" | "Funded" | "Claimed" | "Refunded" | ...
  amount: bigint;
  buyer: string | null;
  refundAfter: bigint; // unix seconds
}

export type DecisionAction = "credit" | "skip" | "retry";

export interface Decision {
  action: DecisionAction;
  reason: string;
  /**
   * Terminal decisions (credited, already funded, amount mismatch, ...)
   * are recorded in the processed-set so rescans don't re-decide them.
   * Non-terminal ones (invoice not found yet, transient failures) are
   * left unrecorded so the overlap rescan retries them.
   */
  terminal: boolean;
}

/**
 * Parse one contract event into a MuxedPayment, or return null if it is
 * not a SAC-style `transfer` event carrying `to_muxed_id`. Plain transfers
 * (data = bare i128 amount) return null: they paid the bare C... address
 * with no invoice attribution and the relayer must not guess.
 */
export function parseMuxedTransferEvent(
  topics: xdr.ScVal[],
  data: xdr.ScVal,
  meta: { eventId: string; txHash: string; ledger: number; sacId: string; ledgerClosedAtSec?: number },
): MuxedPayment | null {
  if (topics.length < 3) return null;
  let topic0: unknown;
  try {
    topic0 = scValToNative(topics[0]!);
  } catch {
    return null;
  }
  if (topic0 !== "transfer") return null;

  let native: unknown;
  try {
    native = scValToNative(data);
  } catch {
    return null;
  }
  if (typeof native !== "object" || native === null || Array.isArray(native)) return null;
  const map = native as Record<string, unknown>;
  const amount = map["amount"];
  const muxedId = map["to_muxed_id"];
  if (typeof amount !== "bigint" || typeof muxedId !== "bigint") return null;

  const addrTopic = (i: number): string | null => {
    const t = topics[i];
    if (!t) return null;
    try {
      const v: unknown = scValToNative(t);
      return typeof v === "string" ? v : null;
    } catch {
      return null;
    }
  };
  const from = addrTopic(1);
  const to = addrTopic(2);
  if (!from || !to) return null;

  const payment: MuxedPayment = {
    eventId: meta.eventId,
    txHash: meta.txHash,
    ledger: meta.ledger,
    from,
    to,
    sacId: meta.sacId,
    amount,
    invoiceId: muxedId,
  };
  if (meta.ledgerClosedAtSec !== undefined) payment.ledgerClosedAtSec = meta.ledgerClosedAtSec;
  return payment;
}

/**
 * Normalize the `scValToNative` result of `get_invoice` into an
 * InvoiceView. Soroban unit-variant enums decode as e.g. `["Open"]`;
 * accept a bare string too so the logic survives SDK shape changes.
 * Returns null on any unexpected shape (caller treats as retry/failure,
 * never as creditable).
 */
export function normalizeInvoice(native: unknown): InvoiceView | null {
  if (typeof native !== "object" || native === null || Array.isArray(native)) return null;
  const rec = native as Record<string, unknown>;
  const rawStatus = rec["status"];
  const status = Array.isArray(rawStatus)
    ? typeof rawStatus[0] === "string"
      ? rawStatus[0]
      : null
    : typeof rawStatus === "string"
      ? rawStatus
      : null;
  const amount = rec["amount"];
  const refundAfter = rec["refund_after"];
  if (!status || typeof amount !== "bigint" || typeof refundAfter !== "bigint") return null;
  const addr = (v: unknown): string | null => (typeof v === "string" ? v : null);
  return {
    status,
    amount,
    buyer: addr(rec["buyer"]),
    refundAfter,
  };
}

/** Stable dedupe key for one payment event. */
export function eventKey(p: MuxedPayment): string {
  return p.eventId || `${p.txHash}:${p.ledger}:${p.invoiceId}:${p.from}:${p.amount}`;
}

/**
 * Decide what to do with one payment. `invoice` is null when
 * `get_invoice` reported the invoice does not exist (yet) — that is a
 * retry, not a skip: the payment may have raced ahead of creation, and
 * the overlap rescan will see it again once the invoice exists. (If the
 * invoice never exists, the event simply keeps being re-checked inside
 * the overlap window and then ages out; no credit is ever issued.)
 */
export function decide(
  payment: MuxedPayment,
  invoice: InvoiceView | null,
  ctx: { escrowId: string; sacId: string },
): Decision {
  if (payment.sacId !== ctx.sacId) {
    return { action: "skip", terminal: true, reason: `wrong SAC ${payment.sacId} (expected ${ctx.sacId}); not this escrow's asset` };
  }
  if (payment.to !== ctx.escrowId) {
    return { action: "skip", terminal: true, reason: `paid into ${payment.to}, not this escrow ${ctx.escrowId}` };
  }
  if (payment.amount <= 0n) {
    return { action: "skip", terminal: true, reason: "non-positive amount" };
  }
  if (invoice === null) {
    return { action: "retry", terminal: false, reason: `invoice ${payment.invoiceId} not found (yet); will re-check on rescan` };
  }
  if (invoice.status !== "Open") {
    // Idempotency anchor: a second scan, a second relayer, or a manual
    // admin credit all land here. Already-credited is success, not error.
    return { action: "skip", terminal: true, reason: `invoice ${payment.invoiceId} already ${invoice.status}; nothing to credit` };
  }
  if (payment.amount !== invoice.amount) {
    return {
      action: "skip",
      terminal: true,
      reason: `amount mismatch: paid ${payment.amount}, invoice ${payment.invoiceId} is ${invoice.amount}; exact payment required, no partial credit`,
    };
  }
  if (
    payment.ledgerClosedAtSec !== undefined &&
    BigInt(payment.ledgerClosedAtSec) >= invoice.refundAfter
  ) {
    return {
      action: "skip",
      terminal: true,
      reason: `payment landed at/after refund_after (${invoice.refundAfter}) for invoice ${payment.invoiceId}; not crediting an expired invoice`,
    };
  }
  return { action: "credit", terminal: true, reason: `exact payment for Open invoice ${payment.invoiceId}` };
}

export interface ProcessDeps {
  escrowId: string;
  sacId: string;
  dryRun: boolean;
  /** Terminal event keys already handled (persisted across restarts). */
  seen: Set<string>;
  getInvoice: (invoiceId: bigint) => Promise<InvoiceView | null>;
  credit: (payment: MuxedPayment) => Promise<{ hash: string; ledger?: number }>;
  log: (level: "info" | "warn" | "error", msg: string, fields?: Record<string, unknown>) => void;
}

export interface ProcessSummary {
  scanned: number;
  credited: number;
  wouldCredit: number;
  skipped: number;
  retries: number;
  failures: number;
  credits: { invoiceId: string; txHash: string; ledger?: number; paymentTxHash: string }[];
}

/**
 * Process a batch of payments in ledger order.
 *
 * Idempotency is layered:
 *  1. `seen` (persisted) drops events already terminally decided.
 *  2. Within a batch, once an invoice is credited, later payments for the
 *     same invoice are decided against a synthetic `Funded` view — the
 *     second exact payment is an overpayment into the pool, logged and
 *     skipped, never double-credited (the contract would reject it
 *     anyway with InvalidStatus).
 *  3. On-chain status: `decide` skips anything not `Open`, so even with
 *     a lost state file a rescan cannot double-credit.
 *  4. A credit transaction that fails (e.g. raced by a manual credit)
 *     is NOT marked seen; the next rescan re-reads the invoice and
 *     lands on layer 3.
 */
export async function processPayments(
  payments: MuxedPayment[],
  deps: ProcessDeps,
): Promise<ProcessSummary> {
  const summary: ProcessSummary = {
    scanned: payments.length,
    credited: 0,
    wouldCredit: 0,
    skipped: 0,
    retries: 0,
    failures: 0,
    credits: [],
  };
  const sorted = [...payments].sort((a, b) => a.ledger - b.ledger);
  const creditedThisBatch = new Set<string>();

  for (const payment of sorted) {
    const key = eventKey(payment);
    const fields = {
      invoice: payment.invoiceId.toString(),
      amount: payment.amount.toString(),
      from: payment.from,
      paymentTx: payment.txHash,
      ledger: payment.ledger,
    };
    if (deps.seen.has(key)) {
      summary.skipped++;
      continue;
    }

    let invoice: InvoiceView | null;
    if (creditedThisBatch.has(payment.invoiceId.toString())) {
      invoice = {
        status: "Funded",
        amount: payment.amount,
        buyer: null,
        refundAfter: 0n,
      };
    } else {
      try {
        invoice = await deps.getInvoice(payment.invoiceId);
      } catch (err) {
        summary.failures++;
        deps.log("error", "get_invoice failed; will retry on rescan", {
          ...fields,
          error: err instanceof Error ? err.message : String(err),
        });
        continue;
      }
    }

    const decision = decide(payment, invoice, deps);
    if (decision.action === "skip") {
      summary.skipped++;
      deps.log("warn", `skip: ${decision.reason}`, fields);
      if (decision.terminal) deps.seen.add(key);
      continue;
    }
    if (decision.action === "retry") {
      summary.retries++;
      deps.log("warn", `retry later: ${decision.reason}`, fields);
      continue; // never marked seen
    }

    // decision.action === "credit"
    if (deps.dryRun) {
      summary.wouldCredit++;
      deps.log("info", "dry-run: would credit", fields);
      continue; // not marked seen: a real run must still credit it
    }
    try {
      const res = await deps.credit(payment);
      summary.credited++;
      creditedThisBatch.add(payment.invoiceId.toString());
      deps.seen.add(key);
      summary.credits.push({
        invoiceId: payment.invoiceId.toString(),
        txHash: res.hash,
        ...(res.ledger !== undefined ? { ledger: res.ledger } : {}),
        paymentTxHash: payment.txHash,
      });
      deps.log("info", "credited muxed payment", {
        ...fields,
        creditTx: res.hash,
        ...(res.ledger !== undefined ? { creditLedger: res.ledger } : {}),
      });
    } catch (err) {
      summary.failures++;
      deps.log("error", "admin_credit_muxed_payment failed; will retry on rescan", {
        ...fields,
        error: err instanceof Error ? err.message : String(err),
      });
      // Not marked seen on purpose (layer 4 above).
    }
  }
  return summary;
}
