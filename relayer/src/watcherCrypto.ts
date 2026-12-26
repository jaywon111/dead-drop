import crypto from "node:crypto";
import { x25519 } from "@noble/curves/ed25519.js";
import { Keypair } from "@stellar/stellar-sdk";

/**
 * Watcher payload v1, 117 bytes:
 * version(1) || ephemeral X25519 public key(32) || AES-GCM nonce(12) ||
 * ciphertext(seller strkey, 56) || GCM tag(16).
 *
 * The X25519 private key is derived from the existing Stellar watcher
 * secret already stored as the GitHub Actions secret. No second secret
 * is needed. The matching public key is public and hardcoded in clients.
 * AAD binds ciphertext to one vault + invoice, so copying a payload to
 * another invoice fails authentication. Even a validly encrypted wrong
 * seller cannot divert funds: escrow checks seller_commitment on payout.
 */
export const WATCHER_X25519_PUBLIC_KEY_HEX =
  "e21fd486469e9754b38afa58c7b230e7d9e299e95b9c464cc95d5fe91486c501";
export const WATCHER_PAYLOAD_BYTES = 117;

function aad(vault: string, invoiceId: bigint): Buffer {
  return Buffer.from(`dead-drop-watcher-v1:${vault}:${invoiceId.toString()}`);
}

function aesKey(shared: Uint8Array, ephemeralPublic: Uint8Array, watcherPublicKeyHex = WATCHER_X25519_PUBLIC_KEY_HEX): Buffer {
  return crypto
    .createHash("sha256")
    .update("dead-drop-watcher-aes-v1:")
    .update(shared)
    .update(ephemeralPublic)
    .update(Buffer.from(watcherPublicKeyHex, "hex"))
    .digest();
}

export function watcherPrivateKeyFromStellarSecret(secret: string): Buffer {
  const seed = Keypair.fromSecret(secret).rawSecretKey();
  return crypto
    .createHash("sha256")
    .update("dead-drop-watcher-x25519-v1:")
    .update(seed)
    .digest();
}

export function watcherPublicKeyFromStellarSecret(secret: string): string {
  return Buffer.from(
    x25519.getPublicKey(watcherPrivateKeyFromStellarSecret(secret)),
  ).toString("hex");
}

export function encryptWatcherSeller(args: {
  seller: string;
  vault: string;
  invoiceId: bigint;
  watcherPublicKeyHex?: string;
}): Buffer {
  const seller = args.seller.trim().toUpperCase();
  if (!/^G[A-Z2-7]{55}$/.test(seller)) throw new Error("seller must be a G... address");
  const ephemeralPrivate = crypto.randomBytes(32);
  const ephemeralPublic = x25519.getPublicKey(ephemeralPrivate);
  const shared = x25519.getSharedSecret(
    ephemeralPrivate,
    Buffer.from(args.watcherPublicKeyHex || WATCHER_X25519_PUBLIC_KEY_HEX, "hex"),
  );
  const nonce = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", aesKey(shared, ephemeralPublic, args.watcherPublicKeyHex), nonce);
  cipher.setAAD(aad(args.vault, args.invoiceId));
  const ciphertext = Buffer.concat([cipher.update(seller, "utf8"), cipher.final()]);
  const payload = Buffer.concat([
    Buffer.from([1]),
    Buffer.from(ephemeralPublic),
    nonce,
    ciphertext,
    cipher.getAuthTag(),
  ]);
  if (payload.length !== WATCHER_PAYLOAD_BYTES) throw new Error("watcher payload size bug");
  return payload;
}

export function decryptWatcherSeller(args: {
  payload: Uint8Array;
  vault: string;
  invoiceId: bigint;
  stellarSecret: string;
}): string {
  const payload = Buffer.from(args.payload);
  if (payload.length !== WATCHER_PAYLOAD_BYTES || payload[0] !== 1) {
    throw new Error("invalid watcher payload");
  }
  const ephemeralPublic = payload.subarray(1, 33);
  const nonce = payload.subarray(33, 45);
  const ciphertext = payload.subarray(45, 101);
  const tag = payload.subarray(101, 117);
  const shared = x25519.getSharedSecret(
    watcherPrivateKeyFromStellarSecret(args.stellarSecret),
    ephemeralPublic,
  );
  const decipher = crypto.createDecipheriv("aes-256-gcm", aesKey(shared, ephemeralPublic, watcherPublicKeyFromStellarSecret(args.stellarSecret)), nonce);
  decipher.setAAD(aad(args.vault, args.invoiceId));
  decipher.setAuthTag(tag);
  const seller = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
  if (!/^G[A-Z2-7]{55}$/.test(seller)) throw new Error("decrypted seller is invalid");
  return seller;
}
