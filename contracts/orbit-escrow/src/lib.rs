//! OrbitEscrow — proof-gated bounty escrow for AI agents on Stellar.
//!
//! The problem: an AI agent (or any remote worker) does a task for a payer
//! who is a stranger. Paying up-front risks a no-show; paying on delivery
//! risks ghosting — the payer takes the work and never releases funds.
//! Classic escrow fixes the first risk and keeps the second.
//!
//! OrbitEscrow fixes both:
//!   1. The payer locks SEP-41 tokens (e.g. XLM via its Stellar Asset
//!      Contract) in this contract, committing to a `task_hash`
//!      (SHA-256 of the task spec) and a proof deadline.
//!   2. The worker submits a `proof_hash` (SHA-256 of the deliverable)
//!      before the deadline. The hash is the on-chain receipt of *what*
//!      was delivered and *when*.
//!   3. The payer approves -> funds release to the worker. If the payer
//!      stays silent past the review window, **anyone** can trigger
//!      `auto_release` — silence counts as approval, so a worker can
//!      never be ghosted after delivering.
//!   4. If no proof arrives by the deadline, **anyone** can trigger
//!      `refund` — funds return to the payer. The payer cannot cancel
//!      early, so the worker can start work trusting the lock.
//!   5. Optional arbiter: either party may `dispute` during the review
//!      window; the arbiter `resolve`s with a basis-point split.
//!
//! Every transition emits an event and updates a small on-chain
//! reputation record (completed / refunded / disputes per address), so
//! agents can price counterparty risk before accepting a bounty.
//!
//! There is no admin, no fee, and no upgrade key: the contract only ever
//! moves escrowed funds to the payer, the worker, or split between them.

#![no_std]

use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contracttype, token, Address, BytesN, Env,
};

/// Minimum review window (seconds). Production bounties should use days;
/// the floor exists so demos/tests can exercise auto-release quickly.
pub const MIN_REVIEW_WINDOW: u64 = 30;
/// Maximum review window: 30 days.
pub const MAX_REVIEW_WINDOW: u64 = 30 * 24 * 60 * 60;
/// Maximum time a payer may lock funds awaiting proof: 365 days.
pub const MAX_PROOF_HORIZON: u64 = 365 * 24 * 60 * 60;

/// Persistent-entry TTL bump (ledgers, ~5s each): keep escrows and
/// reputation records alive well past any single bounty's lifetime.
const TTL_THRESHOLD: u32 = 100_000;
const TTL_EXTEND_TO: u32 = 200_000;

#[contracterror]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum Error {
    NotFound = 1,
    InvalidAmount = 2,
    InvalidDeadline = 3,
    InvalidReviewWindow = 4,
    SameParty = 5,
    BadStatus = 6,
    TooEarly = 7,
    TooLate = 8,
    NoArbiter = 9,
    NotParty = 10,
    InvalidBps = 11,
    ZeroHash = 12,
    Overflow = 13,
}

#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Status {
    /// Funds locked, waiting for proof.
    Funded = 0,
    /// Proof submitted, inside the review window.
    ProofSubmitted = 1,
    /// Paid out in full to the worker (approve or auto-release).
    Released = 2,
    /// Returned in full to the payer (proof deadline missed).
    Refunded = 3,
    /// Frozen pending arbiter decision.
    Disputed = 4,
    /// Split by the arbiter.
    Resolved = 5,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Escrow {
    pub payer: Address,
    pub worker: Address,
    pub arbiter: Option<Address>,
    /// SEP-41 token contract (e.g. the XLM Stellar Asset Contract).
    pub token: Address,
    /// Amount in the token's smallest unit (stroops for XLM).
    pub amount: i128,
    /// SHA-256 of the task specification the payer committed to.
    pub task_hash: BytesN<32>,
    /// SHA-256 of the deliverable, set by `submit_proof`.
    pub proof_hash: Option<BytesN<32>>,
    pub created_at: u64,
    /// Unix seconds; proof must land at or before this time.
    pub proof_deadline: u64,
    /// Seconds the payer has to approve/dispute after proof lands.
    pub review_window: u64,
    /// Unix seconds when proof was submitted (0 until then).
    pub proof_at: u64,
    pub status: Status,
}

