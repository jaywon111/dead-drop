//! Dead-Drop escrow: hash-locked invoices on Stellar/Soroban.
//!
//! One escrow contract holds funds for many invoices. Each invoice is keyed
//! by a plain `u64` id in persistent storage. A muxed (`M...`) address is
//! NEVER used as a storage key: per CAP-0084 the host rejects muxed
//! addresses in storage keys, so a muxed destination is always decomposed
//! off-chain into (base address, `u64` muxed id) — here the base address is
//! this contract and the muxed id is the invoice id.
//!
//! # The two funding paths, and which one is trust-minimized
//!
//! 1. `fund_invoice` (trust-minimized). The buyer authorizes a call that
//!    pulls exactly `amount` of the configured SAC token into this contract
//!    and atomically records the buyer and flips the invoice to `Funded`.
//!    No off-chain party is trusted: if the invoice says `Funded` via this
//!    path, the tokens moved in the same transaction.
//!
//! 2. Direct SAC transfer to the muxed address `M(contract_id, invoice_id)`
//!    (NOT trust-minimized, attribution only). The tokens land in this
//!    contract's pooled balance and the SAC emits a `transfer` event whose
//!    `to_muxed_id` field carries the invoice id, but the contract itself
//!    is not invoked and cannot observe the payment, its amount, or its
//!    sender. The invoice therefore stays `Open` on-chain until the admin
//!    calls `admin_credit_muxed_payment` after verifying the event
//!    off-chain. That credit step is a trusted attestation: a malicious or
//!    mistaken admin can mark an unpaid invoice `Funded`, after which a
//!    claim/refund would pay out of other invoices' pooled funds. Prefer
//!    path 1 wherever the buyer's wallet can invoke a contract function;
//!    use path 2 only for wallets/flows that can only make a plain payment,
//!    and treat the admin key accordingly.
//!
//! # Claim and refund
//!
//! `claim_invoice` releases the payout to the seller whose address hash
//! was committed at creation. Only the recorded buyer can call it, with
//! authorization: the seller knows the release code (they put it in the
//! delivery), so allowing seller release would let them take payment
//! before delivering. The buyer presents the code and payout address
//! found in the delivery. Nobody can divert the money. The
//! seller must still generate the code with high entropy (at least 16
//! random bytes; a human-memorable code will be brute-forced) and put it
//! only inside the delivery: revealing it early to the buyer releases payment early.
//!
//! `refund_invoice` is permissionless to call but can only pay the buyer
//! recorded at funding time, and only once the ledger timestamp reaches
//! `refund_after`. Note the race this creates: after `refund_after`, claim
//! and refund are both valid and whichever transaction lands first wins.
//! Sellers should set `refund_after` comfortably after the expected claim.
//!
//! The admin has no function that can move funds directly. Its only power
//! is the muxed-payment credit described above. There is deliberately no
//! pause, upgrade, or sweep function in this version.

//! # Privacy model (v3), honest version
//!
//! Hidden: the seller payout address is NOT stored and NOT emitted. Only
//! `seller_commitment = SHA256("dead-drop-seller-v1:" + seller strkey)`
//! is stored. The seller is revealed only at claim, when the caller
//! presents the payout address and the contract checks the hash before
//! paying it. Invoice ids are caller-supplied random u64 values, not a
//! sequence, so invoice count and order do not leak. Creation needs no
//! seller authorization, so a fresh account (or a relayer) can submit it.
//!
//! Still public: the amount, the timing, the vault contract that holds
//! the invoice, the buyer address once funded (the payment itself shows
//! it), and the seller address at claim (the payout shows it). Anyone who
//! already suspects a seller address can hash it and check. This stops
//! casual counterparty graph building from address reuse. It is not
//! amount hiding and not anonymity. Per seller vaults (deploy your own
//! instance) stop invoices from different sellers sharing one vault.

#![no_std]

use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contracttype, token, Address, Bytes,
    BytesN, Env,
};

#[cfg(test)]
mod test;

/// Ledgers per day at Stellar's ~5 second ledger close time. Only used to
/// express storage TTLs in human units; TTLs are approximate by nature.
const DAY_IN_LEDGERS: u32 = 17_280;
/// Extend an entry's TTL when it has less than ~30 days left...
const TTL_THRESHOLD: u32 = 30 * DAY_IN_LEDGERS;
/// ...out to ~120 days. Kept well under the network maximum persistent
/// entry TTL so `extend_ttl` cannot fail for exceeding it.
const TTL_EXTEND_TO: u32 = 120 * DAY_IN_LEDGERS;

