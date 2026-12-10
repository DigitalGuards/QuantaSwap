// Test helper: one portable signed order with a taker's proposal and the
// maker's FillV2, signed with fixed ML-DSA-87 test keys and shaped as the raw
// request bodies a running order book takes. The keys derive from constant
// seeds inside the test process only.

import {
  SCHEME_TAG_MSG,
  computeMessageDigest,
  type TypedDataPayload,
} from "@qrlwallet/connect";
import { CryptoBytes, cryptoSignSignature } from "@theqrl/mldsa87";
import {
  ORDER_V1_DEPLOYMENT,
  buildFillIntentV1Payload,
  buildFillV1Payload,
  buildOrderV1Payload,
  computeMakerTokenCommitment,
  computeReleaseCommitment,
  computeShareTokenCommitment,
  verifyFillIntentV1,
  verifyOrderV1,
  type FillIntentV1Body,
  type FillIntentV1Terms,
  type FillV1Body,
  type FillV1Terms,
  type ProtocolAuthV1,
  type SignedOrderTerms,
} from "./order-signing.js";
import { protocolMessageBytes } from "./protocol-v2-wire.js";
import { testKey, type TestKey } from "./quote-test-helper.js";

const ZERO_COMMITMENT = `0x${"00".repeat(32)}`;
const MAKER_ETH = "0x1111111111111111111111111111111111111111";
const TAKER_ETH = "0x2222222222222222222222222222222222222222";
const AMOUNT = "1000000000000000";

const maker = testKey(61);
const taker = testKey(62);

function hex(bytes: Uint8Array): string {
  return `0x${Buffer.from(bytes).toString("hex")}`;
}

function nonce(byte: number): string {
  return `0x${byte.toString(16).padStart(2, "0").repeat(32)}`;
}

function sign<T extends Record<string, unknown>>(
  base: T,
  payload: TypedDataPayload,
  key: TestKey,
): T & { signature: string; publicKey: string; descriptor: string } {
  const signature = new Uint8Array(CryptoBytes);
  cryptoSignSignature(
    signature,
    computeMessageDigest(protocolMessageBytes(payload)),
    key.secretKey,
    false,
    SCHEME_TAG_MSG,
  );
  return {
    ...base,
    signature: hex(signature),
    publicKey: key.publicKey,
    descriptor: "0x010000",
  };
}

export interface SignedFillBodies {
  orderId: string;
  /** The body of POST /api/orders/signed. */
  create: Record<string, unknown>;
  /** The body of POST /api/orders/:id/fill, without a maker token. */
  fill: Record<string, unknown>;
}

/**
 * A signed order and the maker's fill of one taker proposal, dated around
 * `now` on the book's own clock. `nonceByte` keeps orders of one test apart.
 */
