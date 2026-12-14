#!/usr/bin/env node
// OrbitEscrow CLI — proof-gated bounty escrow for AI agents on Stellar.
//
// Agent-friendly by design: every command prints exactly one JSON object
// to stdout (human progress goes to stderr), secrets are read from a
// mode-600 file or environment variable — never from argv — and every
// write returns the transaction hash plus an explorer link so a caller
// can verify the result on-chain instead of trusting this process.
//
//   orbit keygen  --out ~/.orbit-payer.secret
//   orbit fund    --address G...                 (testnet friendbot)
//   orbit create  --secret-file ~/.orbit-payer.secret --worker G... \
//                 --amount-xlm 5 --task "Write the report" \
//                 --deadline-minutes 1440 --review-seconds 86400 [--arbiter G...]
//   orbit proof   --secret-file ~/.orbit-worker.secret --id 0 --proof-file deliverable.md
//   orbit approve --secret-file ~/.orbit-payer.secret --id 0
//   orbit auto-release --secret-file <any funded key> --id 0   (after review window)
//   orbit refund  --secret-file <any funded key> --id 0        (after proof deadline)
//   orbit dispute --secret-file <payer|worker key> --id 0
//   orbit resolve --secret-file <arbiter key> --id 0 --worker-bps 7000
//   orbit get --id 0 | orbit count | orbit reputation --address G...
//   orbit demo --payer-secret-file F --worker-secret-file F --arbiter-secret-file F
//
// Contract id: --contract, $ORBIT_CONTRACT_ID, or ../deployment.json.
// Network: testnet by default; --network mainnet switches RPC/passphrase
// (friendbot funding is testnet-only).

import { readFileSync, writeFileSync, existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  Address,
  Asset,
  BASE_FEE,
  Contract,
  Keypair,
  Networks,
  TransactionBuilder,
  nativeToScVal,
  rpc,
  scValToNative,
  xdr,
} from "@stellar/stellar-sdk";
import {
  explorerAccountUrl,
  explorerContractUrl,
  explorerTxUrl,
  formatStroops,
  isHex32,
  normalize,
  parseXlmToStroops,
  sha256Hex,
} from "./lib.mjs";

const NETWORKS = {
  testnet: {
    passphrase: Networks.TESTNET,
    rpcUrl: "https://soroban-testnet.stellar.org",
    horizonUrl: "https://horizon-testnet.stellar.org",
    friendbotUrl: "https://friendbot.stellar.org",
  },
  mainnet: {
    passphrase: Networks.PUBLIC,
    rpcUrl: "https://mainnet.sorobanrpc.com",
    horizonUrl: "https://horizon.stellar.org",
    friendbotUrl: null,
  },
};

function parseArgs(argv) {
  const [command, ...rest] = argv;
  const opts = {};
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg.startsWith("--")) {
      const key = arg.slice(2);
      const next = rest[i + 1];
      if (next === undefined || next.startsWith("--")) opts[key] = true;
      else opts[key] = rest[++i];
    } else {
      throw new Error(`unexpected argument "${arg}" (use --flag value)`);
    }
  }
  return { command, opts };
}

function log(...args) {
  console.error(...args);
}
function emit(obj) {
  console.log(JSON.stringify(obj, null, 2));
}

function expandHome(path) {
  return path.startsWith("~/") ? join(homedir(), path.slice(2)) : path;
}

function loadKeypair(opts, flag = "secret-file", envName = "ORBIT_SECRET") {
  let secret = null;
  if (opts[flag]) {
    const path = expandHome(String(opts[flag]));
    const mode = statSync(path).mode & 0o777;
    if (mode & 0o077) {
      log(`warning: ${path} is mode ${mode.toString(8)}; chmod 600 recommended`);
    }
    secret = readFileSync(path, "utf8").trim();
  } else if (process.env[envName]) {
    secret = process.env[envName].trim();
  }
  if (!secret) {
    throw new Error(`missing secret: pass --${flag} <mode-600 file> or set $${envName}`);
  }
  return Keypair.fromSecret(secret);
}

