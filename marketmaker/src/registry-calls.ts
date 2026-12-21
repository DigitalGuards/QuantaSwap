// What the LP kit sends to the on-chain OrderRegistry: the QRVM-512 calldata
// of post, cancel and fill, the unsigned canonical payloads they carry, and
// the kit's own check of those payloads with the reader checks the book
// server applies (registry-payload.ts, shared with the server).
//
// The payload bytes are the exact message bytes the maker signs off chain
// for the book: protocolMessageBytes over the same OrderV2 / FillV2 terms.
// The registry carries them without the ML-DSA-87 proof; the maker's own QRL
// transaction authenticates them (docs/ORDER_REGISTRY.md).

import { createHash } from "node:crypto";
import type { ManagedOrder } from "./policy.js";
import {
  buildFillIntentV1Payload,
  buildFillV1Payload,
  buildOrderV1Payload,
  protocolMessageBytes,
} from "./protocol-signing.js";
import { canonicalQip55QrlAddress } from "./qip55.js";
import { qrvmSelector } from "./qrvmHtlc.js";
import {
  bytesToHex,
  deriveRegistryOrderId,
  hexToBytes,
  registryOrderFromBytes,
  REGISTRY_MAX_PAYLOAD_BYTES,
  sha256Hex,
  verifyIntentPosted,
  verifyOrderFilled,
  verifyOrderPosted,
  type RegistryIntent,
  type RegistryOrder,
  type RegistryTermPolicy,
} from "./registry-payload.js";

/** SHA-256 of the OrderRegistry runtimes this kit speaks to, the QRVM-512
 *  artifacts of docs/DEPLOYMENTS.md: the first version (dev 910e5b7) and the
 *  version with postMany and cancelMany. The boot check refuses any other
 *  code at MM_REGISTRY_ADDRESS. scripts/test-registry-qrl.js checks that the
 *  current source compiles to one of these. */
export const KNOWN_REGISTRY_RUNTIME_SHA256: readonly string[] = [
  "78916c3e70223f96995552526b0d24e826abb23db28175274a872d9d3a4cf654",
  "79c7b3c34bc34ace896f14cb2418d522865d850406674086dc5cc39b5d77d353",
];

/** The runtimes of KNOWN_REGISTRY_RUNTIME_SHA256 that take postMany and
 *  cancelMany. */
export const BATCH_REGISTRY_RUNTIME_SHA256: readonly string[] = [
  "79c7b3c34bc34ace896f14cb2418d522865d850406674086dc5cc39b5d77d353",
];

/** Whether this OrderRegistry runtime takes postMany and cancelMany. A kit
 *  sends batches only to such a runtime and single calls to any other. */
export function registryTakesBatches(code: string): boolean {
  return BATCH_REGISTRY_RUNTIME_SHA256.includes(runtimeDigest(code));
}

/** Amount bounds of the book's own asset table (server/src/assets.ts), so an
 *  order the kit posts passes the book's registry index. The kit's asset
 *  table carries only the minimums. */
const BOOK_BOUNDS: Readonly<Record<string, { min: bigint; max: bigint }>> = {
  ETH: { min: 10n ** 15n, max: 10n ** 24n },
  USDC: { min: 10n ** 6n, max: 10n ** 13n },
  tUSDT: { min: 10n ** 6n, max: 10n ** 13n },
};

export const kitRegistryPolicy: RegistryTermPolicy = {
  assetBounds(asset: string) {
    return Object.hasOwn(BOOK_BOUNDS, asset) ? BOOK_BOUNDS[asset] : undefined;
  },
  qrlBounds: { min: 10n ** 15n, max: 10n ** 24n },
};

// --- QRVM-512 calldata -------------------------------------------------------

const WORD_HEX = 128;

/** Most orders one postMany or cancelMany call carries (the contract's
 *  MAX_BATCH). */
export const REGISTRY_MAX_BATCH = 32;

/** Most calldata bytes one batch may carry. The node takes transactions up
 *  to 128 KiB (go-qrl txMaxSize), and the ML-DSA-87 signature and public key
 *  take 7,219 bytes of that; the rest is margin for the other fields. An RPC
 *  route with a smaller body limit needs smaller batches. */
export const REGISTRY_MAX_BATCH_BYTES = 120_000;

const SIGNATURES = {
  post: "post(bytes32,uint64,bytes)",
  postMany: "postMany(bytes32[],uint64[],bytes[])",
  cancel: "cancel(bytes32)",
  cancelMany: "cancelMany(bytes32[])",
  fill: "fill(bytes32,bytes32,address,bytes32,bytes)",
  statusOf: "statusOf(address,bytes32)",
} as const;

