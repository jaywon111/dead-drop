# Dead-Drop: Muxed Escrows

Stellar Hacks: Full Orbit. Stellar Testnet. Protocol 30 / Bell. CAP-0084.

Live site: https://dead-drop-delta.vercel.app

## Problem

Freelancers, OTC desks and cross border suppliers leak their counterparty
graph when every invoice is paid to one reusable address. Anyone can read
that address history and learn revenue, volume, timing and who pays whom.
Deploying a new escrow contract per deal avoids reuse but burns deployment
and storage rent on every deal.

Dead-Drop gives each invoice a fresh muxed contract address, a W address,
that points into one escrow vault. Buyers never pay a reusable seller
address. No new contract per deal.

## How it works

1. Seller creates an invoice. The app generates a random invoice number
   and a release code. Only hashes go on chain.
2. Buyer opens the share link. The link carries only the W address and
   asset type. No amount, no seller address, no release code in the link.
   The app reads the amount from chain so the buyer sees terms before
   paying.
3. Buyer pays the W address. Money lands in the vault, tagged with the
   random invoice number. A relayer sees the payment event and credits
   the invoice automatically. Buyers who can call contracts can also fund
   directly with no relayer trust.
4. Seller puts the release code and payout address inside the delivery.
5. Buyer enters both, signing with the wallet that paid. Only the
   recorded buyer can release. The seller knows the code, so seller
   release is rejected by the contract (error 8). Release proves the
   buyer received the delivery. The contract checks the code hash and
   the payout address hash, then pays the seller. Nobody can divert it.
   The release form appears on the Pay page after payment, and also
   lives in the Release tab.
6. No delivery by the deadline, buyer refunds. Deadline is capped in the
   contract between 10 minutes and 30 days, so nobody can be locked up
   for a crazy duration. Seller sets it in minutes, buyer sees it
   before paying.

## Privacy model, honest version

Hidden or reduced:

- No reusable payment address. Each invoice gets a fresh W address, so
  buyers do not build a public graph around one seller address.
- Seller payout address is not stored and not emitted in events. Only
  SHA-256 of "dead-drop-seller-v1:" plus the address is stored. It is
  revealed at claim, when payout happens anyway.
- Invoice numbers are crypto random u64 values, not a sequence. Invoice
  count and order do not leak from numbering.
- Creation needs no seller signature. A fresh account can submit it, so
  the seller wallet does not have to appear at creation.
- Per seller vault option in the web app: deploy your own vault in one
  click so your invoices do not share a contract with everyone else.
  The shared vault is labelled less private in the UI.
- Share link carries no amount, seller info, or release code.

Still public, not hidden:

- Amount and timing of every payment.
- Which vault holds the invoice. In the shared vault, all invoices link
  to that one contract.
- Buyer address once they pay. The payment itself shows it.
- Seller address at claim. The payout shows it.
- Anyone who already suspects a seller address can hash it and check
  against the stored commitment. This is pseudonymity, not anonymity.
- The wallet that signs invoice creation is visible in that transaction.
  Use a fresh wallet if that matters.

This stops casual counterparty graph building from address reuse. It does
not hide amounts like a shielded pool would. We do not claim otherwise.

## Release code handling, and why it is not in the link

Putting the release code in the buyer link would let the buyer release
payment before delivery. That defeats escrow. So the code is auto
generated and hidden by default in the UI. The seller can reveal or copy
it anytime while the receipt is open. It is not saved after leaving the
page and never in the share link. The seller embeds it in the delivery.
The buyer types it manually after receiving delivery, signing with the
wallet that paid. Only that buyer can release.

## Live on testnet

| | XLM vault | USDC vault |
|---|---|---|
| Escrow | CD2IFQ62U2IJND4VBQ3CEYTN2DW2UCOMMH2A5IF6HBGK4WNYEFVWD65M | CC4727ZUZPXVJWVL6LO3YSCNXXVUWEWGUIRWABLKVHSSOAEOGAB4E64C |
| Token SAC | CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC | CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA |
| Deploy tx | 0167b4878a6c678340dd54d45d1ad160c49775e98ed2bf5fe56629d385b47c8c | 5d6ef706bee7fc8ca9a953dae3105a6e89a2148d545e744fa1a28f9a448489b7 |

Wasm hash 62bcfbc0929cfbd6d34c794cb34a1a83d2e1d26d5c5f7676c3932d0127fcbd8d,
12,875 bytes. Full record in deployment.json.

