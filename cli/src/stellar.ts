/**
 * Stellar testnet plumbing for Dead-Drop: SAC transfers to muxed contract
 * (W...) addresses, escrow contract calls, and transfer-event verification.
 *
 * Testnet only by default. No mainnet defaults anywhere in this file.
 */
import { createCipheriv, createHash, randomBytes } from "node:crypto";
import { x25519 } from "@noble/curves/ed25519.js";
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
  xdr,
} from "@stellar/stellar-sdk";
import { decodeMuxedContract } from "./muxed.js";

export const TESTNET_PASSPHRASE = Networks.TESTNET; // "Test SDF Network ; September 2015"
export const DEFAULT_RPC_URL = "https://soroban-testnet.stellar.org";
export const HORIZON_TESTNET_URL = "https://horizon-testnet.stellar.org";
export const FRIENDBOT_URL = "https://friendbot.stellar.org";

export interface ClientOpts {
  rpcUrl?: string;
  networkPassphrase?: string;
}

function makeServer(opts: ClientOpts): rpc.Server {
  return new rpc.Server(opts.rpcUrl ?? process.env["DEAD_DROP_RPC_URL"] ?? DEFAULT_RPC_URL);
}

function passphraseOf(opts: ClientOpts): string {
  return opts.networkPassphrase ?? TESTNET_PASSPHRASE;
}

/**
 * Links for a transaction hash.
 *
 * NOTE: `https://lab.stellar.org/transactions/<hash>?network=testnet` could
 * not be verified against Stellar Lab's documented routes (Lab's own
 * reference documents the transaction dashboard at /transaction/dashboard,
 * where you paste the hash and select Testnet, and direct contract links at
 * /r/testnet/contract/<id>). So we print the documented dashboard plus the
 * stellar.expert testnet explorer link, which does deep-link by hash.
 */
export function txLinks(hash: string): { labDashboard: string; explorer: string } {
  return {
    labDashboard: "https://lab.stellar.org/transaction/dashboard",
    explorer: `https://stellar.expert/explorer/testnet/tx/${hash}`,
  };
}

/** sha256 hex of a release code's UTF-8 bytes - the invoice commitment. */
export function hashReleaseCode(code: string): string {
  return createHash("sha256").update(code, "utf8").digest("hex");
}
/** @deprecated alias */
export const hashPassphrase = hashReleaseCode;

/** Parse a decimal asset amount (max 7 dp, Stellar precision) into stroops. */
export function parseAmountToStroops(text: string): bigint {
  const m = /^(\d+)(?:\.(\d{1,7}))?$/.exec(text.trim());
  if (!m) {
    throw new Error(
      `amount must be a non-negative decimal with at most 7 decimal places, got: ${text}`,
    );
  }
  const whole = BigInt(m[1]!);
  const frac = BigInt((m[2] ?? "").padEnd(7, "0") || "0");
  return whole * 10_000_000n + frac;
}

/** Format stroops as a decimal string (7 dp, trailing zeros trimmed). */
export function formatStroops(stroops: bigint): string {
  const sign = stroops < 0n ? "-" : "";
  const abs = stroops < 0n ? -stroops : stroops;
  const whole = abs / 10_000_000n;
  const frac = (abs % 10_000_000n).toString().padStart(7, "0").replace(/0+$/, "");
  return frac ? `${sign}${whole}.${frac}` : `${sign}${whole}`;
}

export interface ParsedAsset {
  asset: Asset;
  /** Stellar Asset Contract (SAC) id for this asset on the given network. */
  sacId: string;
  label: string;
}

/** Parse "XLM" (native) or "CODE:ISSUER_G..." and derive its SAC id. */
export function parseAsset(spec: string, networkPassphrase: string): ParsedAsset {
  const trimmed = spec.trim();
  let asset: Asset;
  if (trimmed.toUpperCase() === "XLM" || trimmed.toLowerCase() === "native") {
    asset = Asset.native();
  } else {
    const [code, issuer, ...rest] = trimmed.split(":");
    if (!code || !issuer || rest.length > 0) {
      throw new Error(`asset must be XLM or CODE:ISSUER, got: ${spec}`);
    }
    asset = new Asset(code, issuer); // throws on malformed code/issuer
  }
  return {
    asset,
    sacId: asset.contractId(networkPassphrase),
    label: asset.isNative() ? "XLM" : `${asset.getCode()}:${asset.getIssuer()}`,
  };
}

