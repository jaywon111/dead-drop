/**
 * Dead-Drop Stellar core.
 *
 * W... addresses (CAP-0084 muxed contract strkeys):
 *   base32-no-padding( [176] [32-byte contract hash] [8-byte BE u64 id]
 *                      [CRC16-XModem, little-endian] )
 * Verified vector:
 *   CA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJUWDA, id 0
 *   -> WA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJUAAAAAAAAAAAAAWWC
 * We encode/decode by hand (so the format is auditable here) and cross-check
 * against the SDK's encodeMuxedContractAddress when available.
 *
 * Paying a W... address is a plain SAC `transfer(from, W, amount)`; the SAC
 * emits a transfer event whose data carries `to_muxed_id`, which is how the
 * Proof panel (and the escrow contract) attributes a payment to an invoice.
 *
 * Deployed escrow interface v6 simple (one contract instance per asset):
 *   create_invoice(random_id: u64, seller_commitment: BytesN<32>,
 *                  amount: i128, commitment: BytesN<32>, window_secs: u64,
 *                  watcher_payload: Bytes)
 *   fund_invoice(buyer: Address, invoice_id: u64)
 *   claim_invoice(buyer: Address, invoice_id: u64, preimage: Bytes, seller: Address)
 *   refund_invoice(buyer, invoice_id) before deadline
 *   auto_release_invoice(invoice_id, seller) after deadline
 * Seller address is stored only as SHA-256("dead-drop-seller-v1:" +
 * strkey) and revealed at claim. Invoice ids are crypto random.
 * Amount, timing, vault and buyer payment stay public. See README.
 */
import { x25519 } from '@noble/curves/ed25519.js';
import {
  Account,
  Address,
  Asset,
  BASE_FEE,
  Contract,
  Keypair,
  Operation,
  TransactionBuilder,
  encodeMuxedContractAddress,
  extractBaseAddress,
  nativeToScVal,
  rpc,
  scValToNative,
  xdr,
} from '@stellar/stellar-sdk';
import {
  getNetworkDetails as freighterGetNetworkDetails,
  isConnected as freighterIsConnected,
  requestAccess as freighterRequestAccess,
  signTransaction as freighterSignTransaction,
} from '@stellar/freighter-api';
import {
  ESCROW_CONTRACT_ID,
  ESCROW_WASM_HASH,
  FRIENDBOT_URL,
  HORIZON_URL,
  IS_DEMO_MODE,
  NETWORK_PASSPHRASE,
  RPC_URL,
  USDC_ISSUER,
  WATCHER_X25519_PUBLIC_KEY_HEX,
  WALLETCONNECT_PROJECT_ID,
  assetForEscrow,
  escrowForAsset,
  type AssetCode,
} from './config';

export { IS_DEMO_MODE, ESCROW_CONTRACT_ID, assetForEscrow, escrowForAsset };
export type { AssetCode };

const ESCROW_FNS = { create: 'create_invoice', claim: 'claim_invoice', refund: 'refund_invoice', fund: 'fund_invoice', autoRelease: 'auto_release_invoice', markDelivered: 'mark_delivered', attachFile: 'attach_file_hash', confirmDownload: 'confirm_download' } as const;

export const server = new rpc.Server(RPC_URL);

/* ------------------------------------------------------------------ */
/* Strkey primitives (base32 + CRC16-XModem)                           */
/* ------------------------------------------------------------------ */

const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

