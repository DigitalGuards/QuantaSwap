// The taker's one OrderRegistry call, intent(), as QRVM-512 calldata. Every
// head word is 64 bytes: an address fills its word, a bytes32 sits in the
// high half, a uint is right-aligned, and the payload follows the head as a
// length word plus zero-padded 64-byte words. The LP kit encodes post, cancel
// and fill the same way (marketmaker/src/registry-calls.ts).

import { canonicalQip55QrlAddress } from "./qip55";
import { qrvmSelector } from "./qrvmHtlc";
import { REGISTRY_MAX_PAYLOAD_BYTES, bytesToHex } from "./registry-payload";

const WORD_BYTES = 64;
const WORD_HEX = WORD_BYTES * 2;
const INTENT_SIGNATURE = "intent(address,bytes32,bytes32,uint64,bytes)";

function bytes32Word(value: string): string {
  if (!/^0x[0-9a-fA-F]{64}$/.test(value)) throw new Error("registry bytes32 must be 32 bytes");
  return value.slice(2).toLowerCase().padEnd(WORD_HEX, "0");
}

function uintWord(value: bigint, bits: number): string {
  if (value < 0n || value >= 1n << BigInt(bits)) throw new Error(`registry uint${bits} overflow`);
  return value.toString(16).padStart(WORD_HEX, "0");
}

function addressWord(account: string): string {
  return canonicalQip55QrlAddress(account).slice(1).toLowerCase();
}

function bytesTail(payload: Uint8Array): string {
  const padded = Math.ceil(payload.length / WORD_BYTES) * WORD_HEX;
  return uintWord(BigInt(payload.length), 256) + bytesToHex(payload).slice(2).padEnd(padded, "0");
}

export interface RegistryIntentCall {
  /** The order's maker account, any QIP-55 spelling. */
  maker: string;
  /** The registry order id, 0x and 64 hex digits. */
  orderId: string;
  /** SHA-256 of the intent bytes, 0x and 64 hex digits. */
  intentId: string;
  /** The FillIntentV2 expiry, unix seconds. */
  expiresAt: number;
  /** The unsigned canonical FillIntentV2 bytes. */
  payload: Uint8Array;
}

/** Calldata for intent(maker, orderId, intentId, expiresAt, intentData). */
export function encodeRegistryIntent(call: RegistryIntentCall): string {
  if (call.payload.length === 0 || call.payload.length > REGISTRY_MAX_PAYLOAD_BYTES) {
    throw new Error("registry payload size is out of range");
  }
  if (!Number.isSafeInteger(call.expiresAt) || call.expiresAt <= 0) {
    throw new Error("registry expiry is invalid");
  }
  return (
    qrvmSelector(INTENT_SIGNATURE) +
    addressWord(call.maker) +
    bytes32Word(call.orderId) +
    bytes32Word(call.intentId) +
    uintWord(BigInt(call.expiresAt), 64) +
    uintWord(BigInt(5 * WORD_BYTES), 256) +
    bytesTail(call.payload)
  );
}
