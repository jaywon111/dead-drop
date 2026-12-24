#!/usr/bin/env node
/**
 * dead-drop CLI - SEP-23 muxed contract addresses, SAC payments, and
 * Dead-Drop escrow calls on Stellar **testnet**.
 *
 * Plain argv parsing (no CLI framework). Secrets may also be supplied via
 * the DEAD_DROP_SECRET env var (preferred over shell history), the escrow
 * contract via DEAD_DROP_CONTRACT, and the RPC URL via DEAD_DROP_RPC_URL.
 */
import { Keypair } from "@stellar/stellar-sdk";
import {
  decodeMuxedContract,
  deriveMuxedContract,
  parseU64,
} from "./muxed.js";
import {
  DEFAULT_RPC_URL,
  TESTNET_PASSPHRASE,
  claimInvoice,
  createInvoice,
  demoWallet,
  formatStroops,
  getInvoice,
  hashPassphrase,
  parseAmountToStroops,
  parseAsset,
  payMuxed,
  refundInvoice,
  autoReleaseInvoice,
  fundInvoice,
  adminCreditMuxed,
  markDelivered,
  toJson,
  txLinks,
  verifyEventByContract,
  verifyEventInTx,
  type ClientOpts,
  type InvokeResult,
  type MuxedTransfer,
} from "./stellar.js";

const HELP = `dead-drop - Dead-Drop escrow CLI (Stellar testnet only)

Usage: dead-drop <command> [args] [--rpc <url>] [--json]

Offline commands:
  derive <C...> <invoice_id>          Print the muxed contract address W...
  decode <W...>                       Print the contract C... and invoice id
  hash <release-code>                 Print sha256(release code) hex (commitment)
  self-test                           Check derive/decode vs the SEP-23 vector

Payments:
  pay --secret S... --to W... --amount 1.5 [--asset XLM|CODE:ISSUER]
                                      SAC transfer to a muxed contract address.
                                      --amount is in asset units (7 dp max);
                                      or use --amount-stroops <int>.

Escrow contract (create / claim / refund / auto-release / get):
  create --contract C... --secret S... --amount-stroops <int>
         (--commitment <64-hex> | --release-code <text>)
         --window <protection-window-seconds, 600 to 2592000>
         [--seller G...] [--id <u64>]  Seller payout defaults to signer,
                                      stored only as a hash. Id is random
                                      unless --id is given.
                                      NOTE: --amount is also accepted here and
                                      means STROOPS (the contract's i128 arg).
  claim  --contract C... --secret S... --id <invoice_id> --seller G...
         (--release-code <text> | --preimage-hex <hex>)
                                      Only the buyer who paid can release.
                                      Secret must be that buyer. Pays seller.
  refund --contract C... --secret S... --id <invoice_id>
                                      Buyer only, before deadline.
  get    --contract C... --id <invoice_id> [--source G... | --secret S...]
                                      Read-only (simulation only, no tx sent).

Verification:
  verify-event --tx <hash> [--invoice <id>]
  verify-event --contract <SAC C...> --invoice <id>
               [--start-ledger <n> | --lookback <ledgers>] [--max-pages <n>]
  verify-event --asset XLM --invoice <id> [...]   (derives the SAC id)
                                      Finds the SAC transfer event whose data
                                      map has to_muxed_id == invoice id. For
                                      the search form, --contract is the SAC
                                      (emitting) contract, NOT the escrow.
                                      Exits non-zero when nothing matches.

Wallet:
  demo-wallet                         Generate + Friendbot-fund a TESTNET wallet.

Env: DEAD_DROP_SECRET, DEAD_DROP_CONTRACT, DEAD_DROP_RPC_URL
Default RPC: ${DEFAULT_RPC_URL} (testnet passphrase)
`;

interface ParsedArgs {
  positionals: string[];
  flags: Map<string, string>;
  booleans: Set<string>;
}

const BOOLEAN_FLAGS = new Set(["json", "help"]);