/** JSON.stringify that survives BigInt and Buffer/Uint8Array return values. */
export function toJson(value: unknown): string {
  return JSON.stringify(
    value,
    (_key, v: unknown) => {
      if (typeof v === "bigint") return v.toString();
      if (v instanceof Uint8Array) return Buffer.from(v).toString("hex");
      return v;
    },
    2,
  );
}

export interface InvokeResult {
  /** Present only when a transaction was actually submitted. */
  hash?: string;
  ledger?: number;
  /** scValToNative() of the contract function's return value, if any. */
  returnValue?: unknown;
}

/**
 * Simulate (and, unless `simulateOnly`, assemble/sign/submit/poll) a single
 * contract invocation via Soroban RPC.
 *
 * Signing: the transaction source account signs. Soroban auth entries that
 * require the source account ("invoker" auth) are satisfied by that
 * signature after `rpc.assembleTransaction`. Calls requiring auth from a
 * *different* account than the signer are not supported by this CLI.
 */
export async function invokeContract(args: {
  contractId: string;
  method: string;
  params: xdr.ScVal[];
  secret?: string;
  /** Source account for simulation when no secret is given (read-only calls). */
  source?: string;
  simulateOnly?: boolean;
  opts?: ClientOpts;
}): Promise<InvokeResult> {
  const opts = args.opts ?? {};
  const server = makeServer(opts);
  const keypair = args.secret ? Keypair.fromSecret(args.secret) : undefined;
  if (!args.simulateOnly && !keypair) {
    throw new Error(`${args.method}: --secret is required to submit a transaction`);
  }
  const sourceId = keypair?.publicKey() ?? args.source ?? Keypair.random().publicKey();

  let account: Account;
  try {
    account = await server.getAccount(sourceId);
  } catch (err) {
    if (!args.simulateOnly) {
      throw new Error(
        `could not load source account ${sourceId} from RPC (is it funded on testnet?): ${String(err)}`,
      );
    }
    // Read-only simulation can usually proceed with a synthetic account;
    // if the RPC rejects it, the simulation error below will say so and
    // the caller should pass --source/--secret for a funded account.
    account = new Account(sourceId, "0");
  }

  const tx = new TransactionBuilder(account, {
    fee: BASE_FEE,
    networkPassphrase: passphraseOf(opts),
  })
    .addOperation(new Contract(args.contractId).call(args.method, ...args.params))
    .setTimeout(60)
    .build();

  const sim = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim)) {
    throw new Error(`simulation of ${args.method} failed: ${sim.error}`);
  }

  if (args.simulateOnly) {
    const retval = sim.result?.retval;
    return retval ? { returnValue: scValToNative(retval) } : {};
  }
  if (rpc.Api.isSimulationRestore(sim)) {
    throw new Error(
      `${args.method}: simulation says ledger entries must be restored first; ` +
        `restore the contract footprint (e.g. via Stellar Lab) and retry`,
    );
  }

  const assembled = rpc.assembleTransaction(tx, sim).build();
  assembled.sign(keypair!);

  const sent = await server.sendTransaction(assembled);
  if (sent.status === "ERROR" || sent.status === "TRY_AGAIN_LATER") {
    const detail = sent.errorResult
      ? ` errorResult=${sent.errorResult.toXdr("base64")}`
      : "";
    throw new Error(`sendTransaction ${args.method} rejected: status=${sent.status}${detail}`);
  }
  // PENDING or DUPLICATE: poll until the RPC reports a final status.
  const hash = sent.hash;
  for (let attempt = 0; attempt < 40; attempt++) {
    const result = await server.getTransaction(hash);
    if (result.status === rpc.Api.GetTransactionStatus.SUCCESS) {
      const out: InvokeResult = { hash, ledger: result.ledger };
      if (result.returnValue) out.returnValue = scValToNative(result.returnValue);
      return out;
    }
    if (result.status === rpc.Api.GetTransactionStatus.FAILED) {
      throw new Error(
        `transaction ${hash} failed on-chain (ledger ${result.ledger}); ` +
          `resultXdr=${result.resultXdr.toXdr("base64")}`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 1500));
  }
  throw new Error(`timed out waiting for transaction ${hash} to be included; check it manually`);
}

