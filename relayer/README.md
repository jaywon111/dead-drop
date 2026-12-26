# Dead-Drop relayer - autonomous muxed-payment crediting

Plain version: buyers pay an invoice's `W...` address with a normal token
transfer. That money lands in the escrow contract's pooled balance, but the
contract itself is not called, so it doesn't know the invoice was paid - the
invoice sits at `Open`. This relayer watches the chain, spots the payment
(the token contract's transfer event carries `to_muxed_id = invoice_id`),
checks it matches the invoice exactly, and tells the contract "this one is
paid" (`admin_credit_muxed_payment`). After that the buyer who paid can release with
the release code, or the buyer gets refunded after the timelock. No human in
the loop.

## Run it

```bash
cd relayer
npm install
npm run build

# One scan, then exit (cron-friendly):
DEAD_DROP_ADMIN_SECRET=S... npm run once

# Watch mode (polls every 10s, Ctrl-C to stop):
DEAD_DROP_ADMIN_SECRET=S... npm start

# Verify without submitting anything (no secret needed):
node dist/index.js --once --dry-run
```

The admin secret comes **only** from the `DEAD_DROP_ADMIN_SECRET`
environment variable - never a CLI flag (shell history / process list),
never a file in this repo. See `.env.example`.

One relayer process per escrow instance (one instance = one asset):

```bash
# USDC instance:
DEAD_DROP_ADMIN_SECRET=S... \
DEAD_DROP_CONTRACT=CDHREPUSM66URK6SSXPHIK3NXIGRBPXYIAKQFZTJS347XYJFFD63MQMI \
DEAD_DROP_ASSET=USDC:GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5 \
npm start
```

Flags: `--once --dry-run --contract --asset --rpc --start-ledger
--lookback --overlap --poll-seconds --state-file`. Logs are one JSON object
per line. Exit code is non-zero if any credit/scan failed.

## What it will and won't credit

It credits **only** when all of these hold:

- the transfer event came from this escrow instance's own token (SAC)
  contract, and was paid into this escrow contract (not another vault);
- the invoice exists and is still `Open`;
- the amount equals the invoice amount **exactly** - no partial credit,
  because the contract credits the full amount and a shortfall would be
  paid out of other invoices' pooled funds;
- if the invoice pins a `buyer_hint`, the payer is that buyer;
- the payment landed before the invoice's `refund_after` timelock.

Anything else is logged and skipped (wrong amount, already funded/claimed,
expired payment, second exact payment = overpayment into the pool). A
payment for an invoice that doesn't exist yet is retried on the next scan
rather than credited blind.

At startup it verifies on-chain that the configured asset's SAC equals the
contract's `token()` and that the admin secret controls the contract's
`admin()`; a mismatch aborts instead of crediting the wrong vault.

## Idempotency (why rescans/restarts are safe)

1. A state file (`relayer.state.json`, gitignored) remembers the last
   scanned ledger and terminally-processed event ids. Each scan re-checks
   an overlap window (default 200 ledgers) so payments that arrived while
   the relayer was down, or failed transiently, are retried.
2. Within one scan, once an invoice is credited, later payments for it are
   skipped as overpayments.
3. The real anchor is on-chain: the relayer only credits `Open` invoices
   and the contract itself rejects crediting a non-`Open` invoice. Lose
   the state file, run two relayers, race a manual credit - worst case is
   a redundant scan or a failed simulation, never a double credit.

## Trust model, honestly

The relayer holds the admin key. That key's **only** power in the contract
is `admin_credit_muxed_payment` - there is no pause, upgrade, sweep, or
direct fund movement, so the relayer cannot steal funds or release them to
itself. What a compromised/malicious admin key *could* do is credit an
invoice that was never paid; a claim on it would then pay out of the
pooled balance (other people's money). So: the relayer software only ever
credits payments it verified on-chain, but the key itself must be guarded
like it can drain the pool - because in the wrong hands, indirectly, it
can. Keep it in a secrets manager, run the relayer on a host you control,
testnet keys on testnet only.

The trust-minimized alternative remains `fund_invoice` (buyer calls the
contract, which pulls the exact amount atomically - no admin involved).
The relayer exists for the plain-transfer-to-`W...` path, where the
contract cannot see the payment by itself.

## Verified live (Stellar testnet, 2026-12-23)

Invoice 3 on the XLM escrow
(`CCGDIQTNFE2K2MV4SEAH6H6ZEY5MUNBO4JMRPESQCG3FNLTT3UMOQUIY`):

- create: tx `92a4eac94458b2932e9a0d7f967ed52e14361da05f16eb9ea8ea0358054da40e`, ledger 6409939 → `Open`
- buyer paid 2 XLM to `WAKYSS65…AAAAAAAAAAAAPDG4`: tx
  `3800ce5b852ac574df5fcfd8c62ed82d9ca993d2c0c784c63a2d263f84580fd3`, ledger 6409940 → still `Open`
- `relayer --once` credited it autonomously: tx
  `aad865993c117dfd3db6a4c0e5dd6533b44476947e23c6fdb667ab9d467f0175`, ledger 6409942 → `Funded`
- second `relayer --once`: credited 0, skipped 2 (idempotent no-op)
- claim with preimage: tx
  `28b0a284528c41822c0c3cec000c30b10c9403ad6e2eddf6a7f6ff3eec74db5f`, ledger 6409944 → `Claimed`

## Tests

```bash
npm test   # 19 unit tests: event parsing, decision matrix, idempotency, state
```

## Auto-release watcher (v10)

```bash
DEAD_DROP_WATCHER_SECRET=... npm run watcher
```

The escrow stores a 117-byte X25519 + AES-256-GCM encrypted seller
payload per invoice and a creation-order index. The watcher scans both
vaults from `deployment.json` via `watch_count`/`watch_page`, decrypts
only due Funded rows in memory, and calls `auto_release_invoice`.
Seller addresses are never logged. The X25519 key is derived from the
existing Stellar watcher secret, so GitHub Actions needs no second
secret. Fake, copied, wrong-seller, early, claimed, and refunded rows
cannot divert or double-pay: AES-GCM AAD binds payload to vault+invoice
and the contract checks timing, status, and seller commitment.