function bytes32Word(value: string): string {
  if (!/^0x[0-9a-fA-F]{64}$/.test(value)) {
    throw new Error("registry bytes32 must be 32 bytes");
  }
  return value.slice(2).toLowerCase().padEnd(WORD_HEX, "0");
}

function uintWord(value: bigint, bits: number): string {
  if (value < 0n || value >= 1n << BigInt(bits)) {
    throw new Error(`registry uint${bits} is out of range`);
  }
  return value.toString(16).padStart(WORD_HEX, "0");
}

function addressWord(account: string): string {
  return canonicalQip55QrlAddress(account).slice(1).toLowerCase();
}

/** The tail of one dynamic `bytes` argument: its length word, then the bytes
 *  padded with zeros to whole 64-byte words. */
function bytesTail(bytes: Uint8Array): string {
  if (bytes.length === 0 || bytes.length > REGISTRY_MAX_PAYLOAD_BYTES) {
    throw new Error("registry payload size is out of bounds");
  }
  const body = bytesToHex(bytes).slice(2);
  const padded = body.padEnd(Math.ceil(body.length / WORD_HEX) * WORD_HEX, "0");
  return uintWord(BigInt(bytes.length), 256) + padded;
}

/** Calldata of `post(orderId, expiresAt, order)`. */
export function encodeRegistryPost(
  orderId: string,
  expiresAt: number,
  order: Uint8Array,
): string {
  const head = [
    bytes32Word(orderId),
    uintWord(BigInt(expiresAt), 64),
    uintWord(3n * 64n, 256),
  ];
  return qrvmSelector(SIGNATURES.post) + head.join("") + bytesTail(order);
}

/** One order of a `postMany` batch. */
export interface RegistryPostItem {
  orderId: string;
  expiresAt: number;
  order: Uint8Array;
}

function batchCount(count: number): bigint {
  if (!Number.isSafeInteger(count) || count < 1 || count > REGISTRY_MAX_BATCH) {
    throw new Error(`registry batch holds 1 to ${REGISTRY_MAX_BATCH} entries`);
  }
  return BigInt(count);
}

/** Calldata of `postMany(orderIds, expiresAts, orders)`. Offsets count bytes
 *  in 64-byte words: the three heads point at the three arrays, and each
 *  `orders` element offset counts from the word after that array's length. */
export function encodeRegistryPostMany(
  items: readonly RegistryPostItem[],
): string {
  const n = batchCount(items.length);
  const word = 64n;
  const idsAt = 3n * word;
  const expiriesAt = idsAt + (n + 1n) * word;
  const ordersAt = expiriesAt + (n + 1n) * word;
  const ids = items.map((item) => bytes32Word(item.orderId));
  const expiries = items.map((item) => uintWord(BigInt(item.expiresAt), 64));
  const tails = items.map((item) => bytesTail(item.order));
  const offsets: string[] = [];
  let next = n * word;
  for (const tail of tails) {
    offsets.push(uintWord(next, 256));
    next += BigInt(tail.length / 2);
  }
  return withinBatchBytes(
    qrvmSelector(SIGNATURES.postMany) +
      uintWord(idsAt, 256) +
      uintWord(expiriesAt, 256) +
      uintWord(ordersAt, 256) +
      uintWord(n, 256) +
      ids.join("") +
      uintWord(n, 256) +
      expiries.join("") +
      uintWord(n, 256) +
      offsets.join("") +
      tails.join(""),
  );
}

/** Calldata bytes of `postMany` for orders of these payload sizes, as
 *  encodeRegistryPostMany builds it: selector, three heads, the three
 *  length words, one word per id, expiry and offset, then each payload's
 *  length word and its padded words. */
export function registryPostManyBytes(orderBytes: readonly number[]): number {
  let total = 4 + 6 * 64 + 3 * 64 * orderBytes.length;
  for (const length of orderBytes) total += 64 + Math.ceil(length / 64) * 64;
  return total;
}

/** Calldata bytes of `cancelMany` for `count` ids. */
export function registryCancelManyBytes(count: number): number {
  return 4 + 2 * 64 + 64 * count;
}

function withinBatchBytes(data: string): string {
  if ((data.length - 2) / 2 > REGISTRY_MAX_BATCH_BYTES) {
    throw new Error(
      `registry batch exceeds ${REGISTRY_MAX_BATCH_BYTES} bytes of calldata`,
    );
  }
  return data;
}

/** The arguments of a `post` call as encodeRegistryPost builds it. The
 *  batch sender takes each order's queued single calldata apart with this,
 *  so a batch carries exactly the bytes the single call would. Anything
 *  that does not re-encode to the same calldata throws. */
