# Dead-Drop: Muxed Escrows

One fresh payment address per invoice. No reusable seller address, no new
contract per deal. Money held by code, both sides protected: buyer
releases after delivery or refunds before deadline if nothing
arrives, silence auto pays seller at deadline.

Stellar Hacks: Full Orbit. Stellar Testnet. Protocol 30 / Bell. CAP-0084
muxed contract addresses.

- Live demo: https://dead-drop-delta.vercel.app
- Repo: https://github.com/jaywon111/dead-drop
- Who it is for: freelancers, OTC desks and cross border suppliers taking
  milestone payments in XLM or USDC who do not want every client paying
  one public address that leaks revenue, volume and client relationships.
- Try it in 2 minutes: open the live demo, Create an invoice with the
  testnet demo wallet (auto funded, no signup), copy the one message,
  open payment link, Pay, then open release link and Release after
  delivery. Or refund before deadline if nothing arrived. No real money,
  testnet only.

## How to run

One command starts the demo web app:

    cd web && npm install && npm run dev

That is enough. It points at the deployed testnet vaults below by
default, and the built in demo wallet funds itself from Friendbot.
No environment variables and no secrets are needed for the demo.

Optional parts, only if you want them:

    cd contracts/escrow && cargo test          # contract tests, 18 pass
    cd cli && npm install && npm test           # CLI tests, 8 pass
    cd relayer && npm install && npm test       # relayer tests, 18 pass
    cd web && npm run build                     # production web build

Environment variables (all optional for the demo, examples in
web/.env.example and relayer/.env.example, never commit real secrets):

| Variable | Used by | Default |
|---|---|---|
| VITE_ESCROW_CONTRACT_ID_XLM | web | deployed XLM vault below |
| VITE_ESCROW_CONTRACT_ID_USDC | web | deployed USDC vault below, set to none to disable USDC |
| VITE_RPC_URL | web | https://soroban-testnet.stellar.org |
| VITE_HORIZON_URL | web | https://horizon-testnet.stellar.org |
| VITE_USDC_ISSUER | web | testnet USDC issuer in web/.env.example |
| DEAD_DROP_ADMIN_SECRET | relayer only | none, required to run the relayer, never commit it |
| DEAD_DROP_CONTRACT | relayer | deployed XLM vault below |
| DEAD_DROP_ASSET | relayer | XLM |
| DEAD_DROP_RPC_URL | relayer | https://soroban-testnet.stellar.org |

## Evidence

Original sources for the problem, with links, short quotes and stats: [EVIDENCE.md](EVIDENCE.md).

## Market fit

Weekly per deal for the target users. Severity is high because a reused
address is a public revenue and client graph competitors can scrape.
The alternative, deploying an escrow contract per deal, burns deployment
and storage rent every time. Dead-Drop is the settlement privacy middle
ground: fresh address per invoice, one vault, and escrow that protects
both sides with three outcomes only. Buyer releases after delivery,
refunds before deadline if nothing arrived, silence pays seller so
ghosting buyer cannot take goods and money.

## Innovation

CAP-0084 muxed contract addresses make this possible. One Soroban escrow
vault issues unlimited W addresses, each encoding the vault plus a random
u64 invoice number. Payment events carry to_muxed_id, so a plain transfer
to a W address is attributable to exactly one invoice with no memo and no
per deal deployment. On top of that: seller payout address stored only as
a hash until payout, random invoice numbers, buyer only release and
refund before deadline enforced in contract, auto release on silence
after deadline, and one message with both links so non technical
users never type an address by hand. No dispute freeze, no arbitrator.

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

Actual scenario, digital item: seller sells a logo file for 50 USDC.
File never goes in vault. Vault only holds money.

1. Seller creates invoice, sets delivery window 10 minutes to
   30 days. App generates random invoice number and release code.
   Only hashes go on chain.
2. Seller copies one message to buyer: payment link first, release
   link second. Release cannot work before payment. Only buyer who
   paid can release or refund, so both links together are safe.
3. Buyer opens payment link, sees amount and live status from chain.
   Pay calls fund_invoice on the vault: exact amount pulled, buyer
   recorded, invoice marked Funded in one transaction. A second pay,
   from any browser, is rejected on chain. The pay page refreshes
   status on load, focus, and every 10 seconds, and blocks the seller
   paying their own invoice. Plain W address transfer plus relayer
   credit remains only as a fallback for wallets that cannot call
   the contract.
   Money locks in vault tagged with invoice number.
   Window starts at payment.
