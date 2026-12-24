/**
 * SEP-23 / CAP-0084 muxed contract addresses ("W..." strkeys).
 *
 * Wire format (base32 RFC 4648, no padding) of:
 *   [version byte 22 << 3 = 176]
 *   [32-byte contract hash]
 *   [8-byte big-endian u64 muxed id]
 *   [2-byte CRC16-XModem checksum of all preceding bytes, little-endian]
 *
 * Implemented by hand (no SDK dependency) so the encoding is auditable and
 * unit-testable against the SEP-23 test vector. The test suite additionally
 * cross-checks this implementation against @stellar/stellar-sdk >= 17.3
 * (`Address.muxedContract`), which parses/creates W... addresses.
 *
 * Test vector:
 *   contract CA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJUWDA, id 0
 *   -> WA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJUAAAAAAAAAAAAAWWC
 */

const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

/** Strkey version bytes (value >> 3 is the first base32 character's index). */
export const VERSION_CONTRACT = 2 << 3; // 16  -> 'C'
export const VERSION_MUXED_CONTRACT = 22 << 3; // 176 -> 'W'

export const MAX_U64 = (1n << 64n) - 1n;

/** CRC16-XModem (poly 0x1021, init 0x0000), as used by Stellar strkeys. */
export function crc16Xmodem(data: Uint8Array): number {
  let crc = 0;
  for (const byte of data) {
    crc ^= byte << 8;
    for (let i = 0; i < 8; i++) {
      crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
    }
  }
  return crc;
}

/** RFC 4648 base32 encoding without padding. */
export function base32Encode(data: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of data) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) {
    out += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  }
  return out;
}

/** RFC 4648 base32 decoding; padding ('=') is rejected, input must be uppercase. */
export function base32Decode(text: string): Buffer {
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of text) {
    const idx = BASE32_ALPHABET.indexOf(ch);
    if (idx === -1) {
      throw new Error(`invalid base32 character ${JSON.stringify(ch)} in strkey`);
    }
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

/** Encode a strkey: version byte + payload + 2-byte LE CRC16-XModem. */
export function encodeStrKey(version: number, payload: Uint8Array): string {
  const body = Buffer.concat([Buffer.from([version]), Buffer.from(payload)]);
  const crc = crc16Xmodem(body);
  const checksum = Buffer.from([crc & 0xff, (crc >>> 8) & 0xff]); // little-endian
  return base32Encode(Buffer.concat([body, checksum]));
}

/** Decode and checksum-verify a strkey, returning its version byte and payload. */
export function decodeStrKey(strkey: string): { version: number; payload: Buffer } {
  const raw = base32Decode(strkey.trim());
  if (raw.length < 3) {
    throw new Error(`strkey too short: ${strkey}`);
  }
  const body = raw.subarray(0, raw.length - 2);
  const expected = crc16Xmodem(body);
  const actual = raw[raw.length - 2]! | (raw[raw.length - 1]! << 8);
  if (expected !== actual) {
    throw new Error(`strkey checksum mismatch: ${strkey}`);
  }
  return { version: body[0]!, payload: Buffer.from(body.subarray(1)) };
}

/** Parse an invoice/muxed id as a u64. Accepts decimal or 0x-prefixed hex. */
export function parseU64(text: string, label = "id"): bigint {
  let value: bigint;
  try {
    value = BigInt(text.trim());
  } catch {
    throw new Error(`${label} must be an integer (decimal or 0x hex), got: ${text}`);
  }
  if (value < 0n || value > MAX_U64) {
    throw new Error(`${label} out of u64 range (0..${MAX_U64}): ${text}`);
  }
  return value;
}

/**
 * Derive the muxed contract address W... for a contract C... and invoice id.
 * This is the address a payer sends SAC tokens to; the SAC transfer event
 * then carries `to` = the plain C... and `to_muxed_id` = this id.
 */
export function deriveMuxedContract(contractId: string, invoiceId: bigint): string {
  if (invoiceId < 0n || invoiceId > MAX_U64) {
    throw new Error(`invoice id out of u64 range (0..${MAX_U64}): ${invoiceId}`);
  }
  const { version, payload } = decodeStrKey(contractId);
  if (version !== VERSION_CONTRACT || payload.length !== 32) {
    throw new Error(
      `expected a contract address (C..., 32-byte payload), got version=${version} payload=${payload.length} bytes: ${contractId}`,
    );
  }
  const idBytes = Buffer.alloc(8);
  idBytes.writeBigUInt64BE(invoiceId, 0);
  return encodeStrKey(VERSION_MUXED_CONTRACT, Buffer.concat([payload, idBytes]));
}

/** Decode a muxed contract address W... back into its contract C... and id. */
export function decodeMuxedContract(muxed: string): { contractId: string; invoiceId: bigint } {
  const { version, payload } = decodeStrKey(muxed);
  if (version !== VERSION_MUXED_CONTRACT || payload.length !== 40) {
    throw new Error(
      `expected a muxed contract address (W..., 40-byte payload), got version=${version} payload=${payload.length} bytes: ${muxed}`,
    );
  }
  const contractId = encodeStrKey(VERSION_CONTRACT, payload.subarray(0, 32));
  const invoiceId = payload.readBigUInt64BE(32);
  return { contractId, invoiceId };
}

export function isMuxedContractAddress(text: string): boolean {
  try {
    decodeMuxedContract(text);
    return true;
  } catch {
    return false;
  }
}

export function isContractAddress(text: string): boolean {
  try {
    const { version, payload } = decodeStrKey(text);
    return version === VERSION_CONTRACT && payload.length === 32;
  } catch {
    return false;
  }
}
