//! Unit tests against the Soroban test host with a mock Stellar Asset
//! Contract. All authorizations are mocked (`mock_all_auths`), so these
//! tests verify state transitions, balances, and error codes - they do NOT
//! verify that the right parties signed. Auth-tree behaviour needs a
//! separate test (or manual testnet run) without mocked auths.

use super::*;
use soroban_sdk::testutils::{Address as _, Ledger as _};
use soroban_sdk::{token, Bytes, Env};

const NOW: u64 = 1_700_000_000;
const AMOUNT: i128 = 1_000;
const BUYER_BALANCE: i128 = 10_000;

struct Fixture {
    seller: Address,
    buyer: Address,
    recipient: Address,
    admin: Address,
    token_id: Address,
    contract_id: Address,
}

fn setup(env: &Env) -> Fixture {
    env.mock_all_auths();
    env.ledger().set_timestamp(NOW);

    let seller = Address::generate(env);
    let buyer = Address::generate(env);
    let recipient = Address::generate(env);
    let admin = Address::generate(env);
    let token_admin = Address::generate(env);

    let token_id = env
        .register_stellar_asset_contract_v2(token_admin)
        .address();
    token::StellarAssetClient::new(env, &token_id).mint(&buyer, &BUYER_BALANCE);

    let contract_id = env.register(Escrow, (token_id.clone(), admin.clone()));

    Fixture {
        seller,
        buyer,
        recipient,
        admin,
        token_id,
        contract_id,
    }
}

fn client<'a>(env: &'a Env, fx: &Fixture) -> EscrowClient<'a> {
    EscrowClient::new(env, &fx.contract_id)
}

fn token_client<'a>(env: &'a Env, fx: &Fixture) -> token::Client<'a> {
    token::Client::new(env, &fx.token_id)
}

fn preimage(env: &Env) -> Bytes {
    Bytes::from_slice(env, b"dead-drop-test-preimage-0123456789abcdef")
}

fn watcher_payload(env: &Env) -> Bytes {
    let mut payload = [0u8; 117];
    payload[0] = 1;
    Bytes::from_slice(env, &payload)
}

fn commitment(env: &Env) -> BytesN<32> {
    BytesN::from_array(env, &env.crypto().sha256(&preimage(env)).to_array())
}

fn seller_commitment(env: &Env, fx: &Fixture) -> BytesN<32> {
    client(env, fx).seller_commitment_for(&fx.seller)
}

static NEXT_TEST_ID: core::sync::atomic::AtomicU64 = core::sync::atomic::AtomicU64::new(9_000_000_000);
fn random_id() -> u64 {
    NEXT_TEST_ID.fetch_add(7_919, core::sync::atomic::Ordering::SeqCst)
}

/// Create an invoice with a one hour protection window, random style id.
fn create(env: &Env, fx: &Fixture) -> u64 {
    let id = random_id();
    client(env, fx).create_invoice(
        &id,
        &seller_commitment(env, fx),
        &AMOUNT,
        &commitment(env),
        &3_600,
        &watcher_payload(env),
    )
}

#[test]
fn create_invoice_uses_caller_random_id_and_hides_seller() {
    let env = Env::default();
    let fx = setup(&env);
    let escrow = client(&env, &fx);

    let id = create(&env, &fx);
    assert!(id > 1_000_000);
    let invoice = escrow.get_invoice(&id);
    assert_eq!(invoice.seller_commitment, seller_commitment(&env, &fx));
    assert_eq!(invoice.buyer, None);
    assert_eq!(invoice.amount, AMOUNT);
    assert_eq!(invoice.commitment, commitment(&env));
    assert_eq!(invoice.window_secs, 3_600);
    assert_eq!(invoice.funded_at, None);
    assert_eq!(invoice.release_after, None);
    assert_eq!(invoice.status, Status::Open);
    assert_eq!(invoice.created_at, NOW);
    assert_eq!(escrow.token(), fx.token_id);
    assert_eq!(escrow.admin(), fx.admin);

    // Duplicate id and id 0 rejected.
    assert_eq!(
        escrow.try_create_invoice(&id, &seller_commitment(&env, &fx), &AMOUNT, &commitment(&env), &3_600, &watcher_payload(&env)),
        Err(Ok(Error::InvoiceExists))
    );
    assert_eq!(
        escrow.try_create_invoice(&0, &seller_commitment(&env, &fx), &AMOUNT, &commitment(&env), &3_600, &watcher_payload(&env)),
        Err(Ok(Error::InvalidId))
    );
}

