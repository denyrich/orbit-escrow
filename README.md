# OrbitEscrow — proof-gated bounty escrow for AI agents on Stellar

**Silence counts as approval.** OrbitEscrow is a Soroban smart contract plus an
agent-friendly CLI that lets a payer hire an AI agent (or any remote worker)
without either side trusting the other — and without the worker ever being
ghosted after delivering.

Built for **Stellar Hacks: Full Orbit** (Dec 2026). Testnet deployment below;
every demo step is a real transaction you can verify on the explorer.

## The problem

Agent payments shipped in 2026 (x402, MPP), but paying an agent for *work*
still has a trust gap:

- Pay up-front → the agent can no-show.
- Pay on delivery → the payer can take the work and never pay ("ghosting").
  Classic escrow keeps this second risk: release needs the payer's action.

## How OrbitEscrow fixes both sides

1. **Lock.** The payer creates an escrow: SEP-41 tokens (XLM via its Stellar
   Asset Contract by default, any SEP-41 token works) move into the contract,
   committed to a `task_hash` (SHA-256 of the task spec), a proof deadline,
   and a review window. There is **no payer cancel** — once locked, the
   worker can start work trusting the funds exist.
2. **Prove.** The worker submits a `proof_hash` (SHA-256 of the deliverable)
   before the deadline. The chain now holds a timestamped receipt of *what*
   was delivered and *when*.
