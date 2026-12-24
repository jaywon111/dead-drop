//! Unit tests against the Soroban test host with a mock Stellar Asset
//! Contract. All authorizations are mocked (`mock_all_auths`), so these
//! tests verify state transitions, balances, and error codes — they do NOT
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

/// Create an invoice refundable one hour from `NOW`, random style id.
fn create(env: &Env, fx: &Fixture) -> u64 {
    let id = random_id();
    client(env, fx).create_invoice(
        &id,
        &seller_commitment(env, fx),
        &AMOUNT,
        &commitment(env),
        &(NOW + 3_600),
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
    assert_eq!(invoice.refund_after, NOW + 3_600);
    assert_eq!(invoice.status, Status::Open);
    assert_eq!(invoice.created_at, NOW);
    assert_eq!(escrow.token(), fx.token_id);
    assert_eq!(escrow.admin(), fx.admin);

    // Duplicate id and id 0 rejected.
    assert_eq!(
        escrow.try_create_invoice(&id, &seller_commitment(&env, &fx), &AMOUNT, &commitment(&env), &(NOW + 3_600)),
        Err(Ok(Error::InvoiceExists))
    );
    assert_eq!(
        escrow.try_create_invoice(&0, &seller_commitment(&env, &fx), &AMOUNT, &commitment(&env), &(NOW + 3_600)),
        Err(Ok(Error::InvalidId))
    );
}

#[test]
fn create_invoice_rejects_bad_amount_and_past_refund_time() {
    let env = Env::default();
    let fx = setup(&env);
    let escrow = client(&env, &fx);

    assert_eq!(
        escrow.try_create_invoice(&random_id(), &seller_commitment(&env, &fx), &0, &commitment(&env), &(NOW + 3_600)),
        Err(Ok(Error::InvalidAmount))
    );
    assert_eq!(
        escrow.try_create_invoice(&random_id(), &seller_commitment(&env, &fx), &-5, &commitment(&env), &(NOW + 3_600)),
        Err(Ok(Error::InvalidAmount))
    );
    assert_eq!(
        escrow.try_create_invoice(&random_id(), &seller_commitment(&env, &fx), &AMOUNT, &commitment(&env), &NOW),
        Err(Ok(Error::InvalidRefundTime))
    );
    // Too short: under 10 minutes.
    assert_eq!(
        escrow.try_create_invoice(&random_id(), &seller_commitment(&env, &fx), &AMOUNT, &commitment(&env), &(NOW + 599)),
        Err(Ok(Error::InvalidRefundTime))
    );
    // Exactly 10 minutes is allowed.
    assert!(escrow
        .try_create_invoice(&random_id(), &seller_commitment(&env, &fx), &AMOUNT, &commitment(&env), &(NOW + 600))
        .is_ok());
    // Too long: over 30 days. Crazy lockups are rejected.
    assert_eq!(
        escrow.try_create_invoice(&random_id(), &seller_commitment(&env, &fx), &AMOUNT, &commitment(&env), &(NOW + 30 * 24 * 3_600 + 1)),
        Err(Ok(Error::InvalidRefundTime))
    );
    // Exactly 30 days is allowed.
    assert!(escrow
        .try_create_invoice(&random_id(), &seller_commitment(&env, &fx), &AMOUNT, &commitment(&env), &(NOW + 30 * 24 * 3_600))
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
    env.ledger().set_timestamp(NOW + 3_600);
    assert_eq!(
        escrow.try_fund_invoice(&fx.buyer, &id),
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
        escrow.try_refund_invoice(&id),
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
fn refund_before_timelock_fails() {
    let env = Env::default();
    let fx = setup(&env);
    let escrow = client(&env, &fx);
    let id = create(&env, &fx);
    escrow.fund_invoice(&fx.buyer, &id);

    assert_eq!(
        escrow.try_refund_invoice(&id),
        Err(Ok(Error::RefundTooEarly))
    );
    env.ledger().set_timestamp(NOW + 3_599);
    assert_eq!(
        escrow.try_refund_invoice(&id),
        Err(Ok(Error::RefundTooEarly))
    );
    assert_eq!(escrow.get_invoice(&id).status, Status::Funded);
}

#[test]
fn refund_after_timelock_returns_funds_to_buyer() {
    let env = Env::default();
    let fx = setup(&env);
    let escrow = client(&env, &fx);
    let token = token_client(&env, &fx);
    let id = create(&env, &fx);
    escrow.fund_invoice(&fx.buyer, &id);
    assert_eq!(token.balance(&fx.buyer), BUYER_BALANCE - AMOUNT);

    // Boundary: refund is allowed exactly at refund_after.
    env.ledger().set_timestamp(NOW + 3_600);
    escrow.refund_invoice(&id);

    assert_eq!(escrow.get_invoice(&id).status, Status::Refunded);
    assert_eq!(token.balance(&fx.buyer), BUYER_BALANCE);
    assert_eq!(token.balance(&fx.contract_id), 0);

    // Terminal: no second refund, no claim after refund.
    assert_eq!(
        escrow.try_refund_invoice(&id),
        Err(Ok(Error::InvalidStatus))
    );
    assert_eq!(
        escrow.try_claim_invoice(&fx.buyer, &id, &preimage(&env), &fx.seller),
        Err(Ok(Error::InvalidStatus))
    );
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