#[test]
fn create_invoice_rejects_bad_amount_and_bad_window() {
    let env = Env::default();
    let fx = setup(&env);
    let escrow = client(&env, &fx);

    assert_eq!(
        escrow.try_create_invoice(&random_id(), &seller_commitment(&env, &fx), &0, &commitment(&env), &3_600, &watcher_payload(&env)),
        Err(Ok(Error::InvalidAmount))
    );
    assert_eq!(
        escrow.try_create_invoice(&random_id(), &seller_commitment(&env, &fx), &-5, &commitment(&env), &3_600, &watcher_payload(&env)),
        Err(Ok(Error::InvalidAmount))
    );
    assert_eq!(
        escrow.try_create_invoice(&random_id(), &seller_commitment(&env, &fx), &AMOUNT, &commitment(&env), &0, &watcher_payload(&env)),
        Err(Ok(Error::InvalidWindow))
    );
    // Too short: under 10 minutes.
    assert_eq!(
        escrow.try_create_invoice(&random_id(), &seller_commitment(&env, &fx), &AMOUNT, &commitment(&env), &599, &watcher_payload(&env)),
        Err(Ok(Error::InvalidWindow))
    );
    // Exactly 10 minutes is allowed.
    assert!(escrow
        .try_create_invoice(&random_id(), &seller_commitment(&env, &fx), &AMOUNT, &commitment(&env), &600, &watcher_payload(&env))
        .is_ok());
    // Too long: over 30 days. Crazy lockups are rejected.
    assert_eq!(
        escrow.try_create_invoice(&random_id(), &seller_commitment(&env, &fx), &AMOUNT, &commitment(&env), &(30 * 24 * 3_600 + 1), &watcher_payload(&env)),
        Err(Ok(Error::InvalidWindow))
    );
    // Exactly 30 days is allowed.
    assert!(escrow
        .try_create_invoice(&random_id(), &seller_commitment(&env, &fx), &AMOUNT, &commitment(&env), &(30 * 24 * 3_600), &watcher_payload(&env))
        .is_ok());
}

#[test]
fn get_unknown_invoice_errors() {
    let env = Env::default();
    let fx = setup(&env);
    assert_eq!(
        client(&env, &fx).try_get_invoice(&999),
        Err(Ok(Error::InvoiceNotFound))
    );
}

#[test]
fn fund_invoice_pulls_tokens_and_records_buyer() {
    let env = Env::default();
    let fx = setup(&env);
    let escrow = client(&env, &fx);
    let token = token_client(&env, &fx);
    let id = create(&env, &fx);

    escrow.fund_invoice(&fx.buyer, &id);

    let invoice = escrow.get_invoice(&id);
    assert_eq!(invoice.status, Status::Funded);
    assert_eq!(invoice.buyer, Some(fx.buyer.clone()));
    assert_eq!(token.balance(&fx.buyer), BUYER_BALANCE - AMOUNT);
    assert_eq!(token.balance(&fx.contract_id), AMOUNT);

    // Double funding is rejected and moves no further tokens.
    assert_eq!(
        escrow.try_fund_invoice(&fx.buyer, &id),
        Err(Ok(Error::InvalidStatus))
    );
    assert_eq!(token.balance(&fx.contract_id), AMOUNT);
}

#[test]
fn fund_invoice_enforces_deadline() {
    let env = Env::default();
    let fx = setup(&env);
    let escrow = client(&env, &fx);
    let id = create(&env, &fx);
    // Funding a day later is fine; the window starts at funding.
    env.ledger().set_timestamp(NOW + 86_400);
    escrow.fund_invoice(&fx.buyer, &id);
    let invoice = escrow.get_invoice(&id);
    assert_eq!(invoice.funded_at, Some(NOW + 86_400));
    assert_eq!(invoice.delivery_deadline, Some(NOW + 86_400 + 3_600));
    assert_eq!(invoice.release_after, None);
    // Funding after the 30 day pay window is rejected.
    let id2 = create(&env, &fx);
    env.ledger().set_timestamp(NOW + 86_400 + 30 * 24 * 3_600 + 1);
    assert_eq!(
        escrow.try_fund_invoice(&fx.buyer, &id2),
        Err(Ok(Error::FundingExpired))
    );
}

