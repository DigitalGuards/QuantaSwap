// Bounded QRVM-512 ABI codec for the static HTLC surface. Ethereum keeps
// its separate ethers codec. Each QRVM argument occupies one 64-byte word.
import { keccak_512 } from "@noble/hashes/sha3.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { canonicalQip55QrlAddress, QRVM_ZERO_ADDRESS } from "./qip55.js";

const textEncoder = new TextEncoder();

/** The Keccak-512 hash of a canonical signature such as
 *  `claim(bytes32,bytes32)`, as 0x and 128 hex digits. On QRL 2.0 a function
 *  selector is its first 4 bytes and topic 0 of an event is all 64 bytes
 *  (Hyperion 0.4.0 and the node since 6 Dec 2026). The Ethereum leg keeps
 *  Keccak-256 through ethers and never calls this. */
export const qrvmSignatureHash = (signature: string): string =>
  `0x${bytesToHex(keccak_512(textEncoder.encode(signature)))}`;

/** The 4-byte function selector of a canonical signature on the QRL leg. */
export const qrvmSelector = (signature: string): string =>
  qrvmSignatureHash(signature).slice(0, 10);

/** Topic 0 of an event on the QRL leg: the whole 64-byte hash of its
 *  canonical signature. */
export const qrvmEventTopic = (signature: string): string =>
  qrvmSignatureHash(signature);

const METHODS = {
  lockNative: ["bytes32", "address", "uint256"],
  lockNativeOpen: ["bytes32", "uint256"],
  assign: ["bytes32", "address"],
  release: ["bytes32"],
  claim: ["bytes32", "bytes32"],
  refund: ["bytes32"],
  getSwap: ["bytes32"],
  // HTLCv3 payout credits: a settlement whose delivery fails stays terminal
  // and credits the payee, and these move the credit afterwards.
  withdraw: ["address", "address", "uint256"],
  withdrawAll: ["address", "address"],
  pushCredit: ["address", "address"],
  creditOf: ["address", "address"],
  outstandingCredit: ["address"],
  deliveryGasPolicy: [],
} as const;

export type QrvmHtlcMethod = keyof typeof METHODS;

/** One 64-byte address word. A Q address must carry a valid checksum; the
 *  all-zero word is accepted because HTLCv3 keys native-coin credits and
 *  escrow on it, and it has no checksum to verify. */
function qrvmAddressWord(value: unknown): string {
  if (typeof value !== "string") throw new Error("Invalid QRVM HTLC address");
  if (value === QRVM_ZERO_ADDRESS) return "0".repeat(128);
  return canonicalQip55QrlAddress(value).slice(1).toLowerCase();
}

export function encodeQrvmHtlc(
  method: QrvmHtlcMethod,
  values: readonly (string | number | bigint)[],
): string {
  const types = METHODS[method];
  if (values.length !== types.length)
    throw new Error("Invalid QRVM HTLC argument count");
  const words = types.map((type, index) => {
    const value = values[index];
    if (type === "bytes32") {
      if (typeof value !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(value)) {
        throw new Error("QRVM HTLC bytes32 must contain exactly 32 bytes");
      }
      return value.slice(2).toLowerCase().padEnd(128, "0");
    }
    if (type === "address") return qrvmAddressWord(value);
    if (
      value === undefined ||
      (typeof value === "number" && !Number.isSafeInteger(value)) ||
      (typeof value === "string" &&
        !/^(?:0|[1-9][0-9]*|0x[0-9a-fA-F]+)$/.test(value))
    ) {
      throw new Error("Invalid QRVM HTLC uint256");
    }
    const number = BigInt(value);
    if (number < 0n || number >= 1n << 256n)
      throw new Error("QRVM HTLC uint256 out of range");
    return number.toString(16).padStart(128, "0");
  });
  return qrvmSelector(`${method}(${types.join(",")})`) + words.join("");
}

/** One or more 64-byte return words, each holding a uint256 in its low
 *  half. Padding is checked so a truncating or noncanonical response can
 *  never be read as a smaller number. */
export function decodeQrvmUints(raw: unknown, count: number): bigint[] {
  if (
    typeof raw !== "string" ||
    !new RegExp(`^0x[0-9a-fA-F]{${count * 128}}$`).test(raw)
  ) {
    throw new Error(`QRVM call must return exactly ${count} 64-byte word(s)`);
  }
  return Array.from({ length: count }, (_unused, index) => {
    const word = raw
      .slice(2 + index * 128, 2 + (index + 1) * 128)
      .toLowerCase();
    if (!/^0{64}/.test(word))
      throw new Error("Noncanonical QRVM uint256 padding");
    return BigInt(`0x${word}`);
  });
}

export interface QrvmSwap {
  initiator: string;
  recipient: string;
  token: string;
  amount: bigint;
  timeout: number;
  status: 0 | 1 | 2 | 3;
  preimage: string;
}

export function decodeQrvmSwap(raw: unknown): QrvmSwap {
  if (typeof raw !== "string" || !/^0x[0-9a-fA-F]{896}$/.test(raw)) {
    throw new Error("QRVM getSwap must return exactly seven 64-byte words");
  }
  const word = (index: number): string =>
    raw.slice(2 + index * 128, 2 + (index + 1) * 128).toLowerCase();
  const uint256 = (index: number): bigint => {
    const value = word(index);
    if (!/^0{64}/.test(value))
      throw new Error("Noncanonical QRVM uint256 padding");
    return BigInt(`0x${value}`);
  };
  const amount = uint256(3);
  const timeout = uint256(4);
  const status = uint256(5);
  if (timeout > BigInt(Number.MAX_SAFE_INTEGER))
    throw new Error("Unsafe QRVM timeout");
  const numericStatus = Number(status);
  if (
    numericStatus !== 0 &&
    numericStatus !== 1 &&
    numericStatus !== 2 &&
    numericStatus !== 3
  ) {
    throw new Error("Unknown QRVM swap status");
  }
  const preimage = word(6);
  if (!/0{64}$/.test(preimage))
    throw new Error("Noncanonical QRVM bytes32 padding");
  return {
    initiator: `0x${word(0)}`,
    recipient: `0x${word(1)}`,
    token: `0x${word(2)}`,
    amount,
    timeout: Number(timeout),
    status: numericStatus,
    preimage: `0x${preimage.slice(0, 64)}`,
  };
}
