/**
 * Soroban RPC plumbing for the relayer: read contract state by simulation,
 * scan SAC transfer events, and submit admin credits. Testnet by default;
 * the network passphrase is fixed to testnet so a misconfigured RPC URL
 * cannot silently point the admin key at mainnet.
 */
import {
  Account,
  Address,
  Asset,
  BASE_FEE,
  Contract,
  Keypair,
  Networks,
  TransactionBuilder,
  nativeToScVal,
  rpc,
  scValToNative,
  type xdr,
} from "@stellar/stellar-sdk";
import { normalizeInvoice, parseMuxedTransferEvent, type InvoiceView, type MuxedPayment } from "./core.js";

export const TESTNET_PASSPHRASE = Networks.TESTNET;
export const DEFAULT_RPC_URL = "https://soroban-testnet.stellar.org";
export const DEFAULT_ESCROW_ID = "CB2DJ5EMTALW5HF7ZEJKLDD6TS7JIE5LW7PG7IAHCE4FE7L4XXOAR32L";

/** Parse "XLM" or "CODE:ISSUER" and derive the SAC contract id. */
export function sacIdForAsset(spec: string): { sacId: string; label: string } {
  const trimmed = spec.trim();
  let asset: Asset;
  if (trimmed.toUpperCase() === "XLM" || trimmed.toLowerCase() === "native") {
    asset = Asset.native();
  } else {
    const [code, issuer, ...rest] = trimmed.split(":");
    if (!code || !issuer || rest.length > 0) {
      throw new Error(`asset must be XLM or CODE:ISSUER, got: ${spec}`);
    }
    asset = new Asset(code, issuer);
  }
  return {
    sacId: asset.contractId(TESTNET_PASSPHRASE),
    label: asset.isNative() ? "XLM" : `${asset.getCode()}:${asset.getIssuer()}`,
  };
}

export class RelayerChain {
  readonly server: rpc.Server;
  constructor(rpcUrl: string) {
    this.server = new rpc.Server(rpcUrl);
  }

  async latestLedger(): Promise<number> {
    return (await this.server.getLatestLedger()).sequence;
  }

  async oldestLedger(): Promise<number> {
    return (await this.server.getHealth()).oldestLedger;
  }

  /** Simulate a read-only contract call; returns scValToNative(retval). */
  private async simulateRead(contractId: string, method: string, params: xdr.ScVal[]): Promise<unknown> {
    // Simulation needs a source account; a random unfunded one works for
    // pure reads on the public RPC. Fall back to synthetic sequence 0.
    const sourceId = Keypair.random().publicKey();
    let account: Account;
    try {
      account = await this.server.getAccount(sourceId);
    } catch {
      account = new Account(sourceId, "0");
    }
    const tx = new TransactionBuilder(account, {
      fee: BASE_FEE,
      networkPassphrase: TESTNET_PASSPHRASE,
    })
      .addOperation(new Contract(contractId).call(method, ...params))
      .setTimeout(60)
      .build();
    const sim = await this.server.simulateTransaction(tx);
    if (rpc.Api.isSimulationError(sim)) {
      throw new Error(`simulation of ${method} failed: ${sim.error}`);
    }
    const retval = sim.result?.retval;
    return retval ? scValToNative(retval) : undefined;
  }

  async contractAdmin(escrowId: string): Promise<string> {
    const v = await this.simulateRead(escrowId, "admin", []);
    if (typeof v !== "string") throw new Error(`admin() returned unexpected value: ${String(v)}`);
    return v;
  }

  async contractToken(escrowId: string): Promise<string> {
    const v = await this.simulateRead(escrowId, "token", []);
    if (typeof v !== "string") throw new Error(`token() returned unexpected value: ${String(v)}`);
    return v;
  }