function deployment() {
  const path = join(dirname(fileURLToPath(import.meta.url)), "..", "deployment.json");
  return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {};
}

function context(opts) {
  const networkName = String(opts.network ?? process.env.ORBIT_NETWORK ?? "testnet");
  const net = NETWORKS[networkName];
  if (!net) throw new Error(`unknown network "${networkName}" (testnet|mainnet)`);
  const dep = deployment();
  const contractId = String(
    opts.contract ?? process.env.ORBIT_CONTRACT_ID ?? dep.contractId ?? "",
  );
  return {
    networkName,
    net,
    server: new rpc.Server(opts["rpc-url"] ?? process.env.ORBIT_RPC_URL ?? net.rpcUrl),
    contractId,
    dep,
  };
}

function requireContract(ctx) {
  if (!ctx.contractId) {
    throw new Error("no contract id: pass --contract, set $ORBIT_CONTRACT_ID, or add deployment.json");
  }
  return new Contract(ctx.contractId);
}

// --- ScVal encoders -------------------------------------------------------
const addr = (g) => new Address(g).toScVal();
const optAddr = (g) => (g ? addr(g) : xdr.ScVal.scvVoid());
const i128 = (n) => nativeToScVal(BigInt(n), { type: "i128" });
const u64 = (n) => nativeToScVal(BigInt(n), { type: "u64" });
const u32 = (n) => nativeToScVal(Number(n), { type: "u32" });
const bytes32 = (hex) => {
  if (!isHex32(hex)) throw new Error(`expected 32-byte hex hash, got "${hex}"`);
  return xdr.ScVal.scvBytes(Buffer.from(hex, "hex"));
};

/** Simulate a read-only contract call; returns the decoded native value. */
async function readCall(ctx, sourceAddress, method, args) {
  const contract = requireContract(ctx);
  const account = await ctx.server.getAccount(sourceAddress);
  const tx = new TransactionBuilder(account, {
    fee: BASE_FEE,
    networkPassphrase: ctx.net.passphrase,
  })
    .addOperation(contract.call(method, ...args))
    .setTimeout(60)
    .build();
  const sim = await ctx.server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim)) {
    throw new Error(`simulation failed for ${method}: ${sim.error}`);
  }
  return scValToNative(sim.result.retval);
}

/** Sign, submit and confirm a contract call; returns {hash, returnValue}. */
async function writeCall(ctx, keypair, method, args) {
  const contract = requireContract(ctx);
  const account = await ctx.server.getAccount(keypair.publicKey());
  const tx = new TransactionBuilder(account, {
    fee: BASE_FEE,
    networkPassphrase: ctx.net.passphrase,
  })
    .addOperation(contract.call(method, ...args))
    .setTimeout(120)
    .build();
  // prepareTransaction simulates, then assembles footprint + auth entries.
  const prepared = await ctx.server.prepareTransaction(tx);
  prepared.sign(keypair);
  const sent = await ctx.server.sendTransaction(prepared);
  if (sent.status === "ERROR") {
    throw new Error(`send failed for ${method}: ${JSON.stringify(sent.errorResult ?? sent)}`);
  }
  const hash = sent.hash;
  for (let i = 0; i < 40; i++) {
    const result = await ctx.server.getTransaction(hash);
    if (result.status === "SUCCESS") {
      return {
        hash,
        explorer: explorerTxUrl(hash, ctx.networkName),
        returnValue: result.returnValue ? scValToNative(result.returnValue) : null,
        ledger: result.ledger,
      };
    }
    if (result.status === "FAILED") {
      throw new Error(`transaction ${hash} failed on-chain (${method})`);
    }
    await new Promise((r) => setTimeout(r, 2000));
  }
  throw new Error(`transaction ${hash} not confirmed within 80s (${method})`);
}

async function friendbotFund(ctx, address) {
  if (!ctx.net.friendbotUrl) throw new Error("friendbot funding is testnet-only");
  const res = await fetch(`${ctx.net.friendbotUrl}/?addr=${encodeURIComponent(address)}`);
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(`friendbot failed (${res.status}): ${JSON.stringify(body).slice(0, 300)}`);
  }
  return body.hash ?? null;
}

