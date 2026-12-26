//! Dead-Drop escrow: hash-locked invoices on Stellar/Soroban.
//!
//! One escrow contract holds funds for many invoices. Each invoice is keyed
//! by a plain `u64` id in persistent storage. A muxed (`M...`) address is
//! NEVER used as a storage key: per CAP-0084 the host rejects muxed
//! addresses in storage keys, so a muxed destination is always decomposed
//! off-chain into (base address, `u64` muxed id) - here the base address is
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
//! # Release, refund and auto release (v8, delivery deadline)
//!
//! Seller sets a delivery window at creation (10 minutes to 30 days).
//! It starts when buyer pays. Seller must mark delivered before that
//! delivery deadline, ideally before or with handing over the goods.
//!
//! Timeline:
//! 1. Paid, not marked, before delivery deadline: buyer can release
//!    early if goods arrived, but cannot refund yet. Instant refund
//!    after paying (or after secretly receiving goods) is blocked.
//! 2. Seller marks delivered in time: buyer check window starts
//!    (at most 24 hours). Buyer releases, or refunds if delivery is
//!    fake. Silence after check window auto pays seller.
//! 3. Delivery deadline passes with no mark: seller missed it. Buyer
//!    can refund any time after that. Seller can no longer mark or
//!    auto release. Delivering without marking is seller fault.
//!
//! No arbitrator. Release and auto release pay only committed
//! seller, refund pays only recorded buyer. Nobody can divert funds.
//!
//! Admin has no function that can move funds directly. Its only
//! power is muxed payment credit. No pause, upgrade, or sweep.

//! # Privacy model (v3), honest version
//!
//! Hidden: the seller payout address is NOT stored in plaintext and NOT
//! emitted. Only `seller_commitment = SHA256("dead-drop-seller-v1:" +
//! seller strkey)` and a watcher-encrypted seller payload are stored.
//! The public cannot link seller to invoice from that ciphertext; the
//! watcher decrypts it only to call permissionless auto release. The
//! seller is revealed on chain only at claim, when the caller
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
    BytesN, Env, Vec,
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
/// Protection window bounds. Seller sets it, buyer sees terms before
/// paying, but neither side can be locked up for a crazy duration:
/// at least 10 minutes, at most 30 days. The window starts at
/// funding. Buyer releases or refunds inside it, silence auto
/// releases to seller at the end.
pub const MIN_TIMELOCK_SECS: u64 = 600;
pub const MAX_TIMELOCK_SECS: u64 = 30 * 24 * 3_600;
/// An unpaid invoice can be funded for this long after creation.
/// After that the price is stale and direct funding is rejected.
/// Muxed payments already made are still credited by the admin,
/// because those funds are already in the vault.
pub const PAY_WINDOW_SECS: u64 = 30 * 24 * 3_600;
/// After seller marks delivered, buyer check window: at most 24 hours,
/// never longer than delivery window, disclosed before paying.
pub const MAX_CHECK_SECS: u64 = 24 * 3_600;

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum Error {
    InvoiceNotFound = 1,
    InvalidAmount = 2,
    InvalidWindow = 3,
    /// Invoice is not in the status this operation requires (e.g. funding an
    /// already-funded invoice, claiming an open one, double claim/refund).
    InvalidStatus = 4,
    InvalidPreimage = 5,
    /// Refund before delivery deadline with no mark, or check window
    /// has not opened refund yet.
    RefundTooEarly = 6,
    /// `fund_invoice` was called after the pay window (30 days from
    /// creation); the invoice price is stale, so it is rejected.
    FundingExpired = 7,
    /// Caller is not the recorded buyer. Only the buyer who paid can release.
    BuyerMismatch = 8,
    /// An invoice with this id already exists. Ids are random; retry.
    InvoiceExists = 10,
    /// Presented payout address does not match the seller commitment.
    InvalidSeller = 11,
    /// Invoice id 0 is reserved as a sentinel.
    InvalidId = 12,
    /// Refund after check window ended. Too late: silence accepted
    /// the marked delivery and seller auto release is open.
    RefundTooLate = 13,
    /// Auto release before check window ended, or with no mark.
    AutoReleaseTooEarly = 14,
    /// Delivery already marked, or marking after deadline.
    AlreadyDelivered = 15,
    /// Refund after buyer confirmed digital download. Closed.
    AlreadyDownloaded = 16,
    /// File hash does not match committed digital delivery hash.
    InvalidFileHash = 17,
    /// Watcher payload is not the fixed v1 encrypted-seller format.
    InvalidWatcherPayload = 18,
}