/**
 * Pay a muxed contract address: SAC `transfer(from, to=W..., amount)`.
 * The SAC credits the plain contract C... and emits a transfer event whose
 * topics carry `to` = C... and whose data map carries `to_muxed_id`.
 */
export async function payMuxed(args: {
  secret: string;
  to: string;
  amountStroops: bigint;
  assetSpec?: string;
  opts?: ClientOpts;
}): Promise<InvokeResult & { sacId: string; assetLabel: string; contractId: string; invoiceId: bigint }> {
  const opts = args.opts ?? {};
  const { contractId, invoiceId } = decodeMuxedContract(args.to); // validates W...
  if (args.amountStroops <= 0n) throw new Error("amount must be greater than zero");
  const keypair = Keypair.fromSecret(args.secret);
  const { sacId, label } = parseAsset(args.assetSpec ?? "XLM", passphraseOf(opts));

  // Address('W...') parses as type 'muxedContract' on SDK >= 17.3 and
  // toScVal() encodes the muxed ScAddress the SAC expects.
  const toAddress = new Address(args.to);
  if (toAddress.type !== "muxedContract") {
    throw new Error(`destination is not a muxed contract address: ${args.to}`);
  }

  const result = await invokeContract({
    contractId: sacId,
    method: "transfer",
    params: [
      new Address(keypair.publicKey()).toScVal(),
      toAddress.toScVal(),
      nativeToScVal(args.amountStroops, { type: "i128" }),
    ],
    secret: args.secret,
    opts,
  });
  return { ...result, sacId, assetLabel: label, contractId, invoiceId };
}

// ---------------------------------------------------------------------------
// Escrow contract calls
//   create_invoice(random_id u64, seller_commitment BytesN<32>, amount, commitment, window_secs)
//   claim_invoice(buyer Address, id u64, preimage bytes, seller Address)
//   Only recorded buyer can release. Buyer must sign (secret is buyer).
//   refund_invoice(buyer, id) before deadline / auto_release_invoice(id, seller) after
//   get_invoice(id u64)            (simulation only)
// ---------------------------------------------------------------------------

export function randomInvoiceId(): bigint {
  let id = BigInt("0x" + randomBytes(8).toString("hex"));
  if (id === 0n) id = 1n;
  return id;
}
export function sellerCommitment(seller: string): Buffer {
  return createHash("sha256").update("dead-drop-seller-v1:" + seller).digest();
}
export const WATCHER_X25519_PUBLIC_KEY_HEX =
  "e21fd486469e9754b38afa58c7b230e7d9e299e95b9c464cc95d5fe91486c501";