export function decodeRegistryPost(data: string): RegistryPostItem {
  const selector = qrvmSelector(SIGNATURES.post);
  const body = data.slice(selector.length);
  if (
    !data.startsWith(selector) ||
    !/^[0-9a-f]*$/.test(body) ||
    body.length < 4 * WORD_HEX ||
    body.length % WORD_HEX !== 0
  ) {
    throw new Error("registry post calldata is malformed");
  }
  const word = (index: number): string =>
    body.slice(index * WORD_HEX, (index + 1) * WORD_HEX);
  const expiresAt = BigInt(`0x${word(1)}`);
  const length = BigInt(`0x${word(3)}`);
  if (
    expiresAt > BigInt(Number.MAX_SAFE_INTEGER) ||
    length < 1n ||
    length > BigInt(REGISTRY_MAX_PAYLOAD_BYTES)
  ) {
    throw new Error("registry post calldata is malformed");
  }
  const start = 4 * WORD_HEX;
  const item: RegistryPostItem = {
    orderId: `0x${word(0).slice(0, 64)}`,
    expiresAt: Number(expiresAt),
    order: hexToBytes(`0x${body.slice(start, start + Number(length) * 2)}`),
  };
  if (encodeRegistryPost(item.orderId, item.expiresAt, item.order) !== data) {
    throw new Error("registry post calldata is not canonical");
  }
  return item;
}

/** Calldata of `cancelMany(orderIds)`. */
export function encodeRegistryCancelMany(orderIds: readonly string[]): string {
  const n = batchCount(orderIds.length);
  return (
    qrvmSelector(SIGNATURES.cancelMany) +
    uintWord(64n, 256) +
    uintWord(n, 256) +
    orderIds.map(bytes32Word).join("")
  );
}

/** Calldata of `cancel(orderId)`. */
export function encodeRegistryCancel(orderId: string): string {
  return qrvmSelector(SIGNATURES.cancel) + bytes32Word(orderId);
}

/** Calldata of `fill(orderId, intentId, taker, hashlock, fillData)`. */
export function encodeRegistryFill(args: {
  orderId: string;
  intentId: string;
  taker: string;
  hashlock: string;
  fill: Uint8Array;
}): string {
  const head = [
    bytes32Word(args.orderId),
    bytes32Word(args.intentId),
    addressWord(args.taker),
    bytes32Word(args.hashlock),
    uintWord(5n * 64n, 256),
  ];
  return qrvmSelector(SIGNATURES.fill) + head.join("") + bytesTail(args.fill);
}

/** Calldata of the `statusOf(maker, orderId)` view. */
export function encodeRegistryStatusOf(maker: string, orderId: string): string {
  return (
    qrvmSelector(SIGNATURES.statusOf) +
    addressWord(maker) +
    bytes32Word(orderId)
  );
}

/** The registry's one-way record status. */
export const RegistryStatus = {
  None: 0,
  Open: 1,
  Cancelled: 2,
  Filled: 3,
} as const;

export interface RegistryRecordStatus {
  status: number;
  expiresAt: bigint;
}

/** Decodes the two words `statusOf` returns. */
export function decodeRegistryStatus(raw: unknown): RegistryRecordStatus {
  if (typeof raw !== "string" || !/^0x[0-9a-fA-F]{256}$/.test(raw)) {
    throw new Error("registry statusOf returned a malformed answer");
  }
  const status = BigInt(`0x${raw.slice(2, 2 + WORD_HEX)}`);
  const expiresAt = BigInt(`0x${raw.slice(2 + WORD_HEX)}`);
  if (status > 3n || expiresAt >= 1n << 64n) {
    throw new Error("registry statusOf returned an out-of-range answer");
  }
  return { status: Number(status), expiresAt };
}

// --- payloads ------------------------------------------------------------------

/** The lowercase `Q` spelling the payloads and the reader checks use. */
export function wireAccount(account: string): string {
  return `Q${canonicalQip55QrlAddress(account).slice(1).toLowerCase()}`;
}

/** A public ladder order: the only kind the kit publishes. Private orders of
 *  the request mode name their taker and stay off chain, and a prelocked
 *  order is never signed by the ladder. */
export function isRegistryPublishable(managed: ManagedOrder): boolean {
  const protocol = managed.protocol;
  return (
    protocol !== undefined &&
    managed.request === undefined &&
    protocol.order.visibility === "public" &&
    protocol.order.prelock === undefined
  );
}

export interface RegistryPostArgs {
  orderId: string;
  expiresAt: number;
  order: Uint8Array;
}

/** The `post` arguments for a managed ladder order: its derived id, its
 *  signed expiry and its unsigned canonical OrderV2 bytes. The bytes must
 *  hash to the order digest the book holds, and the id must be the one the
 *  registry readers derive, or nothing is posted. */