function base32Encode(bytes: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const b of bytes) {
    value = (value << 8) | b;
    bits += 8;
    while (bits >= 5) {
      out += B32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}

function base32Decode(s: string): Uint8Array {
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of s.toUpperCase()) {
    const idx = B32.indexOf(ch);
    if (idx === -1) throw new Error(`Invalid base32 character: ${ch}`);
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return new Uint8Array(out);
}

function crc16Xmodem(bytes: Uint8Array): number {
  let crc = 0;
  for (const b of bytes) {
    crc ^= b << 8;
    for (let i = 0; i < 8; i++) {
      crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
    }
  }
  return crc;
}

function encodeStrkey(version: number, payload: Uint8Array): string {
  const body = new Uint8Array(1 + payload.length);
  body[0] = version;
  body.set(payload, 1);
  const crc = crc16Xmodem(body);
  const full = new Uint8Array(body.length + 2);
  full.set(body, 0);
  full[body.length] = crc & 0xff; // little-endian
  full[body.length + 1] = (crc >> 8) & 0xff;
  return base32Encode(full);
}

function decodeStrkey(s: string, expectedVersion: number, payloadLen: number): Uint8Array {
  const raw = base32Decode(s.trim());
  if (raw.length !== 1 + payloadLen + 2) {
    throw new Error(`Wrong length for this address type (${raw.length} bytes decoded).`);
  }
  if (raw[0] !== expectedVersion) {
    throw new Error(`Wrong version byte ${raw[0]}, expected ${expectedVersion}.`);
  }
  const body = raw.slice(0, -2);
  const crc = crc16Xmodem(body);
  if (raw[raw.length - 2] !== (crc & 0xff) || raw[raw.length - 1] !== ((crc >> 8) & 0xff)) {
    throw new Error('Checksum mismatch. This address is corrupted or mistyped.');
  }
  return raw.slice(1, 1 + payloadLen);
}

const VERSION_CONTRACT = 16; // C...
const VERSION_MUXED_CONTRACT = 176; // W...

/** Derive the W... muxed contract address for (contract, invoice id). */
export function deriveW(contractId: string, invoiceId: bigint): string {
  if (invoiceId < 0n || invoiceId > 0xffffffffffffffffn) {
    throw new Error('Invoice id must fit in u64.');
  }
  const hash = decodeStrkey(contractId, VERSION_CONTRACT, 32);
  const payload = new Uint8Array(40);
  payload.set(hash, 0);
  new DataView(payload.buffer).setBigUint64(32, invoiceId, false); // big-endian
  const w = encodeStrkey(VERSION_MUXED_CONTRACT, payload);
  // Cross-check against the SDK when it supports it; a mismatch is a bug, fail loud.
  try {
    const sdkW = encodeMuxedContractAddress(contractId, invoiceId.toString());
    if (sdkW !== w) throw new Error(`W derivation mismatch: local ${w} vs SDK ${sdkW}`);
  } catch (e) {
    if (e instanceof Error && e.message.startsWith('W derivation mismatch')) throw e;
    // Older SDK without muxed-contract support: local encoding stands.
  }
  return w;
}

export interface DecodedW {
  contractId: string;
  invoiceId: bigint;
  w: string;
}

/** Decode + checksum-validate a W... address. Throws with a human reason. */
export function decodeW(w: string): DecodedW {
  const clean = w.trim().toUpperCase();
  if (!clean.startsWith('W')) throw new Error('Not a W... muxed contract address.');
  const payload = decodeStrkey(clean, VERSION_MUXED_CONTRACT, 40);
  const contractId = encodeStrkey(VERSION_CONTRACT, payload.slice(0, 32));
  const invoiceId = new DataView(
    payload.buffer,
    payload.byteOffset,
    payload.byteLength,
  ).getBigUint64(32, false);
  // Belt and braces: SDK base-address extraction must agree.
  try {
    if (extractBaseAddress(clean) !== contractId) {
      throw new Error('SDK base-address extraction disagrees with local decode.');
    }
  } catch (e) {
    if (e instanceof Error && e.message.includes('disagrees')) throw e;
  }
  return { contractId, invoiceId, w: clean };
}

export const isValidW = (w: string): boolean => {
  try {
    decodeW(w);
    return true;
  } catch {
    return false;
  }
};

/* ------------------------------------------------------------------ */
/* Hashing, amounts, assets                                            */
/* ------------------------------------------------------------------ */

export async function sha256Hex(text: string): Promise<{ hex: string; bytes: Uint8Array }> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  const bytes = new Uint8Array(digest);
  const hex = [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
  return { hex, bytes };
}

/** Decimal string -> stroops (7dp), exact, no floats. */
export function toStroops(amount: string): bigint {
  const m = amount.trim().match(/^(\d+)(?:\.(\d{1,7}))?$/);
  if (!m) throw new Error('Amount must be a positive number with at most 7 decimals.');
  const stroops = BigInt(m[1]) * 10_000_000n + BigInt((m[2] ?? '').padEnd(7, '0') || '0');
  if (stroops <= 0n) throw new Error('Amount must be greater than zero.');
  return stroops;
}

export function fromStroops(stroops: bigint): string {
  const neg = stroops < 0n;
  const abs = neg ? -stroops : stroops;
  const whole = abs / 10_000_000n;
  const frac = (abs % 10_000_000n).toString().padStart(7, '0').replace(/0+$/, '');
  return `${neg ? '-' : ''}${whole}${frac ? `.${frac}` : ''}`;
}

/** SAC contract id, always derived - never hardcoded. */
export function sacId(asset: AssetCode): string {
  const a = asset === 'XLM' ? Asset.native() : new Asset('USDC', USDC_ISSUER);
  return a.contractId(NETWORK_PASSPHRASE);
}

/* ------------------------------------------------------------------ */
/* Signers: demo keypair, Freighter, (guarded) Stellar Wallets Kit    */
/* ------------------------------------------------------------------ */

export interface Signer {
  address: string;
  label: string;
  /** Sign a prepared transaction; returns a signed transaction object. */
  sign: (tx: ReturnType<TransactionBuilder['build']>) => Promise<unknown>;
}

export function demoSigner(keypair: Keypair): Signer {
  return {
    address: keypair.publicKey(),
    label: 'Testnet Demo Wallet',
    sign: async (tx) => {
      tx.sign(keypair);
      return tx;
    },
  };
}

/**
 * External wallet connection.
 *
 * Two real integrations, both against their current published APIs
 * (verified against the installed package type definitions):
 *
 * 1. Freighter via the official `@stellar/freighter-api` package (v6).
 *    There is NO `window.freighterApi` global to call - an earlier version
 *    of this file invented one, so Freighter connect could never have
 *    worked. The package talks to the extension over postMessage; every
 *    call resolves `{ ..., error? }` instead of throwing, so `error` must
 *    be checked explicitly. We also verify the wallet is on testnet via
 *    getNetworkDetails before returning a signer.
 *
 * 2. Stellar Wallets Kit (`@creit.tech/stellar-wallets-kit` v2) for other
 *    wallets (xBull, Albedo, ...). V2 is a static singleton:
 *    `StellarWalletsKit.init({ modules: defaultModules(), network })`
 *    once, then `authModal()` opens the picker and resolves the address,
 *    and `signTransaction(xdr, { networkPassphrase, address })` signs.
 *    (V1's `new StellarWalletsKit({ network: 'TESTNET' })` + `openModal({})`
 *    shape - what this file used before - does not exist in v2 and the
 *    package was not even installed, so it always fell through.)
 *
 * Order: if Freighter is installed, use it directly (one prompt, no
 * modal). Otherwise open the Kit picker. If the user cancels the Kit
 * modal we surface that error instead of popping a second wallet prompt.
 *
 * NOTE: neither path can be exercised without a real browser extension;
 * both are type-checked against the packages but untested live.
 */

function assertTestnet(networkPassphrase: string | undefined, wallet: string): void {
  if (networkPassphrase && networkPassphrase !== NETWORK_PASSPHRASE) {
    throw new Error(
      `${wallet} is set to a different network (${networkPassphrase}). ` +
        `Switch it to Testnet and reconnect.`,
    );
  }
}

/**
 * True inside the Varial (formerly Freighter) mobile app browser.
 * The app injects window.stellar = { provider: 'varial'|'freighter',
 * platform: 'mobile' } and a FreighterMobile/VarialMobile UA marker.
 * That beacon has NO methods: the extension API does not exist in
 * there, and the kit's VarialModule.isAvailable() returns false on
 * purpose. Mobile connection is WalletConnect only. Without a
 * WalletConnect module configured, the picker shows Varial as
 * unavailable and tapping it opens the install page, even though
 * the person is already inside the app. That was the bug.
 */
export function inVarialMobile(): boolean {
  if (typeof window === 'undefined') return false;
  const beacon = (window as unknown as {
    stellar?: { provider?: string; platform?: string };
  }).stellar;
  if (
    (beacon?.provider === 'varial' || beacon?.provider === 'freighter') &&
    beacon?.platform === 'mobile'
  ) {
    return true;
  }
  return /FreighterMobile|VarialMobile/i.test(navigator.userAgent || '');
}

async function connectFreighter(): Promise<Signer | null> {
  // Extension API never answers inside the mobile app browser; skip
  // straight to the WalletConnect path instead of hanging/failing.
  if (inVarialMobile()) return null;
  const connected = await freighterIsConnected().catch(() => null);
  if (!connected || connected.error || !connected.isConnected) return null;
  const access = await freighterRequestAccess();
  if (access.error) {
    throw new Error(`Varial access denied: ${access.error.message}`);
  }
  const address = access.address;
  if (!address) throw new Error('Varial did not return an address.');
  const network = await freighterGetNetworkDetails().catch(() => null);
  if (network && !network.error) assertTestnet(network.networkPassphrase, 'Varial');
  return {
    address,
    label: 'Varial',
    sign: async (tx) => {
      const res = await freighterSignTransaction(tx.toXDR(), {
        networkPassphrase: NETWORK_PASSPHRASE,
        address,
      });
      if (res.error) throw new Error(`Varial signing failed: ${res.error.message}`);
      if (!res.signedTxXdr) throw new Error('Varial returned no signed transaction.');
      return TransactionBuilder.fromXDR(res.signedTxXdr, NETWORK_PASSPHRASE);
    },
  };
}

let kitInitialized = false;

async function connectWalletsKit(): Promise<Signer> {
  // Dynamic import: the Kit (modal UI + every wallet module) is heavy and
  // only needed when Freighter is absent.
  const kit = await import('@creit.tech/stellar-wallets-kit');
  const { defaultModules } = await import('@creit.tech/stellar-wallets-kit/modules/utils');
  if (!kitInitialized) {
    // Inside Varial mobile, drop the Varial extension module: it is
    // unavailable there by design and its tile leads to the install
    // page. WalletConnect is the mobile path, and its module's
    // isPlatformWrapper() auto-starts connection inside the app, so
    // the person never sees a picker or an install prompt.
    const modules = defaultModules({
      filterBy: (m) => !inVarialMobile() || m.productId !== 'varial',
    });
    if (WALLETCONNECT_PROJECT_ID) {
      const { WalletConnectModule, WalletConnectTargetChain } = await import(
        '@creit.tech/stellar-wallets-kit/modules/wallet-connect'
      );
      modules.push(
        new WalletConnectModule({
          projectId: WALLETCONNECT_PROJECT_ID,
          metadata: {
            name: 'Dead-Drop',
            description: 'Settlement privacy, one fresh address per invoice.',
            url: window.location.origin,
            icons: [`${window.location.origin}/favicon.svg`],
          },
          // Testnet only. Omitting this defaults to pubnet, which
          // would pair the wallet on the wrong network.
          allowedChains: [WalletConnectTargetChain.TESTNET],
        }),
      );
    }
    kit.StellarWalletsKit.init({
      modules,
      network: kit.Networks.TESTNET,
    });
    kitInitialized = true;
  } else {
    kit.StellarWalletsKit.setNetwork(kit.Networks.TESTNET);
  }
  const { address } = await kit.StellarWalletsKit.authModal();
  if (!address) throw new Error('Wallet Kit did not return an address.');
  const network = await kit.StellarWalletsKit.getNetwork().catch(() => null);
  if (network) assertTestnet(network.networkPassphrase, 'Your wallet');
  return {
    address,
    label: 'Wallet Kit',
    sign: async (tx) => {
      const { signedTxXdr } = await kit.StellarWalletsKit.signTransaction(tx.toXDR(), {
        networkPassphrase: NETWORK_PASSPHRASE,
        address,
      });
      if (!signedTxXdr) throw new Error('Wallet Kit returned no signed transaction.');
      return TransactionBuilder.fromXDR(signedTxXdr, NETWORK_PASSPHRASE);
    },
  };
}

export async function connectExternalWallet(): Promise<Signer> {
  const freighter = await connectFreighter();
  if (freighter) return freighter;
  // Inside Varial mobile with no WalletConnect project id there is
  // no connect path at all. Say that plainly. Never open the picker,
  // whose Varial tile sends people already in the app to install it.
  if (inVarialMobile() && !WALLETCONNECT_PROJECT_ID) {
    throw new Error(
      'You are inside the Varial app, so do not install anything. ' +
        'Mobile connect is not switched on for this site yet. ' +
        'Use the practice wallet here, it works fully on testnet, ' +
        'or open this site on a computer with the Varial extension set to Testnet.',
    );
  }
  try {
    return await connectWalletsKit();
  } catch (e) {
    if (inVarialMobile()) {
      throw new Error(
        `Varial did not connect (${describeError(e)}). ` +
          `Make sure Varial is set to Testnet, then tap Connect again. ` +
          `The practice wallet also works fully here.`,
      );
    }
    throw new Error(
      `No external wallet connected (${describeError(e)}). ` +
        `Install Varial (set to Testnet), pick another wallet in the Kit, ` +
        `or use the Testnet Demo Wallet.`,
    );
  }
}

/* ------------------------------------------------------------------ */
/* Demo wallet + Friendbot + balances                                  */
/* ------------------------------------------------------------------ */

const DEMO_WALLET_KEY = 'dead-drop:demo-wallet-secret';

export function loadOrCreateDemoWallet(): Keypair {
  const existing = localStorage.getItem(DEMO_WALLET_KEY);
  if (existing) {
    try {
      return Keypair.fromSecret(existing);
    } catch {
      /* corrupted entry - replace below */
    }
  }
  const kp = Keypair.random();
  localStorage.setItem(DEMO_WALLET_KEY, kp.secret());
  return kp;
}

export function resetDemoWallet(): Keypair {
  const kp = Keypair.random();
  localStorage.setItem(DEMO_WALLET_KEY, kp.secret());
  return kp;
}

export const TEST_MONEY_ENOUGH_XLM = 100;
/**
 * Friendbot always sends a fixed 10,000 fake testnet XLM. That is not
 * real supply and cannot be split, but repeated clicks are wasteful and
 * rate limited, so we only ask when balance is below what is needed
 * (or below 100 XLM for general demo use). One call is more than enough
 * for normal invoices.
 */
export async function fundWithFriendbot(
  address: string,
  neededXlm?: string,
): Promise<{ funded: boolean; balance: string | null; message: string }> {
  const before = await fetchBalances(address).catch(() => ({ xlm: null, usdc: null }));
  const needed = neededXlm ? Number(neededXlm) + 2 : TEST_MONEY_ENOUGH_XLM;
  if (before.xlm !== null && Number(before.xlm) >= needed) {
    return { funded: false, balance: before.xlm, message: `You already have ${before.xlm} test XLM. That is more than enough, so no new test money was requested.` };
  }
  const res = await fetch(`${FRIENDBOT_URL}/?addr=${encodeURIComponent(address)}`);
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    if (/already|exists|funded/i.test(body)) {
      const after = await fetchBalances(address).catch(() => before);
      return { funded: false, balance: after.xlm, message: 'This practice wallet already has test money.' };
    }
    if (res.status === 429) throw new Error('Free test money is busy right now. Wait a minute and tap again.');
    throw new Error('Could not get free test money. Check your connection and tap again.');
  }
  const after = await fetchBalances(address).catch(() => ({ xlm: null, usdc: null }));
  return { funded: true, balance: after.xlm, message: 'Free test money added. Friendbot sends a fixed 10,000 fake test XLM, so you will not need to tap again for normal invoices.' };
}