#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Status {
    /// Created, not yet funded. No funds are earmarked for this invoice.
    Open,
    /// Funds are held by the contract and earmarked for this invoice.
    /// Inside protection window buyer can release or refund.
    Funded,
    /// Paid to committed seller by buyer release or auto release.
    /// Terminal.
    Claimed,
    /// Paid back to recorded buyer before deadline. Terminal.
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
    /// Delivery window length in seconds, set at creation. Starts
    /// at funding. Seller must mark delivered inside it.
    pub window_secs: u64,
    /// Ledger timestamp when funds were locked. None while Open.
    pub funded_at: Option<u64>,
    /// Seller must mark delivered before this. funded_at + window.
    pub delivery_deadline: Option<u64>,
    /// Check window end, set only when seller marks delivered.
    /// Refund open before it, auto release at or after it.
    pub release_after: Option<u64>,
    pub status: Status,
    /// When seller marked delivered. None until then.
    pub delivered_at: Option<u64>,
    /// SHA256 of delivery proof text (tracking, file hash, link).
    /// Proof itself stays off chain, hash timestamps the claim.
    pub delivery_proof: Option<BytesN<32>>,
    /// SHA256 of plaintext digital file, committed at creation.
    /// None for physical/service invoices.
    pub file_hash: Option<BytesN<32>>,
    /// When buyer confirmed download on chain. Refund closes then.
    pub downloaded_at: Option<u64>,
    /// Ledger timestamp at creation, for off-chain display/auditing.
    pub created_at: u64,
    /// Fixed-size v1 ciphertext: version || ephemeral X25519 public key ||
    /// AES-GCM nonce || encrypted seller strkey || tag. Only the watcher
    /// can decrypt it; it never authorizes a different payout because
    /// auto release still checks seller_commitment.
    pub watcher_payload: Bytes,
}