/// Upper bound on preimage length, to bound hashing cost. The preimage is
/// meant to be a short high-entropy secret, not a document.
const MAX_PREIMAGE_LEN: u32 = 1_024;
/// Refund timelock bounds. Seller sets it, buyer sees terms before
/// paying, but neither side can be locked up for a crazy duration:
/// at least 10 minutes to deliver, at most 30 days.
pub const MIN_TIMELOCK_SECS: u64 = 600;
pub const MAX_TIMELOCK_SECS: u64 = 30 * 24 * 3_600;

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum Error {
    InvoiceNotFound = 1,
    InvalidAmount = 2,
    InvalidRefundTime = 3,
    /// Invoice is not in the status this operation requires (e.g. funding an
    /// already-funded invoice, claiming an open one, double claim/refund).
    InvalidStatus = 4,
    InvalidPreimage = 5,
    RefundTooEarly = 6,
    /// `fund_invoice` was called at or after `refund_after`; funding then
    /// would be instantly refundable, so it is rejected outright.
    FundingExpired = 7,
    /// Caller is not the recorded buyer. Only the buyer who paid can release.
    BuyerMismatch = 8,
    /// An invoice with this id already exists. Ids are random; retry.
    InvoiceExists = 10,
    /// Presented payout address does not match the seller commitment.
    InvalidSeller = 11,
    /// Invoice id 0 is reserved as a sentinel.
    InvalidId = 12,
}

#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Status {
    /// Created, not yet funded. No funds are earmarked for this invoice.
    Open,
    /// Funds are held by the contract and earmarked for this invoice.
    Funded,
    /// Paid out to a recipient who presented the preimage. Terminal.
    Claimed,
    /// Paid back to the recorded buyer after the timelock. Terminal.
    Refunded,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Invoice {
    /// SHA256("dead-drop-seller-v1:" + seller strkey). The plain seller
    /// address is never stored. Revealed and checked at claim.
    pub seller_commitment: BytesN<32>,
    /// Recorded at funding time; the only address a refund can pay.
    pub buyer: Option<Address>,
    /// Amount in the token's smallest unit (stroops for XLM SAC).
    pub amount: i128,
    /// SHA-256 of the claim preimage.
    pub commitment: BytesN<32>,
    /// Ledger timestamp (seconds) from which a refund is allowed.
    pub refund_after: u64,
    pub status: Status,
    /// Ledger timestamp at creation, for off-chain display/auditing.
    pub created_at: u64,
}