4. Seller sees funded, delivers file. Seller cannot touch money yet
   and cannot release themselves.
5. Buyer checks delivery, opens release link, one tap releases.
   Contract checks code and payout hashes. Nobody can divert it.
6. Refund is locked while seller still has time to deliver. Buyer
   cannot pay, receive goods, and instantly refund.
7. Seller marks delivered before or as they deliver, inside the
   delivery window (release code proves seller side, optional proof
   hash). Buyer check window starts, at most 24 hours, disclosed
   before paying. Buyer refunds if delivery is fake, or releases if
   good. Silence after check window auto pays seller.
8. Seller misses delivery deadline with no mark: buyer refund opens
   and stays open, seller can no longer mark or auto release.
   Delivering without marking is seller fault.

Watcher registration is automatic at invoice creation, with no extra
tap: the browser encrypts the seller payout address to the watcher
(X25519 + AES-256-GCM, bound to vault + invoice) and the escrow stores
only that 117-byte ciphertext plus a creation-order index. GitHub
Actions runs relayer/src/watcher.ts every 10 minutes; it scans both
vaults with watch_count/watch_page, decrypts due Funded rows in memory,
and calls permissionless auto_release_invoice. No public watchlist and
no plaintext seller-invoice link. A fake or wrong-seller payload cannot
divert money because the contract still checks seller_commitment.

Digital delivery: seller can attach a file up to 5MB. It is encrypted in the browser, its hash is committed on chain before payment, and buyer confirming download on chain closes refund before decrypt in the normal UI flow.

That is all. No arbitrator. Refund only on missed delivery deadline
or fake delivery in check window. Physical goods still need
tracking and quality checks outside app.

## Privacy model, honest version

Hidden or reduced:

- No reusable payment address. Each invoice gets a fresh W address, so
  buyers do not build a public graph around one seller address.
- Seller payout address is not stored in plaintext and not emitted in
  events. The escrow stores SHA-256 of "dead-drop-seller-v1:" plus the
  address, and a watcher-encrypted copy of the address. Only the watcher
  can decrypt that copy, in memory, to trigger auto release. It is
  revealed on chain at claim, when payout happens anyway.
- Invoice numbers are crypto random u64 values, not a sequence. The v10
  watcher index does reveal invoice count and creation order in each
  shared vault; it does not reveal seller addresses.
- Creation needs no seller signature. A fresh account can submit it, so
  the seller wallet does not have to appear at creation.
- The web app sets up the shared vault automatically so users never
  choose. Own vault deployment code exists in web/src/lib/stellar.ts
  for a future automatic per seller flow, it is not a user choice today.
- Payment link carries no amount, seller info, or release code. The
  release link carries code and payout in the URL fragment, which
  never goes to a server. Both links travel in one message.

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

## Release code handling

The code rides in the release link, sent together with the payment
link in one message. That is safe because release cannot work before
payment, only the recorded buyer can release early, and early release
only hurts the buyer who taps it before delivery. The UI says release
only after delivery. The code is hidden by default on the receipt,
reveal or copy anytime while the page is open, and is not saved after
leaving. If buyer loses it, silence auto pays seller after deadline, and
refund on missed deadline still protects buyer.

## Live on testnet

| | XLM vault | USDC vault |
|---|---|---|
| Escrow | CCPMU25QJXWOXKIR2SC3FRMAOBDEH73CPIYSGEZNXSV3A42WS4LPY2CO | CAICYMWTISXIKEOGQHD6JUCACE7LZXGR57MC3XT2YGTCCMBYYF5TMDHQ |
| Token SAC | CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC | CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA |
| Deploy tx | ac497ccfc1f973dbcbecceda5e424814e64b672bff4d591ad6fd019b35958d87 | 1f6bc1139bd22ea9e5f1520f5e13f0b1f8c014af1c785bdd58b6739f65418ca0 |

Wasm hash 69c58f047f89f7f1479b8c30acd5f82e2885f526227c780463507b5185d00c79,
22,138 bytes. Upload tx
8e9194a15b3034dc48f53ba295f30b3aad6f0f20f8d65c9548cf21013f2d4888.
Full record, including previous v9 vaults, in deployment.json.
Invoices created on v9 are not in the v10 watcher index; new invoices
created by the live site are.

