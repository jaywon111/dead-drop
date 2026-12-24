import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { test } from "node:test";
import { Address, Keypair, nativeToScVal } from "@stellar/stellar-sdk";
import {
  decodeMuxedContract,
  deriveMuxedContract,
  parseU64,
} from "../dist/muxed.js";
import {
  formatStroops,
  hashPassphrase,
  parseAmountToStroops,
  parseMuxedTransferEvent,
} from "../dist/stellar.js";

// SEP-23 / CAP-0084 test vector.
const CONTRACT = "CA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJUWDA";
const MUXED_ID_0 =
  "WA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJUAAAAAAAAAAAAAWWC";

test("derive matches the SEP-23 test vector (id 0)", () => {
  assert.equal(deriveMuxedContract(CONTRACT, 0n), MUXED_ID_0);
});

test("decode inverts the SEP-23 test vector", () => {
  assert.deepEqual(decodeMuxedContract(MUXED_ID_0), {
    contractId: CONTRACT,
    invoiceId: 0n,
  });
});

test("roundtrip across ids, including u64 max", () => {
  for (const id of [1n, 42n, 2n ** 32n, 2n ** 63n, 2n ** 64n - 1n]) {
    const muxed = deriveMuxedContract(CONTRACT, id);
    assert.ok(muxed.startsWith("W"), muxed);
    assert.deepEqual(decodeMuxedContract(muxed), {
      contractId: CONTRACT,
      invoiceId: id,
    });
  }
});

test("cross-checks against @stellar/stellar-sdk Address.muxedContract", () => {
  for (let i = 0; i < 25; i++) {
    const contractBytes = randomBytes(32);
    const contractId = Address.contract(contractBytes).toString();
    const id = BigInt(`0x${randomBytes(8).toString("hex")}`);
    const idBytes = Buffer.alloc(8);
    idBytes.writeBigUInt64BE(id);
    const sdkMuxed = Address.muxedContract(
      Buffer.concat([contractBytes, idBytes]),
    ).toString();
    assert.equal(deriveMuxedContract(contractId, id), sdkMuxed);
    // And the SDK parses our W... back as a muxed contract.
    const parsed = new Address(deriveMuxedContract(contractId, id));
    assert.equal(parsed.type, "muxedContract");
    assert.deepEqual(
      Buffer.from(parsed.toBuffer()),
      Buffer.concat([contractBytes, idBytes]),
    );
  }
});

test("rejects bad checksums, wrong versions, and out-of-range ids", () => {
  const tampered = `${MUXED_ID_0.slice(0, -1)}A`;
  assert.throws(() => decodeMuxedContract(tampered), /checksum/);
  assert.throws(() => decodeMuxedContract(CONTRACT), /muxed contract/);
  assert.throws(() => deriveMuxedContract(MUXED_ID_0, 1n), /contract address/);
  assert.throws(() => deriveMuxedContract(CONTRACT, -1n), /u64/);
  assert.throws(() => deriveMuxedContract(CONTRACT, 2n ** 64n), /u64/);
  assert.throws(() => parseU64("1.5"), /integer/);
  assert.equal(parseU64("0x2a"), 42n);
});

test("hash is sha256 of the UTF-8 passphrase", () => {
  const expected = createHash("sha256").update("correct horse", "utf8").digest("hex");
  assert.equal(hashPassphrase("correct horse"), expected);
  assert.match(hashPassphrase("x"), /^[0-9a-f]{64}$/);
});

test("amount parsing/formatting at 7 decimal places", () => {
  assert.equal(parseAmountToStroops("1"), 10_000_000n);
  assert.equal(parseAmountToStroops("1.5"), 15_000_000n);
  assert.equal(parseAmountToStroops("0.0000001"), 1n);
  assert.throws(() => parseAmountToStroops("0.00000001"), /7 decimal/);
  assert.throws(() => parseAmountToStroops("-1"), /decimal/);
  assert.equal(formatStroops(15_000_000n), "1.5");
  assert.equal(formatStroops(1n), "0.0000001");
  assert.equal(formatStroops(10_000_000n), "1");
});

test("parseMuxedTransferEvent reads amount + to_muxed_id from the data map", () => {
  const from = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 1)).publicKey();
  const topics = [
    nativeToScVal("transfer", { type: "symbol" }),
    new Address(from).toScVal(),
    new Address(CONTRACT).toScVal(),
  ];
  const data = nativeToScVal(
    { amount: 15_000_000n, to_muxed_id: 42n },
    { type: { amount: ["symbol", "i128"], to_muxed_id: ["symbol", "u64"] } },
  );
  assert.deepEqual(parseMuxedTransferEvent(topics, data), {
    amountStroops: 15_000_000n,
    toMuxedId: 42n,
    from,
    to: CONTRACT,
  });

  // A plain (non-muxed) transfer carries just an i128 amount -> no match.
  const plainData = nativeToScVal(15_000_000n, { type: "i128" });
  assert.equal(parseMuxedTransferEvent(topics, plainData), null);

  // Non-transfer events -> no match.
  const mintTopics = [nativeToScVal("mint", { type: "symbol" }), ...topics.slice(1)];
  assert.equal(parseMuxedTransferEvent(mintTopics, data), null);
});
