# Dead-Drop evidence: the problem is real

Compiled 2026-12-25 from original sources. Short quotes only, links to full articles.
Dead-Drop claim is narrow: settlement privacy (fresh address per invoice, no reusable
seller address leaking revenue, clients and volume) plus escrow that protects both
sides. Amount and timing stay public. Pseudonymity, not anonymity.

## 1. Address reuse leaks your whole financial graph

Bitcoin.org, Protect your privacy:
https://bitcoin.org/en/protect-your-privacy

> "All Bitcoin transactions are public, traceable, and permanently stored"
> "Anyone can see the balance and all transactions of any address."
> "Bitcoin addresses should only be used once"
> "use a new Bitcoin address each time you receive a new payment"

Why it matters here: a freelancer or OTC desk paid to one reusable address hands
every client, competitor and scraper a permanent revenue and client list. Fresh
address per payment is the accepted hygiene. Stellar accounts and contracts could
not do that per invoice without new deployments, until CAP-84.

Blockstream Help, How does address reuse affect bitcoin privacy?
https://help.blockstream.com/education/security/privacy/how-does-address-reuse-affect-bitcoin-privacy

> "Reusing a bitcoin address links every transaction that touches it into one public, permanent record"
> "The damage is not limited to you. A reused address links the people who paid you and the people you paid"

## 2. Analytics firms read that graph at scale

Heifereum, The Risk of Reusing Crypto Addresses:
https://www.heifereum.com/blog/risk-of-reusable-crypto-addresses.html

> "repeatedly using the same address can connect years of payments, balances and counterparties into one permanent financial profile"
> "Address reuse makes this process easier because the same identifiable address repeatedly appears in the transaction graph."

This is not theory. Clustering and graph analysis are an industry. Dead-Drop does
not defeat analytics, it removes the easiest anchor: one reused seller address.

## 3. Freelancers get ghosted, paid late, or not paid

Leapers, 2025 Mental Health in Freelancing Report (1,000+ self-employed):
https://www.leapers.co/research/2025/report/

- Late payment experienced: 67.5%
- Non-payment experienced: 26.4%
- Ghosting after a project commenced: 26.6%
- Disputed contracts or payments: 30.3%

Skynova, Late invoice payments (954 surveyed, 660 freelancers):
https://www.skynova.com/blog/late-invoice-payments

- Freelancers said 22% of invoices are paid late.
- 48% of business owners and freelancers had a client ghost them on an invoice.
- Ghosting cost freelancers over $800 in unfulfilled payments.

Why escrow: buyer money locked before work starts, seller cannot touch it until
delivery, buyer cannot instant-refund after receiving goods, silence pays seller.

## 4. Digital goods refund abuse is the mirror fraud

FoxReload, Fraud Prevention for B2B Digital Goods Resellers:
https://foxreload.com/en/library/distributors/fraud-prevention-b2b-digital-goods

- Industry-average digital goods fraud rate cited: 1.8% of gross revenue.
- Friendly fraud / chargeback abuse: 20 to 30% of fraud volume in their table.
- Refund-and-resell: 10 to 15%.

Chargeflow, Chargeback Statistics:
https://www.chargeflow.io/blog/chargeback-statistics-trends-costs-solutions

- About half of disputes in their analysis are not fraud claims (52.0%).
- Median disputed amount $50.

Why Dead-Drop logic: refund locked during delivery window, seller marks delivered
to start a max 24h check window, digital download confirmation closes refund.
Buyer protected from ghost seller, seller protected from instant refund steal.

## 5. CAP-84 makes fresh contract addresses possible

Stellar, Introducing Bell, Protocol 30:
https://stellar.org/blog/developers/introducing-bell-protocol-30-on-stellar

> "A contract address can now carry a 64-bit ID, written as a new address format that starts with W."
> "Send a token to a muxed contract address and it lands in the contract as before, with the ID recorded in the transfer event"

Stellar Developer Docs, Pooled accounts:
https://developers.stellar.org/docs/build/guides/transactions/pooled-accounts-muxed-accounts-memos

> "From Protocol 30 (CAP-84), a contract address can also be multiplexed."
> "A muxed contract address starts with W and combines a C contract address with a 64-bit integer ID."

Dead-Drop is one vault issuing unlimited W addresses, one per invoice, random
invoice numbers, seller payout stored as a hash plus watcher-encrypted payload until payout. No new contract
per deal, no reusable seller address.

## Honest limits

Amount, timing, vault, buyer at payment and seller at payout are public.
Testnet only. Freighter round trip untested in our environment.
Unlock code rides in release link, determined buyer could decrypt digital package
outside UI before confirming. Normal flow closes refund first.


## Watcher proof, v10

Create registers an encrypted seller payload automatically. Public chain
data has ciphertext only; GitHub Actions scans both vaults every 10
minutes and auto-releases after marked-delivery check window silence.
Watcher operator can decrypt seller-invoice links, but cannot divert or
release early because escrow checks seller commitment and timing.
Live adversarial proof is recorded in deployment.json under e2eV10Watcher.
