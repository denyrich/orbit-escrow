#!/usr/bin/env node
// Deploy OrbitEscrow WASM to Stellar testnet via the JS SDK:
// uploadContractWasm -> createCustomContract -> deployment.json.
// The secret is read from a mode-600 file (ORBIT_SECRET_FILE, default
// ~/.stellar-full-orbit-secret) and never printed or passed via argv.
import { readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";
import {
  Address,
  BASE_FEE,
  Keypair,
  Networks,
  Operation,
  TransactionBuilder,
  rpc,
  scValToNative,
} from "@stellar/stellar-sdk";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const secretFile = (
  process.env.ORBIT_SECRET_FILE ?? join(homedir(), ".stellar-full-orbit-secret")
).replace(/^~\//, homedir() + "/");
const wasmPath =
  process.env.ORBIT_WASM ??
  join(root, "target/wasm32v1-none/release/orbit_escrow.wasm");
const rpcUrl = process.env.ORBIT_RPC_URL ?? "https://soroban-testnet.stellar.org";

const keypair = Keypair.fromSecret(readFileSync(secretFile, "utf8").trim());
const server = new rpc.Server(rpcUrl);
const wasm = readFileSync(wasmPath);
console.error(`deployer ${keypair.publicKey()} wasm ${wasm.length} bytes via ${rpcUrl}`);

async function submit(operation, label) {
  const account = await server.getAccount(keypair.publicKey());
  const tx = new TransactionBuilder(account, {
    fee: BASE_FEE,
    networkPassphrase: Networks.TESTNET,
  })
    .addOperation(operation)
    .setTimeout(120)
    .build();
  const prepared = await server.prepareTransaction(tx);
  prepared.sign(keypair);
  const sent = await server.sendTransaction(prepared);
  if (sent.status === "ERROR") {
    throw new Error(`${label} send failed: ${JSON.stringify(sent.errorResult ?? sent)}`);
  }
  for (let i = 0; i < 40; i++) {
    const result = await server.getTransaction(sent.hash);
    if (result.status === "SUCCESS") {
      console.error(`${label} tx ${sent.hash} ledger ${result.ledger}`);
      return { hash: sent.hash, returnValue: result.returnValue };
    }
    if (result.status === "FAILED") throw new Error(`${label} tx ${sent.hash} failed on-chain`);
    await new Promise((r) => setTimeout(r, 2000));
  }
  throw new Error(`${label} tx ${sent.hash} not confirmed within 80s`);
}

const upload = await submit(Operation.uploadContractWasm({ wasm }), "upload");
const wasmHash = Buffer.from(scValToNative(upload.returnValue)).toString("hex");

const salt = randomBytes(32);
const create = await submit(
  Operation.createCustomContract({
    address: new Address(keypair.publicKey()),
    wasmHash: Buffer.from(wasmHash, "hex"),
    salt,
  }),
  "create",
);
const created = scValToNative(create.returnValue);
const contractId = typeof created === "string" ? created : created.toString();

const deployment = {
  network: "testnet",
  contractId,
  payer: keypair.publicKey(),
  wasmHash,
  wasmBytes: wasm.length,
  salt: salt.toString("hex"),
  uploadTx: upload.hash,
  deployTx: create.hash,
  deployedAt: new Date().toISOString(),
  contractExplorer: `https://stellar.expert/explorer/testnet/contract/${contractId}`,
  uploadExplorer: `https://stellar.expert/explorer/testnet/tx/${upload.hash}`,
  deployExplorer: `https://stellar.expert/explorer/testnet/tx/${create.hash}`,
};
writeFileSync(join(root, "deployment.json"), JSON.stringify(deployment, null, 2) + "\n");
console.log(JSON.stringify(deployment, null, 2));