/// One row returned to the auto-release watcher. Contains no plaintext
/// seller address.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct WatchEntry {
    pub invoice_id: u64,
    pub status: Status,
    pub delivered_at: Option<u64>,
    pub release_after: Option<u64>,
    pub watcher_payload: Bytes,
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
    /// Number of invoices ever created in this vault (instance).
    WatchCount,
    /// Creation-order index -> random invoice id (persistent).
    WatchIndex(u64),
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct InvoiceCreated {
    #[topic]
    pub invoice_id: u64,
    pub window_secs: u64,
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
pub struct InvoiceAutoReleased {
    #[topic]
    pub invoice_id: u64,
}


#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct InvoiceDelivered {
    #[topic]
    pub invoice_id: u64,
    pub check_deadline: u64,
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
    /// `commitment` is `SHA256(release code)`; `window_secs` is the
    /// delivery window, 10 minutes to 30 days, starting at funding.
    pub fn create_invoice(
        env: Env,
        invoice_id: u64,
        seller_commitment: BytesN<32>,
        amount: i128,
        commitment: BytesN<32>,
        window_secs: u64,
        watcher_payload: Bytes,
    ) -> Result<u64, Error> {
        if invoice_id == 0 {
            return Err(Error::InvalidId);
        }
        if amount <= 0 {
            return Err(Error::InvalidAmount);
        }
        let now = env.ledger().timestamp();
        if !(MIN_TIMELOCK_SECS..=MAX_TIMELOCK_SECS).contains(&window_secs) {
            return Err(Error::InvalidWindow);
        }
        if env
            .storage()
            .persistent()
            .has(&DataKey::Invoice(invoice_id))
        {
            return Err(Error::InvoiceExists);
        }
        // v1 payload is exactly 117 bytes and starts with version 1.
        // Rejecting other sizes stops storage spam / malformed rows;
        // authenticity is checked by AES-GCM in the watcher and by
        // seller_commitment before any payout.
        if watcher_payload.len() != 117 || watcher_payload.get(0) != Some(1) {
            return Err(Error::InvalidWatcherPayload);
        }
        env.storage()
            .instance()
            .extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);

        let invoice = Invoice {
            seller_commitment,
            buyer: None,
            amount,
            commitment,
            window_secs,
            funded_at: None,
            delivery_deadline: None,
            release_after: None,
            status: Status::Open,
            delivered_at: None,
            delivery_proof: None,
            file_hash: None,
            downloaded_at: None,
            created_at: now,
            watcher_payload,
        };
        Self::save_invoice(&env, invoice_id, &invoice);
        let watch_count: u64 = env
            .storage()
            .instance()
            .get(&DataKey::WatchCount)
            .unwrap_or(0);
        env.storage()
            .persistent()
            .set(&DataKey::WatchIndex(watch_count), &invoice_id);
        env.storage()
            .persistent()
            .extend_ttl(&DataKey::WatchIndex(watch_count), TTL_THRESHOLD, TTL_EXTEND_TO);
        env.storage()
            .instance()
            .set(&DataKey::WatchCount, &(watch_count + 1));

        InvoiceCreated {
            invoice_id,
            window_secs,
        }
        .publish(&env);

        Ok(invoice_id)
    }

    /// Attach digital file hash before funding. Seller proves side
    /// with release code. Buyer sees hash committed before paying,
    /// encrypted file itself travels off chain (seller sends .ddrop).
    pub fn attach_file_hash(env: Env, invoice_id: u64, preimage: Bytes, file_hash: BytesN<32>) -> Result<(), Error> {
        let mut invoice = Self::load_invoice(&env, invoice_id)?;
        if invoice.status != Status::Open { return Err(Error::InvalidStatus); }
        if preimage.is_empty() || preimage.len() > MAX_PREIMAGE_LEN { return Err(Error::InvalidPreimage); }
        if env.crypto().sha256(&preimage).to_array() != invoice.commitment.to_array() { return Err(Error::InvalidPreimage); }
        invoice.file_hash = Some(file_hash);
        Self::save_invoice(&env, invoice_id, &invoice);
        Ok(())
    }

    /// Buyer confirms digital download. Hash must match committed
    /// file. Recording this closes refund: buyer cannot download,
    /// then refund. Release and auto pay seller remain.
    pub fn confirm_download(env: Env, buyer: Address, invoice_id: u64, file_hash: BytesN<32>) -> Result<(), Error> {
        buyer.require_auth();
        let mut invoice = Self::load_invoice(&env, invoice_id)?;
        if invoice.status != Status::Funded { return Err(Error::InvalidStatus); }
        if invoice.buyer.as_ref() != Some(&buyer) { return Err(Error::BuyerMismatch); }
        match &invoice.file_hash {
            Some(h) if h.to_array() == file_hash.to_array() => {}
            _ => return Err(Error::InvalidFileHash),
        }
        if invoice.downloaded_at.is_some() { return Err(Error::AlreadyDownloaded); }
        invoice.downloaded_at = Some(env.ledger().timestamp());
        if invoice.delivered_at.is_none() {
            // Download is delivery: start check window for auto pay,
            // even though refund is already closed by download.
            let check = core::cmp::min(MAX_CHECK_SECS, invoice.window_secs);
            invoice.delivered_at = Some(env.ledger().timestamp());
            invoice.release_after = Some(env.ledger().timestamp() + check);
        }
        Self::save_invoice(&env, invoice_id, &invoice);
        InvoiceDelivered { invoice_id, check_deadline: invoice.release_after.unwrap_or(0) }.publish(&env);
        Ok(())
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
        let now = env.ledger().timestamp();
        if now > invoice.created_at + PAY_WINDOW_SECS {
            return Err(Error::FundingExpired);
        }

        // Effects before interaction: even if the token contract were to
        // re-enter, the invoice is already `Funded` and cannot be funded,
        // claimed against a stale status, or double-credited. If the
        // transfer fails, the whole transaction (including this write)
        // rolls back.
        invoice.status = Status::Funded;
        invoice.buyer = Some(buyer.clone());
        invoice.funded_at = Some(now);
        invoice.delivery_deadline = Some(now + invoice.window_secs);
        invoice.release_after = None;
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
    /// transfer. The contract cannot verify that payment - the admin is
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
        let now = env.ledger().timestamp();
        invoice.status = Status::Funded;
        invoice.buyer = Some(buyer.clone());
        invoice.funded_at = Some(now);
        invoice.delivery_deadline = Some(now + invoice.window_secs);
        invoice.release_after = None;
        Self::save_invoice(&env, invoice_id, &invoice);

        InvoiceFunded {
            invoice_id,
            via_muxed_credit: true,
        }
        .publish(&env);
        Ok(())
    }

    /// Release early. Only the recorded buyer can call this, and the
    /// buyer must authorize. The seller knows the release code, so
    /// seller release is rejected: release proves the buyer received
    /// the delivery. The payout address
    /// is checked against the stored seller commitment hash, so
    /// payout can only go to the committed seller.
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

    /// Seller marks delivered. Caller proves seller side by presenting
    /// release code preimage (seller created it; buyer also has it in
    /// link, marking only shrinks buyer's own refund window so buyer
    /// has no incentive). No seller address revealed. Shrinks deadline
    /// to min(original, now + check window). Buyer can still refund
    /// or release inside check window. Once only, before deadline.
    pub fn mark_delivered(
        env: Env,
        invoice_id: u64,
        preimage: Bytes,
        proof_hash: Option<BytesN<32>>,
    ) -> Result<u64, Error> {
        let mut invoice = Self::load_invoice(&env, invoice_id)?;
        if invoice.status != Status::Funded {
            return Err(Error::InvalidStatus);
        }
        if invoice.delivered_at.is_some() {
            return Err(Error::AlreadyDelivered);
        }
        if preimage.is_empty() || preimage.len() > MAX_PREIMAGE_LEN {
            return Err(Error::InvalidPreimage);
        }
        if env.crypto().sha256(&preimage).to_array() != invoice.commitment.to_array() {
            return Err(Error::InvalidPreimage);
        }
        let now = env.ledger().timestamp();
        let delivery_deadline = invoice.delivery_deadline.ok_or(Error::InvalidStatus)?;
        if now >= delivery_deadline {
            // Missed delivery deadline. Buyer refund is open, seller
            // cannot mark late and restart the clock.
            return Err(Error::AlreadyDelivered);
        }
        let check = core::cmp::min(MAX_CHECK_SECS, invoice.window_secs);
        let new_deadline = now + check;
        invoice.delivered_at = Some(now);
        invoice.delivery_proof = proof_hash;
        invoice.release_after = Some(new_deadline);
        Self::save_invoice(&env, invoice_id, &invoice);
        InvoiceDelivered { invoice_id, check_deadline: new_deadline }.publish(&env);
        Ok(new_deadline)
    }

    /// Check window seconds for a protection window, for UI disclosure.
    pub fn check_window_secs(env: Env, window_secs: u64) -> u64 {
        let _ = env;
        core::cmp::min(MAX_CHECK_SECS, window_secs)
    }

    /// Auto release after protection window. Permissionless to call;
    /// pays only committed seller. Buyer silence pays seller. Buyer
    /// who got nothing must refund before deadline.
    pub fn auto_release_invoice(
        env: Env,
        invoice_id: u64,
        seller: Address,
    ) -> Result<(), Error> {
        let mut invoice = Self::load_invoice(&env, invoice_id)?;
        if invoice.status != Status::Funded {
            return Err(Error::InvalidStatus);
        }
        // Auto release only after a marked delivery and its check
        // window. No mark means no auto pay, even past delivery
        // deadline: buyer refund is the open path then.
        if invoice.delivered_at.is_none() {
            return Err(Error::AutoReleaseTooEarly);
        }
        let release_after = invoice.release_after.ok_or(Error::AutoReleaseTooEarly)?;
        if env.ledger().timestamp() < release_after {
            return Err(Error::AutoReleaseTooEarly);
        }
        if Self::seller_commitment(&env, &seller).to_array()
            != invoice.seller_commitment.to_array()
        {
            return Err(Error::InvalidSeller);
        }
        invoice.status = Status::Claimed;
        Self::save_invoice(&env, invoice_id, &invoice);
        let token = Self::token_address(&env);
        token::Client::new(&env, &token).transfer(
            &env.current_contract_address(),
            &seller,
            &invoice.amount,
        );
        InvoiceAutoReleased { invoice_id }.publish(&env);
        Ok(())
    }

    /// Refund before deadline. Only recorded buyer, with
    /// authorization, only while Funded and before release_after.
    /// Buyer uses this if seller never delivers. After deadline
    /// refund closes and auto release pays seller.
    pub fn refund_invoice(
        env: Env,
        buyer: Address,
        invoice_id: u64,
    ) -> Result<(), Error> {
        buyer.require_auth();
        let mut invoice = Self::load_invoice(&env, invoice_id)?;
        if invoice.status != Status::Funded {
            return Err(Error::InvalidStatus);
        }
        if invoice.buyer.as_ref() != Some(&buyer) {
            return Err(Error::BuyerMismatch);
        }
        if invoice.downloaded_at.is_some() {
            return Err(Error::AlreadyDownloaded);
        }
        let now = env.ledger().timestamp();
        if invoice.delivered_at.is_some() {
            // Fake delivery dispute inside check window only.
            let release_after = invoice.release_after.ok_or(Error::InvalidStatus)?;
            if now >= release_after {
                return Err(Error::RefundTooLate);
            }
        } else {
            // No mark yet: refund unlocks only when seller misses
            // the delivery deadline. Before that, instant refund
            // (including after secretly receiving goods) is blocked.
            let delivery_deadline = invoice.delivery_deadline.ok_or(Error::InvalidStatus)?;
            if now < delivery_deadline {
                return Err(Error::RefundTooEarly);
            }
        }
        invoice.status = Status::Refunded;
        Self::save_invoice(&env, invoice_id, &invoice);
        let token = Self::token_address(&env);
        token::Client::new(&env, &token).transfer(
            &env.current_contract_address(),
            &buyer,
            &invoice.amount,
        );
        InvoiceRefunded { invoice_id }.publish(&env);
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

    /// Number of invoices the watcher may need to scan in this vault.
    pub fn watch_count(env: Env) -> u64 {
        env.storage()
            .instance()
            .get(&DataKey::WatchCount)
            .unwrap_or(0)
    }

    /// Paginated watcher scan in creation order. Limit is capped at 50
    /// so one simulation stays bounded. Rows contain ciphertext only.
    pub fn watch_page(env: Env, start: u64, limit: u64) -> Vec<WatchEntry> {
        let count = Self::watch_count(env.clone());
        let end = core::cmp::min(count, start.saturating_add(core::cmp::min(limit, 50)));
        let mut out = Vec::new(&env);
        let mut i = start;
        while i < end {
            if let Some(invoice_id) = env
                .storage()
                .persistent()
                .get::<DataKey, u64>(&DataKey::WatchIndex(i))
            {
                if let Some(invoice) = env
                    .storage()
                    .persistent()
                    .get::<DataKey, Invoice>(&DataKey::Invoice(invoice_id))
                {
                    out.push_back(WatchEntry {
                        invoice_id,
                        status: invoice.status,
                        delivered_at: invoice.delivered_at,
                        release_after: invoice.release_after,
                        watcher_payload: invoice.watcher_payload,
                    });
                }
            }
            i += 1;
        }
        out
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
