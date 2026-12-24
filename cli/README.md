# @dead-drop/cli

Lightweight TypeScript Node CLI for Dead-Drop on **Stellar testnet**:
SEP-23 / CAP-0084 muxed contract (`W...`) addresses, SAC payments to them,
escrow contract calls, and transfer-event verification.

The only runtime dependency is `@stellar/stellar-sdk` (`^17.4.0`; installed
17.5.0 - SDK ≥ 17.3 parses/creates `W...` muxed contract addresses).
Argument parsing is plain argv, no CLI framework.

> Testnet only. Defaults: RPC `https://soroban-testnet.stellar.org`,
> release code `Test SDF Network ; September 2015`, Horizon
> `https://horizon-testnet.stellar.org`, Friendbot
> `https://friendbot.stellar.org`. Never use a mainnet secret with this tool.

## Install / build / test

```sh
cd cli
npm install
npm run build     # tsc -> dist/
npm test          # rebuild + node --test (SEP-23 vector, SDK cross-check, …)
npm start -- --help
# or, during development:
npm run dev -- derive <C...> 42
```

## How a Dead-Drop payment works

1. The escrow contract is `C...`; invoice `42` gets the muxed address
   `derive C... 42` → `W...` (version byte `22<<3`, 32-byte contract hash,
   8-byte big-endian u64 id, CRC16-XModem checksum, base32 no padding).
2. The payer sends tokens to the `W...` address with a normal SAC
   `transfer`. The SAC credits the plain `C...` contract and emits a
   `transfer` event whose topics carry `to = C...` and whose data is a map
   `{ amount, to_muxed_id: 42 }`.
3. Anyone can verify the payment with `verify-event`, matching on
   `to_muxed_id`.

## Commands

### Offline

```sh
dead-drop derive CA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJUWDA 0
# WA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJUAAAAAAAAAAAAAWWC

dead-drop decode WA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJUAAAAAAAAAAAAAWWC
# contract: CA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJUWDA
# invoice_id: 0

dead-drop hash "correct horse battery staple"   # sha256 hex = commitment
dead-drop self-test                             # SEP-23 vector check
```

Invoice ids are u64 (decimal, or `0x…` hex).

### Pay a muxed address

```sh
dead-drop pay --secret S... --to W... --amount 1.5            # XLM by default
dead-drop pay --secret S... --to W... --amount 25 --asset USDC:G...
dead-drop pay --secret S... --to W... --amount-stroops 15000000
```

Builds a SAC `transfer(from, to=W..., amount i128)` invocation, then
simulate → assemble → sign → submit → poll via Soroban RPC. `--amount` is in
asset units (max 7 decimal places); `--amount-stroops` is the raw integer.
Prints the tx hash, ledger, a stellar.expert testnet link, and the Stellar
Lab transaction dashboard link.

> Lab link note: `https://lab.stellar.org/transactions/<hash>?network=testnet`
> could not be verified against Lab's documented routes. Lab documents the
> transaction dashboard at `https://lab.stellar.org/transaction/dashboard`
> (select Testnet, paste the hash) and direct contract links as
> `https://lab.stellar.org/r/testnet/contract/<id>`. The CLI therefore prints
> the dashboard URL plus `https://stellar.expert/explorer/testnet/tx/<hash>`,
> which does deep-link by hash.

### Escrow contract

Expected contract interface:

```
create_invoice(seller, amount i128 /* stroops */, commitment BytesN<32>, refund_after u64)
claim_invoice(buyer Address, id u64, preimage bytes, seller Address). Only recorded buyer can release.
refund_invoice(id u64)
get_invoice(id u64)
```

```sh
export DEAD_DROP_SECRET=S...            # preferred over --secret in shell history
export DEAD_DROP_CONTRACT=C...

dead-drop create --amount-stroops 15000000 --release code "correct horse" --refund-in 86400
# --seller defaults to the signer; --commitment <64-hex> instead of --release code;
# --refund-after <unix-seconds> instead of --refund-in.
# NOTE: for `create`, --amount is accepted as an alias and means STROOPS.

dead-drop get --id 42                   # simulation only, sends no transaction
dead-drop claim --id 42 --preimage "correct horse"            # recipient = signer
dead-drop claim --id 42 --preimage-hex 636f7272656374 --recipient G...
dead-drop refund --id 42
```

Return values are printed via `scValToNative` (BigInts as decimal strings,
byte arrays as hex). `create` prints whatever `create_invoice` returns -
e.g. the new invoice id, if the contract returns one.

Auth note: the transaction source account signs, which satisfies Soroban
"invoker" auth entries for that account (e.g. SAC `transfer` from the payer,
or `create_invoice` if the seller is the signer). Calls that require auth
from a *different* account than the signer are not supported.

### Verify a payment event

```sh
# By transaction hash (optionally pin the invoice id):
dead-drop verify-event --tx <64-hex-hash> --invoice 42

# By searching recent SAC events:
dead-drop verify-event --asset XLM --invoice 42
dead-drop verify-event --contract <SAC C...> --invoice 42 --start-ledger 1234567
dead-drop verify-event --asset USDC:G... --invoice 42 --lookback 50000 --max-pages 100
```

For the search form, `--contract` is the **SAC (emitting) contract**, not the
escrow contract - the escrow does not emit the SAC transfer event. `--asset`
derives the SAC id for you (XLM's testnet SAC is
`CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC`).
Search defaults to the last 10,000 ledgers, 5,000 events/page, max 50 pages,
clamped to the RPC's retention window, with a server-side topic filter for
`transfer` events (both the current 4-topic CAP-67 shape
`[transfer, from, to, asset]` and the older 3-topic SEP-41 shape); widen with
`--start-ledger` (best:
the ledger at invoice creation), `--lookback`, or `--max-pages`.
Prints amount (stroops + decimal), `to_muxed_id`, from/to, SAC, ledger, and
tx hash. Exits non-zero when no matching event is found.

### Demo wallet

```sh
dead-drop demo-wallet
# WARNING: testnet only …
# public: G...
# secret: S...
```

Generates a random keypair and funds it via Friendbot.

## Options / environment

| Flag / env | Meaning |
|---|---|
| `--rpc <url>` / `DEAD_DROP_RPC_URL` | Soroban RPC URL (default testnet) |
| `--secret S...` / `DEAD_DROP_SECRET` | Signer secret (env preferred) |
| `--contract C...` / `DEAD_DROP_CONTRACT` | Escrow contract (or SAC for `verify-event`) |
| `--json` | Machine-readable output where supported |

## Layout

- `src/muxed.ts` - dependency-free SEP-23 `W...` encode/decode (base32,
  CRC16-XModem), tested against the SEP-23 vector and cross-checked against
  the SDK's `Address.muxedContract`.
- `src/stellar.ts` - RPC plumbing: simulate/assemble/sign/submit/poll,
  SAC `pay`, escrow calls, event parsing/search, Friendbot wallet.
- `src/index.ts` - argv parsing and command dispatch.
- `test/muxed.test.mjs` - `node --test` suite (runs against `dist/`).

## Status / caveats

- No live transactions were submitted while building this: the escrow
  contract is not deployed yet, so `pay`/`create`/`claim`/`refund`/`get`
  are code-complete but unexercised against a real contract. `derive`,
  `decode`, `hash`, and the event parser are unit-tested offline.
- `get` simulates with an ephemeral source account when neither `--source`
  nor `--secret` is given; if the RPC rejects that, pass a funded
  `--source G...`.
- If simulation reports that ledger entries need restoring, the CLI stops
  and tells you to restore the footprint (e.g. via Stellar Lab) rather than
  submitting a restore transaction itself.