  /**
   * Read one invoice. Returns null iff the contract reports it does not
   * exist (Error::InvoiceNotFound = contract error #1); other simulation
   * failures throw so the caller retries instead of deciding blind.
   */
  async getInvoice(escrowId: string, invoiceId: bigint): Promise<InvoiceView | null> {
    let native: unknown;
    try {
      native = await this.simulateRead(escrowId, "get_invoice", [
        nativeToScVal(invoiceId, { type: "u64" }),
      ]);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      // Soroban contract errors surface in simulation diagnostics as
      // Error(Contract, #1). #1 is InvoiceNotFound in this contract.
      if (/Error\(Contract,\s*#1\)/.test(msg)) return null;
      throw err;
    }
    const view = normalizeInvoice(native);
    if (!view) throw new Error(`get_invoice(${invoiceId}) returned unexpected shape`);
    return view;
  }

  /**
   * Scan SAC `transfer` events into this escrow between two ledgers
   * (inclusive start, exclusive end) and return those carrying a
   * `to_muxed_id`.
   *
   * Topic filters pin topic[2] to the escrow contract, so the scan is
   * selective even on the busy native XLM SAC. Both the current 4-topic
   * shape [transfer, from, to, asset] (CAP-67) and the older 3-topic
   * shape [transfer, from, to] are requested (filters are OR-ed; a
   * filter must match the event's topic count exactly).
   *
   * Ledger ranges are chunked: wide getEvents calls trip the public
   * RPC's processing limit (verified live in the web app).
   */
  async fetchMuxedPayments(args: {
    sacId: string;
    escrowId: string;
    startLedger: number;
    endLedger: number; // exclusive
  }): Promise<MuxedPayment[]> {
    const transferSymbol = nativeToScVal("transfer", { type: "symbol" }).toXdr("base64");
    const escrowTopic = new Address(args.escrowId).toScVal().toXdr("base64");
    const filters: rpc.Api.EventFilter[] = [
      { type: "contract", contractIds: [args.sacId], topics: [[transferSymbol, "*", escrowTopic, "*"]] },
      { type: "contract", contractIds: [args.sacId], topics: [[transferSymbol, "*", escrowTopic]] },
    ];
    const payments: MuxedPayment[] = [];
    const CHUNK = 8_000;
    const LIMIT = 1_000;
    for (let chunkStart = args.startLedger; chunkStart < args.endLedger; chunkStart += CHUNK) {
      const chunkEnd = Math.min(args.endLedger, chunkStart + CHUNK);
      let cursor: string | undefined;
      for (;;) {
        const res =
          cursor === undefined
            ? await this.server.getEvents({ filters, startLedger: chunkStart, endLedger: chunkEnd, limit: LIMIT })
            : await this.server.getEvents({ filters, cursor, limit: LIMIT });
        for (const ev of res.events) {
          if (ev.ledger < chunkStart || ev.ledger >= chunkEnd) continue;
          const closedAtSec = ev.ledgerClosedAt
            ? Math.floor(Date.parse(ev.ledgerClosedAt) / 1000)
            : undefined;
          const parsed = parseMuxedTransferEvent(ev.topic, ev.value, {
            eventId: ev.id,
            txHash: ev.txHash,
            ledger: ev.ledger,
            sacId: ev.contractId ? ev.contractId.contractId() : args.sacId,
            ...(closedAtSec !== undefined && Number.isFinite(closedAtSec)
              ? { ledgerClosedAtSec: closedAtSec }
              : {}),
          });
          if (parsed) payments.push(parsed);
        }
        if (!res.cursor || res.events.length < LIMIT) break;
        cursor = res.cursor;
      }
    }
    payments.sort((a, b) => a.ledger - b.ledger);
    return payments;
  }

  /**
   * Submit `admin_credit_muxed_payment(invoice_id, buyer)` signed by the
   * admin key (the transaction source, so invoker auth is satisfied by
   * the envelope signature). Simulates first: if simulation says the
   * invoice is no longer Open, that throws before any fee is spent.
   */
  async creditMuxedPayment(args: {
    escrowId: string;
    adminSecret: string;
    invoiceId: bigint;
    buyer: string;
  }): Promise<{ hash: string; ledger?: number }> {
    const keypair = Keypair.fromSecret(args.adminSecret);
    const account = await this.server.getAccount(keypair.publicKey());
    const tx = new TransactionBuilder(account, {
      fee: BASE_FEE,
      networkPassphrase: TESTNET_PASSPHRASE,
    })
      .addOperation(
        new Contract(args.escrowId).call(
          "admin_credit_muxed_payment",
          nativeToScVal(args.invoiceId, { type: "u64" }),
          new Address(args.buyer).toScVal(),
        ),
      )
      .setTimeout(60)
      .build();
    const sim = await this.server.simulateTransaction(tx);
    if (rpc.Api.isSimulationError(sim)) {
      throw new Error(`simulation of admin_credit_muxed_payment failed: ${sim.error}`);
    }
    if (rpc.Api.isSimulationRestore(sim)) {
      throw new Error("simulation says ledger entries must be restored first; restore via Stellar Lab and retry");
    }
    const assembled = rpc.assembleTransaction(tx, sim).build();
    assembled.sign(keypair);
    const sent = await this.server.sendTransaction(assembled);
    if (sent.status === "ERROR" || sent.status === "TRY_AGAIN_LATER") {
      const detail = sent.errorResult ? ` errorResult=${sent.errorResult.toXdr("base64")}` : "";
      throw new Error(`sendTransaction rejected: status=${sent.status}${detail}`);
    }
    for (let attempt = 0; attempt < 40; attempt++) {
      const result = await this.server.getTransaction(sent.hash);
      if (result.status === rpc.Api.GetTransactionStatus.SUCCESS) {
        return { hash: sent.hash, ledger: result.ledger };
      }
      if (result.status === rpc.Api.GetTransactionStatus.FAILED) {
        throw new Error(`credit transaction ${sent.hash} failed on-chain (ledger ${result.ledger})`);
      }
      await new Promise((resolve) => setTimeout(resolve, 1500));
    }
    throw new Error(`timed out waiting for credit transaction ${sent.hash}; check it manually before retrying`);
  }
}
