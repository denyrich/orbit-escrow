import assert from "node:assert/strict";
import { test } from "node:test";
import {
  explorerTxUrl,
  formatStroops,
  isHex32,
  normalize,
  parseXlmToStroops,
  sha256Hex,
} from "./lib.mjs";

test("parseXlmToStroops converts decimals exactly", () => {
  assert.equal(parseXlmToStroops("1"), 10_000_000n);
  assert.equal(parseXlmToStroops("1.5"), 15_000_000n);
  assert.equal(parseXlmToStroops("0.0000001"), 1n);
  assert.equal(parseXlmToStroops("123.1234567"), 1_231_234_567n);
});

test("parseXlmToStroops rejects bad amounts", () => {
  for (const bad of ["", "0", "0.0", "-1", "1.00000001", "abc", "1e3", ".5"]) {
    assert.throws(() => parseXlmToStroops(bad), undefined, bad);
  }
});

test("formatStroops round-trips", () => {
  assert.equal(formatStroops(10_000_000n), "1");
  assert.equal(formatStroops(15_000_000n), "1.5");
  assert.equal(formatStroops(1n), "0.0000001");
  assert.equal(formatStroops(parseXlmToStroops("42.25")), "42.25");
});

test("sha256Hex is the standard digest", () => {
  // Well-known SHA-256 of "abc".
  assert.equal(
    sha256Hex("abc"),
    "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
  );
  assert.ok(isHex32(sha256Hex("task")));
  assert.ok(!isHex32("xyz"));
});

test("normalize makes Soroban values JSON-safe", () => {
  const out = normalize({
    amount: 10_000_000n,
    task_hash: Buffer.from("ab".repeat(32), "hex"),
    status: 1,
    proof_hash: null,
  });
  assert.deepEqual(out, {
    amount: "10000000",
    task_hash: "ab".repeat(32),
    status: "ProofSubmitted",
    proof_hash: null,
  });
  assert.equal(normalize({ tag: "Released" }), "Released");
});

test("explorer URLs point at stellar.expert testnet", () => {
  assert.equal(
    explorerTxUrl("deadbeef"),
    "https://stellar.expert/explorer/testnet/tx/deadbeef",
  );
});
