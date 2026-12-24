# Dead-Drop — web

Mobile-first Vite + React + TypeScript instrument for hash-locked escrow
invoices on Stellar testnet. CREATE / PAY / RELEASE tabs plus a Proof panel.

## Run

```bash
npm install
npm run dev      # local dev
npm run build    # typecheck + production build
npm run preview  # serve the build
```

## Live escrows (one vault per asset)

The token is fixed when an escrow instance is deployed, so XLM and USDC
invoices live in **different contracts** with separate invoice-id
sequences. Defaults (overridable, see `.env.example`):

- XLM vault: `CCGDIQTNFE2K2MV4SEAH6H6ZEY5MUNBO4JMRPESQCG3FNLTT3UMOQUIY`
- USDC vault: `CDHREPUSM66URK6SSXPHIK3NXIGRBPXYIAKQFZTJS347XYJFFD63MQMI`

`escrowForAsset()` in `src/lib/config.ts` is the single source of truth.
CREATE derives the `W...` deposit-slip address from the selected asset's
vault; PAY refuses to send an asset into the other asset's vault (the
`W...` encodes which vault receives it — a mismatch would strand the
payment) and auto-syncs the asset selector from the pasted `W...`; CLAIM
takes an asset selector for the same reason. Paying USDC additionally
needs a testnet USDC trustline + balance in the paying wallet.

Setting `VITE_ESCROW_CONTRACT_ID_XLM` to the CAP-0084 reference vector
(`CA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJUWDA`) enables demo
mode (derive/share/proof only; no on-chain create/claim/refund, no USDC).

A plain transfer to a `W...` address does not invoke the escrow; the
invoice stays `Open` until the relayer (`../relayer/`) verifies the
`to_muxed_id` event and credits it. The Proof panel shows that event.

## Escrow interface

Defined in one place (`ESCROW_FNS` + arg shapes in `src/lib/stellar.ts`):

```
create_invoice(seller: Address, amount: i128, commitment: BytesN<32>,
               refund_after: u64, buyer_hint: Option<Address>) -> u64
fund_invoice(buyer: Address, invoice_id: u64)
claim_invoice(invoice_id: u64, preimage: Bytes, recipient: Address)
refund_invoice(invoice_id: u64)
```

## W… addresses (CAP-0084)

`base32-no-pad([176][32B contract hash][8B BE u64 id][CRC16-XModem LE])`,
implemented by hand in `src/lib/stellar.ts` and cross-checked against the
SDK's `encodeMuxedContractAddress`. Vector: the reference contract above
with id 0 →
`WA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJUAAAAAAAAAAAAAWWC`.

## Wallets

- **Demo wallet**: generated in-browser, secret in `localStorage`, one-click
  Friendbot funding. Testnet only — never send it real funds.
- **Freighter**: official `@stellar/freighter-api` v6 (`isConnected`,
  `requestAccess`, `getNetworkDetails`, `signTransaction`; every call's
  `error` field is checked, and the wallet must be on Testnet). There is
  no `window.freighterApi` global — earlier code that assumed one could
  never have connected.
- **Stellar Wallets Kit** v2 (`@creit.tech/stellar-wallets-kit`): static
  `StellarWalletsKit.init({ modules: defaultModules(), network })` +
  `authModal()` + `signTransaction(xdr, { networkRelease code, address })`,
  dynamically imported only when Freighter is absent. (The v1
  `new StellarWalletsKit({ network: 'TESTNET' })` shape does not exist in
  v2.)

Both external paths are type-checked against the installed packages but
were **not** exercised against a real browser extension in this
environment — that round-trip remains unverified.