export function registryPostArgs(managed: ManagedOrder): RegistryPostArgs {
  const protocol = managed.protocol;
  if (protocol === undefined) throw new Error("order has no portable proof");
  const order = protocolMessageBytes(
    buildOrderV1Payload(protocol.order, protocol.orderAuth),
  );
  if (sha256Hex(order) !== protocol.orderDigest.toLowerCase()) {
    throw new Error("canonical order bytes differ from the signed digest");
  }
  const orderId = deriveRegistryOrderId(
    protocol.order.makerQrlAccount,
    protocol.orderAuth.nonce.toLowerCase(),
  );
  if (orderId !== `0x${managed.id.toLowerCase()}`) {
    throw new Error("registry order id differs from the managed order id");
  }
  return { orderId, expiresAt: protocol.orderAuth.expiresAt, order };
}

export interface RegistryFillArgs {
  orderId: string;
  intentId: string;
  taker: string;
  hashlock: string;
  fill: Uint8Array;
  /** The FillV2 response deadline: the fill must land before it. */
  respondBy: number;
}

/** The `fill` arguments for a managed order with a signed FillV2. */
export function registryFillArgs(managed: ManagedOrder): RegistryFillArgs {
  const protocol = managed.protocol;
  const proof = protocol?.fillProof;
  if (protocol === undefined || proof === undefined) {
    throw new Error("order has no signed fill");
  }
  const fill = protocolMessageBytes(
    buildFillV1Payload(proof.fill, protocol.orderAuth, proof.auth),
  );
  return {
    orderId: `0x${managed.id.toLowerCase()}`,
    intentId: proof.fill.intentDigest.toLowerCase(),
    taker: wireAccount(proof.fill.takerQrlAccount),
    hashlock: proof.fill.hashlock.toLowerCase(),
    fill,
    respondBy: proof.auth.expiresAt,
  };
}

/**
 * The reader checks a post must pass, applied by the kit before it spends
 * gas: the record as `maker` would publish it, judged at `landsAt`, a
 * pessimistic block time. Throws RegistryCheckError when a reader would
 * ignore the record.
 */
export function checkOwnPost(
  maker: string,
  post: RegistryPostArgs,
  landsAt: number,
): RegistryOrder {
  return verifyOrderPosted(
    {
      maker: wireAccount(maker),
      orderId: post.orderId,
      expiresAt: BigInt(post.expiresAt),
      payload: post.order,
    },
    kitRegistryPolicy,
    landsAt,
  );
}

/** The reader checks a fill must pass against the order it closes, judged at
 *  `landsAt`. Throws RegistryCheckError when a reader would refuse it. */
export function checkOwnFill(
  maker: string,
  order: Uint8Array,
  fill: RegistryFillArgs,
  landsAt: number,
  intent?: RegistryIntent,
): void {
  const held = registryOrderFromBytes(order, kitRegistryPolicy);
  verifyOrderFilled(
    {
      maker: wireAccount(maker),
      orderId: fill.orderId,
      taker: fill.taker,
      intentId: fill.intentId,
      hashlock: fill.hashlock,
      payload: fill.fill,
    },
    landsAt,
    intent === undefined ? { order: held } : { order: held, intent },
  );
}

/**
 * The request a chain fill answers, as the taker's reader holds it: the
 * registry reader checks run again on the posted bytes the kit rebuilds from
 * its state, at the request's own issuance. Undefined for a fill that
 * answers a book proposal, which has no request on chain. Throws
 * RegistryCheckError when the rebuilt request would not pass.
 */
export function registryIntentOf(
  maker: string,
  managed: ManagedOrder,
): RegistryIntent | undefined {
  const chosen = managed.protocol?.registryIntent;
  if (chosen === undefined) return undefined;
  const payload = protocolMessageBytes(
    buildFillIntentV1Payload(chosen.intent, chosen.terms),
  );
  return verifyIntentPosted(
    {
      maker: wireAccount(maker),
      orderId: `0x${managed.id.toLowerCase()}`,
      taker: wireAccount(chosen.intent.takerQrlAccount),
      intentId: chosen.intentDigest,
      expiresAt: BigInt(chosen.terms.expiresAt),
      payload,
    },
    registryOrderFromBytes(registryPostArgs(managed).order, kitRegistryPolicy),
    chosen.terms.issuedAt,
  );
}

/** SHA-256 of runtime bytecode given as 0x hex, lowercase without 0x. */
export function runtimeDigest(code: string): string {
  return createHash("sha256").update(hexToBytes(code)).digest("hex");
}