function parseArgs(argv: string[]): ParsedArgs {
  const positionals: string[] = [];
  const flags = new Map<string, string>();
  const booleans = new Set<string>();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--") {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      const name = eq === -1 ? arg.slice(2) : arg.slice(2, eq);
      if (BOOLEAN_FLAGS.has(name)) {
        booleans.add(name);
      } else if (eq !== -1) {
        flags.set(name, arg.slice(eq + 1));
      } else {
        const next = argv[i + 1];
        if (next === undefined || next.startsWith("--")) {
          throw new Error(`flag --${name} requires a value`);
        }
        flags.set(name, next);
        i++;
      }
    } else {
      positionals.push(arg);
    }
  }
  return { positionals, flags, booleans };
}

function checkFlags(args: ParsedArgs, allowed: string[]): void {
  const ok = new Set([...allowed, "rpc"]);
  for (const name of args.flags.keys()) {
    if (!ok.has(name)) throw new Error(`unknown flag --${name} (see --help)`);
  }
}

function flag(args: ParsedArgs, ...names: string[]): string | undefined {
  for (const name of names) {
    const v = args.flags.get(name);
    if (v !== undefined) return v;
  }
  return undefined;
}

function requireFlag(args: ParsedArgs, ...names: string[]): string {
  const v = flag(args, ...names);
  if (v === undefined) {
    throw new Error(`missing required flag --${names[0]}`);
  }
  return v;
}

function secretOf(args: ParsedArgs): string {
  const secret = flag(args, "secret") ?? process.env["DEAD_DROP_SECRET"];
  if (!secret) throw new Error("missing --secret (or DEAD_DROP_SECRET env var)");
  return secret;
}

function contractOf(args: ParsedArgs): string {
  const contract = flag(args, "contract") ?? process.env["DEAD_DROP_CONTRACT"];
  if (!contract) throw new Error("missing --contract (or DEAD_DROP_CONTRACT env var)");
  return contract;
}

function clientOpts(args: ParsedArgs): ClientOpts {
  const rpcUrl = flag(args, "rpc");
  return rpcUrl ? { rpcUrl } : {};
}

function invoiceIdOf(args: ParsedArgs): bigint {
  return parseU64(requireFlag(args, "id", "invoice", "invoice-id"), "invoice id");
}

function printInvokeResult(label: string, result: InvokeResult, json: boolean): void {
  if (json) {
    console.log(toJson({ [label]: result }));
    return;
  }
  if (result.hash) {
    const links = txLinks(result.hash);
    console.log(`tx: ${result.hash}`);
    if (result.ledger !== undefined) console.log(`ledger: ${result.ledger}`);
    console.log(`explorer: ${links.explorer}`);
    console.log(`lab: ${links.labDashboard} (select Testnet, paste the tx hash)`);
  }
  if (result.returnValue !== undefined) {
    console.log(`return: ${toJson(result.returnValue)}`);
  }
}

function printTransfer(match: MuxedTransfer, json: boolean): void {
  if (json) {
    console.log(toJson(match));
    return;
  }
  console.log(`amount: ${match.amountStroops} stroops (${formatStroops(match.amountStroops)})`);
  console.log(`to_muxed_id: ${match.toMuxedId}`);
  if (match.from) console.log(`from: ${match.from}`);
  if (match.to) console.log(`to: ${match.to}`);
  if (match.contractId) console.log(`sac: ${match.contractId}`);
  if (match.ledger !== undefined) console.log(`ledger: ${match.ledger}`);
  if (match.txHash) {
    console.log(`tx: ${match.txHash}`);
    console.log(`explorer: ${txLinks(match.txHash).explorer}`);
  }
}

const SEP23_CONTRACT = "CA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJUWDA";
const SEP23_MUXED_ID0 =
  "WA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJUAAAAAAAAAAAAAWWC";

async function main(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  if (!command || command === "--help" || command === "-h" || command === "help") {
    console.log(HELP);
    return command ? 0 : 2;
  }
  const args = parseArgs(rest);
  if (args.booleans.has("help")) {
    console.log(HELP);
    return 0;
  }
  const json = args.booleans.has("json");

  switch (command) {
    case "derive": {
      checkFlags(args, []);
      const [contractId, idText] = args.positionals;
      if (!contractId || idText === undefined || args.positionals.length !== 2) {
        throw new Error("usage: derive <C...> <invoice_id>");
      }
      console.log(deriveMuxedContract(contractId, parseU64(idText, "invoice id")));
      return 0;
    }

    case "decode": {
      checkFlags(args, []);
      const [muxed] = args.positionals;
      if (!muxed || args.positionals.length !== 1) throw new Error("usage: decode <W...>");
      const { contractId, invoiceId } = decodeMuxedContract(muxed);
      if (json) console.log(toJson({ contract: contractId, invoiceId }));
      else {
        console.log(`contract: ${contractId}`);
        console.log(`invoice_id: ${invoiceId}`);
      }
      return 0;
    }

    case "hash": {
      checkFlags(args, []);
      if (args.positionals.length === 0) throw new Error("usage: hash <release-code>");
      // Join so an unquoted multi-word release code still works.
      console.log(hashPassphrase(args.positionals.join(" ")));
      return 0;
    }

    case "self-test": {
      checkFlags(args, []);
      const derived = deriveMuxedContract(SEP23_CONTRACT, 0n);
      if (derived !== SEP23_MUXED_ID0) {
        throw new Error(`SEP-23 vector mismatch:\n  got      ${derived}\n  expected ${SEP23_MUXED_ID0}`);
      }
      const back = decodeMuxedContract(derived);
      if (back.contractId !== SEP23_CONTRACT || back.invoiceId !== 0n) {
        throw new Error("SEP-23 vector roundtrip mismatch");
      }
      console.log("self-test ok: SEP-23 vector derive + decode roundtrip");
      return 0;
    }

    case "pay": {
      checkFlags(args, ["secret", "to", "amount", "amount-stroops", "asset"]);
      const secret = secretOf(args);
      const to = requireFlag(args, "to");
      const amountText = flag(args, "amount");
      const stroopsText = flag(args, "amount-stroops");
      if ((amountText === undefined) === (stroopsText === undefined)) {
        throw new Error("pay requires exactly one of --amount (asset units) or --amount-stroops");
      }
      const amountStroops =
        stroopsText !== undefined
          ? parseU64(stroopsText, "amount-stroops")
          : parseAmountToStroops(amountText!);
      const assetSpec = flag(args, "asset");
      const result = await payMuxed({
        secret,
        to,
        amountStroops,
        ...(assetSpec ? { assetSpec } : {}),
        opts: clientOpts(args),
      });
      if (json) {
        console.log(toJson({ ...result, amountStroops, to }));
      } else {
        console.log(`paid ${formatStroops(amountStroops)} ${result.assetLabel} (${amountStroops} stroops)`);
        console.log(`to: ${to}`);
        console.log(`contract: ${result.contractId}`);
        console.log(`invoice_id: ${result.invoiceId}`);
        console.log(`sac: ${result.sacId}`);
        printInvokeResult("pay", result, false);
      }
      return 0;
    }

    case "create":
    case "create-invoice": {
      checkFlags(args, [
        "contract", "secret", "seller", "amount", "amount-stroops",
        "commitment", "release-code", "passphrase", "window", "refund-in", "id",
      ]);
      const secret = secretOf(args);
      const seller = flag(args, "seller") ?? Keypair.fromSecret(secret).publicKey();
      const amountText = flag(args, "amount-stroops", "amount");
      if (amountText === undefined) {
        throw new Error("create requires --amount-stroops <int> (stroops, the contract's i128 arg)");
      }
      const amountStroops = parseU64(amountText, "amount-stroops");
      const commitmentFlag = flag(args, "commitment");
      const passphrase = flag(args, "release-code", "passphrase");
      if ((commitmentFlag === undefined) === (passphrase === undefined)) {
        throw new Error("create requires exactly one of --commitment <64-hex> or --release-code <text>");
      }
      const commitmentHex = commitmentFlag ?? hashPassphrase(passphrase!);
      const windowText = flag(args, "window", "refund-in");
      if (windowText === undefined) {
        throw new Error("create requires --window <protection window seconds, 600 to 2592000>");
      }
      const windowSecs = parseU64(windowText, "window");
      const result = await createInvoice({
        contractId: contractOf(args),
        secret,
        seller,
        invoiceId: flag(args, "id") ? parseU64(flag(args, "id")!, "id") : undefined,
        amountStroops,
        commitmentHex,
        windowSecs,
        opts: clientOpts(args),
      });
      printInvokeResult("create_invoice", result, json);
      return 0;
    }

    case "claim":
    case "claim-invoice": {
      checkFlags(args, [
        "contract", "secret", "id", "invoice", "invoice-id",
        "release-code", "preimage", "passphrase", "preimage-hex", "seller", "buyer",
      ]);
      const secret = secretOf(args);
      const preimageText = flag(args, "release-code", "preimage", "passphrase");
      const preimageHex = flag(args, "preimage-hex");
      if ((preimageText === undefined) === (preimageHex === undefined)) {
        throw new Error("claim requires exactly one of --release-code <text> or --preimage-hex <hex>");
      }
      const preimage =
        preimageHex !== undefined
          ? Buffer.from(preimageHex.replace(/^0x/, ""), "hex")
          : Buffer.from(preimageText!, "utf8");
      const result = await claimInvoice({
        contractId: contractOf(args),
        secret,
        invoiceId: invoiceIdOf(args),
        preimage,
        seller: (() => { const v = flag(args, "seller"); if (!v) throw new Error("claim requires --seller G... (payout address from delivery). Secret must be the buyer who paid."); return v; })(),
        buyer: flag(args, "buyer") ?? Keypair.fromSecret(secret).publicKey(),
        opts: clientOpts(args),
      });
      printInvokeResult("claim_invoice", result, json);
      return 0;
    }

    case "fund":
    case "fund-invoice": {
      checkFlags(args, ["contract","secret","id","invoice","invoice-id","buyer"]);
      const secret = secretOf(args);
      const result = await fundInvoice({contractId:contractOf(args),secret,buyer:flag(args,"buyer") ?? Keypair.fromSecret(secret).publicKey(),invoiceId:invoiceIdOf(args),opts:clientOpts(args)});
      printInvokeResult("fund_invoice", result, json); return 0;
    }
    case "admin-credit": {
      checkFlags(args, ["contract","secret","id","invoice","invoice-id","buyer"]);
      const buyer = flag(args,"buyer"); if(!buyer) throw new Error("admin-credit requires --buyer G...");
      const result = await adminCreditMuxed({contractId:contractOf(args),secret:secretOf(args),invoiceId:invoiceIdOf(args),buyer,opts:clientOpts(args)});
      printInvokeResult("admin_credit_muxed_payment", result, json); return 0;
    }
    case "mark-delivered": {
      checkFlags(args, ["contract","secret","id","invoice","invoice-id","release-code","proof"]);
      const code=flag(args,"release-code"); if(!code) throw new Error("mark-delivered requires --release-code");
      const result=await markDelivered({contractId:contractOf(args),secret:secretOf(args),invoiceId:invoiceIdOf(args),preimage:Buffer.from(code),proofText:flag(args,"proof"),opts:clientOpts(args)});
      printInvokeResult("mark_delivered",result,json); return 0;
    }
    case "refund":
    case "refund-invoice": {
      checkFlags(args, ["contract", "secret", "id", "invoice", "invoice-id"]);
      const result = await refundInvoice({
        contractId: contractOf(args),
        secret: secretOf(args),
        invoiceId: invoiceIdOf(args),
        opts: clientOpts(args),
      });
      printInvokeResult("refund_invoice", result, json);
      return 0;
    }

    case "get":
    case "get-invoice": {
      checkFlags(args, ["contract", "secret", "source", "id", "invoice", "invoice-id"]);
      const secret = flag(args, "secret") ?? process.env["DEAD_DROP_SECRET"];
      const source = flag(args, "source");
      const result = await getInvoice({
        contractId: contractOf(args),
        invoiceId: invoiceIdOf(args),
        ...(secret ? { secret } : {}),
        ...(source ? { source } : {}),
        opts: clientOpts(args),
      });
      if (json) console.log(toJson(result.returnValue ?? null));
      else console.log(toJson(result.returnValue ?? null));
      return 0;
    }

    case "verify-event": {
      checkFlags(args, [
        "tx", "contract", "sac", "asset", "id", "invoice", "invoice-id",
        "start-ledger", "lookback", "max-pages",
      ]);
      const txHash = flag(args, "tx");
      const invoiceText = flag(args, "invoice", "id", "invoice-id");
      if (txHash) {
        const { status, ledger, matches } = await verifyEventInTx({
          txHash,
          ...(invoiceText !== undefined
            ? { invoiceId: parseU64(invoiceText, "invoice id") }
            : {}),
          opts: clientOpts(args),
        });
        if (matches.length === 0) {
          console.error(
            `no muxed transfer event${invoiceText ? ` with to_muxed_id=${invoiceText}` : ""} ` +
              `in tx ${txHash} (status=${status}${ledger !== undefined ? `, ledger=${ledger}` : ""})`,
          );
          return 1;
        }
        for (const match of matches) printTransfer(match, json);
        return 0;
      }

      if (invoiceText === undefined) {
        throw new Error("verify-event requires --tx <hash>, or --invoice <id> with --contract <SAC> / --asset");
      }
      const invoiceId = parseU64(invoiceText, "invoice id");
      const contractFlag = flag(args, "contract", "sac");
      const assetSpec = flag(args, "asset");
      if ((contractFlag === undefined) === (assetSpec === undefined)) {
        throw new Error(
          "verify-event search requires exactly one of --contract <SAC C...> or --asset XLM|CODE:ISSUER",
        );
      }
      const sacId =
        contractFlag ??
        parseAsset(assetSpec!, TESTNET_PASSPHRASE).sacId;
      const startLedgerText = flag(args, "start-ledger");
      const lookbackText = flag(args, "lookback");
      const maxPagesText = flag(args, "max-pages");
      const { matches, scannedFrom, scannedTo, pages, truncated } = await verifyEventByContract({
        contractId: sacId,
        invoiceId,
        ...(startLedgerText !== undefined
          ? { startLedger: Number(parseU64(startLedgerText, "start-ledger")) }
          : {}),
        ...(lookbackText !== undefined
          ? { lookback: Number(parseU64(lookbackText, "lookback")) }
          : {}),
        ...(maxPagesText !== undefined
          ? { maxPages: Number(parseU64(maxPagesText, "max-pages")) }
          : {}),
        opts: clientOpts(args),
      });
      if (matches.length === 0) {
        console.error(
          `no transfer event with to_muxed_id=${invoiceId} from SAC ${sacId} ` +
            `in ledgers ${scannedFrom}..${scannedTo} (${pages} page(s) scanned${truncated ? ", page cap hit - increase --max-pages" : ""}). ` +
            `Widen with --start-ledger/--lookback/--max-pages, or check --contract is the SAC, not the escrow.`,
        );
        return 1;
      }
      for (const match of matches) printTransfer(match, json);
      return 0;
    }

    case "demo-wallet": {
      checkFlags(args, []);
      const wallet = await demoWallet();
      console.log("WARNING: testnet only - this secret controls worthless test XLM. Never reuse it on mainnet.");
      console.log(`public: ${wallet.publicKey}`);
      console.log(`secret: ${wallet.secret}`);
      return 0;
    }

    default:
      console.error(`unknown command: ${command}\n`);
      console.error(HELP);
      return 2;
  }
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (err: unknown) => {
    console.error(`error: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  },
);
