#!/usr/bin/env node
// Turn a demo run (demo-output.json) + deployment.json into docs/proof.json,
// the data behind the read-only proof dashboard in docs/index.html.
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const demo = JSON.parse(readFileSync(join(root, "demo-output.json"), "utf8"));

const escrowIds = [...new Set(demo.steps.map((s) => s.escrowId))];
const stateOrder = ["approve", "autoRelease", "refund", "dispute"];
const escrows = escrowIds.map((id, i) => ({
  id,
  scenario: stateOrder[i] ?? `escrow-${id}`,
  finalState: demo.finalStates[stateOrder[i]] ?? "unknown",
}));

const proof = {
  network: demo.network,
  contract: demo.contract,
  contractExplorer: demo.contractExplorer,
  payer: demo.payer,
  worker: demo.worker,
  arbiter: demo.arbiter,
  amountXlmEach: demo.amountXlmEach,
  escrows,
  workerReputation: demo.workerReputation,
  payerReputation: demo.payerReputation,
  steps: demo.steps,
};

writeFileSync(join(root, "docs", "proof.json"), JSON.stringify(proof, null, 2) + "\n");
console.log(`docs/proof.json written: ${escrows.length} escrows, ${demo.steps.length} transactions`);
