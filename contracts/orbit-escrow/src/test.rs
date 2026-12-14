#![cfg(test)]

use super::*;
use soroban_sdk::testutils::{Address as _, Ledger as _};
use soroban_sdk::{token, Address, BytesN, Env};

const NOW: u64 = 1_700_000_000;
const AMOUNT: i128 = 100_000_000; // 10 XLM in stroops

struct Fixture {
    env: Env,
    client: OrbitEscrowClient<'static>,
    token: Address,
    payer: Address,
    worker: Address,
    arbiter: Address,
}

fn setup() -> Fixture {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().with_mut(|li| li.timestamp = NOW);

    let contract_id = env.register(OrbitEscrow, ());
    let client = OrbitEscrowClient::new(&env, &contract_id);

    // Real Stellar Asset Contract as the escrowed token, like XLM on-chain.
    let token_admin = Address::generate(&env);
    let sac = env.register_stellar_asset_contract_v2(token_admin);
    let token = sac.address();

    let payer = Address::generate(&env);
    let worker = Address::generate(&env);
    let arbiter = Address::generate(&env);
    token::StellarAssetClient::new(&env, &token).mint(&payer, &(AMOUNT * 10));

    Fixture {
        env,
        client,
        token,
        payer,
        worker,
        arbiter,
    }
}

fn hash(env: &Env, byte: u8) -> BytesN<32> {
    BytesN::from_array(env, &[byte; 32])
}

fn balance(f: &Fixture, who: &Address) -> i128 {
    token::Client::new(&f.env, &f.token).balance(who)
}

fn create_default(f: &Fixture, with_arbiter: bool) -> u64 {
    f.client.create(
        &f.payer,
        &f.worker,
        &if with_arbiter {
            Some(f.arbiter.clone())
        } else {
            None
        },
        &f.token,
        &AMOUNT,
        &hash(&f.env, 1),
        &(NOW + 3600),
        &600,
    )
}

#[test]
fn happy_path_create_proof_approve() {
    let f = setup();
    let payer_before = balance(&f, &f.payer);

    let id = create_default(&f, false);
    assert_eq!(id, 0);
    assert_eq!(f.client.count(), 1);
    assert_eq!(balance(&f, &f.payer), payer_before - AMOUNT);
    assert_eq!(f.client.get(&id).status, Status::Funded);

    f.client.submit_proof(&id, &f.worker, &hash(&f.env, 2));
    let escrow = f.client.get(&id);
    assert_eq!(escrow.status, Status::ProofSubmitted);
    assert_eq!(escrow.proof_hash, Some(hash(&f.env, 2)));
    assert_eq!(escrow.proof_at, NOW);

    f.client.approve(&id, &f.payer);
    assert_eq!(f.client.get(&id).status, Status::Released);
    assert_eq!(balance(&f, &f.worker), AMOUNT);
    assert_eq!(f.client.reputation(&f.worker).completed, 1);

    // Double release must fail.
    assert!(f.client.try_approve(&id, &f.payer).is_err());
    assert!(f.client.try_auto_release(&id).is_err());
}

#[test]
fn silence_is_approval_auto_release() {
    let f = setup();
    let id = create_default(&f, false);
    f.client.submit_proof(&id, &f.worker, &hash(&f.env, 2));

    // Too early: review window (600s) has not elapsed.
    assert!(f.client.try_auto_release(&id).is_err());

    f.env.ledger().with_mut(|li| li.timestamp = NOW + 600);
    // Anyone may trigger it — here, no party authorizes at all.
    f.client.auto_release(&id);
    assert_eq!(f.client.get(&id).status, Status::Released);
    assert_eq!(balance(&f, &f.worker), AMOUNT);
    assert_eq!(f.client.reputation(&f.worker).completed, 1);
}

#[test]
fn refund_after_proof_deadline_only() {
    let f = setup();
    let payer_before = balance(&f, &f.payer);
    let id = create_default(&f, false);

    // Payer cannot claw funds back early.
    assert!(f.client.try_refund(&id).is_err());

    f.env.ledger().with_mut(|li| li.timestamp = NOW + 3601);
    f.client.refund(&id);
    assert_eq!(f.client.get(&id).status, Status::Refunded);
    assert_eq!(balance(&f, &f.payer), payer_before);
    assert_eq!(f.client.reputation(&f.payer).refunded, 1);
}

#[test]
fn proof_after_deadline_rejected() {
    let f = setup();
    let id = create_default(&f, false);
    f.env.ledger().with_mut(|li| li.timestamp = NOW + 3601);
    assert!(f
        .client
        .try_submit_proof(&id, &f.worker, &hash(&f.env, 2))
        .is_err());
}