export interface Balances {
  xlm: string | null; // null = account not funded yet
  usdc: string | null;
}

export async function fetchBalances(address: string): Promise<Balances> {
  const res = await fetch(`${HORIZON_URL}/accounts/${address}`);
  if (res.status === 404) return { xlm: null, usdc: null };
  if (!res.ok) throw new Error(`Horizon balance check failed (${res.status}).`);
  const data = (await res.json()) as {
    balances: { asset_type: string; asset_code?: string; asset_issuer?: string; balance: string }[];
  };
  const xlm = data.balances.find((b) => b.asset_type === 'native')?.balance ?? null;
  const usdc =
    data.balances.find((b) => b.asset_code === 'USDC' && b.asset_issuer === USDC_ISSUER)
      ?.balance ?? null;
  return { xlm, usdc };
}

/* ------------------------------------------------------------------ */
/* Invoke helper: build -> simulate/prepare -> sign -> send -> poll    */
/* ------------------------------------------------------------------ */

export interface InvokeResult {
  hash: string;
  ledger?: number;
  returnValue?: unknown;
}

async function invoke(
  signer: Signer,
  contractId: string,
  fn: string,
  args: xdr.ScVal[],
): Promise<InvokeResult> {
  return invokeOperation(signer, new Contract(contractId).call(fn, ...args));
}

