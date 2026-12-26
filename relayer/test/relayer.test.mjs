import { test } from "node:test";
import assert from "node:assert/strict";
import { Address, Keypair, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import {
  decide,
  eventKey,
  normalizeInvoice,
  parseMuxedTransferEvent,
  processPayments,
} from "../dist/core.js";
import { loadState, saveState } from "../dist/state.js";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ESCROW = "CAKYSS65AC4AFZTNG6HBUUTTUAVDVE6Z72MJIM3MUFRNERONIPE5KT3M";
const SAC = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
const BUYER = Keypair.random().publicKey();
const OTHER = Keypair.random().publicKey();

function payment(over = {}) {
  return {
    eventId: "0001-0000000001",
    txHash: "ab".repeat(32),
    ledger: 100,
    ledgerClosedAtSec: 1_700_000_000,
    from: BUYER,
    to: ESCROW,
    sacId: SAC,
    amount: 10_000_000n,
    invoiceId: 7n,
    ...over,
  };
}
function invoice(over = {}) {
  return {
    status: "Open",
    amount: 10_000_000n,
    buyer: null,
    createdAt: 1_700_000_000n,
    ...over,
  };
}
const ctx = { escrowId: ESCROW, sacId: SAC };

/* ---------------------------------------------------------- parsing */

test("parse: SAC transfer event with to_muxed_id map", () => {
  const topics = [
    nativeToScVal("transfer", { type: "symbol" }),
    new Address(BUYER).toScVal(),
    new Address(ESCROW).toScVal(),
    nativeToScVal("native", { type: "string" }),
  ];
  const data = xdr.ScVal.scvMap([
    new xdr.ScMapEntry({
      key: nativeToScVal("amount", { type: "symbol" }),
      val: nativeToScVal(10_000_000n, { type: "i128" }),
    }),
    new xdr.ScMapEntry({
      key: nativeToScVal("to_muxed_id", { type: "symbol" }),
      val: nativeToScVal(7n, { type: "u64" }),
    }),
  ]);
  const p = parseMuxedTransferEvent(topics, data, {
    eventId: "e1", txHash: "cd".repeat(32), ledger: 42, sacId: SAC, ledgerClosedAtSec: 123,
  });
  assert.equal(p.invoiceId, 7n);
  assert.equal(p.amount, 10_000_000n);
  assert.equal(p.from, BUYER);
  assert.equal(p.to, ESCROW);
  assert.equal(p.ledgerClosedAtSec, 123);
});

test("parse: plain transfer (bare i128 data, no muxed id) is ignored", () => {
  const topics = [
    nativeToScVal("transfer", { type: "symbol" }),
    new Address(BUYER).toScVal(),
    new Address(ESCROW).toScVal(),
  ];
  const data = nativeToScVal(10_000_000n, { type: "i128" });
  assert.equal(
    parseMuxedTransferEvent(topics, data, { eventId: "e", txHash: "x", ledger: 1, sacId: SAC }),
    null,
  );
});

test("parse: non-transfer events and garbage are ignored", () => {
  const topics = [
    nativeToScVal("mint", { type: "symbol" }),
    new Address(BUYER).toScVal(),
    new Address(ESCROW).toScVal(),
  ];
  const data = nativeToScVal(1n, { type: "i128" });
  assert.equal(
    parseMuxedTransferEvent(topics, data, { eventId: "e", txHash: "x", ledger: 1, sacId: SAC }),
    null,
  );
  assert.equal(
    parseMuxedTransferEvent([], data, { eventId: "e", txHash: "x", ledger: 1, sacId: SAC }),
    null,
  );
});

test("normalizeInvoice: Soroban enum shape [\"Open\"] and fields", () => {
  const v = normalizeInvoice({
    status: ["Open"],
    amount: 5n,
    buyer: null,
    seller_commitment: Buffer.alloc(32),
    commitment: Buffer.alloc(32),
    created_at: 99n,
  });
  assert.deepEqual(v, { status: "Open", amount: 5n, buyer: null, createdAt: 99n });
  assert.equal(normalizeInvoice(null), null);
  assert.equal(normalizeInvoice({ status: ["Open"] }), null);
  assert.equal(normalizeInvoice("Open"), null);
});

/* ---------------------------------------------------------- decide */

test("decide: exact payment for Open invoice credits", () => {
  assert.equal(decide(payment(), invoice(), ctx).action, "credit");
});

test("decide: wrong SAC or wrong escrow never credits (cross-asset guard)", () => {
  assert.equal(decide(payment({ sacId: ESCROW }), invoice(), ctx).action, "skip");
  assert.equal(decide(payment({ to: SAC }), invoice(), ctx).action, "skip");
});

test("decide: already Funded/Claimed/Refunded skips terminally (idempotent rescan)", () => {
  for (const status of ["Funded", "Claimed", "Refunded"]) {
    const d = decide(payment(), invoice({ status }), ctx);
    assert.equal(d.action, "skip");
    assert.equal(d.terminal, true);
  }
});

test("decide: under/over payment never credits (no partial credit from pool)", () => {
  assert.equal(decide(payment({ amount: 9_999_999n }), invoice(), ctx).action, "skip");
  assert.equal(decide(payment({ amount: 10_000_001n }), invoice(), ctx).action, "skip");
  assert.equal(decide(payment({ amount: 0n }), invoice(), ctx).action, "skip");
});


test("decide: payment after 30 day pay window is not credited", () => {
  const inv = invoice({ createdAt: 1_700_000_000n });
  const late = 1_700_000_000 + 30 * 24 * 3600 + 1;
  assert.equal(decide(payment({ ledgerClosedAtSec: late }), inv, ctx).action, "skip");
  assert.equal(decide(payment({ ledgerClosedAtSec: late - 1 }), inv, ctx).action, "credit");
});

test("decide: missing invoice retries (non-terminal), never credits blind", () => {
  const d = decide(payment(), null, ctx);
  assert.equal(d.action, "retry");
  assert.equal(d.terminal, false);
});

/* ------------------------------------------------- process / idempotency */

function deps(over = {}) {
  const calls = { credit: 0, getInvoice: 0 };
  return {
    calls,
    escrowId: ESCROW,
    sacId: SAC,
    dryRun: false,
    seen: new Set(),
    getInvoice: async () => { calls.getInvoice++; return invoice(); },
    credit: async () => { calls.credit++; return { hash: "ef".repeat(32), ledger: 101 }; },
    log: () => {},
    ...over,
  };
}

test("process: credits once; identical rescan is a no-op via seen-set", async () => {
  const d = deps();
  const batch = [payment()];
  const first = await processPayments(batch, d);
  assert.equal(first.credited, 1);
  const second = await processPayments(batch, d);
  assert.equal(second.credited, 0);
  assert.equal(second.skipped, 1);
  assert.equal(d.calls.credit, 1);
});

test("process: lost state file still cannot double-credit (on-chain status)", async () => {
  // Fresh seen-set, but the invoice now reads Funded on-chain.
  const d = deps({ getInvoice: async () => invoice({ status: "Funded", buyer: BUYER }) });
  const s = await processPayments([payment()], d);
  assert.equal(s.credited, 0);
  assert.equal(s.skipped, 1);
  assert.equal(d.calls.credit, 0);
});

test("process: two exact payments, one invoice — second is overpayment skip", async () => {
  const d = deps();
  const s = await processPayments(
    [payment({ eventId: "a", ledger: 100 }), payment({ eventId: "b", ledger: 101, txHash: "12".repeat(32) })],
    d,
  );
  assert.equal(s.credited, 1);
  assert.equal(s.skipped, 1);
  assert.equal(d.calls.credit, 1);
});

test("process: dry-run reports would-credit and marks nothing seen", async () => {
  const d = deps({ dryRun: true });
  const s = await processPayments([payment()], d);
  assert.equal(s.wouldCredit, 1);
  assert.equal(s.credited, 0);
  assert.equal(d.calls.credit, 0);
  assert.equal(d.seen.size, 0);
});

test("process: failed credit is not marked seen and retries next scan", async () => {
  let fail = true;
  const d = deps({
    credit: async () => {
      if (fail) throw new Error("simulation failed: InvalidStatus");
      return { hash: "ef".repeat(32), ledger: 102 };
    },
  });
  const first = await processPayments([payment()], d);
  assert.equal(first.failures, 1);
  assert.equal(d.seen.size, 0);
  fail = false;
  const second = await processPayments([payment()], d);
  assert.equal(second.credited, 1);
});

test("process: amount mismatch is terminal (not retried forever)", async () => {
  const d = deps();
  const s = await processPayments([payment({ amount: 1n })], d);
  assert.equal(s.skipped, 1);
  assert.ok(d.seen.has(eventKey(payment({ amount: 1n }))));
});

test("process: invoice-not-found retries and is not marked seen", async () => {
  const d = deps({ getInvoice: async () => null });
  const s = await processPayments([payment()], d);
  assert.equal(s.retries, 1);
  assert.equal(d.seen.size, 0);
});

/* ---------------------------------------------------------- state */

test("state: roundtrip, and foreign-instance state is ignored", () => {
  const dir = mkdtempSync(join(tmpdir(), "relayer-state-"));
  const path = join(dir, "state.json");
  saveState(path, {
    version: 1, contractId: ESCROW, sacId: SAC, lastScannedLedger: 1234, processed: ["a", "b"],
  });
  assert.deepEqual(loadState(path, ESCROW, SAC), {
    version: 1, contractId: ESCROW, sacId: SAC, lastScannedLedger: 1234, processed: ["a", "b"],
  });
  const fresh = loadState(path, SAC, SAC); // different contract
  assert.equal(fresh.lastScannedLedger, 0);
  assert.deepEqual(fresh.processed, []);
  assert.equal(loadState(join(dir, "missing.json"), ESCROW, SAC).lastScannedLedger, 0);
});

/* ---------------------------------------------------------- watcher crypto */

import {
  decryptWatcherSeller,
  encryptWatcherSeller,
  watcherPublicKeyFromStellarSecret,
} from "../dist/watcherCrypto.js";

test("watcher payload: roundtrip, no plaintext, bound to vault and invoice", () => {
  const watcher = Keypair.random();
  const seller = Keypair.random().publicKey();
  const payload = encryptWatcherSeller({
    seller,
    vault: ESCROW,
    invoiceId: 42n,
    watcherPublicKeyHex: watcherPublicKeyFromStellarSecret(watcher.secret()),
  });
  assert.equal(payload.length, 117);
  assert.equal(payload.includes(Buffer.from(seller)), false);
  assert.equal(
    decryptWatcherSeller({ payload, vault: ESCROW, invoiceId: 42n, stellarSecret: watcher.secret() }),
    seller,
  );
  assert.throws(() =>
    decryptWatcherSeller({ payload, vault: ESCROW, invoiceId: 43n, stellarSecret: watcher.secret() }),
  );
  assert.throws(() =>
    decryptWatcherSeller({ payload, vault: SAC, invoiceId: 42n, stellarSecret: watcher.secret() }),
  );
  assert.throws(() =>
    decryptWatcherSeller({ payload, vault: ESCROW, invoiceId: 42n, stellarSecret: Keypair.random().secret() }),
  );
  const fake = Buffer.from(payload);
  fake[60] ^= 1;
  assert.throws(() =>
    decryptWatcherSeller({ payload: fake, vault: ESCROW, invoiceId: 42n, stellarSecret: watcher.secret() }),
  );
});