export function encryptWatcherSeller(seller: string, vault: string, invoiceId: bigint): Buffer {
  const clean = seller.trim().toUpperCase();
  if (!/^G[A-Z2-7]{55}$/.test(clean)) throw new Error("seller must be a G... address");
  const ephemeralPrivate = randomBytes(32);
  const ephemeralPublic = Buffer.from(x25519.getPublicKey(ephemeralPrivate));
  const watcherPublic = Buffer.from(WATCHER_X25519_PUBLIC_KEY_HEX, "hex");
  const shared = x25519.getSharedSecret(ephemeralPrivate, watcherPublic);
  const key = createHash("sha256")
    .update("dead-drop-watcher-aes-v1:")
    .update(shared)
    .update(ephemeralPublic)
    .update(watcherPublic)
    .digest();
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(Buffer.from(`dead-drop-watcher-v1:${vault}:${invoiceId.toString()}`));
  const ciphertext = Buffer.concat([cipher.update(clean, "utf8"), cipher.final()]);
  return Buffer.concat([Buffer.from([1]), ephemeralPublic, nonce, ciphertext, cipher.getAuthTag()]);
}
export async function createInvoice(args: {
  contractId: string;
  secret: string;
  seller: string;
  invoiceId?: bigint | undefined;
  amountStroops: bigint;
  commitmentHex: string;
  windowSecs: bigint;
  opts?: ClientOpts;
}): Promise<InvokeResult> {
  const commitment = Buffer.from(args.commitmentHex.replace(/^0x/, ""), "hex");
  if (commitment.length !== 32) {
    throw new Error(`commitment must be 32 bytes (64 hex chars), got ${commitment.length} bytes`);
  }
  if (args.amountStroops <= 0n) throw new Error("amount must be greater than zero");
  const invoiceId = args.invoiceId ?? randomInvoiceId();
  return invokeContract({
    contractId: args.contractId,
    method: "create_invoice",
    params: [
      nativeToScVal(invoiceId, { type: "u64" }),
      nativeToScVal(sellerCommitment(args.seller), { type: "bytes" }),
      nativeToScVal(args.amountStroops, { type: "i128" }),
      nativeToScVal(commitment, { type: "bytes" }), // BytesN<32>
      nativeToScVal(args.windowSecs, { type: "u64" }),
      nativeToScVal(encryptWatcherSeller(args.seller, args.contractId, invoiceId), { type: "bytes" }),
    ],
    secret: args.secret,
    ...(args.opts ? { opts: args.opts } : {}),
  });
}

export async function claimInvoice(args: {
  contractId: string;
  buyer?: string;
  secret: string;
  invoiceId: bigint;
  preimage: Uint8Array;
  seller: string;
  opts?: ClientOpts;
}): Promise<InvokeResult> {
  return invokeContract({
    contractId: args.contractId,
    method: "claim_invoice",
    params: [
      new Address(args.buyer ?? Keypair.fromSecret(args.secret).publicKey()).toScVal(),
      nativeToScVal(args.invoiceId, { type: "u64" }),
      nativeToScVal(Buffer.from(args.preimage), { type: "bytes" }),
      new Address(args.seller).toScVal(),
    ],
    secret: args.secret,
    ...(args.opts ? { opts: args.opts } : {}),
  });
}

export async function refundInvoice(args: {
  contractId: string;
  secret: string;
  invoiceId: bigint;
  opts?: ClientOpts;
}): Promise<InvokeResult> {
  return invokeContract({
    contractId: args.contractId,
    method: "refund_invoice",
    params: [nativeToScVal(args.invoiceId, { type: "u64" })],
    secret: args.secret,
    ...(args.opts ? { opts: args.opts } : {}),
  });
}

export async function autoReleaseInvoice(args: {
  contractId: string; secret: string; invoiceId: bigint; seller: string; opts?: ClientOpts;
}): Promise<InvokeResult> {
  return invokeContract({
    contractId: args.contractId, method: "auto_release_invoice",
    params: [nativeToScVal(args.invoiceId, { type: "u64" }), new Address(args.seller).toScVal()],
    secret: args.secret, ...(args.opts ? { opts: args.opts } : {}),
  });
}

export async function getInvoice(args: {
  contractId: string;
  invoiceId: bigint;
  secret?: string;
  source?: string;
  opts?: ClientOpts;
}): Promise<InvokeResult> {
  return invokeContract({
    contractId: args.contractId,
    method: "get_invoice",
    params: [nativeToScVal(args.invoiceId, { type: "u64" })],
    simulateOnly: true,
    ...(args.secret ? { secret: args.secret } : {}),
    ...(args.source ? { source: args.source } : {}),
    ...(args.opts ? { opts: args.opts } : {}),
  });
}

// ---------------------------------------------------------------------------
// Transfer-event verification
// ---------------------------------------------------------------------------