async function xlmBalance(ctx, address) {
  const res = await fetch(`${ctx.net.horizonUrl}/accounts/${address}`);
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`horizon account lookup failed (${res.status})`);
  const body = await res.json();
  const native = body.balances.find((b) => b.asset_type === "native");
  return native ? native.balance : "0";
}

function hashFromOpts(opts, textFlag, fileFlag, hashFlag) {
  if (opts[hashFlag]) {
    if (!isHex32(String(opts[hashFlag]))) throw new Error(`--${hashFlag} must be 64 hex chars`);
    return String(opts[hashFlag]).toLowerCase();
  }
  if (opts[fileFlag]) return sha256Hex(readFileSync(expandHome(String(opts[fileFlag]))));
  if (opts[textFlag]) return sha256Hex(String(opts[textFlag]));
  throw new Error(`provide --${textFlag} "...", --${fileFlag} <path>, or --${hashFlag} <hex>`);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// --- Commands -------------------------------------------------------------
async function main() {
  const { command, opts } = parseArgs(process.argv.slice(2));
  const ctx = context(opts);

  switch (command) {
    case "keygen": {
      if (!opts.out) throw new Error("keygen requires --out <path> for the secret file");
      const path = expandHome(String(opts.out));
      if (existsSync(path) && !opts.force) {
        throw new Error(`${path} already exists (pass --force to overwrite)`);
      }
      const kp = Keypair.random();
      writeFileSync(path, kp.secret() + "\n", { mode: 0o600 });
      emit({
        publicKey: kp.publicKey(),
        secretFile: path,
        explorer: explorerAccountUrl(kp.publicKey(), ctx.networkName),
        note: "secret written mode-600; fund it with `orbit fund` on testnet",
      });
      break;
    }

    case "fund": {
      const address = String(opts.address ?? loadKeypair(opts).publicKey());
      const hash = await friendbotFund(ctx, address);
      emit({ address, funded: true, txHash: hash, balanceXlm: await xlmBalance(ctx, address) });
      break;
    }

    case "balance": {
      const address = String(opts.address ?? loadKeypair(opts).publicKey());
      emit({ address, balanceXlm: await xlmBalance(ctx, address) });
      break;
    }

    case "create": {
      const payer = loadKeypair(opts);
      const worker = String(opts.worker ?? "");
      if (!worker) throw new Error("create requires --worker G...");
      const amount = parseXlmToStroops(String(opts["amount-xlm"] ?? ""));
      const taskHash = hashFromOpts(opts, "task", "task-file", "task-hash");
      const deadlineMinutes = Number(opts["deadline-minutes"] ?? 1440);
      const reviewSeconds = Number(opts["review-seconds"] ?? 86400);
      const proofDeadline = Math.floor(Date.now() / 1000) + deadlineMinutes * 60;
      const token =
        String(opts.token ?? "") ||
        Asset.native().contractId(ctx.net.passphrase); // XLM SAC
      const result = await writeCall(ctx, payer, "create", [
        addr(payer.publicKey()),
        addr(worker),
        optAddr(opts.arbiter ? String(opts.arbiter) : null),
        addr(token),
        i128(amount),
        bytes32(taskHash),
        u64(proofDeadline),
        u64(reviewSeconds),
      ]);
      emit({
        escrowId: normalize(result.returnValue),
        payer: payer.publicKey(),
        worker,
        arbiter: opts.arbiter ?? null,
        token,
        amountXlm: formatStroops(amount),
        taskHash,
        proofDeadline,
        reviewSeconds,
        txHash: result.hash,
        explorer: result.explorer,
        contract: ctx.contractId,
        contractExplorer: explorerContractUrl(ctx.contractId, ctx.networkName),
      });
      break;
    }

    case "proof": {
      const worker = loadKeypair(opts);
      const proofHash = hashFromOpts(opts, "proof", "proof-file", "proof-hash");
      const result = await writeCall(ctx, worker, "submit_proof", [
        u64(opts.id),
        addr(worker.publicKey()),
        bytes32(proofHash),
      ]);
      emit({ escrowId: String(opts.id), proofHash, txHash: result.hash, explorer: result.explorer });
      break;
    }

    case "approve": {
      const payer = loadKeypair(opts);
      const result = await writeCall(ctx, payer, "approve", [
        u64(opts.id),
        addr(payer.publicKey()),
      ]);
      emit({ escrowId: String(opts.id), status: "Released", txHash: result.hash, explorer: result.explorer });
      break;
    }

    case "auto-release": {
      const keeper = loadKeypair(opts);
      const result = await writeCall(ctx, keeper, "auto_release", [u64(opts.id)]);
      emit({ escrowId: String(opts.id), status: "Released", via: "auto_release (silence is approval)", txHash: result.hash, explorer: result.explorer });
      break;
    }

    case "refund": {
      const keeper = loadKeypair(opts);
      const result = await writeCall(ctx, keeper, "refund", [u64(opts.id)]);
      emit({ escrowId: String(opts.id), status: "Refunded", txHash: result.hash, explorer: result.explorer });
      break;
    }

    case "dispute": {
      const caller = loadKeypair(opts);
      const result = await writeCall(ctx, caller, "dispute", [
        u64(opts.id),
        addr(caller.publicKey()),
      ]);
      emit({ escrowId: String(opts.id), status: "Disputed", txHash: result.hash, explorer: result.explorer });
      break;
    }

    case "resolve": {
      const arbiter = loadKeypair(opts);
      const bps = Number(opts["worker-bps"]);
      if (!Number.isInteger(bps) || bps < 0 || bps > 10000) {
        throw new Error("resolve requires --worker-bps 0..10000");
      }
      const result = await writeCall(ctx, arbiter, "resolve", [u64(opts.id), u32(bps)]);
      emit({ escrowId: String(opts.id), status: "Resolved", workerBps: bps, txHash: result.hash, explorer: result.explorer });
      break;
    }

    case "get": {
      const from = String(opts.from ?? ctx.dep.payer ?? "");
      if (!from) throw new Error("get requires --from G... (any existing account, for simulation)");
      const escrow = await readCall(ctx, from, "get", [u64(opts.id)]);
      const out = normalize(escrow);
      if (out.amount) out.amountXlm = formatStroops(BigInt(out.amount));
      emit({ escrowId: String(opts.id), contract: ctx.contractId, escrow: out });
      break;
    }

    case "count": {
      const from = String(opts.from ?? ctx.dep.payer ?? "");
      if (!from) throw new Error("count requires --from G...");
      emit({ contract: ctx.contractId, count: normalize(await readCall(ctx, from, "count", [])) });
      break;
    }

    case "reputation": {
      const who = String(opts.address ?? "");
      if (!who) throw new Error("reputation requires --address G...");
      const from = String(opts.from ?? ctx.dep.payer ?? who);
      const rep = await readCall(ctx, from, "reputation", [addr(who)]);
      emit({ address: who, reputation: normalize(rep) });
      break;
    }

    case "demo": {
      // Full lifecycle on testnet with three funded keys: approve path,
      // silence-is-approval auto-release, deadline refund, dispute split.
      const payer = loadKeypair(opts, "payer-secret-file", "ORBIT_PAYER_SECRET");
      const worker = loadKeypair(opts, "worker-secret-file", "ORBIT_WORKER_SECRET");
      const arbiter = loadKeypair(opts, "arbiter-secret-file", "ORBIT_ARBITER_SECRET");
      const amount = parseXlmToStroops(String(opts["amount-xlm"] ?? "1"));
      const token = Asset.native().contractId(ctx.net.passphrase);
      const steps = [];
      const record = (step, escrowId, result, extra = {}) => {
        const entry = { step, escrowId: String(escrowId), txHash: result.hash, explorer: result.explorer, ...extra };
        steps.push(entry);
        log(`[demo] ${step} escrow=${escrowId} tx=${result.hash}`);
        return entry;
      };
      const now = () => Math.floor(Date.now() / 1000);
      const createEscrow = async (task, deadlineSec, reviewSec, withArbiter) => {
        const r = await writeCall(ctx, payer, "create", [
          addr(payer.publicKey()),
          addr(worker.publicKey()),
          optAddr(withArbiter ? arbiter.publicKey() : null),
          addr(token),
          i128(amount),
          bytes32(sha256Hex(task)),
          u64(now() + deadlineSec),
          u64(reviewSec),
        ]);
        return { id: r.returnValue, result: r };
      };

      log("[demo] 1/4 approve path");
      const a = await createEscrow("demo A: summarize the ledger", 3600, 600, false);
      record("create", a.id, a.result);
      record("proof", a.id, await writeCall(ctx, worker, "submit_proof", [
        u64(a.id), addr(worker.publicKey()), bytes32(sha256Hex("demo A deliverable")),
      ]));
      record("approve", a.id, await writeCall(ctx, payer, "approve", [
        u64(a.id), addr(payer.publicKey()),
      ]));

      log("[demo] 2/4 silence-is-approval auto-release (30s review window)");
      const b = await createEscrow("demo B: ghosted payer", 3600, 30, false);
      record("create", b.id, b.result);
      record("proof", b.id, await writeCall(ctx, worker, "submit_proof", [
        u64(b.id), addr(worker.publicKey()), bytes32(sha256Hex("demo B deliverable")),
      ]));
      log("[demo] waiting 35s for the review window to lapse...");
      await sleep(35_000);
      record("auto_release", b.id, await writeCall(ctx, worker, "auto_release", [u64(b.id)]));

      log("[demo] 3/4 refund after missed proof deadline (45s)");
      const c = await createEscrow("demo C: worker never delivers", 45, 600, false);
      record("create", c.id, c.result);
      log("[demo] waiting 50s for the proof deadline to lapse...");
      await sleep(50_000);
      record("refund", c.id, await writeCall(ctx, payer, "refund", [u64(c.id)]));

      log("[demo] 4/4 dispute + arbiter 70/30 split");
      const d = await createEscrow("demo D: disputed quality", 3600, 3600, true);
      record("create", d.id, d.result);
      record("proof", d.id, await writeCall(ctx, worker, "submit_proof", [
        u64(d.id), addr(worker.publicKey()), bytes32(sha256Hex("demo D deliverable")),
      ]));
      record("dispute", d.id, await writeCall(ctx, payer, "dispute", [
        u64(d.id), addr(payer.publicKey()),
      ]));
      record("resolve_70_30", d.id, await writeCall(ctx, arbiter, "resolve", [
        u64(d.id), u32(7000),
      ]));

      const finalStates = {};
      for (const [name, e] of [["approve", a], ["autoRelease", b], ["refund", c], ["dispute", d]]) {
        finalStates[name] = normalize(
          await readCall(ctx, payer.publicKey(), "get", [u64(e.id)]),
        ).status;
      }
      emit({
        demo: "complete",
        network: ctx.networkName,
        contract: ctx.contractId,
        contractExplorer: explorerContractUrl(ctx.contractId, ctx.networkName),
        payer: payer.publicKey(),
        worker: worker.publicKey(),
        arbiter: arbiter.publicKey(),
        amountXlmEach: formatStroops(amount),
        finalStates,
        workerReputation: normalize(
          await readCall(ctx, payer.publicKey(), "reputation", [addr(worker.publicKey())]),
        ),
        payerReputation: normalize(
          await readCall(ctx, payer.publicKey(), "reputation", [addr(payer.publicKey())]),
        ),
        steps,
      });
      break;
    }

    default:
      log("usage: orbit <keygen|fund|balance|create|proof|approve|auto-release|refund|dispute|resolve|get|count|reputation|demo> [--flags]");
      process.exitCode = command ? 1 : 0;
      if (command) throw new Error(`unknown command "${command}"`);
  }
}

main().catch((err) => {
  emit({ error: String(err?.message ?? err) });
  process.exit(1);
});