Verified live watcher E2E on v10 XLM vault, 2026-12-26: five 1 XLM
invoices created/funded/marked with 600 second windows. Early watcher
scanned 5, released 0. After silence, watcher auto-released main invoice
404245958918424273 in tx
b7a5be895790c4991671e5ff6903369452d9c3683e02fd652780feee42939572;
seller balance rose exactly 1 XLM. Wrong-seller payload failed contract
error 11 and stayed Funded, fake ciphertext failed AES-GCM and stayed
Funded, refunded and already-claimed rows were skipped. Rerun scanned 5,
released 0, invalid 2, failures 0. Public payloads contained no seller
address. Full tx record in deployment.json under e2eV10Watcher.

Verified live E2E on v8 vaults, 2026-12-24: invoice 46677670683271661
funded (tx 60e1deec474ee99df52dd8200e44c5de3f728e7353fa69abcc0e8a8d37bdbb75),
instant refund rejected error 6, auto release with no mark rejected
error 14, seller marked delivered (tx d8078f4f814151d468cce8632dd01e71dfce2d22f1cf2cd1ee7d68a7ac09274d),
buyer refunded in check window (tx 81e145c2b97f38c1c34fd552518aaf6aa0f366b2b6df835677d272f1c3978058).

Earlier verified live E2E on v6 vaults, 2026-12-24:

- Early release invoice 15660153234349262012, create tx
  ef36432ca1cafb3448b7b68475bc64808be1c59750e92c79bda5b851ef162a97, fund tx 12d979e8eda7a5d40505f4803ae2607336047e09e2b2ace047a4c90c73815938. Seller
  release rejected error 8. Buyer release tx aed999df82988cf91ee94f57194108a6322378bd21f3721c7969e7ad794a68c2.
- Refund before deadline invoice 374596026435699750, fund tx
  ae19e48ed8398c547d1c06d2dd2474a3164cee6b71ec7b19d2ded5f9907bb967. Seller refund rejected error 8. Buyer
  refund tx c536168ca6f78fe48c641153438373389188b2d46e9eb5fd183350ec57397a76, status Refunded.
- Muxed invoice 4807895948979677688, W WB2DJ5EMTALW5HF7ZEJKLDD6TS7JIE5LW7PG7IAHCE4FE7L4XXOAQQVZCPSGX6JJ7AOQS, pay tx
  aa063cbc1539f3762ba4348be5003056eb88816e0f96721cbe4caf7bf1b0e66f. Relayer credited tx
  a955a58074ffa98d4d2fc6f858b0a6c1a4d2e879d1cfe971bc89507898c9215d.
- Auto release invoice 11049053432813648322 funded with 600 second
  window, early auto release rejected error 14. After deadline auto
  release tx 8d3401b67458aba0c51270524887ec7dfb06f644a9e55a2a5cbf8e9ec9d139eb,
  status Claimed, seller paid by silence.

USDC full flow exercised live 2026-12-24 on v7: buyer acquired testnet
USDC on the Stellar DEX (tx a97a357ff2e67ad6054f1de3ed928081d13f1ee8296504997006607ea689f168), created and funded
5 USDC invoice 1245096534705087320 (fund tx 0e8ca5809d37d698b28baee357e797c5d8174fa6c4649810ad86efe54f5b9b0a),
seller marked delivered with proof hash (tx 7f8e9359ab29bb4852403d551af76288b07c26b927edb39114e104374afe15ba),
buyer released (tx 64d707fb2fa90b0bbba1a1a938e40b89fbae22f834dba558ac08e8f063bb8e26), seller balance 5 USDC.

Mark delivered live: XLM invoice 740473811431356789 funded, marked
delivered with tracking proof hash (tx 075629afc490923e7011c0f8f50816ac27000eaee99c5ab68ba087322d0a449a),
buyer refunded inside check window (tx 581d5efcbe962db1823ffa8868b44f92f5724672806f400167f09e491e7c7307).
XLM invoice 9048859252810912665 marked delivered then released
(tx fa32eb9d9554f0abe37c3b352a07667f4c2d92f6f0404c99c8e16ec979ecb26f).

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

Release code plus payout in release link can only be used by recorded
buyer to release. Refund buyer only, only on missed delivery deadline or in check
window. Auto release after marked check window needs no code, pays
only committed seller.