3. **Release — or silence releases.** The payer approves and the worker is
   paid. If the payer stays silent past the review window, **anyone** can
   call `auto_release` (typically the worker's own agent). Ghosting pays out.
4. **Refund.** No proof by the deadline → anyone calls `refund`, funds return
   to the payer. The payer can't claw back early.
5. **Dispute (optional arbiter).** Either party can freeze payout during the
   review window; the arbiter named at creation resolves with a basis-point
   split (e.g. 7000 = 70% worker / 30% payer).

Every transition emits a typed contract event, and the contract keeps a
small on-chain **reputation** record per address (`completed` / `refunded` /
`disputes`), so agents can price counterparty risk before accepting a bounty.
There is no admin, no fee, and no upgrade key: funds only ever move to the
payer, the worker, or split between them.

## Live on Stellar testnet

| | |
|---|---|
| Contract | [`CC2QDORIEJLHUJBRXFVFIPAULTKNP7MNARW2VD63IR4AHO7X7ZX5HNYE`](https://stellar.expert/explorer/testnet/contract/CC2QDORIEJLHUJBRXFVFIPAULTKNP7MNARW2VD63IR4AHO7X7ZX5HNYE) |
| Network | Stellar testnet (Soroban RPC `https://soroban-testnet.stellar.org`) |
| Token in demo | XLM Stellar Asset Contract `CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC` |
| Payer (demo) | `GCV2W6SSNTWTQZ7AXME4UN7HZPVJ3SBGXJ2R5YSBC4KCV3JHCJUHCN35` |
| Worker (demo) | `GC66R5UOXCMHNS7H5M6LRPCQ3O5HI4DCEJDW3OSOK7GM465F42KFRIKF` |
| Arbiter (demo) | `GCT72AEBTG5J67IA4X3JLHSPQVHIW2YUMVDCFWKILAQ7UJ2OBF72OHHN` |

Demo run — four escrows, four outcomes, all verifiable:

| Escrow | Step | Transaction |
|---|---|---|
| #0 A · approve | create | [`831fec8190d7…`](https://stellar.expert/explorer/testnet/tx/831fec8190d7be7c2cc8a7d0ccdf7f4b54a53c82d9cb74e364792341dbdf63ce) |
| #0 A · approve | proof | [`0cd072ae362a…`](https://stellar.expert/explorer/testnet/tx/0cd072ae362a7b5eb28280d6c43410daf4bad03ed72b85fbce06f67382da18a2) |
| #0 A · approve | approve | [`fbaf5e2108bc…`](https://stellar.expert/explorer/testnet/tx/fbaf5e2108bc39f9dd026abcad3a989e588ad6bc4cbbb827e063cdafc59186ed) |
| #1 B · silence → auto-release | create | [`d49089b18cf0…`](https://stellar.expert/explorer/testnet/tx/d49089b18cf08bfeb1f5a3600c21073e9c7a8e4fc4b43faf1e453922921c3021) |
| #1 B · silence → auto-release | proof | [`15807d3e490f…`](https://stellar.expert/explorer/testnet/tx/15807d3e490f5b16493901e8a8a66421fa417daaf851d18ef376b192ccb90413) |
| #1 B · silence → auto-release | auto_release | [`e10ac676d43e…`](https://stellar.expert/explorer/testnet/tx/e10ac676d43eccc1f6bc9e1a34170fde06a8f7f97cd06676e00c2d858b66dc1a) |
| #2 C · deadline refund | create | [`66d691543b01…`](https://stellar.expert/explorer/testnet/tx/66d691543b015ae3ed1be32954b407dcf2ac34b96044f940cd993559e6f7d597) |
| #2 C · deadline refund | refund | [`4f8d62bc0747…`](https://stellar.expert/explorer/testnet/tx/4f8d62bc074707aa537fe1295344fffff4d862c3412baba718ca5eef84d2bc23) |
| #3 D · dispute → 70/30 split | create | [`bbd19104c44c…`](https://stellar.expert/explorer/testnet/tx/bbd19104c44c941eda0dbcd3f79ca962271ecb6a6e08c3a54fb948820e33915d) |
| #3 D · dispute → 70/30 split | proof | [`049213bbce5c…`](https://stellar.expert/explorer/testnet/tx/049213bbce5ccd63903dac9639ecaddd4719e28c790527516daf453c25441448) |
| #3 D · dispute → 70/30 split | dispute | [`aad1c0fcbf9c…`](https://stellar.expert/explorer/testnet/tx/aad1c0fcbf9c6fa81791bb41b96c62e7429c481097b07aa8e15ceff9e729b53e) |
| #3 D · dispute → 70/30 split | resolve_70_30 | [`781413d385af…`](https://stellar.expert/explorer/testnet/tx/781413d385afebeeff6e20698892e1a483cd4ad53cc482e3d51ca123d91f7364) |

Final states read back from the contract after the run: A `Released`, B `Released`, C `Refunded`, D `Resolved`.
Worker reputation after the demo: 2 completed, 1 dispute(s).

Demo video (61s, real tx hashes): [`docs/orbit-escrow-demo.mp4`](docs/orbit-escrow-demo.mp4).
A read-only proof dashboard is live at
<https://denyrich.github.io/orbit-escrow/> (source: [`docs/index.html`](docs/index.html)).

## Quickstart (judges: clone → run)

Prerequisites: Node ≥ 20. For building/deploying the contract you also need
Rust + `rustup target add wasm32v1-none` and the
[Stellar CLI](https://developers.stellar.org/docs/tools/cli).

```sh
git clone https://github.com/denyrich/orbit-escrow
cd orbit-escrow
npm install
npm test                 # CLI unit tests (6)
cargo test               # contract unit tests (9) — needs Rust
```

### Run the full lifecycle on testnet (~2.5 minutes, free)

```sh
node cli/orbit.mjs keygen --out ~/.orbit-payer.secret
node cli/orbit.mjs keygen --out ~/.orbit-worker.secret
node cli/orbit.mjs keygen --out ~/.orbit-arbiter.secret
for f in payer worker arbiter; do node cli/orbit.mjs fund --secret-file ~/.orbit-$f.secret; done

node cli/orbit.mjs demo \
  --payer-secret-file ~/.orbit-payer.secret \
  --worker-secret-file ~/.orbit-worker.secret \
  --arbiter-secret-file ~/.orbit-arbiter.secret
```

The demo runs against the deployed contract in `deployment.json` and
exercises approve, silence-is-approval auto-release (30 s review window),
deadline refund (45 s), and a dispute resolved 70/30 — printing one JSON
object with every transaction hash and explorer link.

### Use it for a real bounty

```sh
# Payer locks 5 XLM, 1-day proof deadline, 1-day review window
node cli/orbit.mjs create --secret-file ~/.orbit-payer.secret \
  --worker G... --amount-xlm 5 --task-file task.md \
  --deadline-minutes 1440 --review-seconds 86400 --arbiter G...

# Worker delivers
node cli/orbit.mjs proof --secret-file ~/.orbit-worker.secret \
  --id 0 --proof-file deliverable.md

# Payer approves — or does nothing and the worker auto-releases later
node cli/orbit.mjs approve --secret-file ~/.orbit-payer.secret --id 0
node cli/orbit.mjs auto-release --secret-file ~/.orbit-worker.secret --id 0

# Inspect
node cli/orbit.mjs get --id 0
node cli/orbit.mjs reputation --address G...
```

Every command prints exactly one JSON object to stdout (progress goes to
stderr), returns the tx hash + explorer link, and reads secrets only from a
mode-600 file or environment variable — never from argv. That shape is
deliberate: an AI agent can drive this CLI and verify outcomes on-chain
instead of trusting a server's word.

### Deploy your own contract

```sh
ORBIT_SECRET_FILE=~/.orbit-payer.secret ./scripts/deploy-testnet.sh
# builds, tests, deploys to testnet, rewrites deployment.json
```

## Contract interface

`contracts/orbit-escrow/src/lib.rs` (Soroban SDK 29, no admin/upgrade path):

| Function | Caller | Effect |
|---|---|---|
| `create(payer, worker, arbiter?, token, amount, task_hash, proof_deadline, review_window) -> id` | payer (auth) | locks tokens, `Funded` |
| `submit_proof(id, worker, proof_hash)` | worker (auth) | `ProofSubmitted`, starts review window |
| `approve(id, payer)` | payer (auth) | pays worker in full, `Released` |
| `auto_release(id)` | anyone, after review window | pays worker in full, `Released` |
| `refund(id)` | anyone, after proof deadline with no proof | repays payer, `Refunded` |
| `dispute(id, caller)` | payer/worker (auth), in review window | freezes, `Disputed` |
| `resolve(id, worker_bps)` | arbiter (auth) | bps split, `Resolved` |
| `get(id)` / `count()` / `reputation(address)` / `version()` | anyone | reads |

Validation: positive amount, distinct payer/worker/arbiter, non-zero hashes,
deadline in the future (≤ 365 days), review window 30 s – 30 days.
State is updated before every token transfer (checks-effects-interactions),
split math is checked, and errors are typed `#[contracterror]` codes.

## Repository layout

```
contracts/orbit-escrow/   Soroban contract + 9 unit tests (real SAC token in tests)
cli/orbit.mjs             agent-friendly CLI (JSON out, tx hash per write)
cli/lib.mjs               pure helpers + unit tests (amounts, hashing, normalize)
scripts/deploy-testnet.sh build + test + deploy + deployment.json
scripts/build-web.mjs     demo output -> docs/proof.json
docs/index.html           proof dashboard (GitHub Pages, live Horizon balance)
docs/orbit-escrow-demo.mp4 61s demo video with real tx hashes
deployment.json           testnet contract id + demo accounts
```

## Honest status / limitations

- **Testnet only.** The contract is unaudited; do not lock mainnet funds
  without an audit. The CLI accepts `--network mainnet`, but this submission
  was built and verified on testnet.
- Proof is a hash commitment, not proof-of-quality: it proves *what* and
  *when*, the payer/arbiter still judges *how good*. That is the point of
  the review window + arbiter.
- Reputation is a simple counter set, not a Sybil-resistant score.
- One token per escrow, no partial/milestone releases (a natural next step:
  milestone arrays reusing the same proof/review cycle per milestone).

## AI-assistance disclosure

Built during the hackathon by Deny Pratama Putra (Indonesia) working with an
AI agent (Muse). The agent wrote the contract, CLI, tests, dashboard, and
this README under Deny's direction; Deny reviewed the design choices
(silence-is-approval, no payer cancel, optional arbiter) and owns the
submission. All on-chain claims above are real testnet transactions.

## License

MIT