Verified live E2E on the v4 vaults, 2026-12-24:

- Direct fund path: invoice 13575867547211879671 created with a 900
  second deadline, tx d00eba78075411af16623ea96cb55ee47b0ef9b2ed26f839535b3ac6b55c361d.
  Buyer funded 2 XLM, tx 2498c83ac21cc92ff9056c6b695b1bf2ee2b3314e08adab53bf045772adf471a.
  Seller release attempt with the correct code rejected, contract
  error 8 (BuyerMismatch). Buyer release succeeded, tx
  879746bde311def0517162c65dab9a5567db20512bb8d1d59a149fa8fff7a1e1.
  Seller balance up exactly 2 XLM.
- Muxed W path: invoice 1369238010365041225, buyer paid the W address,
  tx cdb6b0dd798d94f3f761ef81cc51065cc184972b13c053d129d6c0429c5d133a.
  Admin credit tx 72748870b13b14406045e7aaa9a248bb6721b76990191a4397027de0e638ca38.
  Seller release rejected error 8 again. Buyer release tx
  011f3e22b402bd0f2259885101b8b9b03ff95e4d110369e0e6530b38a6ef98b2.
  Seller balance up another 2 XLM.

USDC vault deployed from the same wasm. Full USDC pay and claim flow not
exercised live, it needs testnet USDC funds. Code path is identical.

## Trust model

Two funding paths:

- fund_invoice: buyer authorizes the vault to pull the exact amount.
  Trust minimized. Prefer this.
- Plain payment to W address plus relayer credit: the vault cannot see
  plain transfers, so the relayer verifies the payment event off chain
  and the admin key attests it. The admin key cannot steal or release
  funds, it can only mark invoices paid. A compromised admin key could
  mark an unpaid invoice paid and a claim would pay from the pooled
  vault. Guard the key, or use fund_invoice. Per seller vaults make the
  seller their own admin.

Release code is a bearer key. Anyone with the code and payout address can
trigger payment to the seller, early if leaked early. They cannot divert
it. Keep the code secret until delivery, make it long and random.

## Technical notes

- CAP-0084 muxed contract encoding: version byte 176, 32 byte contract
  hash, 8 byte big endian u64 invoice id, CRC16 checksum. 69 char W
  strkey. Verified against the SEP-23 test vector in CLI tests.
- Storage keyed by plain u64 invoice id. A muxed address is never a
  storage key, the host rejects that.
- Commit reveal: SHA-256(release code) and SHA-256 seller commitment
  stored at creation. Both checked at claim.
- Timelock bounds enforced in contract: refund_after must be between
  10 minutes (600 seconds) and 30 days from creation.
- Buyer only release: claim_invoice takes the buyer address, requires
  buyer authorization, and rejects anyone else with error 8, on both
  funding paths.

## Repo layout

- contracts/escrow: Rust, soroban-sdk v30, unit tests.
- web: Vite, React, TypeScript. Create, Pay, Release, payment receipt
  check, shared or own vault, demo wallet, Freighter, Wallets Kit.
- relayer: polls RPC for to_muxed_id payment events, verifies exact
  amount and status, credits automatically. Idempotent.
- cli: derive, decode, hash, pay, create, fund, claim, refund, get,
  verify-event. Random invoice ids by default.
- .github/workflows/build-wasm.yml: cargo test plus stellar contract
  build in CI. Users never need a terminal.

## Run it

    cd web && npm install && npm run dev
    cd relayer && npm install && npm run build
    DEAD_DROP_ADMIN_SECRET=S... node relayer/dist/index.js --once
    cd cli && npm install && npm run build
    cd contracts/escrow && cargo test

## Tests

- Contract: cargo test, 13 of 13 pass. Random id, duplicate id, seller
  hidden, wrong seller rejected, seller release rejected on both
  funding paths, timelock bounds including 600 second minimum, claim,
  refund, muxed credit gate.
- CLI: npm test, 8 of 8 pass.
- Relayer: npm test, 18 of 18 pass.
- Web: npm run build passes.
- Live E2E above.

## Future, not faked

- Noir or RISC Zero proof upgrade: prove code knowledge without
  revealing it on chain. Design direction only, no circuits in repo.
- Amount hiding would need shielded payments. Not claimed here.
- Freighter extension round trip untested in this environment. Real APIs
  used and type checked.
- Mainnet. Testnet only. Demo wallet keys in browser storage, never use
  with real funds.