export function signedFillBodies(options: {
  now: number;
  nonceByte: number;
  direction: "eth->qrl" | "qrl->eth";
  visibility: "public" | "private";
  makerToken: string;
  shareToken?: string;
}): SignedFillBodies {
  const { now, direction, visibility } = options;
  const orderNonce = nonce(options.nonceByte);
  const order: Record<string, unknown> = {
    direction,
    asset: "ETH",
    fromAmount: AMOUNT,
    toAmount: AMOUNT,
    makerEthAccount: MAKER_ETH,
    makerQrlAccount: maker.account,
    visibility,
  };
  const shareToken = options.shareToken;
  if (visibility === "private" && shareToken === undefined) {
    throw new Error("a private order needs a share token");
  }
  const orderBase = {
    version: "2" as const,
    scheme: "qrl-sign-message-v2" as const,
    issuedAt: now - 10,
    expiresAt: now + 3600,
    nonce: orderNonce,
    makerTokenCommitment: computeMakerTokenCommitment(options.makerToken),
    shareTokenCommitment:
      shareToken === undefined
        ? ZERO_COMMITMENT
        : computeShareTokenCommitment(shareToken),
  };
  const orderTerms: SignedOrderTerms = {
    direction,
    asset: "ETH",
    fromAmount: AMOUNT,
    toAmount: AMOUNT,
    makerEthAccount: `eip155:11155111:${MAKER_ETH}`,
    makerQrlAccount: maker.account,
    visibility,
    allowedTakerEth: "",
    allowedTakerQrl: "",
    prelocked: false,
    hashlock: ZERO_COMMITMENT,
    initiatorTimeout: "0",
    issuedAt: String(orderBase.issuedAt),
    expiresAt: String(orderBase.expiresAt),
    nonce: orderNonce,
    makerTokenCommitment: orderBase.makerTokenCommitment,
    shareTokenCommitment: orderBase.shareTokenCommitment,
    ...ORDER_V1_DEPLOYMENT,
  };
  const orderAuth = sign(
    orderBase,
    buildOrderV1Payload(orderTerms, orderBase.scheme),
    maker,
  );
  const verified = verifyOrderV1(order, orderAuth, { now });

  const requestNonce = nonce((options.nonceByte + 1) % 256);
  const releaseCommitment = computeReleaseCommitment(
    verified.orderDigest,
    requestNonce,
    nonce((options.nonceByte + 2) % 256),
  );
  const intentBody: FillIntentV1Body = {
    orderDigest: verified.orderDigest,
    takerEthAccount: TAKER_ETH,
    takerQrlAccount: taker.account,
    releaseCommitment,
  };
  const intentBase = {
    version: "2" as const,
    scheme: "qrl-sign-message-v2" as const,
    issuedAt: now - 5,
    expiresAt: now + 115,
    nonce: requestNonce,
  };
  const intentTerms: FillIntentV1Terms = {
    orderDigest: verified.orderDigest,
    requestNonce,
    takerEthAccount: `eip155:11155111:${TAKER_ETH}`,
    takerQrlAccount: taker.account,
    releaseCommitment,
    issuedAt: String(intentBase.issuedAt),
    expiresAt: String(intentBase.expiresAt),
    ...ORDER_V1_DEPLOYMENT,
  };
  const intentAuth: ProtocolAuthV1 = sign(
    intentBase,
    buildFillIntentV1Payload(intentTerms, intentBase.scheme),
    taker,
  );
  const intent = verifyFillIntentV1(intentBody, intentAuth, verified, { now });

  const fillBody: FillV1Body = {
    orderDigest: verified.orderDigest,
    intentDigest: intent.intentDigest,
    takerEthAccount: TAKER_ETH,
    takerQrlAccount: taker.account,
    releaseCommitment,
    hashlock: nonce((options.nonceByte + 3) % 256),
    initiatorTimeout: now + 7200,
    responderTimeout: now + 3600,
  };
  const fillBase = {
    version: "2" as const,
    scheme: "qrl-sign-message-v2" as const,
    issuedAt: now,
    expiresAt: now + 60,
    nonce: nonce((options.nonceByte + 4) % 256),
  };
  const fillTerms: FillV1Terms = {
    orderDigest: verified.orderDigest,
    orderNonce,
    intentDigest: intent.intentDigest,
    fillNonce: fillBase.nonce,
    takerEthAccount: `eip155:11155111:${TAKER_ETH}`,
    takerQrlAccount: taker.account,
    releaseCommitment,
    hashlock: fillBody.hashlock,
    initiatorTimeout: String(fillBody.initiatorTimeout),
    responderTimeout: String(fillBody.responderTimeout),
    issuedAt: String(fillBase.issuedAt),
    respondBy: String(fillBase.expiresAt),
    ...ORDER_V1_DEPLOYMENT,
  };
  const fillAuth: ProtocolAuthV1 = sign(
    fillBase,
    buildFillV1Payload(fillTerms, fillBase.scheme),
    maker,
  );
  return {
    orderId: verified.orderId,
    create: {
      order,
      auth: orderAuth,
      makerToken: options.makerToken,
      ...(shareToken === undefined ? {} : { shareToken }),
    },
    fill: {
      fill: fillBody,
      auth: fillAuth,
      intent: intentBody,
      intentAuth,
    },
  };
}