Watcher trust, plainly: the watcher operator can decrypt seller payout
addresses for invoices in the shared vaults and therefore learn the
seller-invoice link before payout. The watcher cannot divert payout,
release early, refund, or change terms; the contract rejects early and
wrong-seller calls. If the watcher is down, seller/anyone can still tap
auto release after the check window. The existing GitHub Actions secret
DEAD_DROP_WATCHER_SECRET derives the decryption key, so no second secret
is stored.

## Technical notes

- CAP-0084 muxed contract encoding: version byte 176, 32 byte contract
  hash, 8 byte big endian u64 invoice id, CRC16 checksum. 69 char W
  strkey. Verified against the SEP-23 test vector in CLI tests.
- Storage keyed by plain u64 invoice id. A muxed address is never a
  storage key, the host rejects that.
- Commit reveal: SHA-256(release code) and SHA-256 seller commitment
  stored at creation. Both checked at claim.
- Delivery window bounds enforced in contract: window_secs between
  600 seconds and 30 days, starting at funding. Pay window 30 days
  from creation for direct funding.
- Buyer only release and refund: authorization required, anyone else
  rejected error 8, both funding paths.
- Refund locked before delivery deadline if unmarked, error 6.
  Refund after check window rejected error 13.
- Auto release only after marked delivery check window, otherwise
  error 14, pays only committed seller.

## Repo layout

- contracts/escrow: Rust, soroban-sdk v30, unit tests.
- web: Vite, React, TypeScript. Create, Pay, Release, refund,
  auto release, one message copy, automatic
  shared vault, demo wallet, Freighter, Wallets Kit.
- relayer: polls RPC for to_muxed_id payment events, verifies exact
  amount and status, credits automatically. Idempotent. Its watcher
  scans encrypted v10 registrations and auto-releases due invoices.
- cli: derive, decode, hash, pay, create, fund, claim, refund,
  auto-release, get,
  verify-event. Random invoice ids by default.
- .github/workflows/build-wasm.yml: cargo test plus stellar contract
  build in CI. Users never need a terminal.

## Running the relayer (optional)

    cd relayer && npm install && npm run build
    DEAD_DROP_ADMIN_SECRET=S... node relayer/dist/index.js --once

The live demo does not need you to run this. That process credits plain
W address payments. Auto release is separate and already scheduled:

    DEAD_DROP_WATCHER_SECRET=... npm run watcher

It reads vault ids from deployment.json, scans watch_page, decrypts due
seller payloads in memory, and never logs seller addresses.

## Competitors, honest table

| Option | Fresh address per deal | Escrow both sides | Delivery check window | Cost per deal | Weakness |
|---|---|---|---|---|---|
| Reused Stellar address | No | No | No | Free | Public revenue and client graph |
| New escrow contract per deal | Yes | Depends | Depends | Deploy plus rent each time | Expensive, slow |
| Centralised escrow platforms | No, platform account | Yes, arbitrator | Dispute process | Fees, KYC, custody | Trust, geography, fees |
| Payment links (Stripe etc) | No | No, chargebacks | No | Fees | No crypto settlement privacy |
| Dead-Drop | Yes, W address per invoice | Yes, buyer release, refund, silence pays | Yes, mark delivered max 24h | One vault, no per deal deploy | Amount and timing public, testnet |

## Tests

- Contract: cargo test, 19 of 19 pass. Random id, seller hidden,
  seller release and refund rejected, window bounds, early release,
  refund locked until missed deadline, refund in check window, auto only after mark,
  muxed credit gate.
- CLI: npm test, 8 of 8 pass.
- Relayer: npm test, 19 of 19 pass, including watcher payload
  roundtrip, fake ciphertext, copied payload, and wrong-secret tests.
- Web: npm run build passes.
- Live E2E above.

## Honest limits and future, not faked

- Noir or RISC Zero proof upgrade: prove code knowledge without
  revealing it on chain. Design direction only, no circuits in repo.
- Amount hiding would need shielded payments. Not claimed here.
- Freighter extension round trip untested in this environment. Real APIs
  used and type checked.
- Unlock code rides in the release link, so a determined buyer could extract it and decrypt a digital package outside the UI before confirming download. Normal UI flow closes refund first. True atomic fair exchange needs key escrow or ZK, not claimed.
- Mainnet. Testnet only. Demo wallet keys in browser storage, never use
  with real funds.