#[test]
fn dispute_then_arbiter_split() {
    let f = setup();
    let payer_before = balance(&f, &f.payer);
    let id = create_default(&f, true);
    f.client.submit_proof(&id, &f.worker, &hash(&f.env, 2));

    f.client.dispute(&id, &f.payer);
    assert_eq!(f.client.get(&id).status, Status::Disputed);
    assert_eq!(f.client.reputation(&f.payer).disputes, 1);
    assert_eq!(f.client.reputation(&f.worker).disputes, 1);

    // Frozen: neither approve nor auto-release works while disputed,
    // even after the review window passes.
    f.env.ledger().with_mut(|li| li.timestamp = NOW + 10_000);
    assert!(f.client.try_approve(&id, &f.payer).is_err());
    assert!(f.client.try_auto_release(&id).is_err());

    // 70% to worker, 30% back to payer.
    f.client.resolve(&id, &7000);
    assert_eq!(f.client.get(&id).status, Status::Resolved);
    assert_eq!(balance(&f, &f.worker), AMOUNT * 70 / 100);
    assert_eq!(balance(&f, &f.payer), payer_before - AMOUNT * 70 / 100);
}

#[test]
fn dispute_requires_arbiter_and_party() {
    let f = setup();
    let id = create_default(&f, false);
    f.client.submit_proof(&id, &f.worker, &hash(&f.env, 2));
    // No arbiter named at creation.
    assert!(f.client.try_dispute(&id, &f.payer).is_err());

    let id2 = create_default(&f, true);
    f.client.submit_proof(&id2, &f.worker, &hash(&f.env, 3));
    // A stranger cannot dispute.
    let stranger = Address::generate(&f.env);
    assert!(f.client.try_dispute(&id2, &stranger).is_err());
}

#[test]
fn create_validation() {
    let f = setup();
    let task = hash(&f.env, 1);
    // Zero amount.
    assert!(f
        .client
        .try_create(
            &f.payer,
            &f.worker,
            &None,
            &f.token,
            &0,
            &task,
            &(NOW + 3600),
            &600
        )
        .is_err());
    // Payer == worker.
    assert!(f
        .client
        .try_create(
            &f.payer,
            &f.payer,
            &None,
            &f.token,
            &AMOUNT,
            &task,
            &(NOW + 3600),
            &600
        )
        .is_err());
    // Arbiter == worker.
    assert!(f
        .client
        .try_create(
            &f.payer,
            &f.worker,
            &Some(f.worker.clone()),
            &f.token,
            &AMOUNT,
            &task,
            &(NOW + 3600),
            &600
        )
        .is_err());
    // Deadline in the past.
    assert!(f
        .client
        .try_create(&f.payer, &f.worker, &None, &f.token, &AMOUNT, &task, &NOW, &600)
        .is_err());
    // Review window too short.
    assert!(f
        .client
        .try_create(
            &f.payer,
            &f.worker,
            &None,
            &f.token,
            &AMOUNT,
            &task,
            &(NOW + 3600),
            &5
        )
        .is_err());
    // Zero task hash.
    assert!(f
        .client
        .try_create(
            &f.payer,
            &f.worker,
            &None,
            &f.token,
            &AMOUNT,
            &hash(&f.env, 0),
            &(NOW + 3600),
            &600
        )
        .is_err());
    // Nothing was created by the failed calls.
    assert_eq!(f.client.count(), 0);
}

#[test]
fn unknown_id_and_wrong_party() {
    let f = setup();
    assert!(f.client.try_get(&99).is_err());
    let id = create_default(&f, false);
    // Only the named worker can submit proof.
    let stranger = Address::generate(&f.env);
    assert!(f
        .client
        .try_submit_proof(&id, &stranger, &hash(&f.env, 2))
        .is_err());
    // Only the payer can approve.
    f.client.submit_proof(&id, &f.worker, &hash(&f.env, 2));
    assert!(f.client.try_approve(&id, &f.worker).is_err());
}

#[test]
fn multiple_escrows_are_independent() {
    let f = setup();
    let a = create_default(&f, false);
    let b = create_default(&f, true);
    assert_eq!((a, b), (0, 1));
    assert_eq!(f.client.count(), 2);

    f.client.submit_proof(&a, &f.worker, &hash(&f.env, 2));
    f.client.approve(&a, &f.payer);
    assert_eq!(f.client.get(&a).status, Status::Released);
    assert_eq!(f.client.get(&b).status, Status::Funded);
}