#[test]
fn claim_with_wrong_preimage_fails_and_keeps_funds() {
    let env = Env::default();
    let fx = setup(&env);
    let escrow = client(&env, &fx);
    let token = token_client(&env, &fx);
    let id = create(&env, &fx);
    escrow.fund_invoice(&fx.buyer, &id);

    let wrong = Bytes::from_slice(&env, b"not the preimage");
    assert_eq!(
        escrow.try_claim_invoice(&fx.buyer, &id, &wrong, &fx.seller),
        Err(Ok(Error::InvalidPreimage))
    );
    assert_eq!(escrow.get_invoice(&id).status, Status::Funded);
    assert_eq!(token.balance(&fx.contract_id), AMOUNT);
    assert_eq!(token.balance(&fx.recipient), 0);
}

#[test]
fn claim_with_correct_code_pays_seller_not_caller() {
    let env = Env::default();
    let fx = setup(&env);
    let escrow = client(&env, &fx);
    let token = token_client(&env, &fx);
    let id = create(&env, &fx);

    // Claiming before funding fails even with the right preimage.
    assert_eq!(
        escrow.try_claim_invoice(&fx.buyer, &id, &preimage(&env), &fx.seller),
        Err(Ok(Error::InvalidStatus))
    );

    escrow.fund_invoice(&fx.buyer, &id);
    escrow.claim_invoice(&fx.buyer, &id, &preimage(&env), &fx.seller);

    assert_eq!(escrow.get_invoice(&id).status, Status::Claimed);
    assert_eq!(token.balance(&fx.seller), AMOUNT);
    assert_eq!(token.balance(&fx.recipient), 0); // caller/bystander gets nothing
    assert_eq!(token.balance(&fx.contract_id), 0);

    // Terminal: no second claim, no refund after claim.
    assert_eq!(
        escrow.try_claim_invoice(&fx.buyer, &id, &preimage(&env), &fx.seller),
        Err(Ok(Error::InvalidStatus))
    );
    env.ledger().set_timestamp(NOW + 7_200);
    assert_eq!(
        escrow.try_refund_invoice(&fx.buyer, &id),
        Err(Ok(Error::InvalidStatus))
    );
}

#[test]
fn claim_with_wrong_seller_address_fails() {
    let env = Env::default();
    let fx = setup(&env);
    let escrow = client(&env, &fx);
    let token = token_client(&env, &fx);
    let id = create(&env, &fx);
    escrow.fund_invoice(&fx.buyer, &id);
    assert_eq!(
        escrow.try_claim_invoice(&fx.buyer, &id, &preimage(&env), &fx.recipient),
        Err(Ok(Error::InvalidSeller))
    );
    assert_eq!(escrow.get_invoice(&id).status, Status::Funded);
    assert_eq!(token.balance(&fx.contract_id), AMOUNT);
    assert_eq!(token.balance(&fx.recipient), 0);
}

#[test]
fn auto_release_only_after_marked_delivery_check_window() {
    let env = Env::default();
    let fx = setup(&env);
    let escrow = client(&env, &fx);
    let token = token_client(&env, &fx);
    let id = create(&env, &fx);
    escrow.fund_invoice(&fx.buyer, &id);
    assert_eq!(escrow.try_auto_release_invoice(&id, &fx.seller), Err(Ok(Error::AutoReleaseTooEarly)));
    // Past delivery deadline with no mark: still no auto pay.
    env.ledger().set_timestamp(NOW + 3_600);
    assert_eq!(escrow.try_auto_release_invoice(&id, &fx.seller), Err(Ok(Error::AutoReleaseTooEarly)));
    // Marked in time on a second invoice, silence after check pays.
    let id2 = create(&env, &fx);
    escrow.fund_invoice(&fx.buyer, &id2);
    let deadline = escrow.mark_delivered(&id2, &preimage(&env), &None);
    env.ledger().set_timestamp(deadline - 1);
    assert_eq!(escrow.try_auto_release_invoice(&id2, &fx.seller), Err(Ok(Error::AutoReleaseTooEarly)));
    env.ledger().set_timestamp(deadline);
    assert_eq!(escrow.try_auto_release_invoice(&id2, &fx.recipient), Err(Ok(Error::InvalidSeller)));
    escrow.auto_release_invoice(&id2, &fx.seller);
    assert_eq!(escrow.get_invoice(&id2).status, Status::Claimed);
    assert_eq!(token.balance(&fx.seller), AMOUNT);
}

