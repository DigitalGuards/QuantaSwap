// Unsigned OrderRegistry payloads and the registry's QRVM-512 event logs.
//
// The OrderRegistry carries the canonical OrderV2, FillIntentV2 and FillV2
// message bytes without an ML-DSA-87 proof: the poster's QRL transaction
// authenticates them. This module replaces the proof check with the mandatory
// reader checks of docs/ORDER_REGISTRY.md and applies the term rules the order
// book applies to a signed order today, with the block timestamp in place of
// the book's clock.
//
// Keep this file byte-identical in server and market maker. It imports no
// node: module and uses no Buffer, so a browser build can copy it unchanged.

import { sha256 } from "@noble/hashes/sha2.js";
import { keccak_512 } from "@noble/hashes/sha3.js";
import { isArray, isRecord } from "./guards.js";
import {
  ORDER_V2_DEPLOYMENT,
  PROTOCOL_V2_FIELDS,
  protocolMessageBytes,
} from "./protocol-v2-wire.js";

/** A payload or log that a reader must ignore. */
export class RegistryCheckError extends Error {
  override readonly name = "RegistryCheckError";
}

function refuse(message: string): never {
  throw new RegistryCheckError(message);
}

/** Protocol limits, the same values the order book applies to signed proofs. */
export const REGISTRY_TERM_LIMITS = {
  maxOrderLifetimeS: 48 * 3600,
  maxFillIntentLifetimeS: 120,
  minFillResponseS: 60,
  maxFillResponseS: 900,
  minResponderRunwayAfterResponseS: 600,
  minPrelockRunwayS: 9_000,
  maxResponderWindowS: 2 * 3600,
  maxInitiatorWindowS: 4 * 3600,
  minPrelockListingWindowS: 3 * 3600,
  maxPrelockListingWindowS: 72 * 3600,
  maxClockSkewS: 5 * 60,
  minRemainingLifetimeS: 60,
} as const;

/** Contract bounds (OrderRegistry MAX_PAYLOAD_BYTES, MAX_ENDPOINT_BYTES). */
export const REGISTRY_MAX_PAYLOAD_BYTES = 8192;
export const REGISTRY_MAX_ENDPOINT_BYTES = 512;

const MESSAGE_PREFIX = new TextEncoder().encode("QuantaSwap Protocol V2\0");
const ORDER_ID_PREFIX = new TextEncoder().encode("QuantaSwap OrderV2 id\0");
const ZERO_BYTES32 = `0x${"00".repeat(32)}`;
const QRL_ACCOUNT_RE = /^Q[0-9a-f]{128}$/;
const BYTES32_RE = /^0x[0-9a-f]{64}$/;
const AMOUNT_RE = /^(?:0|[1-9][0-9]{0,29})$/;
const ETH_ACCOUNT_RE = new RegExp(
  `^eip155:${ORDER_V2_DEPLOYMENT.ethChainId}:0x[0-9a-f]{40}$`,
);

// --- bytes and hex --------------------------------------------------------

export function bytesToHex(bytes: Uint8Array): string {
  let out = "0x";
  for (const byte of bytes) out += byte.toString(16).padStart(2, "0");
  return out;
}

export function hexToBytes(hex: string): Uint8Array {
  if (!/^0x(?:[0-9a-fA-F]{2})*$/.test(hex)) refuse("invalid hex bytes");
  const out = new Uint8Array((hex.length - 2) / 2);
  for (let index = 0; index < out.length; index += 1) {
    out[index] = parseInt(hex.slice(2 + index * 2, 4 + index * 2), 16);
  }
  return out;
}