export interface MuxedTransfer {
  amountStroops: bigint;
  toMuxedId: bigint;
  from?: string;
  /** Plain contract C... from the event topics (never the W... form). */
  to?: string;
  ledger?: number;
  txHash?: string;
  /** Emitting contract (the SAC), when known. */
  contractId?: string;
}

/**
 * Parse one contract event; return a MuxedTransfer iff it is a SAC-style
 * `transfer` event whose data is a map containing `to_muxed_id`
 * (plain transfers, whose data is just an i128 amount, return null).
 */
export function parseMuxedTransferEvent(
  topics: xdr.ScVal[],
  data: xdr.ScVal,
): MuxedTransfer | null {
  if (topics.length === 0) return null;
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
  if (typeof native !== "object" || native === null) return null;
  const map = native as Record<string, unknown>;
  const amount = map["amount"];
  const muxedId = map["to_muxed_id"];
  if (typeof amount !== "bigint" || typeof muxedId !== "bigint") return null;

  const out: MuxedTransfer = { amountStroops: amount, toMuxedId: muxedId };
  const addrTopic = (i: number): string | undefined => {
    const t = topics[i];
    if (!t) return undefined;
    try {
      const v: unknown = scValToNative(t);
      return typeof v === "string" ? v : undefined;
    } catch {
      return undefined;
    }
  };
  const from = addrTopic(1);
  const to = addrTopic(2);
  if (from) out.from = from;
  if (to) out.to = to;
  return out;
}

/** Find muxed transfer events inside one transaction (RPC getTransaction). */
export async function verifyEventInTx(args: {
  txHash: string;
  invoiceId?: bigint | undefined;
  opts?: ClientOpts;
}): Promise<{ status: string; ledger?: number; matches: MuxedTransfer[] }> {
  const server = makeServer(args.opts ?? {});
  const result = await server.getTransaction(args.txHash);
  if (result.status === rpc.Api.GetTransactionStatus.NOT_FOUND) {
    return { status: result.status, matches: [] };
  }
  const matches: MuxedTransfer[] = [];
  for (const opEvents of result.events.contractEventsXdr) {
    for (const event of opEvents) {
      const v0 = event.body.v0;
      const parsed = parseMuxedTransferEvent(v0.topics, v0.data);
      if (!parsed) continue;
      if (args.invoiceId !== undefined && parsed.toMuxedId !== args.invoiceId) continue;
      parsed.ledger = result.ledger;
      parsed.txHash = args.txHash;
      if (event.contractId) {
        parsed.contractId = Address.contract(
          Buffer.from(event.contractId.toXdr()),
        ).toString();
      }
      matches.push(parsed);
    }
  }
  return { status: result.status, ledger: result.ledger, matches };
}

/**
 * Search RPC getEvents for a muxed transfer with the given invoice id.
 *
 * `contractId` is the *emitting* contract - i.e. the SAC for the asset paid
 * (for XLM on testnet that is derived from --asset XLM), not the escrow
 * contract. The escrow contract itself does not emit the SAC transfer event.
 */