#[test]
fn refund_locked_until_delivery_deadline_missed() {
    let env = Env::default();
    let fx = setup(&env);
    let escrow = client(&env, &fx);
    let token = token_client(&env, &fx);
    let id = create(&env, &fx);
    escrow.fund_invoice(&fx.buyer, &id);
    // Instant refund after pay blocked, even at deadline minus 1.
    assert_eq!(escrow.try_refund_invoice(&fx.buyer, &id), Err(Ok(Error::RefundTooEarly)));
    env.ledger().set_timestamp(NOW + 3_599);
    assert_eq!(escrow.try_refund_invoice(&fx.buyer, &id), Err(Ok(Error::RefundTooEarly)));
    // Only buyer can refund once unlocked.
    env.ledger().set_timestamp(NOW + 3_600);
    assert_eq!(escrow.try_refund_invoice(&fx.seller, &id), Err(Ok(Error::BuyerMismatch)));
    // Seller cannot mark late to restart clock.
    assert_eq!(escrow.try_mark_delivered(&id, &preimage(&env), &None), Err(Ok(Error::AlreadyDelivered)));
    escrow.refund_invoice(&fx.buyer, &id);
    assert_eq!(escrow.get_invoice(&id).status, Status::Refunded);
    assert_eq!(token.balance(&fx.buyer), BUYER_BALANCE);
    assert_eq!(token.balance(&fx.contract_id), 0);
}

#[test]
fn refund_after_check_window_too_late() {
    let env = Env::default();
    let fx = setup(&env);
    let escrow = client(&env, &fx);
    let id = create(&env, &fx);
    escrow.fund_invoice(&fx.buyer, &id);
    let deadline = escrow.mark_delivered(&id, &preimage(&env), &None);
    env.ledger().set_timestamp(deadline);
    assert_eq!(escrow.try_refund_invoice(&fx.buyer, &id), Err(Ok(Error::RefundTooLate)));
}

#[test]
fn seller_cannot_release_own_invoice_direct_fund() {
    let env = Env::default();
    let fx = setup(&env);
    let escrow = client(&env, &fx);
    let token = token_client(&env, &fx);
    let id = create(&env, &fx);
    escrow.fund_invoice(&fx.buyer, &id);
    // Seller knows the code but is not the recorded buyer: rejected.
    assert_eq!(
        escrow.try_claim_invoice(&fx.seller, &id, &preimage(&env), &fx.seller),
        Err(Ok(Error::BuyerMismatch))
    );
    // A bystander with the code is also rejected.
    assert_eq!(
        escrow.try_claim_invoice(&fx.recipient, &id, &preimage(&env), &fx.seller),
        Err(Ok(Error::BuyerMismatch))
    );
    assert_eq!(escrow.get_invoice(&id).status, Status::Funded);
    assert_eq!(token.balance(&fx.contract_id), AMOUNT);
    // Buyer release works.
    escrow.claim_invoice(&fx.buyer, &id, &preimage(&env), &fx.seller);
    assert_eq!(token.balance(&fx.seller), AMOUNT);
}

#[test]
fn seller_cannot_release_own_invoice_muxed_credit() {
    let env = Env::default();
    let fx = setup(&env);
    let escrow = client(&env, &fx);
    let token = token_client(&env, &fx);
    let id = create(&env, &fx);
    token.transfer(&fx.buyer, &fx.contract_id, &AMOUNT);
    escrow.admin_credit_muxed_payment(&id, &fx.buyer);
    assert_eq!(
        escrow.try_claim_invoice(&fx.seller, &id, &preimage(&env), &fx.seller),
        Err(Ok(Error::BuyerMismatch))
    );
    assert_eq!(escrow.get_invoice(&id).status, Status::Funded);
    escrow.claim_invoice(&fx.buyer, &id, &preimage(&env), &fx.seller);
    assert_eq!(token.balance(&fx.seller), AMOUNT);
    assert_eq!(token.balance(&fx.contract_id), 0);
}