function sameBytes(left: Uint8Array, right: Uint8Array): boolean {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

/** 0x-prefixed lowercase SHA-256 of the bytes. */
export function sha256Hex(bytes: Uint8Array): string {
  return bytesToHex(sha256(bytes));
}

/** The OrderV2 id: SHA-256 over the id prefix, the 64-byte maker account and
 *  the order nonce, as 0x-prefixed lowercase hex. */
export function deriveRegistryOrderId(
  makerQrlAccount: string,
  nonce: string,
): string {
  if (!QRL_ACCOUNT_RE.test(makerQrlAccount) || !BYTES32_RE.test(nonce)) {
    refuse("OrderV2 identity is invalid");
  }
  const account = hexToBytes(`0x${makerQrlAccount.slice(1)}`);
  const nonceBytes = hexToBytes(nonce);
  const input = new Uint8Array(
    ORDER_ID_PREFIX.length + account.length + nonceBytes.length,
  );
  input.set(ORDER_ID_PREFIX, 0);
  input.set(account, ORDER_ID_PREFIX.length);
  input.set(nonceBytes, ORDER_ID_PREFIX.length + account.length);
  return sha256Hex(input);
}

// --- canonical payloads ---------------------------------------------------

export type RegistryPayloadType = "OrderV2" | "FillIntentV2" | "FillV2";

/** The decoded message: the canonical field values, uint fields as decimal
 *  strings and `prelocked` as a boolean. */
export type CanonicalMessage = Readonly<Record<string, unknown>>;

function pairs(raw: unknown, what: string): Record<string, unknown> {
  if (!isArray(raw)) refuse(`${what} is not a list of pairs`);
  const entries = new Map<string, unknown>();
  for (const entry of raw) {
    if (!isArray(entry) || entry.length !== 2) {
      refuse(`${what} is not a list of pairs`);
    }
    const [key, value] = entry;
    if (typeof key !== "string" || entries.has(key)) {
      refuse(`${what} has an invalid or repeated key`);
    }
    entries.set(key, value);
  }
  return Object.fromEntries(entries);
}

/**
 * Decodes canonical message bytes as `primaryType`. The bytes must carry the
 * protocol prefix, be strict UTF-8 JSON, name the pinned deployment domain,
 * re-encode to exactly themselves, and carry the pinned deployment terms
 * (chain ids and HTLC addresses) in the message as well.
 */
export function decodeCanonicalPayload(
  primaryType: RegistryPayloadType,
  bytes: Uint8Array,
): CanonicalMessage {
  if (bytes.length === 0 || bytes.length > REGISTRY_MAX_PAYLOAD_BYTES) {
    refuse(`${primaryType} payload size is out of bounds`);
  }
  if (
    bytes.length <= MESSAGE_PREFIX.length ||
    !sameBytes(bytes.subarray(0, MESSAGE_PREFIX.length), MESSAGE_PREFIX)
  ) {
    refuse(`${primaryType} payload lacks the protocol prefix`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(
        bytes.subarray(MESSAGE_PREFIX.length),
      ),
    );
  } catch {
    refuse(`${primaryType} payload is not UTF-8 JSON`);
  }
  if (
    !isArray(parsed) ||
    parsed.length !== 4 ||
    parsed[0] !== "2" ||
    parsed[1] !== primaryType
  ) {
    refuse(`payload is not a version 2 ${primaryType}`);
  }
  const fields = PROTOCOL_V2_FIELDS[primaryType];
  if (fields === undefined) refuse(`unknown payload type ${primaryType}`);
  const domain = pairs(parsed[2], "domain");
  const message = pairs(parsed[3], "message");
  let encoded: Uint8Array;
  try {
    encoded = protocolMessageBytes({
      types: { [primaryType]: fields },
      primaryType,
      domain,
      message,
    });
  } catch (error) {
    refuse(
      `${primaryType} payload does not encode: ${
        error instanceof Error ? error.message : "unknown error"
      }`,
    );
  }
  if (!sameBytes(encoded, bytes)) {
    refuse(`${primaryType} payload is not canonical`);
  }
  for (const [key, value] of Object.entries(ORDER_V2_DEPLOYMENT)) {
    if (message[key] !== value) {
      refuse(`${primaryType} ${key} is not this deployment's`);
    }
  }
  return message;
}

function text(message: CanonicalMessage, key: string): string {
  const value = message[key];
  if (typeof value !== "string") refuse(`${key} is not a string`);
  return value;
}

function seconds(message: CanonicalMessage, key: string): number {
  const value = Number(text(message, key));
  if (!Number.isSafeInteger(value)) refuse(`${key} is out of range`);
  return value;
}

function matching(message: CanonicalMessage, key: string, re: RegExp): string {
  const value = text(message, key);
  if (!re.test(value)) refuse(`${key} is invalid`);
  return value;
}

// --- term validation --------------------------------------------------------

/** Base-unit bounds of one side of an order. */
export interface AmountRange {
  readonly min: bigint;
  readonly max: bigint;
}

/** Amount bounds come from each package's own asset table. */
export interface RegistryTermPolicy {
  /** Bounds of an Ethereum-leg asset, or undefined for an unknown symbol. */
  assetBounds(asset: string): AmountRange | undefined;
  /** Bounds of the native QRL leg. */
  readonly qrlBounds: AmountRange;
}

export interface RegistryOrderTerms {
  direction: "eth->qrl" | "qrl->eth";
  asset: string;
  fromAmount: string;
  toAmount: string;
  makerEthAccount: string;
  makerQrlAccount: string;
  visibility: "public" | "private";
  allowedTakerEth: string;
  allowedTakerQrl: string;
  prelocked: boolean;
  hashlock: string;
  initiatorTimeout: number;
  issuedAt: number;
  expiresAt: number;
  nonce: string;
  makerTokenCommitment: string;
  shareTokenCommitment: string;
}

/** An OrderV2 held by a reader: from `OrderPosted`, or from another source. */
export interface RegistryOrder {
  orderId: string;
  orderDigest: string;
  bytes: Uint8Array;
  message: CanonicalMessage;
  terms: RegistryOrderTerms;
}

function amount(
  message: CanonicalMessage,
  key: string,
  bounds: AmountRange,
): string {
  const value = matching(message, key, AMOUNT_RE);
  const units = BigInt(value);
  if (units < bounds.min || units > bounds.max) {
    refuse(`${key} is outside the asset bounds`);
  }
  return value;
}

/** The OrderV2 field rules that do not depend on time. */
function orderTerms(
  message: CanonicalMessage,
  policy: RegistryTermPolicy,
): RegistryOrderTerms {
  const direction = message.direction;
  if (direction !== "eth->qrl" && direction !== "qrl->eth") {
    refuse("direction is invalid");
  }
  const asset = text(message, "asset");
  const assetBounds = policy.assetBounds(asset);
  if (assetBounds === undefined) refuse("asset is unknown");
  const [fromBounds, toBounds] =
    direction === "eth->qrl"
      ? [assetBounds, policy.qrlBounds]
      : [policy.qrlBounds, assetBounds];
  const visibility = message.visibility;
  if (visibility !== "public" && visibility !== "private") {
    refuse("visibility is invalid");
  }
  const allowedTakerEth = text(message, "allowedTakerEth");
  const allowedTakerQrl = text(message, "allowedTakerQrl");
  if (visibility === "public") {
    if (allowedTakerEth !== "" || allowedTakerQrl !== "") {
      refuse("a public order cannot restrict the taker");
    }
  } else {
    if (allowedTakerEth !== "" && !ETH_ACCOUNT_RE.test(allowedTakerEth)) {
      refuse("allowedTakerEth is invalid");
    }
    if (allowedTakerQrl !== "" && !QRL_ACCOUNT_RE.test(allowedTakerQrl)) {
      refuse("allowedTakerQrl is invalid");
    }
  }
  const prelocked = message.prelocked;
  if (typeof prelocked !== "boolean") refuse("prelocked is invalid");
  const hashlock = matching(message, "hashlock", BYTES32_RE);
  const initiatorTimeout = seconds(message, "initiatorTimeout");
  if (!prelocked && (hashlock !== ZERO_BYTES32 || initiatorTimeout !== 0)) {
    refuse("an order without a prelock carries a hashlock or timeout");
  }
  const makerTokenCommitment = matching(
    message,
    "makerTokenCommitment",
    BYTES32_RE,
  );
  if (makerTokenCommitment === ZERO_BYTES32) {
    refuse("makerTokenCommitment cannot be zero");
  }
  const shareTokenCommitment = matching(
    message,
    "shareTokenCommitment",
    BYTES32_RE,
  );
  if ((visibility === "public") !== (shareTokenCommitment === ZERO_BYTES32)) {
    refuse("shareTokenCommitment does not match the order visibility");
  }
  return {
    direction,
    asset,
    fromAmount: amount(message, "fromAmount", fromBounds),
    toAmount: amount(message, "toAmount", toBounds),
    makerEthAccount: matching(message, "makerEthAccount", ETH_ACCOUNT_RE),
    makerQrlAccount: matching(message, "makerQrlAccount", QRL_ACCOUNT_RE),
    visibility,
    allowedTakerEth,
    allowedTakerQrl,
    prelocked,
    hashlock,
    initiatorTimeout,
    issuedAt: seconds(message, "issuedAt"),
    expiresAt: seconds(message, "expiresAt"),
    nonce: matching(message, "nonce", BYTES32_RE),
    makerTokenCommitment,
    shareTokenCommitment,
  };
}

/** The time rules a book applies when it first admits a signed order,
 *  evaluated at `at` (the block timestamp of the posting). */
function assertOrderTimes(terms: RegistryOrderTerms, at: number): void {
  const limits = REGISTRY_TERM_LIMITS;
  if (terms.expiresAt <= terms.issuedAt) {
    refuse("order expiry must follow issuance");
  }
  if (terms.expiresAt - terms.issuedAt > limits.maxOrderLifetimeS) {
    refuse("order lifetime exceeds 48 hours");
  }
  if (terms.issuedAt > at + limits.maxClockSkewS) {
    refuse("order issuance is in the future");
  }
  if (terms.expiresAt < at + limits.minRemainingLifetimeS) {
    refuse("order is expired or too close to expiry");
  }
  if (terms.prelocked) {
    if (terms.expiresAt > terms.initiatorTimeout) {
      refuse("order expiry exceeds the prelock timeout");
    }
    const window = terms.initiatorTimeout - terms.issuedAt;
    if (
      window < limits.minPrelockListingWindowS ||
      window > limits.maxPrelockListingWindowS
    ) {
      refuse("prelock timeout is outside the listing window");
    }
  }
}

/** Decodes OrderV2 bytes and checks their time-independent terms. Use it for
 *  an order a reader holds from another source, which was admitted there. */
export function registryOrderFromBytes(
  bytes: Uint8Array,
  policy: RegistryTermPolicy,
): RegistryOrder {
  const message = decodeCanonicalPayload("OrderV2", bytes);
  const terms = orderTerms(message, policy);
  return {
    orderId: deriveRegistryOrderId(terms.makerQrlAccount, terms.nonce),
    orderDigest: sha256Hex(bytes),
    bytes,
    message,
    terms,
  };
}

// --- reader checks ----------------------------------------------------------

export interface OrderPostedEvent {
  maker: string;
  orderId: string;
  expiresAt: bigint;
  payload: Uint8Array;
}

/** Reader checks for `OrderPosted`, then the signed-order term rules at the
 *  block timestamp `at`. */
export function verifyOrderPosted(
  event: OrderPostedEvent,
  policy: RegistryTermPolicy,
  at: number,
): RegistryOrder {
  const order = registryOrderFromBytes(event.payload, policy);
  if (order.terms.makerQrlAccount !== event.maker) {
    refuse("OrderV2 makerQrlAccount is not the poster");
  }
  if (order.orderId !== event.orderId) {
    refuse("orderId is not derived from the OrderV2 maker and nonce");
  }
  if (BigInt(order.terms.expiresAt) !== event.expiresAt) {
    refuse("OrderPosted expiresAt differs from the OrderV2 expiry");
  }
  assertOrderTimes(order.terms, at);
  return order;
}

export interface RegistryIntentTerms {
  orderDigest: string;
  requestNonce: string;
  takerEthAccount: string;
  takerQrlAccount: string;
  releaseCommitment: string;
  issuedAt: number;
  expiresAt: number;
}

export interface RegistryIntent {
  intentId: string;
  bytes: Uint8Array;
  message: CanonicalMessage;
  terms: RegistryIntentTerms;
}

export interface IntentPostedEvent {
  maker: string;
  orderId: string;
  taker: string;
  intentId: string;
  expiresAt: bigint;
  payload: Uint8Array;
}

/** Reader checks for `IntentPosted` against the order the reader holds as
 *  (maker, orderId), then the signed-intent term rules at `at`. */
export function verifyIntentPosted(
  event: IntentPostedEvent,
  order: RegistryOrder,
  at: number,
): RegistryIntent {
  if (
    order.orderId !== event.orderId ||
    order.terms.makerQrlAccount !== event.maker
  ) {
    refuse("the held order is not the one the intent names");
  }
  const message = decodeCanonicalPayload("FillIntentV2", event.payload);
  const terms: RegistryIntentTerms = {
    orderDigest: matching(message, "orderDigest", BYTES32_RE),
    requestNonce: matching(message, "requestNonce", BYTES32_RE),
    takerEthAccount: matching(message, "takerEthAccount", ETH_ACCOUNT_RE),
    takerQrlAccount: matching(message, "takerQrlAccount", QRL_ACCOUNT_RE),
    releaseCommitment: matching(message, "releaseCommitment", BYTES32_RE),
    issuedAt: seconds(message, "issuedAt"),
    expiresAt: seconds(message, "expiresAt"),
  };
  const intentId = sha256Hex(event.payload);
  if (terms.takerQrlAccount !== event.taker) {
    refuse("FillIntentV2 takerQrlAccount is not the poster");
  }
  if (intentId !== event.intentId) {
    refuse("intentId is not the SHA-256 of the intent bytes");
  }
  if (BigInt(terms.expiresAt) !== event.expiresAt) {
    refuse("IntentPosted expiresAt differs from the FillIntentV2 expiry");
  }
  if (terms.orderDigest !== order.orderDigest) {
    refuse("FillIntentV2 orderDigest names another order");
  }
  const limits = REGISTRY_TERM_LIMITS;
  assertWithinOrder(order, terms.issuedAt, at);
  if (terms.expiresAt <= terms.issuedAt) {
    refuse("intent expiry must follow issuance");
  }
  if (terms.expiresAt - terms.issuedAt > limits.maxFillIntentLifetimeS) {
    refuse("intent lifetime exceeds 120 seconds");
  }
  if (terms.expiresAt > order.terms.expiresAt) {
    refuse("intent expiry exceeds the order validity window");
  }
  if (terms.issuedAt > at + limits.maxClockSkewS) {
    refuse("intent issuance is in the future");
  }
  if (terms.expiresAt <= at) refuse("intent is expired");
  if (
    order.terms.allowedTakerEth !== "" &&
    order.terms.allowedTakerEth !== terms.takerEthAccount
  ) {
    refuse("taker ETH account is not allowed by the order");
  }
  if (
    order.terms.allowedTakerQrl !== "" &&
    order.terms.allowedTakerQrl !== terms.takerQrlAccount
  ) {
    refuse("taker QRL account is not allowed by the order");
  }
  return { intentId, bytes: event.payload, message, terms };
}

function assertWithinOrder(
  order: RegistryOrder,
  issuedAt: number,
  at: number,
): void {
  if (at >= order.terms.expiresAt) refuse("the order is expired");
  if (issuedAt < order.terms.issuedAt || issuedAt >= order.terms.expiresAt) {
    refuse("issuance falls outside the order validity window");
  }
}

export interface RegistryFillTerms {
  orderDigest: string;
  orderNonce: string;
  intentDigest: string;
  fillNonce: string;
  takerEthAccount: string;
  takerQrlAccount: string;
  releaseCommitment: string;
  hashlock: string;
  initiatorTimeout: number;
  responderTimeout: number;
  issuedAt: number;
  respondBy: number;
}

export interface RegistryFill {
  bytes: Uint8Array;
  message: CanonicalMessage;
  terms: RegistryFillTerms;
  /** True when the reader held the order and checked the fill against it.
   *  Without the order, `respondBy` is only the maker's own claim. */
  orderChecked: boolean;
  /** True when the reader held the intent named by `intentId`. */
  intentChecked: boolean;
}

export interface OrderFilledEvent {
  maker: string;
  orderId: string;
  taker: string;
  intentId: string;
  hashlock: string;
  payload: Uint8Array;
}

/**
 * Reader checks for `OrderFilled`, then the signed-fill term rules at the
 * block timestamp `at`. The order and intent rows of the table apply when the
 * reader holds them: pass the order from `OrderPosted` or from another
 * source, and the intent named by `intentId` if the reader has it.
 */
export function verifyOrderFilled(
  event: OrderFilledEvent,
  at: number,
  held: { order?: RegistryOrder; intent?: RegistryIntent } = {},
): RegistryFill {
  const message = decodeCanonicalPayload("FillV2", event.payload);
  const terms: RegistryFillTerms = {
    orderDigest: matching(message, "orderDigest", BYTES32_RE),
    orderNonce: matching(message, "orderNonce", BYTES32_RE),
    intentDigest: matching(message, "intentDigest", BYTES32_RE),
    fillNonce: matching(message, "fillNonce", BYTES32_RE),
    takerEthAccount: matching(message, "takerEthAccount", ETH_ACCOUNT_RE),
    takerQrlAccount: matching(message, "takerQrlAccount", QRL_ACCOUNT_RE),
    releaseCommitment: matching(message, "releaseCommitment", BYTES32_RE),
    hashlock: matching(message, "hashlock", BYTES32_RE),
    initiatorTimeout: seconds(message, "initiatorTimeout"),
    responderTimeout: seconds(message, "responderTimeout"),
    issuedAt: seconds(message, "issuedAt"),
    respondBy: seconds(message, "respondBy"),
  };
  if (terms.takerQrlAccount !== event.taker) {
    refuse("OrderFilled taker differs from the FillV2 taker");
  }
  if (terms.intentDigest !== event.intentId) {
    refuse("OrderFilled intentId differs from the FillV2 intentDigest");
  }
  if (terms.hashlock !== event.hashlock) {
    refuse("OrderFilled hashlock differs from the FillV2 hashlock");
  }
  if (deriveRegistryOrderId(event.maker, terms.orderNonce) !== event.orderId) {
    refuse("orderId is not derived from the filling maker and orderNonce");
  }
  if (at >= terms.respondBy) {
    refuse("the fill landed at or after the FillV2 respondBy");
  }
  if (terms.hashlock === ZERO_BYTES32) refuse("fill hashlock cannot be zero");

  const limits = REGISTRY_TERM_LIMITS;
  const responseWindow = terms.respondBy - terms.issuedAt;
  if (
    responseWindow < limits.minFillResponseS ||
    responseWindow > limits.maxFillResponseS
  ) {
    refuse("fill respondBy must be 60 to 900 seconds after issuance");
  }
  if (terms.issuedAt > at + limits.maxClockSkewS) {
    refuse("fill issuance is in the future");
  }
  if (
    terms.responderTimeout - terms.respondBy <=
    limits.minResponderRunwayAfterResponseS
  ) {
    refuse("responder timeout must be more than 600 seconds after respondBy");
  }
  const initiatorWindow = terms.initiatorTimeout - terms.issuedAt;
  const responderWindow = terms.responderTimeout - terms.issuedAt;
  if (responderWindow <= 0 || initiatorWindow < responderWindow) {
    refuse("fill timeouts must follow issuance");
  }
  if (responderWindow > limits.maxResponderWindowS) {
    refuse("fill responder timeout exceeds the maximum window");
  }
  if (responderWindow > Math.floor(initiatorWindow / 2)) {
    refuse("initiator window must be at least twice the responder window");
  }

  const { order, intent } = held;
  if (order !== undefined) {
    if (
      order.orderId !== event.orderId ||
      order.terms.makerQrlAccount !== event.maker
    ) {
      refuse("the held order is not the one the fill names");
    }
    if (terms.orderDigest !== order.orderDigest) {
      refuse("FillV2 orderDigest names another order");
    }
    if (terms.respondBy > order.terms.expiresAt) {
      refuse("FillV2 respondBy is after the order's expiry");
    }
    assertWithinOrder(order, terms.issuedAt, at);
    if (
      !order.terms.prelocked &&
      initiatorWindow > limits.maxInitiatorWindowS
    ) {
      refuse("fill initiator timeout exceeds the maximum window");
    }
    if (order.terms.prelocked) {
      if (
        terms.hashlock !== order.terms.hashlock ||
        terms.initiatorTimeout !== order.terms.initiatorTimeout
      ) {
        refuse("fill hashlock and initiator timeout must match the prelock");
      }
      if (initiatorWindow < limits.minPrelockRunwayS) {
        refuse("the prelock must give at least 9000 seconds of runway");
      }
      if (terms.initiatorTimeout - at < limits.minPrelockRunwayS) {
        refuse("the prelock must keep at least 9000 seconds of runway");
      }
    }
  }
  if (intent !== undefined) {
    if (intent.intentId !== terms.intentDigest) {
      refuse("FillV2 names another intent");
    }
    if (intent.terms.orderDigest !== terms.orderDigest) {
      refuse("the intent references another order");
    }
    if (
      intent.terms.takerQrlAccount !== terms.takerQrlAccount ||
      intent.terms.takerEthAccount !== terms.takerEthAccount ||
      intent.terms.releaseCommitment !== terms.releaseCommitment
    ) {
      refuse("FillV2 taker terms differ from the intent's");
    }
    if (
      terms.issuedAt < intent.terms.issuedAt ||
      terms.issuedAt >= intent.terms.expiresAt
    ) {
      refuse("fill issuance falls outside the intent validity window");
    }
  }
  return {
    bytes: event.payload,
    message,
    terms,
    orderChecked: order !== undefined,
    intentChecked: intent !== undefined,
  };
}

// --- event logs -------------------------------------------------------------

/** Event signatures of contracts/hyperion/OrderRegistry.hyp. */
export const REGISTRY_EVENT_SIGNATURES = {
  OrderPosted: "OrderPosted(address,bytes32,uint64,bytes)",
  OrderCancelled: "OrderCancelled(address,bytes32)",
  IntentPosted: "IntentPosted(address,bytes32,address,bytes32,uint64,bytes)",
  OrderFilled: "OrderFilled(address,bytes32,address,bytes32,bytes32,bytes)",
  MakerEndpoint: "MakerEndpoint(address,uint64,bytes)",
} as const;

export type RegistryEventName = keyof typeof REGISTRY_EVENT_SIGNATURES;

/** On QRL 2.0 topic 0 is the full 64-byte Keccak-512 of the signature. */
export function registryEventTopic(name: RegistryEventName): string {
  return bytesToHex(
    keccak_512(new TextEncoder().encode(REGISTRY_EVENT_SIGNATURES[name])),
  );
}

export const REGISTRY_EVENT_NAMES: readonly RegistryEventName[] = [
  "OrderPosted",
  "OrderCancelled",
  "IntentPosted",
  "OrderFilled",
  "MakerEndpoint",
];

const TOPIC_NAMES = new Map<string, RegistryEventName>(
  REGISTRY_EVENT_NAMES.map((name) => [registryEventTopic(name), name]),
);

/** Word size of the QRVM-512 ABI: every head word and topic is 64 bytes. */
const WORD_BYTES = 64;
const WORD_HEX = WORD_BYTES * 2;
const TOPIC_RE = new RegExp(`^0x[0-9a-f]{${WORD_HEX}}$`);
const HALF_ZERO = "0".repeat(WORD_HEX / 2);

/** A 64-byte account topic as the lowercase `Q` spelling. */
export function registryAccountTopic(account: string): string {
  if (!/^Q[0-9a-fA-F]{128}$/.test(account)) refuse("invalid QRL account");
  return `0x${account.slice(1).toLowerCase()}`;
}

/** An indexed bytes32 sits in the high half of its 64-byte word. */
export function registryBytes32Topic(value: string): string {
  if (!/^0x[0-9a-fA-F]{64}$/.test(value)) refuse("invalid bytes32");
  return `${value.toLowerCase()}${HALF_ZERO}`;
}

export interface RawRegistryLog {
  topics: readonly string[];
  data: string;
}

export type RegistryEvent =
  | ({ kind: "OrderPosted" } & OrderPostedEvent)
  | { kind: "OrderCancelled"; maker: string; orderId: string }
  | ({ kind: "IntentPosted" } & IntentPostedEvent)
  | ({ kind: "OrderFilled" } & OrderFilledEvent)
  | {
      kind: "MakerEndpoint";
      maker: string;
      expiresAt: bigint;
      endpoint: Uint8Array;
    };

function accountWord(word: string): string {
  return `Q${word.slice(2)}`;
}

function bytes32Word(word: string): string {
  if (!word.endsWith(HALF_ZERO)) refuse("bytes32 word has a non-zero tail");
  return word.slice(0, 2 + WORD_HEX / 2);
}

class DataReader {
  private readonly hex: string;
  constructor(data: string) {
    if (!/^0x(?:[0-9a-f]{2})*$/.test(data)) refuse("log data is not hex");
    if ((data.length - 2) % WORD_HEX !== 0) {
      refuse("log data is not whole words");
    }
    this.hex = data.slice(2);
  }

  get words(): number {
    return this.hex.length / WORD_HEX;
  }

  word(index: number): string {
    if (index < 0 || index >= this.words) refuse("log data is too short");
    return this.hex.slice(index * WORD_HEX, (index + 1) * WORD_HEX);
  }

  uint(index: number, bits: number): bigint {
    const value = BigInt(`0x${this.word(index)}`);
    if (value >= 1n << BigInt(bits)) refuse(`uint${bits} word is out of range`);
    return value;
  }

  bytes32(index: number): string {
    return bytes32Word(`0x${this.word(index)}`);
  }

  /** The dynamic `bytes` tail named by head word `index`, in a head of
   *  `headWords` words. The encoding must be the canonical one: the tail
   *  follows the head, padding is zero and nothing trails it. */
  dynamicBytes(index: number, headWords: number, max: number): Uint8Array {
    const offset = this.uint(index, 64);
    if (offset !== BigInt(headWords * WORD_BYTES)) {
      refuse("bytes offset is not canonical");
    }
    const length = Number(this.uint(headWords, 32));
    if (length > max) refuse("payload exceeds the registry bound");
    const dataWords = Math.ceil(length / WORD_BYTES);
    if (this.words !== headWords + 1 + dataWords) {
      refuse("log data length does not match the payload");
    }
    const start = (headWords + 1) * WORD_HEX;
    const body = this.hex.slice(start, start + length * 2);
    const padding = this.hex.slice(start + length * 2);
    if (!/^0*$/.test(padding)) refuse("payload padding is not zero");
    return hexToBytes(`0x${body}`);
  }
}

/** Decodes one registry log by its 64-byte topics and QRVM-512 data words.
 *  Anything that is not exactly a registry event is refused. */
export function decodeRegistryLog(log: RawRegistryLog): RegistryEvent {
  const topics = log.topics.map((topic) => topic.toLowerCase());
  if (topics.some((topic) => !TOPIC_RE.test(topic))) {
    refuse("log topic is not a 64-byte word");
  }
  const name = TOPIC_NAMES.get(topics[0] ?? "");
  if (name === undefined) refuse("log is not a registry event");
  const data = new DataReader(log.data.toLowerCase());
  const topic = (index: number): string => {
    const value = topics[index];
    if (value === undefined) refuse(`${name} lacks topic ${index}`);
    return value;
  };
  const expectTopics = (count: number): void => {
    if (topics.length !== count) refuse(`${name} has ${topics.length} topics`);
  };
  switch (name) {
    case "OrderPosted":
      expectTopics(3);
      return {
        kind: name,
        maker: accountWord(topic(1)),
        orderId: bytes32Word(topic(2)),
        expiresAt: data.uint(0, 64),
        payload: data.dynamicBytes(1, 2, REGISTRY_MAX_PAYLOAD_BYTES),
      };
    case "OrderCancelled":
      expectTopics(3);
      if (data.words !== 0) refuse("OrderCancelled carries data");
      return {
        kind: name,
        maker: accountWord(topic(1)),
        orderId: bytes32Word(topic(2)),
      };
    case "IntentPosted":
      expectTopics(4);
      return {
        kind: name,
        maker: accountWord(topic(1)),
        orderId: bytes32Word(topic(2)),
        taker: accountWord(topic(3)),
        intentId: data.bytes32(0),
        expiresAt: data.uint(1, 64),
        payload: data.dynamicBytes(2, 3, REGISTRY_MAX_PAYLOAD_BYTES),
      };
    case "OrderFilled":
      expectTopics(4);
      return {
        kind: name,
        maker: accountWord(topic(1)),
        orderId: bytes32Word(topic(2)),
        taker: accountWord(topic(3)),
        intentId: data.bytes32(0),
        hashlock: data.bytes32(1),
        payload: data.dynamicBytes(2, 3, REGISTRY_MAX_PAYLOAD_BYTES),
      };
    case "MakerEndpoint":
      expectTopics(2);
      return {
        kind: name,
        maker: accountWord(topic(1)),
        expiresAt: data.uint(0, 64),
        endpoint: data.dynamicBytes(1, 2, REGISTRY_MAX_ENDPOINT_BYTES),
      };
  }
}

/** The endpoint as printable ASCII, or null when it is anything else. */
export function endpointText(endpoint: Uint8Array): string | null {
  for (const byte of endpoint) if (byte < 0x20 || byte > 0x7e) return null;
  return new TextDecoder().decode(endpoint);
}

/** Shape check for a log read back from storage or an RPC response. */
export function isRawRegistryLog(value: unknown): value is RawRegistryLog {
  if (!isRecord(value)) return false;
  const topics = value.topics;
  return (
    isArray(topics) &&
    topics.every((topic) => typeof topic === "string") &&
    typeof value.data === "string"
  );
}
