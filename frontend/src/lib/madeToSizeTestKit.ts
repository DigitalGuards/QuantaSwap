// Test helpers for the Swap card: real ML-DSA signatures from fixed test seeds,
// so the page's own verification runs unchanged. Imported by tests only.

import { shake256 } from "@noble/hashes/sha3.js";
import { SCHEME_TAG_MSG, computeMessageDigest } from "@qrlwallet/connect";
import {
  CryptoBytes,
  CryptoPublicKeyBytes,
  CryptoSecretKeyBytes,
  cryptoSignKeypair,
  cryptoSignSignature,
} from "@theqrl/mldsa87";
import type { CreateOrderBody, OrderView } from "@/lib/orderbook";
import {
  buildOrderV1Payload,
  buildQuoteV2Payload,
  deriveSwapRequestIds,
  normalizeQuoteBody,
  orderDigest,
  quoteDigest,
  swapRequestOrder,
  type ProtocolAuthV1,
  type QuoteV2Body,
  type SwapRequestV1,
} from "@/lib/orderSigning";
import { protocolMessageBytes } from "@/lib/protocol-v2-wire";
import vectors from "../../../config/protocol-v2-vectors.json";

const hex = (bytes: Uint8Array): string => `0x${Buffer.from(bytes).toString("hex")}`;

export interface TestKey {
  account: string;
  publicKey: Uint8Array;
  secretKey: Uint8Array;
}

export function testKey(seed: number): TestKey {
  const publicKey = new Uint8Array(CryptoPublicKeyBytes);
  const secretKey = new Uint8Array(CryptoSecretKeyBytes);
  cryptoSignKeypair(new Uint8Array(32).fill(seed), publicKey, secretKey);
  const account = shake256(new Uint8Array([1, 0, 0, ...publicKey]), { dkLen: 64 });
  return { account: `Q${Buffer.from(account).toString("hex")}`, publicKey, secretKey };
}

function sign(key: TestKey, payload: Parameters<typeof protocolMessageBytes>[0]): Uint8Array {
  const digest = computeMessageDigest(protocolMessageBytes(payload));
  const signature = new Uint8Array(CryptoBytes);
  cryptoSignSignature(signature, digest, key.secretKey, false, SCHEME_TAG_MSG);
  return signature;
}

export const BASE_QUOTE: QuoteV2Body = normalizeQuoteBody(vectors.quote.body);

export interface QuoteEntry {
  quote: QuoteV2Body;
  auth: ProtocolAuthV1;
  quoteDigest: string;
}

/** A signed quote entry as `GET /api/quotes` lists it. */
export function signedQuote(args: {
  key: TestKey;
  issuedAt: number;
  lifetimeS?: number;
  nonceByte?: number;
  body?: Partial<QuoteV2Body>;
}): QuoteEntry {
  const envelope = {
    issuedAt: args.issuedAt,
    expiresAt: args.issuedAt + (args.lifetimeS ?? 90),
    nonce: `0x${(args.nonceByte ?? 0x46).toString(16).padStart(2, "0").repeat(32)}`,
  };
  const quote: QuoteV2Body = {
    ...BASE_QUOTE,
    makerQrlAccount: args.key.account,
    ...args.body,
  };
  const signature = sign(args.key, buildQuoteV2Payload(quote, envelope));
  const auth: ProtocolAuthV1 = {
    version: "2",
    scheme: "qrl-sign-message-v2",
    ...envelope,
    signature: hex(signature),
    publicKey: hex(args.key.publicKey),
    descriptor: "0x010000",
  };
  return { quote, auth, quoteDigest: quoteDigest(quote, auth) };
}

/** The private order a maker signs for `request` against `entry`. */
export function signedMadeToSizeOrder(args: {
  key: TestKey;
  request: SwapRequestV1;
  entry: QuoteEntry;
  makerTokenByte?: number;
  /** Changes the signed body AFTER the request fixed it: a maker that cheats. */
  tamper?: Partial<CreateOrderBody>;
}): OrderView {
  const commitment = `0x${(args.makerTokenByte ?? 0x51).toString(16).padStart(2, "0").repeat(32)}`;
  const honest = swapRequestOrder(args.request, args.entry.quote, args.entry.auth, commitment);
  const expected = { ...honest, order: { ...honest.order, ...args.tamper } };
  const unsigned = { scheme: "qrl-sign-message-v2" as const, ...expected.auth };
  const signature = sign(args.key, buildOrderV1Payload(expected.order, unsigned));
  const makerAuth = {
    version: "2" as const,
    scheme: "qrl-sign-message-v2" as const,
    ...expected.auth,
    signature: hex(signature),
    publicKey: hex(args.key.publicKey),
    descriptor: "0x010000",
  };
  const ids = deriveSwapRequestIds(args.request);
  return {
    id: ids.orderId,
    direction: expected.order.direction,
    asset: expected.order.asset,
    fromAmount: expected.order.fromAmount,
    toAmount: expected.order.toAmount,
    makerEthAccount: expected.order.makerEthAccount,
    makerQrlAccount: expected.order.makerQrlAccount,
    status: "open",
    takerEthAccount: null,
    takerQrlAccount: null,
    hashlock: null,
    initiatorTimeout: null,
    responderTimeout: null,
    visibility: "private",
    ...(expected.order.allowedTakerEth === undefined
      ? {}
      : { allowedTakerEth: expected.order.allowedTakerEth }),
    ...(expected.order.allowedTakerQrl === undefined
      ? {}
      : { allowedTakerQrl: expected.order.allowedTakerQrl }),
    createdAt: args.request.issuedAt,
    updatedAt: args.request.issuedAt,
    makerAuth,
    orderDigest: orderDigest(expected.order, expected.auth),
    bookId: "primary",
    sources: ["primary"],
  };
}

/** What a wallet answers to qrl_signMessage for `key`. */
export function signMessageForTest(
  key: TestKey,
  messageBytes: Uint8Array,
): { signature: string; publicKey: string; descriptor: string } {
  const digest = computeMessageDigest(messageBytes);
  const signature = new Uint8Array(CryptoBytes);
  cryptoSignSignature(signature, digest, key.secretKey, false, SCHEME_TAG_MSG);
  return { signature: hex(signature), publicKey: hex(key.publicKey), descriptor: "0x010000" };
}
