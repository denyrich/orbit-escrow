// Pure helpers for the OrbitEscrow CLI — no network, unit-tested.
import { createHash } from "node:crypto";

export const STROOPS_PER_XLM = 10_000_000n;

/** Parse a decimal XLM string ("5", "1.5", "0.0000001") into stroops. */
export function parseXlmToStroops(input) {
  if (typeof input !== "string" || !/^\d+(\.\d{1,7})?$/.test(input.trim())) {
    throw new Error(
      `invalid XLM amount "${input}" (expected e.g. "5" or "1.5", max 7 decimals)`,
    );
  }
  const [whole, frac = ""] = input.trim().split(".");
  const stroops =
    BigInt(whole) * STROOPS_PER_XLM + BigInt(frac.padEnd(7, "0") || "0");
  if (stroops <= 0n) throw new Error("amount must be greater than zero");
  return stroops;
}

/** Format stroops (bigint) as a trimmed decimal XLM string. */
export function formatStroops(stroops) {
  const value = BigInt(stroops);
  const whole = value / STROOPS_PER_XLM;
  const frac = (value % STROOPS_PER_XLM).toString().padStart(7, "0");
  const trimmed = frac.replace(/0+$/, "");
  return trimmed ? `${whole}.${trimmed}` : `${whole}`;
}

/** SHA-256 hex digest of a string or Buffer — task/proof commitments. */
export function sha256Hex(data) {
  return createHash("sha256").update(data).digest("hex");
}

export function isHex32(value) {
  return typeof value === "string" && /^[0-9a-fA-F]{64}$/.test(value);
}

export const STATUS_NAMES = [
  "Funded",
  "ProofSubmitted",
  "Released",
  "Refunded",
  "Disputed",
  "Resolved",
];

/**
 * Normalize a decoded Soroban value for JSON output: BigInts become
 * strings, byte arrays become hex, enum-ish objects collapse to their
 * tag, and a numeric `status` field becomes its name.
 */
export function normalize(value) {
  if (typeof value === "bigint") return value.toString();
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
    return Buffer.from(value).toString("hex");
  }
  if (Array.isArray(value)) return value.map(normalize);
  if (value && typeof value === "object") {
    // scValToNative renders contracttype unit enums as { tag: "Funded" }
    // or a bare number depending on SDK version — handle both shapes.
    const keys = Object.keys(value);
    if (keys.length === 1 && keys[0] === "tag") return value.tag;
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (k === "status" && typeof v === "number") {
        out[k] = STATUS_NAMES[v] ?? v;
      } else if (k === "status" && typeof v === "object" && v !== null && "tag" in v) {
        out[k] = v.tag;
      } else {
        out[k] = normalize(v);
      }
    }
    return out;
  }
  return value;
}

/** stellar.expert explorer URL for a testnet transaction / contract. */
export function explorerTxUrl(hash, network = "testnet") {
  return `https://stellar.expert/explorer/${network}/tx/${hash}`;
}
export function explorerContractUrl(contractId, network = "testnet") {
  return `https://stellar.expert/explorer/${network}/contract/${contractId}`;
}
export function explorerAccountUrl(address, network = "testnet") {
  return `https://stellar.expert/explorer/${network}/account/${address}`;
}