async function invokeOperation(
  signer: Signer,
  operation: ReturnType<typeof Operation.createCustomContract>,
): Promise<InvokeResult> {
  const account = await server.getAccount(signer.address).catch(() => {
    throw new Error(
      `This wallet has no test money yet. Get free test money first.`,
    );
  });
  const tx = new TransactionBuilder(account, {
    fee: BASE_FEE,
    networkPassphrase: NETWORK_PASSPHRASE,
  })
    .addOperation(operation)
    .setTimeout(120)
    .build();

  // prepareTransaction = simulate + assemble (footprint, auth, resource fee).
  let prepared;
  try {
    prepared = await server.prepareTransaction(tx);
  } catch (e) {
    throw new Error(describeError(e));
  }
  const signed = (await signer.sign(prepared)) as typeof prepared;
  const sent = await server.sendTransaction(signed);
  if (sent.status === 'ERROR') {
    throw new Error('Payment was rejected by the network. Check your balance and retry.');
  }
  const final = await server.pollTransaction(sent.hash, { attempts: 30 });
  if (final.status === rpc.Api.GetTransactionStatus.SUCCESS) {
    return {
      hash: sent.hash,
      ledger: final.ledger,
      returnValue: final.returnValue ? scValToNative(final.returnValue) : undefined,
    };
  }
  if (final.status === rpc.Api.GetTransactionStatus.FAILED) {
    throw new Error('It failed on the network. No money moved. Retry.');
  }
  throw new Error('Not confirmed yet. Wait a moment, then check the payment receipt.');
}