/// Storage keys. Note `Invoice(u64)`: invoices are keyed by the plain
/// invoice id, never by a muxed address (see crate-level docs, CAP-0084).
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum DataKey {
    /// SAC token contract address (instance storage).
    Token,
    /// Admin address, used only for muxed-payment credits (instance).
    Admin,
    /// One invoice record (persistent storage).
    Invoice(u64),
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct InvoiceCreated {
    #[topic]
    pub invoice_id: u64,
    pub refund_after: u64,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct InvoiceFunded {
    #[topic]
    pub invoice_id: u64,
    /// `false` = funded trust-minimized via `fund_invoice`;
    /// `true` = credited by the admin after an off-chain-verified muxed
    /// payment. Indexers/auditors should treat the two differently.
    pub via_muxed_credit: bool,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct InvoiceClaimed {
    #[topic]
    pub invoice_id: u64,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct InvoiceRefunded {
    #[topic]
    pub invoice_id: u64,
}

#[contract]
pub struct Escrow;

#[contractimpl]
impl Escrow {
    /// `token` is the SAC contract address of the asset all invoices are
    /// denominated in (one escrow instance per asset). `admin` may only
    /// credit muxed payments (see crate docs); it cannot move funds.
    pub fn __constructor(env: Env, token: Address, admin: Address) {
        let instance = env.storage().instance();
        instance.set(&DataKey::Token, &token);
        instance.set(&DataKey::Admin, &admin);
        instance.extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
    }

    /// Create an invoice with a caller supplied random id. The id
    /// doubles as the muxed id for direct payments:
    /// `M(contract_address, invoice_id)`. Generate it with a crypto RNG.
    /// Sequential ids would leak invoice count and order.
    ///
    /// No seller authorization and no plain seller address: only
    /// `seller_commitment` (see crate docs) is stored, so anyone can
    /// submit creation and the seller stays hidden until claim. Spam
    /// invoices move no funds and cost the creator storage rent.
    /// `commitment` is `SHA256(release code)`; `refund_after` is a ledger
    /// timestamp in seconds, between 10 minutes and 30 days from now.
    pub fn create_invoice(
        env: Env,
        invoice_id: u64,
        seller_commitment: BytesN<32>,
        amount: i128,
        commitment: BytesN<32>,
        refund_after: u64,
    ) -> Result<u64, Error> {
        if invoice_id == 0 {
            return Err(Error::InvalidId);
        }
        if amount <= 0 {
            return Err(Error::InvalidAmount);
        }
        let now = env.ledger().timestamp();
        if refund_after < now + MIN_TIMELOCK_SECS
            || refund_after > now + MAX_TIMELOCK_SECS
        {
            return Err(Error::InvalidRefundTime);
        }
        if env
            .storage()
            .persistent()
            .has(&DataKey::Invoice(invoice_id))
        {
            return Err(Error::InvoiceExists);
        }
        env.storage()
            .instance()
            .extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);

        let invoice = Invoice {
            seller_commitment,
            buyer: None,
            amount,
            commitment,
            refund_after,
            status: Status::Open,
            created_at: now,
        };
        Self::save_invoice(&env, invoice_id, &invoice);

        InvoiceCreated {
            invoice_id,
            refund_after,
        }
        .publish(&env);

        Ok(invoice_id)
    }

    /// Trust-minimized funding: pull `amount` from `buyer` into this
    /// contract and mark the invoice `Funded`, recording `buyer` as the
    /// only possible refund recipient. The buyer must authorize; the token
    /// transfer is a sub-invocation under the same authorization.
    pub fn fund_invoice(env: Env, buyer: Address, invoice_id: u64) -> Result<(), Error> {
        buyer.require_auth();
        let mut invoice = Self::load_invoice(&env, invoice_id)?;
        if invoice.status != Status::Open {
            return Err(Error::InvalidStatus);
        }
        if env.ledger().timestamp() >= invoice.refund_after {
            return Err(Error::FundingExpired);
        }

        // Effects before interaction: even if the token contract were to
        // re-enter, the invoice is already `Funded` and cannot be funded,
        // claimed against a stale status, or double-credited. If the
        // transfer fails, the whole transaction (including this write)
        // rolls back.
        invoice.status = Status::Funded;
        invoice.buyer = Some(buyer.clone());
        Self::save_invoice(&env, invoice_id, &invoice);

        let token = Self::token_address(&env);
        token::Client::new(&env, &token).transfer(
            &buyer,
            &env.current_contract_address(),
            &invoice.amount,
        );

        InvoiceFunded {
            invoice_id,
            via_muxed_credit: false,
        }
        .publish(&env);
        Ok(())
    }

    /// Trusted funding path: mark an invoice `Funded` after the buyer paid
    /// the muxed address `M(contract_address, invoice_id)` with a plain SAC
    /// transfer. The contract cannot verify that payment — the admin is
    /// attesting that it observed a SAC `transfer` event with
    /// `to_muxed_id == invoice_id`, for exactly the invoice amount, from
    /// `buyer`. See the crate-level docs for the trust this implies.
    pub fn admin_credit_muxed_payment(
        env: Env,
        invoice_id: u64,
        buyer: Address,
    ) -> Result<(), Error> {
        Self::admin_address(&env).require_auth();
        let mut invoice = Self::load_invoice(&env, invoice_id)?;
        if invoice.status != Status::Open {
            return Err(Error::InvalidStatus);
        }
        invoice.status = Status::Funded;
        invoice.buyer = Some(buyer.clone());
        Self::save_invoice(&env, invoice_id, &invoice);

        InvoiceFunded {
            invoice_id,
            via_muxed_credit: true,
        }
        .publish(&env);
        Ok(())
    }

    /// Release a funded invoice. Only the recorded buyer can call this,
    /// and the buyer must authorize. The seller knows the release code
    /// (they put it in the delivery), so seller release is rejected:
    /// release proves the buyer received the delivery. The payout
    /// address is checked against the stored seller commitment hash, so
    /// payout can only go to the committed seller. Only valid while
    /// `Funded` (including after `refund_after`, where it races
    /// `refund_invoice`).
    pub fn claim_invoice(
        env: Env,
        buyer: Address,
        invoice_id: u64,
        preimage: Bytes,
        seller: Address,
    ) -> Result<(), Error> {
        buyer.require_auth();
        let mut invoice = Self::load_invoice(&env, invoice_id)?;
        if invoice.status != Status::Funded {
            return Err(Error::InvalidStatus);
        }
        if invoice.buyer.as_ref() != Some(&buyer) {
            return Err(Error::BuyerMismatch);
        }
        if preimage.is_empty() || preimage.len() > MAX_PREIMAGE_LEN {
            return Err(Error::InvalidPreimage);
        }
        let digest = env.crypto().sha256(&preimage);
        if digest.to_array() != invoice.commitment.to_array() {
            return Err(Error::InvalidPreimage);
        }
        if Self::seller_commitment(&env, &seller).to_array()
            != invoice.seller_commitment.to_array()
        {
            return Err(Error::InvalidSeller);
        }

        // Terminal status first, then pay out (see `fund_invoice`).
        invoice.status = Status::Claimed;
        Self::save_invoice(&env, invoice_id, &invoice);

        let recipient = seller;
        let token = Self::token_address(&env);
        token::Client::new(&env, &token).transfer(
            &env.current_contract_address(),
            &recipient,
            &invoice.amount,
        );

        InvoiceClaimed { invoice_id }
        .publish(&env);
        Ok(())
    }

    /// Refund a funded invoice to its recorded buyer once the ledger
    /// timestamp reaches `refund_after`. Permissionless to call; the funds
    /// can only go to the recorded buyer.
    pub fn refund_invoice(env: Env, invoice_id: u64) -> Result<(), Error> {
        let mut invoice = Self::load_invoice(&env, invoice_id)?;
        if invoice.status != Status::Funded {
            return Err(Error::InvalidStatus);
        }
        if env.ledger().timestamp() < invoice.refund_after {
            return Err(Error::RefundTooEarly);
        }
        // `Funded` is only ever set together with a buyer, so this is
        // unreachable; fail closed rather than unwrap if that ever changes.
        let buyer = invoice.buyer.clone().ok_or(Error::InvalidStatus)?;

        invoice.status = Status::Refunded;
        Self::save_invoice(&env, invoice_id, &invoice);

        let token = Self::token_address(&env);
        token::Client::new(&env, &token).transfer(
            &env.current_contract_address(),
            &buyer,
            &invoice.amount,
        );

        InvoiceRefunded { invoice_id }
        .publish(&env);
        Ok(())
    }

    /// Read one invoice. Does not extend TTLs, so it stays a pure read for
    /// simulation; mutating entry points keep entries alive.
    pub fn get_invoice(env: Env, invoice_id: u64) -> Result<Invoice, Error> {
        env.storage()
            .persistent()
            .get(&DataKey::Invoice(invoice_id))
            .ok_or(Error::InvoiceNotFound)
    }

    /// The SAC token this escrow instance is denominated in.
    pub fn token(env: Env) -> Address {
        Self::token_address(&env)
    }

    /// Commitment hash for a payout address. Clients compute the same
    /// hash off chain: SHA256("dead-drop-seller-v1:" + strkey).
    pub fn seller_commitment_for(env: Env, seller: Address) -> BytesN<32> {
        Self::seller_commitment(&env, &seller)
    }

    /// The admin address (muxed-payment credits only; cannot move funds).
    pub fn admin(env: Env) -> Address {
        Self::admin_address(&env)
    }
}

// Internal helpers, kept out of the contract interface.
impl Escrow {
    fn seller_commitment(env: &Env, seller: &Address) -> BytesN<32> {
        let mut payload = Bytes::from_slice(env, b"dead-drop-seller-v1:");
        payload.append(&seller.to_string().to_bytes());
        BytesN::from_array(env, &env.crypto().sha256(&payload).to_array())
    }

    fn token_address(env: &Env) -> Address {
        env.storage()
            .instance()
            .get(&DataKey::Token)
            .expect("escrow not initialized")
    }

    fn admin_address(env: &Env) -> Address {
        env.storage()
            .instance()
            .get(&DataKey::Admin)
            .expect("escrow not initialized")
    }

    fn load_invoice(env: &Env, invoice_id: u64) -> Result<Invoice, Error> {
        let key = DataKey::Invoice(invoice_id);
        let invoice: Invoice = env
            .storage()
            .persistent()
            .get(&key)
            .ok_or(Error::InvoiceNotFound)?;
        env.storage()
            .persistent()
            .extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);
        Ok(invoice)
    }

    fn save_invoice(env: &Env, invoice_id: u64, invoice: &Invoice) {
        let key = DataKey::Invoice(invoice_id);
        env.storage().persistent().set(&key, invoice);
        env.storage()
            .persistent()
            .extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);
    }
}