export async function verifyEventByContract(args: {
  contractId: string;
  invoiceId: bigint;
  startLedger?: number;
  /** Ledgers to look back from the latest when startLedger is omitted. */
  lookback?: number;
  maxPages?: number;
  opts?: ClientOpts;
}): Promise<{ matches: MuxedTransfer[]; scannedFrom: number; scannedTo: number; pages: number; truncated: boolean }> {
  const server = makeServer(args.opts ?? {});
  const health = await server.getHealth();
  const latest = health.latestLedger;
  const oldest = health.oldestLedger;
  const lookback = args.lookback ?? 10_000;
  const startLedger = Math.max(oldest, args.startLedger ?? latest - lookback);
  const maxPages = args.maxPages ?? 50;
  const limit = 5000;

  // Server-side topic filter: SAC transfer events currently have 4 topics
  // [transfer, from, to, asset] (CAP-67); older SEP-41 style has 3
  // [transfer, from, to]. getEvents topic filters match segment count
  // exactly, so request both shapes (filters are OR-ed). This cuts out
  // mint/burn/etc. events - significant on the busy native XLM SAC.
  const transferSymbol = nativeToScVal("transfer", { type: "symbol" }).toXdr("base64");
  const filters: rpc.Api.EventFilter[] = [
    { type: "contract", contractIds: [args.contractId], topics: [[transferSymbol, "*", "*"]] },
    {
      type: "contract",
      contractIds: [args.contractId],
      topics: [[transferSymbol, "*", "*", "*"]],
    },
  ];
  const matches: MuxedTransfer[] = [];
  let pages = 0;
  let cursor: string | undefined;
  let scannedTo = startLedger;
  let caughtUp = false;

  while (pages < maxPages) {
    const response =
      cursor === undefined
        ? await server.getEvents({ filters, startLedger, limit })
        : await server.getEvents({ filters, cursor, limit });
    pages++;
    for (const event of response.events) {
      if (event.ledger > latest) continue;
      scannedTo = Math.max(scannedTo, event.ledger);
      const parsed = parseMuxedTransferEvent(event.topic, event.value);
      if (!parsed || parsed.toMuxedId !== args.invoiceId) continue;
      parsed.ledger = event.ledger;
      parsed.txHash = event.txHash;
      if (event.contractId) parsed.contractId = event.contractId.contractId();
      matches.push(parsed);
    }
    const lastLedger = response.events[response.events.length - 1]?.ledger;
    cursor = response.cursor;
    // Stop when the page was short (caught up) or we've reached the tip we
    // started from; otherwise follow the cursor.
    if (response.events.length < limit || (lastLedger !== undefined && lastLedger >= latest)) {
      caughtUp = true;
      scannedTo = latest;
      break;
    }
    if (!cursor) break;
  }
  return { matches, scannedFrom: startLedger, scannedTo, pages, truncated: !caughtUp };
}

/** Generate a fresh testnet keypair and fund it via Friendbot. */
export async function demoWallet(): Promise<{ publicKey: string; secret: string }> {
  const keypair = Keypair.random();
  const url = `${FRIENDBOT_URL}?addr=${encodeURIComponent(keypair.publicKey())}`;
  const res = await fetch(url);
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`Friendbot funding failed: HTTP ${res.status} ${body.slice(0, 300)}`);
  }
  await res.text().catch(() => undefined); // drain
  return { publicKey: keypair.publicKey(), secret: keypair.secret() };
}

export async function fundInvoice(args:{contractId:string;secret:string;buyer:string;invoiceId:bigint;opts?:ClientOpts}):Promise<InvokeResult>{
  return invokeContract({contractId:args.contractId,method:"fund_invoice",params:[new Address(args.buyer).toScVal(),nativeToScVal(args.invoiceId,{type:"u64"})],secret:args.secret,...(args.opts?{opts:args.opts}:{})});
}
export async function adminCreditMuxed(args:{contractId:string;secret:string;invoiceId:bigint;buyer:string;opts?:ClientOpts}):Promise<InvokeResult>{
  return invokeContract({contractId:args.contractId,method:"admin_credit_muxed_payment",params:[nativeToScVal(args.invoiceId,{type:"u64"}),new Address(args.buyer).toScVal()],secret:args.secret,...(args.opts?{opts:args.opts}:{})});
}

export async function markDelivered(args:{contractId:string;secret:string;invoiceId:bigint;preimage:Buffer;proofText?:string|undefined;opts?:ClientOpts}):Promise<InvokeResult>{
  const {createHash}=await import("node:crypto");
  const proof=args.proofText?xdr.ScVal.scvBytes(createHash("sha256").update(args.proofText).digest()):xdr.ScVal.scvVoid();
  return invokeContract({contractId:args.contractId,secret:args.secret,method:"mark_delivered",params:[nativeToScVal(args.invoiceId,{type:"u64"}),nativeToScVal(args.preimage,{type:"bytes"}),proof],...(args.opts?{opts:args.opts}:{})});
}