#[test]
fn muxed_payment_needs_admin_credit_before_claim() {
    let env = Env::default();
    let fx = setup(&env);
    let escrow = client(&env, &fx);
    let token = token_client(&env, &fx);
    let id = create(&env, &fx);

    // Simulate the buyer paying the muxed address M(contract, id): on the
    // ledger this is a plain SAC transfer to the contract whose event
    // carries to_muxed_id == id. The contract is not invoked, so the
    // invoice must still read Open and must not be claimable yet.
    token.transfer(&fx.buyer, &fx.contract_id, &AMOUNT);
    assert_eq!(escrow.get_invoice(&id).status, Status::Open);
    assert_eq!(
        escrow.try_claim_invoice(&fx.buyer, &id, &preimage(&env), &fx.seller),
        Err(Ok(Error::InvalidStatus))
    );

    // Admin attests to the observed muxed payment; now it can be claimed.
    escrow.admin_credit_muxed_payment(&id, &fx.buyer);
    let invoice = escrow.get_invoice(&id);
    assert_eq!(invoice.status, Status::Funded);
    assert_eq!(invoice.buyer, Some(fx.buyer.clone()));

    escrow.claim_invoice(&fx.buyer, &id, &preimage(&env), &fx.seller);
    assert_eq!(token.balance(&fx.seller), AMOUNT);
    assert_eq!(token.balance(&fx.recipient), 0); // caller/bystander gets nothing
    assert_eq!(token.balance(&fx.contract_id), 0);
}

#[test]
fn second_buyer_cannot_double_fund() {
    let env = Env::default();
    let fx = setup(&env);
    let escrow = client(&env, &fx);
    let token = token_client(&env, &fx);
    let id = create(&env, &fx);
    escrow.fund_invoice(&fx.buyer, &id);
    // A different buyer in another browser must not pay again.
    assert_eq!(
        escrow.try_fund_invoice(&fx.recipient, &id),
        Err(Ok(Error::InvalidStatus))
    );
    // Admin muxed credit also cannot re-fund a funded invoice.
    assert_eq!(
        escrow.try_admin_credit_muxed_payment(&id, &fx.recipient),
        Err(Ok(Error::InvalidStatus))
    );
    assert_eq!(token.balance(&fx.contract_id), AMOUNT);
    assert_eq!(escrow.get_invoice(&id).buyer, Some(fx.buyer.clone()));
}

#[test]
fn mark_delivered_shrinks_refund_window() {
    let env = Env::default();
    let fx = setup(&env);
    let escrow = client(&env, &fx);
    let token = token_client(&env, &fx);
    // 30 day window invoice
    let id = random_id();
    escrow.create_invoice(&id, &seller_commitment(&env, &fx), &AMOUNT, &commitment(&env), &(30*24*3600), &watcher_payload(&env));
    // cannot mark before funded
    assert_eq!(escrow.try_mark_delivered(&id, &preimage(&env), &None), Err(Ok(Error::InvalidStatus)));
    escrow.fund_invoice(&fx.buyer, &id);
    // wrong code rejected
    assert_eq!(escrow.try_mark_delivered(&id, &Bytes::from_slice(&env, b"wrong"), &None), Err(Ok(Error::InvalidPreimage)));
    env.ledger().set_timestamp(NOW + 3600);
    let proof = BytesN::from_array(&env, &env.crypto().sha256(&Bytes::from_slice(&env, b"tracking-123")).to_array());
    let deadline = escrow.mark_delivered(&id, &preimage(&env), &Some(proof.clone()));
    assert_eq!(deadline, NOW + 3600 + 24*3600);
    let inv = escrow.get_invoice(&id);
    assert_eq!(inv.delivered_at, Some(NOW+3600));
    assert_eq!(inv.delivery_proof, Some(proof));
    assert_eq!(inv.release_after, Some(deadline));
    // once only
    assert_eq!(escrow.try_mark_delivered(&id, &preimage(&env), &None), Err(Ok(Error::AlreadyDelivered)));
    // refund still works inside check window
    escrow.refund_invoice(&fx.buyer, &id);
    assert_eq!(token.balance(&fx.buyer), BUYER_BALANCE);
}

