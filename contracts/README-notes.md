# Contracts — README draft notes

> Draft section for the root README, kept here so it can be merged without
> conflicts. Delete this file once merged.

## Escrow contract (`contracts/escrow`)

A single Soroban contract holds hash-locked invoices for one SAC token
(deploy one instance per asset). The seller creates an invoice with an
amount, a SHA-256 commitment to a secret preimage, and a refund deadline.
The buyer funds it; whoever reveals the preimage claims the payout to an
address of their choice; if nobody claims by the deadline, the buyer can
be refunded.

Invoices are keyed by a plain `u64` invoice id in persistent storage.
A muxed (`M...`) address is **never** used as a storage key — per CAP-0084
the host rejects muxed addresses in keys. A muxed destination is always
decomposed into (base address, `u64` id); here that is
(contract address, invoice id), so invoice `7` is paid at
`M(<contract>, 7)`.

### Two ways to fund — read this before integrating

| Path | How | Trust |
| --- | --- | --- |
| `fund_invoice(buyer, invoice_id)` | Buyer authorizes a contract call that pulls exactly the invoice amount into the escrow and records the buyer atomically. | **Trust-minimized.** `Funded` on-chain means the tokens moved in the same transaction. Prefer this. |
| Plain SAC transfer to `M(contract, invoice_id)` | Tokens land in the contract's pooled balance; the SAC `transfer` event carries `to_muxed_id = invoice_id` for off-chain attribution. The contract is not invoked and cannot see the payment, so the invoice stays `Open` until the admin calls `admin_credit_muxed_payment(invoice_id, buyer)` after verifying the event (amount, sender, muxed id) off-chain. | **Trusted admin attestation.** A malicious/mistaken admin can credit an unpaid invoice, and a later claim/refund would pay out of other invoices' pooled funds. Only use for wallets/flows that can make a plain payment but cannot invoke a contract function. |

The admin has no other power: there is no pause, upgrade, or sweep
function, and no function that lets the admin move funds directly.

### Interface

| Function | Auth | Notes |
| --- | --- | --- |
| `__constructor(token, admin)` | deployer | `token` = SAC contract address; `admin` = muxed-credit attester only. |
| `create_invoice(seller, amount, commitment, refund_after, buyer_hint?) -> u64` | seller | Ids start at 1 and increment. `amount > 0`; `refund_after` (ledger timestamp, seconds) must be in the future. Optional `buyer_hint` restricts who may fund. |
| `fund_invoice(buyer, invoice_id)` | buyer | Trust-minimized funding (above). Rejected at/after `refund_after`. |
| `admin_credit_muxed_payment(invoice_id, buyer)` | admin | Trusted credit after an off-chain-verified muxed payment (above). |
| `claim_invoice(invoice_id, preimage, recipient)` | none (bearer) | Pays `recipient` iff `SHA256(preimage) == commitment` and status is `Funded`. |
| `refund_invoice(invoice_id)` | none | Pays the recorded buyer iff status is `Funded` and ledger timestamp `>= refund_after`. |
| `get_invoice(invoice_id) -> Invoice` | none | `seller, buyer?, buyer_hint?, amount, commitment, refund_after, status, created_at`. |
| `token()`, `admin()` | none | Configured addresses. |

Status lifecycle: `Open -> Funded -> Claimed | Refunded` (both terminal).

Events (`#[contractevent]`, invoice id always a topic):
`invoice_created`, `invoice_funded` (with `via_muxed_credit: bool` so
indexers can distinguish the two funding paths), `invoice_claimed`,
`invoice_refunded`.

Errors (`#[contracterror]`): `InvoiceNotFound=1`, `InvalidAmount=2`,
`InvalidRefundTime=3`, `InvalidStatus=4`, `InvalidPreimage=5`,
`RefundTooEarly=6`, `FundingExpired=7`, `BuyerMismatch=8`, `IdOverflow=9`.

### Security notes

- **The preimage is cash.** Anyone who learns it can claim to their own
  address. Generate at least 16 random bytes; never a memorable
  release code (SHA-256 commitments to low-entropy secrets are brute-forced
  offline). Share it only with the intended claimer.
- **Claim/refund race:** after `refund_after`, both are valid; first
  transaction to land wins. Set the deadline comfortably after the
  expected claim.
- **Pooled balance:** all invoices share the contract's token balance.
  The invariant "balance >= sum of `Funded` invoice amounts" holds by
  construction for `fund_invoice`, but a bogus admin muxed credit breaks
  it. Monitor `invoice_funded` events with `via_muxed_credit=true`
  against actual SAC `transfer` events with matching `to_muxed_id`.
- **Storage TTL:** invoice entries are extended to ~120 days on every
  mutating call. An invoice left untouched longer than that can be
  archived by the network and would need restoration before it can be
  claimed/refunded; keep an eye on long-lived invoices.
- Amounts are in the token's smallest unit (stroops for the XLM SAC).

### Build and test

Requirements: Rust 1.91+ (soroban-sdk 30's MSRV; the `wasm32v1-none`
target itself needs 1.84+) and stellar-cli v30+.

```sh
rustup target add wasm32v1-none
cd contracts/escrow
stellar contract build   # -> target/wasm32v1-none/release/dead_drop_escrow.wasm
cargo test
```

Do **not** build with plain `cargo build --target wasm32v1-none`:
soroban-sdk 28+ refuses (`soroban-sdk requires stellar-cli v30.0.0+ to
build a contract`) because stellar-cli post-processes the contract spec
("spec shaking"). CI (`.github/workflows/build-wasm.yml`) installs the
prebuilt stellar-cli, builds, tests, and uploads the `.wasm` as an
artifact.

The crate is standalone (no root Cargo workspace). If a root workspace is
added later, add `contracts/escrow` as a member or exclude it, and adjust
the artifact path in the workflow (the target directory moves to the
workspace root).

### Deploy (testnet sketch)

```sh
# SAC address for native XLM on the target network:
stellar contract id asset --asset native --network testnet

stellar contract deploy \
  --wasm contracts/escrow/target/wasm32v1-none/release/dead_drop_escrow.wasm \
  --source <deployer-identity> \
  --network testnet \
  -- \
  --token <TOKEN_SAC_ADDRESS> \
  --admin <ADMIN_ADDRESS>
```

Constructor arguments go after the `--`. Verify the deployed Wasm hash
against the CI artifact checksum before pointing real funds at it.

### Status / honest gaps

- Written against soroban-sdk 30.0.0. **Not yet compiled** — the authoring
  environment had no Rust toolchain. First CI run (or a local
  `stellar contract build && cargo test`) is the real check; expect at
  most small API fix-ups.
- Unit tests mock all authorizations, so they verify state/balances/error
  codes, not signature enforcement. Do a testnet run with real auth
  (including the buyer authorizing the token sub-invocation in
  `fund_invoice`) before mainnet.
- No audit. Do not custody meaningful mainnet funds on this alone.