/// Per-address track record. `completed` = bounties paid in full to this
/// address as worker; `refunded` = bounties returned in full to this
/// address as payer; `disputes` = disputes this address was party to.
#[contracttype]
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub struct Reputation {
    pub completed: u32,
    pub refunded: u32,
    pub disputes: u32,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
enum DataKey {
    NextId,
    Escrow(u64),
    Reputation(Address),
}

// --- Events (typed, part of the contract spec for indexers/agents) -------

#[contractevent]
pub struct Created {
    #[topic]
    pub id: u64,
    pub payer: Address,
    pub worker: Address,
    pub amount: i128,
}

#[contractevent]
pub struct ProofSubmitted {
    #[topic]
    pub id: u64,
    pub worker: Address,
}

#[contractevent]
pub struct Released {
    #[topic]
    pub id: u64,
    pub amount: i128,
    /// true when released by silence-is-approval, false on payer approve.
    pub auto: bool,
}

#[contractevent]
pub struct Refunded {
    #[topic]
    pub id: u64,
    pub amount: i128,
}

#[contractevent]
pub struct Disputed {
    #[topic]
    pub id: u64,
    pub caller: Address,
}

#[contractevent]
pub struct Resolved {
    #[topic]
    pub id: u64,
    pub worker_bps: u32,
}

#[contract]
pub struct OrbitEscrow;

#[contractimpl]
impl OrbitEscrow {
    /// Lock `amount` of `token` for `worker`. Returns the escrow id.
    ///
    /// The payer authorizes both this call and the token transfer into
    /// the contract. There is deliberately no payer cancel: once locked,
    /// funds leave only via release, auto-release, refund-after-deadline,
    /// or arbiter resolution.
    #[allow(clippy::too_many_arguments)]
    pub fn create(
        env: Env,
        payer: Address,
        worker: Address,
        arbiter: Option<Address>,
        token: Address,
        amount: i128,
        task_hash: BytesN<32>,
        proof_deadline: u64,
        review_window: u64,
    ) -> Result<u64, Error> {
        payer.require_auth();

        if amount <= 0 {
            return Err(Error::InvalidAmount);
        }
        if payer == worker {
            return Err(Error::SameParty);
        }
        if let Some(a) = &arbiter {
            if *a == payer || *a == worker {
                return Err(Error::SameParty);
            }
        }
        if task_hash == BytesN::from_array(&env, &[0u8; 32]) {
            return Err(Error::ZeroHash);
        }
        let now = env.ledger().timestamp();
        if proof_deadline <= now || proof_deadline > now + MAX_PROOF_HORIZON {
            return Err(Error::InvalidDeadline);
        }
        if !(MIN_REVIEW_WINDOW..=MAX_REVIEW_WINDOW).contains(&review_window) {
            return Err(Error::InvalidReviewWindow);
        }

        let id: u64 = env.storage().instance().get(&DataKey::NextId).unwrap_or(0);
        let escrow = Escrow {
            payer: payer.clone(),
            worker: worker.clone(),
            arbiter,
            token: token.clone(),
            amount,
            task_hash,
            proof_hash: None,
            created_at: now,
            proof_deadline,
            review_window,
            proof_at: 0,
            status: Status::Funded,
        };
        // Effects before interaction: if the transfer fails the whole
        // transaction reverts, so no unfunded escrow can persist.
        save_escrow(&env, id, &escrow);
        env.storage().instance().set(&DataKey::NextId, &(id + 1));
        env.storage()
            .instance()
            .extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);

        token::Client::new(&env, &token).transfer(&payer, env.current_contract_address(), &amount);

        Created {
            id,
            payer,
            worker,
            amount,
        }
        .publish(&env);
        Ok(id)
    }

    /// Worker commits the deliverable hash. Starts the review window.
    pub fn submit_proof(
        env: Env,
        id: u64,
        worker: Address,
        proof_hash: BytesN<32>,
    ) -> Result<(), Error> {
        worker.require_auth();
        let mut escrow = load_escrow(&env, id)?;
        if escrow.worker != worker {
            return Err(Error::NotParty);
        }
        if escrow.status != Status::Funded {
            return Err(Error::BadStatus);
        }
        if proof_hash == BytesN::from_array(&env, &[0u8; 32]) {
            return Err(Error::ZeroHash);
        }
        let now = env.ledger().timestamp();
        if now > escrow.proof_deadline {
            return Err(Error::TooLate);
        }
        escrow.proof_hash = Some(proof_hash);
        escrow.proof_at = now;
        escrow.status = Status::ProofSubmitted;
        save_escrow(&env, id, &escrow);
        ProofSubmitted { id, worker }.publish(&env);
        Ok(())
    }

    /// Payer approves the proof: full amount to the worker.
    pub fn approve(env: Env, id: u64, payer: Address) -> Result<(), Error> {
        payer.require_auth();
        let mut escrow = load_escrow(&env, id)?;
        if escrow.payer != payer {
            return Err(Error::NotParty);
        }
        if escrow.status != Status::ProofSubmitted {
            return Err(Error::BadStatus);
        }
        escrow.status = Status::Released;
        save_escrow(&env, id, &escrow);
        pay(&env, &escrow, &escrow.worker.clone(), escrow.amount);
        bump_reputation(&env, &escrow.worker.clone(), |r| r.completed += 1);
        Released {
            id,
            amount: escrow.amount,
            auto: false,
        }
        .publish(&env);
        Ok(())
    }

    /// Silence-is-approval: after the review window, anyone (typically
    /// the worker's agent, or a keeper) releases funds to the worker.
    /// No authorization needed — the outcome is fully determined by state.
    pub fn auto_release(env: Env, id: u64) -> Result<(), Error> {
        let mut escrow = load_escrow(&env, id)?;
        if escrow.status != Status::ProofSubmitted {
            return Err(Error::BadStatus);
        }
        let now = env.ledger().timestamp();
        if now < escrow.proof_at + escrow.review_window {
            return Err(Error::TooEarly);
        }
        escrow.status = Status::Released;
        save_escrow(&env, id, &escrow);
        pay(&env, &escrow, &escrow.worker.clone(), escrow.amount);
        bump_reputation(&env, &escrow.worker.clone(), |r| r.completed += 1);
        Released {
            id,
            amount: escrow.amount,
            auto: true,
        }
        .publish(&env);
        Ok(())
    }

    /// No proof by the deadline: anyone returns funds to the payer.
    pub fn refund(env: Env, id: u64) -> Result<(), Error> {
        let mut escrow = load_escrow(&env, id)?;
        if escrow.status != Status::Funded {
            return Err(Error::BadStatus);
        }
        let now = env.ledger().timestamp();
        if now <= escrow.proof_deadline {
            return Err(Error::TooEarly);
        }
        escrow.status = Status::Refunded;
        save_escrow(&env, id, &escrow);
        pay(&env, &escrow, &escrow.payer.clone(), escrow.amount);
        bump_reputation(&env, &escrow.payer.clone(), |r| r.refunded += 1);
        Refunded {
            id,
            amount: escrow.amount,
        }
        .publish(&env);
        Ok(())
    }

    /// Either party freezes payout during the review window. Requires an
    /// arbiter to have been named at creation.
    pub fn dispute(env: Env, id: u64, caller: Address) -> Result<(), Error> {
        caller.require_auth();
        let mut escrow = load_escrow(&env, id)?;
        if caller != escrow.payer && caller != escrow.worker {
            return Err(Error::NotParty);
        }
        if escrow.status != Status::ProofSubmitted {
            return Err(Error::BadStatus);
        }
        if escrow.arbiter.is_none() {
            return Err(Error::NoArbiter);
        }
        let now = env.ledger().timestamp();
        if now >= escrow.proof_at + escrow.review_window {
            return Err(Error::TooLate);
        }
        escrow.status = Status::Disputed;
        save_escrow(&env, id, &escrow);
        bump_reputation(&env, &escrow.payer.clone(), |r| r.disputes += 1);
        bump_reputation(&env, &escrow.worker.clone(), |r| r.disputes += 1);
        Disputed { id, caller }.publish(&env);
        Ok(())
    }

    /// Arbiter splits the escrow: `worker_bps` basis points (0..=10_000)
    /// to the worker, the remainder back to the payer.
    pub fn resolve(env: Env, id: u64, worker_bps: u32) -> Result<(), Error> {
        let mut escrow = load_escrow(&env, id)?;
        let arbiter = escrow.arbiter.clone().ok_or(Error::NoArbiter)?;
        arbiter.require_auth();
        if escrow.status != Status::Disputed {
            return Err(Error::BadStatus);
        }
        if worker_bps > 10_000 {
            return Err(Error::InvalidBps);
        }
        let worker_amount = escrow
            .amount
            .checked_mul(worker_bps as i128)
            .ok_or(Error::Overflow)?
            / 10_000;
        let payer_amount = escrow.amount - worker_amount;

        escrow.status = Status::Resolved;
        save_escrow(&env, id, &escrow);
        if worker_amount > 0 {
            pay(&env, &escrow, &escrow.worker.clone(), worker_amount);
        }
        if payer_amount > 0 {
            pay(&env, &escrow, &escrow.payer.clone(), payer_amount);
        }
        if worker_bps == 10_000 {
            bump_reputation(&env, &escrow.worker.clone(), |r| r.completed += 1);
        }
        if worker_bps == 0 {
            bump_reputation(&env, &escrow.payer.clone(), |r| r.refunded += 1);
        }
        Resolved { id, worker_bps }.publish(&env);
        Ok(())
    }

    /// Read one escrow.
    pub fn get(env: Env, id: u64) -> Result<Escrow, Error> {
        load_escrow(&env, id)
    }

    /// Total escrows ever created (ids are 0..count).
    pub fn count(env: Env) -> u64 {
        env.storage().instance().get(&DataKey::NextId).unwrap_or(0)
    }

    /// Track record for an address (zeros if never seen).
    pub fn reputation(env: Env, who: Address) -> Reputation {
        env.storage()
            .persistent()
            .get(&DataKey::Reputation(who))
            .unwrap_or_default()
    }

    pub fn version(_env: Env) -> u32 {
        1
    }
}

fn load_escrow(env: &Env, id: u64) -> Result<Escrow, Error> {
    env.storage()
        .persistent()
        .get(&DataKey::Escrow(id))
        .ok_or(Error::NotFound)
}

fn save_escrow(env: &Env, id: u64, escrow: &Escrow) {
    let key = DataKey::Escrow(id);
    env.storage().persistent().set(&key, escrow);
    env.storage()
        .persistent()
        .extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);
}

fn pay(env: &Env, escrow: &Escrow, to: &Address, amount: i128) {
    token::Client::new(env, &escrow.token).transfer(&env.current_contract_address(), to, &amount);
}

fn bump_reputation<F: FnOnce(&mut Reputation)>(env: &Env, who: &Address, f: F) {
    let key = DataKey::Reputation(who.clone());
    let mut rep: Reputation = env.storage().persistent().get(&key).unwrap_or_default();
    f(&mut rep);
    env.storage().persistent().set(&key, &rep);
    env.storage()
        .persistent()
        .extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);
}

mod test;