#[test]
fn after_check_window_refund_closes_auto_pays_seller() {
    let env = Env::default();
    let fx = setup(&env);
    let escrow = client(&env, &fx);
    let token = token_client(&env, &fx);
    let id = random_id();
    escrow.create_invoice(&id, &seller_commitment(&env, &fx), &AMOUNT, &commitment(&env), &(30*24*3600), &watcher_payload(&env));
    escrow.fund_invoice(&fx.buyer, &id);
    let deadline = escrow.mark_delivered(&id, &preimage(&env), &None);
    env.ledger().set_timestamp(deadline);
    assert_eq!(escrow.try_refund_invoice(&fx.buyer, &id), Err(Ok(Error::RefundTooLate)));
    escrow.auto_release_invoice(&id, &fx.seller);
    assert_eq!(token.balance(&fx.seller), AMOUNT);
}

#[test]
fn digital_download_closes_refund() {
    let env = Env::default();
    let fx = setup(&env);
    let escrow = client(&env, &fx);
    let token = token_client(&env, &fx);
    let id = create(&env, &fx);
    let fh = BytesN::from_array(&env, &env.crypto().sha256(&Bytes::from_slice(&env, b"logo-file")).to_array());
    // wrong code cannot attach
    assert_eq!(escrow.try_attach_file_hash(&id, &Bytes::from_slice(&env, b"wrong"), &fh), Err(Ok(Error::InvalidPreimage)));
    escrow.attach_file_hash(&id, &preimage(&env), &fh);
    escrow.fund_invoice(&fx.buyer, &id);
    // attach after funding rejected
    assert_eq!(escrow.try_attach_file_hash(&id, &preimage(&env), &fh), Err(Ok(Error::InvalidStatus)));
    // wrong hash / wrong buyer rejected
    let bad = BytesN::from_array(&env, &env.crypto().sha256(&Bytes::from_slice(&env, b"other")).to_array());
    assert_eq!(escrow.try_confirm_download(&fx.buyer, &id, &bad), Err(Ok(Error::InvalidFileHash)));
    assert_eq!(escrow.try_confirm_download(&fx.seller, &id, &fh), Err(Ok(Error::BuyerMismatch)));
    escrow.confirm_download(&fx.buyer, &id, &fh);
    assert!(escrow.get_invoice(&id).downloaded_at.is_some());
    // refund closed even inside check window
    assert_eq!(escrow.try_refund_invoice(&fx.buyer, &id), Err(Ok(Error::AlreadyDownloaded)));
    // double confirm rejected, release still pays seller
    assert_eq!(escrow.try_confirm_download(&fx.buyer, &id, &fh), Err(Ok(Error::AlreadyDownloaded)));
    escrow.claim_invoice(&fx.buyer, &id, &preimage(&env), &fx.seller);
    assert_eq!(token.balance(&fx.seller), AMOUNT);
}


#[test]
fn watcher_payload_and_index_are_stored_without_plaintext_seller() {
    let env = Env::default();
    let fx = setup(&env);
    let escrow = client(&env, &fx);
    let first = create(&env, &fx);
    let second = create(&env, &fx);
    assert_eq!(escrow.watch_count(), 2);
    let page = escrow.watch_page(&0, &50);
    assert_eq!(page.len(), 2);
    assert_eq!(page.get(0).unwrap().invoice_id, first);
    assert_eq!(page.get(1).unwrap().invoice_id, second);
    assert_eq!(page.get(0).unwrap().watcher_payload, watcher_payload(&env));
    assert_eq!(escrow.watch_page(&1, &1).len(), 1);
    assert_eq!(escrow.watch_page(&2, &50).len(), 0);
    // Duplicate creation cannot add a second watcher row.
    assert_eq!(
        escrow.try_create_invoice(&first, &seller_commitment(&env, &fx), &AMOUNT, &commitment(&env), &3_600, &watcher_payload(&env)),
        Err(Ok(Error::InvoiceExists))
    );
    assert_eq!(escrow.watch_count(), 2);
    // Fake / malformed ciphertext shapes are rejected at creation.
    assert_eq!(
        escrow.try_create_invoice(&random_id(), &seller_commitment(&env, &fx), &AMOUNT, &commitment(&env), &3_600, &Bytes::from_slice(&env, b"seller-in-plaintext")),
        Err(Ok(Error::InvalidWatcherPayload))
    );
    let mut wrong_version = [0u8; 117];
    wrong_version[0] = 2;
    assert_eq!(
        escrow.try_create_invoice(&random_id(), &seller_commitment(&env, &fx), &AMOUNT, &commitment(&env), &3_600, &Bytes::from_slice(&env, &wrong_version)),
        Err(Ok(Error::InvalidWatcherPayload))
    );
}
