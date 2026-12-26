/* Dead-Drop runtime config. Defaults to the deployed testnet escrows. */
const env = import.meta.env as Record<string, string | undefined>;

/** CAP-0084 reference vector, only if explicitly configured. */
export const DEMO_CONTRACT_ID =
  'CA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJUWDA';

export type AssetCode = 'XLM' | 'USDC';

/**
 * One escrow contract instance = one asset (the token is fixed in the
 * constructor and can never change). So XLM invoices and USDC invoices
 * live in DIFFERENT contracts — different vaults, different W... address
 * families, separate invoice-id sequences. Paying USDC into the XLM
 * vault's W... address would strand it there; the app checks the vault
 * inside every W... against the selected asset before paying.
 */
export const DEPLOYED_TESTNET_CONTRACT_IDS: Record<AssetCode, string> = {
  XLM: 'CCPMU25QJXWOXKIR2SC3FRMAOBDEH73CPIYSGEZNXSV3A42WS4LPY2CO',
  USDC: 'CAICYMWTISXIKEOGQHD6JUCACE7LZXGR57MC3XT2YGTCCMBYYF5TMDHQ',
};

/** Back-compat alias: the XLM escrow. */
export const DEPLOYED_TESTNET_CONTRACT_ID = DEPLOYED_TESTNET_CONTRACT_IDS.XLM;

const configuredXlm = (
  env.VITE_ESCROW_CONTRACT_ID_XLM ??
  env.VITE_ESCROW_CONTRACT_ID ??
  ''
).trim();
const configuredUsdc = (env.VITE_ESCROW_CONTRACT_ID_USDC ?? '').trim();

/** True only if the reference vector is explicitly configured. */
export const IS_DEMO_MODE = configuredXlm === DEMO_CONTRACT_ID;

/**
 * Escrow contract for an asset, or null when that asset has no escrow
 * configured (demo mode has no USDC vault; `VITE_ESCROW_CONTRACT_ID_USDC=none`
 * disables USDC explicitly). Callers must refuse to create/pay/claim
 * rather than fall back to the other asset's vault.
 */
export function escrowForAsset(asset: AssetCode): string | null {
  if (asset === 'XLM') return configuredXlm || DEPLOYED_TESTNET_CONTRACT_IDS.XLM;
  if (IS_DEMO_MODE) return null;
  if (configuredUsdc.toLowerCase() === 'none') return null;
  return configuredUsdc || DEPLOYED_TESTNET_CONTRACT_IDS.USDC;
}

/** Which asset's vault is this contract, if it's one of ours? */
export function assetForEscrow(contractId: string): AssetCode | null {
  for (const asset of ['XLM', 'USDC'] as AssetCode[]) {
    if (escrowForAsset(asset) === contractId) return asset;
  }
  return null;
}

/** Back-compat: the XLM escrow contract id. Prefer escrowForAsset(). */
export const ESCROW_CONTRACT_ID = escrowForAsset('XLM') ?? DEPLOYED_TESTNET_CONTRACT_ID;

export const ESCROW_WASM_HASH =
  '69c58f047f89f7f1479b8c30acd5f82e2885f526227c780463507b5185d00c79';

export const WATCHER_X25519_PUBLIC_KEY_HEX =
  'e21fd486469e9754b38afa58c7b230e7d9e299e95b9c464cc95d5fe91486c501';

export const RPC_URL =
  (env.VITE_RPC_URL ?? '').trim() || 'https://soroban-testnet.stellar.org';

export const HORIZON_URL =
  (env.VITE_HORIZON_URL ?? '').trim() || 'https://horizon-testnet.stellar.org';

export const NETWORK_PASSPHRASE = 'Test SDF Network ; September 2015';

export const FRIENDBOT_URL = 'https://friendbot.stellar.org';

/**
 * WalletConnect (Reown) project id. Required for Varial MOBILE: inside
 * the Varial app browser the extension API does not exist, the kit's
 * Varial module reports unavailable on purpose, and connection goes
 * over WalletConnect instead. Without this id there is no mobile
 * connect path, so the app must say so plainly instead of sending
 * people who are already inside Varial to an install page.
 * Create one free at cloud.reown.com, set it in Vercel env.
 */
export const WALLETCONNECT_PROJECT_ID = (
  env.VITE_WALLETCONNECT_PROJECT_ID ?? ''
).trim();

/**
 * Testnet USDC issuer (Circle testnet). Overridable because issuers rotate;
 * the SAC contract id is always derived from (code, issuer, passphrase) in
 * stellar.ts, never hardcoded. NOTE: if you override the issuer, the
 * deployed USDC escrow above is denominated in the DEFAULT issuer's SAC —
 * you must also point VITE_ESCROW_CONTRACT_ID_USDC at an escrow instance
 * constructed with your issuer's SAC.
 */
export const USDC_ISSUER =
  (env.VITE_USDC_ISSUER ?? '').trim() ||
  'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5';

export const labTxUrl = (hash: string) =>
  `https://lab.stellar.org/r/testnet/tx/${hash}`;

export const expertTxUrl = (hash: string) =>
  `https://stellar.expert/explorer/testnet/tx/${hash}`;