export function describeError(e: unknown): string {
  const raw = e instanceof Error ? e.message : '';
  if (/fetch|network|ECONN|timeout|503|502|429/i.test(raw)) return 'Network unreachable. Retry in a moment.';
  if (/InvalidPreimage|Error\(Contract, #5\)/i.test(raw)) return 'Wrong release code. Check the code in the delivery and retry.';
  if (/InvalidStatus|Error\(Contract, #4\)/i.test(raw)) return 'This invoice cannot do that now. It may already be paid, released, or refunded. Refresh the status and do not pay again.';
  if (/insufficient|underfunded|balance.*low|tx_insufficient/i.test(raw)) return 'Not enough test money in this wallet. Tap Get free test money, then try again.';
  if (/already paid|already funded/i.test(raw)) return raw;
  if (/BuyerMismatch|Error\(Contract, #8\)/i.test(raw)) return 'Only the buyer who paid can do this. Sign in with the wallet that paid.';
  if (/RefundTooLate|Error\(Contract, #13\)/i.test(raw)) return 'Too late to refund. Check window ended, payment auto releases to seller.';
  if (/AutoReleaseTooEarly|Error\(Contract, #14\)/i.test(raw)) return 'Too early. Auto release opens after seller marks delivered and the buyer check window ends.';
  if (/InvalidSeller|Error\(Contract, #11\)/i.test(raw)) return 'That payout address does not match this invoice. Check the address in the delivery.';
  if (/InvoiceExists|Error\(Contract, #10\)/i.test(raw)) return 'Invoice number clash. Retry, a new random number will be used.';
  if (/AlreadyDownloaded|Error\(Contract, #16\)/i.test(raw)) return 'Download already confirmed. Refund is closed, release pays the seller.';
  if (/InvalidFileHash|Error\(Contract, #17\)/i.test(raw)) return 'That file does not match the hash committed on this invoice.';
  if (/RefundTooEarly|Error\(Contract, #6\)/i.test(raw)) return 'Refund is locked until the delivery deadline passes with no mark, or seller marks delivered and you dispute in the check window.';
  if (e instanceof Error) return e.message;
  try {
    return JSON.stringify(e).slice(0, 300);
  } catch {
    return String(e);
  }
}

/* ------------------------------------------------------------------ */
/* Flows                                                               */
/* ------------------------------------------------------------------ */

/**
 * Pay an invoice through the escrow contract itself.
 *
 * Root cause fix: this used to send a plain SAC transfer to the W
 * address. That moved money into the vault but never invoked the
 * contract, so the invoice stayed Open until a relayer credited it.
 * A second browser could pay again, and release failed as unpaid.
 * fund_invoice pulls the exact amount, records the buyer, and marks
 * Funded in the same transaction. A second fund is rejected on chain.
 * The W address still identifies the vault and invoice in the link.
 */
export async function payInvoice(opts: {
  signer: Signer;
  w: string;
  amount: string;
  asset: AssetCode;
}): Promise<InvokeResult> {
  const decoded = decodeW(opts.w);
  const vaultAsset = assetForEscrow(decoded.contractId);
  if (vaultAsset && vaultAsset !== opts.asset) {
    throw new Error(`That link is for ${vaultAsset}, not ${opts.asset}. Switch to ${vaultAsset}.`);
  }
  if (!vaultAsset) {
    const token = await fetchVaultToken(decoded.contractId).catch(() => null);
    if (!token) throw new Error('Could not check this invoice on the network. Check the link and retry.');
    if (token !== sacId(opts.asset)) {
      throw new Error(`That vault does not hold ${opts.asset}. Switch money type and retry.`);
    }
  }
  const invoice = await fetchInvoice(decoded.contractId, decoded.invoiceId);
  if (invoice.status !== 'Open') {
    throw new Error(
      invoice.status === 'Funded'
        ? 'Already paid. This invoice is funded and waiting for delivery. Do not pay again.'
        : invoice.status === 'Claimed'
          ? 'Already paid and released to the seller. Do not pay again.'
          : 'Already refunded to the buyer. Do not pay this invoice again.',
    );
  }
  if (toStroops(opts.amount) !== invoice.amountStroops) {
    throw new Error(`This invoice is for ${fromStroops(invoice.amountStroops)} ${opts.asset}. Pay that exact amount.`);
  }
  return invoke(opts.signer, decoded.contractId, ESCROW_FNS.fund, [
    new Address(opts.signer.address).toScVal(),
    nativeToScVal(decoded.invoiceId, { type: 'u64' }),
  ]);
}

function requireEscrow(action: string, asset: AssetCode): string {
  if (IS_DEMO_MODE) {
    throw new Error(
      `${action} needs the deployed escrow contract. Set VITE_ESCROW_CONTRACT_ID_XLM ` +
        `(currently the demo placeholder ${ESCROW_CONTRACT_ID.slice(0, 8)}…). ` +
        `Derive / share / proof work in demo mode; create, claim and refund do not.`,
    );
  }
  const contractId = escrowForAsset(asset);
  if (!contractId) {
    throw new Error(
      `${action}: no ${asset} escrow instance is configured ` +
        `(VITE_ESCROW_CONTRACT_ID_${asset}). One escrow instance holds one asset - ` +
        `refusing to use the other asset's vault.`,
    );
  }
  return contractId;
}

export function randomInvoiceId(): bigint {
  const b = new Uint8Array(8);
  crypto.getRandomValues(b);
  let id = new DataView(b.buffer).getBigUint64(0, false);
  if (id === 0n) id = 1n;
  return id;
}

export async function sellerCommitmentBytes(seller: string): Promise<Uint8Array> {
  const { bytes } = await sha256Hex(`dead-drop-seller-v1:${seller.trim().toUpperCase()}`);
  return bytes;
}

const hexBytes = (hex: string) =>
  Uint8Array.from(hex.match(/../g)!.map((h) => parseInt(h, 16)));

/**
 * Encrypt seller payout address for the auto-release watcher only.
 * Payload v1 is 117 bytes and is bound by AES-GCM AAD to vault+invoice.
 * Public chain data contains ciphertext, never the seller address.
 */
export async function encryptWatcherSeller(
  seller: string,
  vault: string,
  invoiceId: bigint,
): Promise<Uint8Array> {
  const cleanSeller = seller.trim().toUpperCase();
  if (!/^G[A-Z2-7]{55}$/.test(cleanSeller)) throw new Error('Seller payout address is invalid.');
  const ephemeralPrivate = crypto.getRandomValues(new Uint8Array(32));
  const ephemeralPublic = x25519.getPublicKey(ephemeralPrivate);
  const watcherPublic = hexBytes(WATCHER_X25519_PUBLIC_KEY_HEX);
  const shared = x25519.getSharedSecret(ephemeralPrivate, watcherPublic);
  const keyMaterial = new Uint8Array([
    ...new TextEncoder().encode('dead-drop-watcher-aes-v1:'),
    ...shared,
    ...ephemeralPublic,
    ...watcherPublic,
  ]);
  const keyBytes = new Uint8Array(await crypto.subtle.digest('SHA-256', keyMaterial));
  const key = await crypto.subtle.importKey('raw', keyBytes, 'AES-GCM', false, ['encrypt']);
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const encrypted = new Uint8Array(
    await crypto.subtle.encrypt(
      {
        name: 'AES-GCM',
        iv: nonce,
        additionalData: new TextEncoder().encode(
          `dead-drop-watcher-v1:${vault}:${invoiceId.toString()}`,
        ),
      },
      key,
      new TextEncoder().encode(cleanSeller),
    ),
  );
  const payload = new Uint8Array(117);
  payload[0] = 1;
  payload.set(ephemeralPublic, 1);
  payload.set(nonce, 33);
  payload.set(encrypted, 45);
  return payload;
}

export async function createInvoiceOnChain(opts: {
  signer: Signer;
  amount: string;
  asset: AssetCode;
  commitment: Uint8Array;
  windowSecs: number;
  vaultId?: string;
  sellerAddress?: string;
}): Promise<{ invoiceId: bigint; hash: string; contractId: string }> {
  const contractId = opts.vaultId ?? requireEscrow('On-chain invoice creation', opts.asset);
  const invoiceId = randomInvoiceId();
  const sellerAddress = opts.sellerAddress ?? opts.signer.address;
  const sellerCommitment = await sellerCommitmentBytes(sellerAddress);
  const watcherPayload = await encryptWatcherSeller(sellerAddress, contractId, invoiceId);
  const res = await invoke(opts.signer, contractId, ESCROW_FNS.create, [
    nativeToScVal(invoiceId, { type: 'u64' }),
    nativeToScVal(sellerCommitment, { type: 'bytes' }),
    nativeToScVal(toStroops(opts.amount), { type: 'i128' }),
    nativeToScVal(opts.commitment, { type: 'bytes' }),
    nativeToScVal(BigInt(opts.windowSecs), { type: 'u64' }),
    nativeToScVal(watcherPayload, { type: 'bytes' }),
  ]);
  return { invoiceId, hash: res.hash, contractId };
}

/** Deploy a per seller vault from the published wasm. Admin is the seller. */
export async function deployOwnVault(opts: {
  signer: Signer;
  asset: AssetCode;
}): Promise<{ contractId: string; hash: string }> {
  const salt = new Uint8Array(32);
  crypto.getRandomValues(salt);
  const wasmHash = Uint8Array.from(
    ESCROW_WASM_HASH.match(/.{2}/g)!.map((h) => parseInt(h, 16)),
  );
  const res = await invokeOperation(
    opts.signer,
    Operation.createCustomContract({
      address: new Address(opts.signer.address),
      wasmHash: wasmHash as never,
      salt: salt as never,
      constructorArgs: [
        new Address(sacId(opts.asset)).toScVal(),
        new Address(opts.signer.address).toScVal(),
      ],
    }),
  );
  const id = res.returnValue;
  if (typeof id !== 'string') throw new Error('Vault deploy returned no contract id.');
  return { contractId: id, hash: res.hash };
}

async function simulateRead(contractId: string, fn: string, args: xdr.ScVal[]): Promise<unknown> {
  const source = new Account('GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF', '0');
  const tx = new TransactionBuilder(source, {
    fee: BASE_FEE,
    networkPassphrase: NETWORK_PASSPHRASE,
  })
    .addOperation(new Contract(contractId).call(fn, ...args))
    .setTimeout(60)
    .build();
  const sim = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim)) throw new Error(sim.error);
  return sim.result ? scValToNative(sim.result.retval) : null;
}

export async function fetchVaultToken(contractId: string): Promise<string> {
  const v = await simulateRead(contractId, 'token', []);
  if (typeof v !== 'string') throw new Error('Vault token read failed.');
  return v;
}

export interface OnChainInvoice {
  amountStroops: bigint;
  status: string;
  windowSecs: bigint;
  fundedAt: bigint | null;
  deliveryDeadline: bigint | null;
  releaseAfter: bigint | null;
  buyer: string | null;
  deliveredAt: bigint | null;
  hasProof: boolean;
  fileHash: string | null;
  downloadedAt: bigint | null;
}

export async function fetchInvoice(contractId: string, invoiceId: bigint): Promise<OnChainInvoice> {
  const v = await simulateRead(contractId, 'get_invoice', [
    nativeToScVal(invoiceId, { type: 'u64' }),
  ]) as Record<string, unknown> | null;
  if (!v || typeof v.amount !== 'bigint') throw new Error('Invoice not found on chain.');
  const raw = v.status;
  const status = Array.isArray(raw) ? String(raw[0]) : String(raw);
  const optBig = (x: unknown): bigint | null => (typeof x === 'bigint' ? x : null);
  return {
    amountStroops: v.amount,
    status,
    windowSecs: typeof v.window_secs === 'bigint' ? v.window_secs : 0n,
    fundedAt: optBig(v.funded_at),
    deliveryDeadline: optBig(v.delivery_deadline),
    releaseAfter: optBig(v.release_after),
    buyer: typeof v.buyer === 'string' ? v.buyer : null,
    deliveredAt: optBig(v.delivered_at),
    hasProof: v.delivery_proof != null,
    fileHash: v.file_hash instanceof Uint8Array ? [...v.file_hash].map((b) => b.toString(16).padStart(2, '0')).join('') : null,
    downloadedAt: optBig(v.downloaded_at),
  };
}

export async function claimInvoice(opts: {
  signer: Signer;
  invoiceId: bigint;
  releaseCode: string;
  sellerAddress: string;
  asset?: AssetCode;
  vaultId?: string;
}): Promise<InvokeResult> {
  const contractId = opts.vaultId ?? requireEscrow('Claim', opts.asset ?? 'XLM');
  // Only the recorded buyer can release, and must authorize: buyer is signer.
  return invoke(opts.signer, contractId, ESCROW_FNS.claim, [
    new Address(opts.signer.address).toScVal(),
    nativeToScVal(opts.invoiceId, { type: 'u64' }),
    nativeToScVal(new TextEncoder().encode(opts.releaseCode), { type: 'bytes' }),
    new Address(opts.sellerAddress.trim().toUpperCase()).toScVal(),
  ]);
}

export async function refundInvoice(opts: {
  signer: Signer;
  invoiceId: bigint;
  /** Which asset's vault holds this invoice. Defaults to XLM. */
  asset?: AssetCode;
  vaultId?: string;
}): Promise<InvokeResult> {
  const contractId = opts.vaultId ?? requireEscrow('Refund', opts.asset ?? 'XLM');
  return invoke(opts.signer, contractId, ESCROW_FNS.refund, [
    new Address(opts.signer.address).toScVal(),
    nativeToScVal(opts.invoiceId, { type: 'u64' }),
  ]);
}

export async function autoReleaseInvoice(opts: {
  signer: Signer; invoiceId: bigint; sellerAddress: string;
  asset?: AssetCode; vaultId?: string;
}): Promise<InvokeResult> {
  const contractId = opts.vaultId ?? requireEscrow('Auto release', opts.asset ?? 'XLM');
  return invoke(opts.signer, contractId, ESCROW_FNS.autoRelease, [
    nativeToScVal(opts.invoiceId, { type: 'u64' }),
    new Address(opts.sellerAddress.trim().toUpperCase()).toScVal(),
  ]);
}

export async function markDelivered(opts: {
  signer: Signer; invoiceId: bigint; releaseCode: string; proofText?: string;
  asset?: AssetCode; vaultId?: string;
}): Promise<InvokeResult> {
  const contractId = opts.vaultId ?? requireEscrow('Mark delivered', opts.asset ?? 'XLM');
  const proofVal = opts.proofText?.trim()
    ? xdr.ScVal.scvBytes(Buffer.from((await sha256Hex(opts.proofText.trim())).bytes))
    : xdr.ScVal.scvVoid();
  return invoke(opts.signer, contractId, ESCROW_FNS.markDelivered, [
    nativeToScVal(opts.invoiceId, { type: 'u64' }),
    nativeToScVal(new TextEncoder().encode(opts.releaseCode), { type: 'bytes' }),
    proofVal,
  ]);
}

export async function attachFileHash(opts: {
  signer: Signer; invoiceId: bigint; releaseCode: string; fileHashHex: string;
  asset?: AssetCode; vaultId?: string;
}): Promise<InvokeResult> {
  const contractId = opts.vaultId ?? requireEscrow('Attach file', opts.asset ?? 'XLM');
  const bytes = Uint8Array.from(opts.fileHashHex.match(/../g)!.map((h) => parseInt(h, 16)));
  return invoke(opts.signer, contractId, ESCROW_FNS.attachFile, [
    nativeToScVal(opts.invoiceId, { type: 'u64' }),
    nativeToScVal(new TextEncoder().encode(opts.releaseCode), { type: 'bytes' }),
    xdr.ScVal.scvBytes(Buffer.from(bytes)),
  ]);
}

export async function confirmDownload(opts: {
  signer: Signer; invoiceId: bigint; fileHashHex: string;
  asset?: AssetCode; vaultId?: string;
}): Promise<InvokeResult> {
  const contractId = opts.vaultId ?? requireEscrow('Confirm download', opts.asset ?? 'XLM');
  const bytes = Uint8Array.from(opts.fileHashHex.match(/../g)!.map((h) => parseInt(h, 16)));
  return invoke(opts.signer, contractId, ESCROW_FNS.confirmDownload, [
    new Address(opts.signer.address).toScVal(),
    nativeToScVal(opts.invoiceId, { type: 'u64' }),
    xdr.ScVal.scvBytes(Buffer.from(bytes)),
  ]);
}

/* ------------------------------------------------------------------ */
/* Proof: SAC transfer events carrying to_muxed_id, or tx by hash      */
/* ------------------------------------------------------------------ */

export interface ProofHit {
  txHash: string;
  ledger: number;
  ledgerClosedAt?: string;
  amountStroops: bigint | null;
  from?: string;
  toContract?: string;
  muxedId: string;
}

function nativeToRecord(v: unknown): Record<string, unknown> | null {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : null;
}

/**
 * Scan recent SAC transfer events for `to_muxed_id == invoiceId`.
 * RPC retains a bounded window (~7 days stock); we scan the most recent
 * chunk of it and say so honestly when nothing is found.
 */
export async function findPaymentProof(opts: {
  invoiceId: bigint;
  asset: AssetCode;
  contractId?: string; // restrict to payments into this escrow contract
  maxPages?: number;
}): Promise<{ hits: ProofHit[]; scannedFromLedger: number; latestLedger: number }> {
  const latest = await server.getLatestLedger();
  const latestLedger = latest.sequence;
  const sac = sacId(opts.asset);
  // SAC transfer topics are [transfer, from, to, asset] - FOUR positions.
  // A filter must specify all four or it matches nothing (verified live).
  // Pinning topic[2] to the escrow contract makes the scan selective.
  // Chunks stay <=8000 ledgers: wider (or parallel) getEvents calls trip the
  // public RPC processing limit (verified live, error -32001).
  const vaultId = opts.contractId ?? escrowForAsset(opts.asset) ?? undefined;
  const topicFilter = [
    xdr.ScVal.scvSymbol('transfer').toXDR('base64'),
    '*',
    vaultId ? new Address(vaultId).toScVal().toXDR('base64') : '*',
    '*',
  ];
  const filters = [{ type: 'contract' as const, contractIds: [sac], topics: [topicFilter] }];

  const hits: ProofHit[] = [];
  const windowLedgers = 64_000; // ~3.7 days at ~5s/ledger
  const chunkLedgers = 8_000;
  const scannedFromLedger = Math.max(1, latestLedger - windowLedgers);
  const maxPagesPerChunk = opts.maxPages ?? 10;

  // Descending chunks, sequential: recent payments surface first, and we
  // stop once a chunk yields a hit (older partial payments are not
  // enumerated - verify those by tx hash).
  let actuallyScannedFrom = latestLedger;
  for (let chunkEnd = latestLedger + 1; chunkEnd > scannedFromLedger; chunkEnd -= chunkLedgers) {
    const chunkStart = Math.max(scannedFromLedger, chunkEnd - chunkLedgers);
    actuallyScannedFrom = chunkStart;
    let cursor: string | undefined;
    for (let page = 0; page < maxPagesPerChunk; page++) {
      const res = await server.getEvents(
        cursor
          ? { cursor, filters, limit: 200 }
          : { startLedger: chunkStart, endLedger: chunkEnd, filters, limit: 200 },
      );
      for (const ev of res.events) {
        let data: unknown;
        try {
          data = scValToNative(ev.value);
        } catch {
          continue;
        }
        const rec = nativeToRecord(data);
        const muxed = rec?.['to_muxed_id'];
        if (muxed === undefined || muxed === null) continue;
        if (BigInt(muxed as bigint) !== opts.invoiceId) continue;
        let from: string | undefined;
        let toContract: string | undefined;
        try {
          from = String(scValToNative(ev.topic[1]));
          toContract = String(scValToNative(ev.topic[2]));
        } catch {
          /* topics are best-effort decoration */
        }
        if (vaultId && toContract && toContract !== vaultId) continue;
        const amount = rec?.['amount'];
        hits.push({
          txHash: ev.txHash,
          ledger: ev.ledger,
          ledgerClosedAt: ev.ledgerClosedAt,
          amountStroops: typeof amount === 'bigint' ? amount : null,
          from,
          toContract,
          muxedId: String(muxed),
        });
      }
      if (!res.cursor || res.events.length === 0) break;
      cursor = res.cursor;
    }
    if (hits.length > 0) break;
  }
  hits.sort((a, b) => b.ledger - a.ledger);
  return { hits, scannedFromLedger: actuallyScannedFrom, latestLedger };
}

export interface TxProof {
  status: string;
  hash: string;
  ledger?: number;
  createdAt?: number;
  /** transfer events found inside the tx, with muxed ids where present */
  transfers: { amountStroops: bigint | null; muxedId: string | null; from?: string; to?: string }[];
}

export async function proofByTxHash(hash: string): Promise<TxProof> {
  const clean = hash.trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(clean)) throw new Error('Tx hash must be 64 hex characters.');
  const res = await server.getTransaction(clean);
  if (res.status === rpc.Api.GetTransactionStatus.NOT_FOUND) {
    return { status: 'NOT_FOUND', hash: clean, transfers: [] };
  }
  const transfers: TxProof['transfers'] = [];
  // SDK 17: contractEventsXdr is per-operation (ContractEvent[][]) and XDR
  // values expose fields as properties (ev.body.v0.topics / .data).
  const contractEvents = (res.events?.contractEventsXdr ?? []).flat();
  for (const ev of contractEvents) {
    try {
      const body = ev.body.v0;
      const topics = body.topics;
      if (!topics.length || scValToNative(topics[0]) !== 'transfer') continue;
      const dataNative = scValToNative(body.data);
      const data = nativeToRecord(dataNative);
      const amount = data?.['amount'];
      const muxed = data?.['to_muxed_id'];
      transfers.push({
        amountStroops:
          typeof amount === 'bigint'
            ? amount
            : typeof dataNative === 'bigint'
              ? dataNative
              : null,
        muxedId: muxed !== undefined && muxed !== null ? String(muxed) : null,
        from: topics[1] ? String(scValToNative(topics[1])) : undefined,
        to: topics[2] ? String(scValToNative(topics[2])) : undefined,
      });
    } catch {
      /* skip unparseable events */
    }
  }
  return {
    status: res.status,
    hash: clean,
    ledger: res.ledger,
    createdAt: res.createdAt,
    transfers,
  };
}

export async function latestLedger(): Promise<number> {
  const res = await server.getLatestLedger();
  return res.sequence;
}

export function demoInvoiceId(): bigint {
  return randomInvoiceId();
}
