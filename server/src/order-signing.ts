import { isRecord } from "./guards.js";
import {
  ORDER_V2_DOMAIN,
  ORDER_V2_DEPLOYMENT,
  protocolMessageBytes,
  assertV2Deployment,
  PROTOCOL_V2_FIELDS,
  QUOTE_V2_MAX_LIFETIME_S,
  SWAP_REQUEST_DIGEST_PREFIX,
  SWAP_REQUEST_FIELDS,
  SWAP_REQUEST_LIFETIME_S,
  SWAP_REQUEST_ORDER_NONCE_PREFIX,
  SWAP_REQUEST_SHARE_TOKEN_PREFIX,
} from "./protocol-v2-wire.js";
// Portable maker authorization for OrderV1. The order book reconstructs the
// payload from the submitted economic terms and verifies the ML-DSA-87 proof;
// it never accepts an arbitrary wallet-supplied payload as authoritative.

import { sha256 } from "@noble/hashes/sha2.js";
import {
  ML_DSA_87_PUBLIC_KEY_BYTES,
  ML_DSA_87_SIGNATURE_BYTES,
  verifyMessageForSigner,
  type TypedDataPayload,
} from "@qrlwallet/connect";
import { getBytes } from "ethers";
import { isKnownAsset, requireAsset, type AssetSymbol } from "./assets.js";
import { ApiError } from "./errors.js";

/** Source compatibility name; the wire domain is exclusively V2. */
export const ORDER_V1_DOMAIN = ORDER_V2_DOMAIN;

export const ORDER_V1_FIELDS = [
  { name: "direction", type: "string" },
  { name: "asset", type: "string" },
  { name: "fromAmount", type: "uint256" },
  { name: "toAmount", type: "uint256" },
  { name: "makerEthAccount", type: "string" },
  { name: "makerQrlAccount", type: "string" },
  { name: "visibility", type: "string" },
  { name: "allowedTakerEth", type: "string" },
  { name: "allowedTakerQrl", type: "string" },
  { name: "prelocked", type: "bool" },
  { name: "hashlock", type: "bytes32" },
  { name: "initiatorTimeout", type: "uint64" },
  { name: "issuedAt", type: "uint64" },
  { name: "expiresAt", type: "uint64" },
  { name: "nonce", type: "bytes32" },
  { name: "makerTokenCommitment", type: "bytes32" },
  { name: "shareTokenCommitment", type: "bytes32" },
  { name: "ethChainId", type: "uint256" },
  { name: "ethHtlc", type: "string" },
  { name: "qrlChainId", type: "uint256" },
  { name: "qrlHtlc", type: "string" },
] as const;

export const FILL_INTENT_V1_FIELDS = [
  { name: "orderDigest", type: "bytes32" },
  { name: "requestNonce", type: "bytes32" },
  { name: "takerEthAccount", type: "string" },
  { name: "takerQrlAccount", type: "string" },
  { name: "releaseCommitment", type: "bytes32" },
  { name: "issuedAt", type: "uint64" },
  { name: "expiresAt", type: "uint64" },
  { name: "ethChainId", type: "uint256" },
  { name: "ethHtlc", type: "string" },
  { name: "qrlChainId", type: "uint256" },
  { name: "qrlHtlc", type: "string" },
] as const;

export const FILL_V1_FIELDS = [
  { name: "orderDigest", type: "bytes32" },
  { name: "orderNonce", type: "bytes32" },
  { name: "intentDigest", type: "bytes32" },
  { name: "fillNonce", type: "bytes32" },
  { name: "takerEthAccount", type: "string" },
  { name: "takerQrlAccount", type: "string" },
  { name: "releaseCommitment", type: "bytes32" },
  { name: "hashlock", type: "bytes32" },
  { name: "initiatorTimeout", type: "uint64" },
  { name: "responderTimeout", type: "uint64" },
  { name: "issuedAt", type: "uint64" },
  { name: "respondBy", type: "uint64" },
  { name: "ethChainId", type: "uint256" },
  { name: "ethHtlc", type: "string" },
  { name: "qrlChainId", type: "uint256" },
  { name: "qrlHtlc", type: "string" },
] as const;

export const CANCEL_V1_FIELDS = [
  { name: "orderDigest", type: "bytes32" },
  { name: "orderNonce", type: "bytes32" },
  { name: "cancelNonce", type: "bytes32" },
  { name: "issuedAt", type: "uint64" },
  { name: "reasonCode", type: "uint8" },
  { name: "ethChainId", type: "uint256" },
  { name: "ethHtlc", type: "string" },
  { name: "qrlChainId", type: "uint256" },
  { name: "qrlHtlc", type: "string" },
] as const;

export const ORDER_V1_DEPLOYMENT = ORDER_V2_DEPLOYMENT;

export type OrderSigningScheme = "qrl-sign-message-v2";

export interface ProtocolAuthV1 {
  version: "2";
  scheme: OrderSigningScheme;
  issuedAt: number;
  expiresAt: number;
  nonce: string;
  signature: string;
  publicKey: string;
  descriptor: string;
}

export interface MakerOrderAuthV1 extends ProtocolAuthV1 {
  makerTokenCommitment: string;
  shareTokenCommitment: string;
}

export interface ProtocolVerificationOptions {
  now?: number;
  allowExpired?: boolean;
}

export interface ProtocolDeploymentTerms extends Record<string, unknown> {
  ethChainId: string;
  ethHtlc: string;
  qrlChainId: string;
  qrlHtlc: string;
}

export interface SignedOrderBaseTerms extends ProtocolDeploymentTerms {
  direction: "eth->qrl" | "qrl->eth";
  asset: "ETH" | "USDC" | "tUSDT";
  fromAmount: string;
  toAmount: string;
  makerEthAccount: string;
  makerQrlAccount: string;
  visibility: "public" | "private";
  allowedTakerEth: string;
  allowedTakerQrl: string;
  prelocked: boolean;
  hashlock: string;
  initiatorTimeout: string;
}

export interface SignedOrderTerms extends SignedOrderBaseTerms {
  issuedAt: string;
  expiresAt: string;
  nonce: string;
  makerTokenCommitment: string;
  shareTokenCommitment: string;
}

export interface VerifiedOrderV1 {
  orderId: string;
  orderDigest: string;
  order: Record<string, unknown>;
  auth: MakerOrderAuthV1;
  terms: SignedOrderTerms;
}

export interface FillIntentV1Body extends Record<string, unknown> {
  orderDigest: string;
  takerEthAccount: string;
  takerQrlAccount: string;
  releaseCommitment: string;
}

export interface FillIntentV1Terms extends ProtocolDeploymentTerms {
  orderDigest: string;
  takerEthAccount: string;
  takerQrlAccount: string;
  releaseCommitment: string;
  issuedAt: string;
  expiresAt: string;
  requestNonce: string;
}

export interface VerifiedFillIntentV1 {
  intentDigest: string;
  intent: FillIntentV1Body;
  auth: ProtocolAuthV1;
  terms: FillIntentV1Terms;
}

export interface FillV1Body extends Record<string, unknown> {
  orderDigest: string;
  intentDigest: string;
  takerEthAccount: string;
  takerQrlAccount: string;
  releaseCommitment: string;
  hashlock: string;
  initiatorTimeout: number;
  responderTimeout: number;
}

export interface FillV1Terms extends ProtocolDeploymentTerms {
  orderDigest: string;
  intentDigest: string;
  takerEthAccount: string;
  takerQrlAccount: string;
  releaseCommitment: string;
  hashlock: string;
  initiatorTimeout: string;
  responderTimeout: string;
  orderNonce: string;
  fillNonce: string;
  issuedAt: string;
  respondBy: string;
}

export interface VerifiedFillV1 {
  fillDigest: string;
  fill: FillV1Body;
  auth: ProtocolAuthV1;
  terms: FillV1Terms;
}

export interface CancelV1Body extends Record<string, unknown> {
  orderDigest: string;
  reasonCode: number;
}

export interface CancelV1Terms extends ProtocolDeploymentTerms {
  orderDigest: string;
  reasonCode: number;
  orderNonce: string;
  cancelNonce: string;
  issuedAt: string;
}

export interface VerifiedCancelV1 {
  cancelDigest: string;
  cancel: CancelV1Body;
  auth: ProtocolAuthV1;
  terms: CancelV1Terms;
}

const ETH_ADDR_RE = /^0x[0-9a-f]{40}$/;
// Portable V2 binds the full 64-byte QRL identity.
const QRL_ADDR_RE = /^Q[0-9a-f]{128}$/;
const HASHLOCK_RE = /^0x[0-9a-f]{64}$/;
const BYTES32_RE = /^0x[0-9a-f]{64}$/;
const AMOUNT_RE = /^(?:0|[1-9][0-9]{0,29})$/;
const SIGNATURE_RE = new RegExp(
  `^0x[0-9a-f]{${ML_DSA_87_SIGNATURE_BYTES * 2}}$`,
);
const PUBLIC_KEY_RE = new RegExp(
  `^0x[0-9a-f]{${ML_DSA_87_PUBLIC_KEY_BYTES * 2}}$`,
);
const DESCRIPTOR_RE = /^0x[0-9a-f]{6}$/;
const EMPTY_HASHLOCK = `0x${"00".repeat(32)}`;
const MAX_ORDER_LIFETIME_S = 48 * 3600;
const MAX_FILL_INTENT_LIFETIME_S = 120;
const MIN_FILL_RESPONSE_S = 60;
const MAX_FILL_RESPONSE_S = 900;
const MIN_RESPONDER_RUNWAY_AFTER_RESPONSE_S = 600;
const MIN_PRELOCK_RUNWAY_S = 9_000;
const MAX_RESPONDER_WINDOW_S = 2 * 60 * 60;
const MAX_INITIATOR_WINDOW_S = 4 * 60 * 60;
const MIN_PRELOCK_LISTING_WINDOW_S = 3 * 60 * 60;
const MAX_PRELOCK_LISTING_WINDOW_S = 72 * 60 * 60;
const MAX_CLOCK_SKEW_S = 5 * 60;
const MIN_REMAINING_LIFETIME_S = 60;
export const RELEASE_V1_PREFIX = "QuantaSwap ReleaseV2\0";
const RELEASE_V1_PREFIX_BYTES = new TextEncoder().encode(RELEASE_V1_PREFIX);
export const ORDER_ID_V1_PREFIX = "QuantaSwap OrderV2 id\0";
const ORDER_ID_V1_PREFIX_BYTES = new TextEncoder().encode(ORDER_ID_V1_PREFIX);
const PROTOCOL_AUTH_KEYS = [
  "version",
  "scheme",
  "issuedAt",
  "expiresAt",
  "nonce",
  "signature",
  "publicKey",
  "descriptor",
] as const;
const MAKER_ORDER_AUTH_KEYS = [
  ...PROTOCOL_AUTH_KEYS,
  "makerTokenCommitment",
  "shareTokenCommitment",
] as const;
const ZERO_BYTES32 = `0x${"00".repeat(32)}`;
const MAKER_CAPABILITY_V1_PREFIX = new TextEncoder().encode(
  "QuantaSwap Maker capability V2\0",
);
const SHARE_CAPABILITY_V1_PREFIX = new TextEncoder().encode(
  "QuantaSwap Share capability V2\0",
);
const RAW_CAPABILITY_RE = /^[0-9a-f]{64}$/;

function invalid(message: string): never {
  throw new ApiError(400, message);
}

function objectValue(raw: unknown, field: string): Record<string, unknown> {
  if (!isRecord(raw)) {
    invalid(`${field} must be an object`);
  }
  return raw;
}

function exactObject(
  raw: unknown,
  field: string,
  keys: readonly string[],
): Record<string, unknown> {
  const object = objectValue(raw, field);
  const allowed = new Set(keys);
  for (const key of Object.keys(object)) {
    if (!allowed.has(key)) invalid(`${field}.${key} is not supported`);
  }
  for (const key of keys) {
    if (!(key in object)) invalid(`${field}.${key} is required`);
  }
  return object;
}

function allowedObject(
  raw: unknown,
  field: string,
  keys: readonly string[],
): Record<string, unknown> {
  const object = objectValue(raw, field);
  const allowed = new Set(keys);
  for (const key of Object.keys(object)) {
    if (!allowed.has(key)) invalid(`${field}.${key} is not supported`);
  }
  return object;
}

function exactString(raw: unknown, field: string, pattern: RegExp): string {
  if (typeof raw !== "string" || !pattern.test(raw))
    invalid(`${field} is invalid`);
  return raw;
}

function exactInteger(raw: unknown, field: string): number {
  if (
    typeof raw !== "number" ||
    !Number.isSafeInteger(raw) ||
    raw < 0 ||
    Object.is(raw, -0)
  ) {
    invalid(`${field} must be a non-negative safe integer`);
  }
  return raw;
}

function exactUint8(raw: unknown, field: string): number {
  const value = exactInteger(raw, field);
  if (value > 255) invalid(`${field} must fit uint8`);
  return value;
}

function concatBytes(...parts: Uint8Array[]): Uint8Array {
  const result = new Uint8Array(
    parts.reduce((length, part) => length + part.length, 0),
  );
  let offset = 0;
  for (const part of parts) {
    result.set(part, offset);
    offset += part.length;
  }
  return result;
}

function canonicalOrderBody(raw: unknown): {
  body: Record<string, unknown>;
  terms: SignedOrderBaseTerms;
} {
  const input = allowedObject(raw, "order", [
    "direction",
    "asset",
    "fromAmount",
    "toAmount",
    "makerEthAccount",
    "makerQrlAccount",
    "visibility",
    "allowedTakerEth",
    "allowedTakerQrl",
    "prelock",
  ]);
  const direction = input["direction"];
  if (direction !== "eth->qrl" && direction !== "qrl->eth") {
    invalid("order.direction is invalid");
  }
  const asset = input["asset"];
  if (typeof asset !== "string" || !isKnownAsset(asset))
    invalid("order.asset is invalid");
  const fromAmount = exactString(
    input["fromAmount"],
    "order.fromAmount",
    AMOUNT_RE,
  );
  const toAmount = exactString(input["toAmount"], "order.toAmount", AMOUNT_RE);
  const makerEthAccount = exactString(
    input["makerEthAccount"],
    "order.makerEthAccount",
    ETH_ADDR_RE,
  );
  const makerQrlAccount = exactString(
    input["makerQrlAccount"],
    "order.makerQrlAccount",
    QRL_ADDR_RE,
  );
  const visibility = input["visibility"];
  if (visibility !== "public" && visibility !== "private") {
    invalid("order.visibility is invalid");
  }

  let allowedTakerEth = "";
  let allowedTakerQrl = "";
  if (visibility === "private") {
    if (input["allowedTakerEth"] !== undefined) {
      allowedTakerEth = exactString(
        input["allowedTakerEth"],
        "order.allowedTakerEth",
        ETH_ADDR_RE,
      );
    }
    if (input["allowedTakerQrl"] !== undefined) {
      allowedTakerQrl = exactString(
        input["allowedTakerQrl"],
        "order.allowedTakerQrl",
        QRL_ADDR_RE,
      );
    }
  } else if (
    input["allowedTakerEth"] !== undefined ||
    input["allowedTakerQrl"] !== undefined
  ) {
    invalid("public signed orders cannot restrict the taker");
  }

  let prelocked = false;
  let hashlock = EMPTY_HASHLOCK;
  let initiatorTimeout = "0";
  let prelockBody: { hashlock: string; initiatorTimeout: number } | undefined;
  if (input["prelock"] !== undefined) {
    const prelock = exactObject(input["prelock"], "order.prelock", [
      "hashlock",
      "initiatorTimeout",
    ]);
    prelocked = true;
    hashlock = exactString(
      prelock["hashlock"],
      "order.prelock.hashlock",
      HASHLOCK_RE,
    );
    const timeout = exactInteger(
      prelock["initiatorTimeout"],
      "order.prelock.initiatorTimeout",
    );
    initiatorTimeout = String(timeout);
    prelockBody = { hashlock, initiatorTimeout: timeout };
  }

  const body: Record<string, unknown> = {
    direction,
    asset,
    fromAmount,
    toAmount,
    makerEthAccount,
    makerQrlAccount,
    visibility,
    ...(allowedTakerEth === "" ? {} : { allowedTakerEth }),
    ...(allowedTakerQrl === "" ? {} : { allowedTakerQrl }),
    ...(prelockBody === undefined ? {} : { prelock: prelockBody }),
  };

  return {
    body,
    terms: {
      direction,
      asset,
      fromAmount,
      toAmount,
      makerEthAccount: `eip155:${ORDER_V1_DEPLOYMENT.ethChainId}:${makerEthAccount}`,
      makerQrlAccount,
      visibility,
      allowedTakerEth:
        allowedTakerEth === ""
          ? ""
          : `eip155:${ORDER_V1_DEPLOYMENT.ethChainId}:${allowedTakerEth}`,
      allowedTakerQrl,
      prelocked,
      hashlock,
      initiatorTimeout,
      ...ORDER_V1_DEPLOYMENT,
    },
  };
}

export function deriveOrderV1Id(
  makerQrlAccount: string,
  nonce: string,
): string {
  if (!QRL_ADDR_RE.test(makerQrlAccount) || !BYTES32_RE.test(nonce)) {
    invalid("OrderV1 identity is invalid");
  }
  return Buffer.from(
    sha256(
      concatBytes(
        ORDER_ID_V1_PREFIX_BYTES,
        getBytes(`0x${makerQrlAccount.slice(1)}`),
        getBytes(nonce),
      ),
    ),
  ).toString("hex");
}

function capabilityCommitment(
  rawToken: string,
  prefix: Uint8Array,
  field: string,
): string {
  if (!RAW_CAPABILITY_RE.test(rawToken)) invalid(`${field} is invalid`);
  const digest = sha256(concatBytes(prefix, getBytes(`0x${rawToken}`)));
  return `0x${Buffer.from(digest).toString("hex")}`;
}

export function computeMakerTokenCommitment(rawToken: string): string {
  return capabilityCommitment(
    rawToken,
    MAKER_CAPABILITY_V1_PREFIX,
    "makerToken",
  );
}

export function computeShareTokenCommitment(rawToken: string): string {
  return capabilityCommitment(
    rawToken,
    SHARE_CAPABILITY_V1_PREFIX,
    "shareToken",
  );
}

function parseAuth(
  raw: unknown,
  field = "auth",
  exact = false,
): ProtocolAuthV1 {
  const auth = exact
    ? exactObject(raw, field, PROTOCOL_AUTH_KEYS)
    : objectValue(raw, field);
  if (auth["version"] !== "2") invalid(`${field}.version must be 2`);
  const scheme = auth["scheme"];
  if (scheme !== "qrl-sign-message-v2") {
    invalid(`${field}.scheme is unsupported`);
  }
  const descriptor = exactString(
    auth["descriptor"],
    `${field}.descriptor`,
    DESCRIPTOR_RE,
  );
  return {
    version: "2",
    scheme,
    issuedAt: exactInteger(auth["issuedAt"], `${field}.issuedAt`),
    expiresAt: exactInteger(auth["expiresAt"], `${field}.expiresAt`),
    nonce: exactString(auth["nonce"], `${field}.nonce`, BYTES32_RE),
    signature: exactString(
      auth["signature"],
      `${field}.signature`,
      SIGNATURE_RE,
    ),
    publicKey: exactString(
      auth["publicKey"],
      `${field}.publicKey`,
      PUBLIC_KEY_RE,
    ),
    descriptor,
  };
}

function parseMakerOrderAuth(raw: unknown): MakerOrderAuthV1 {
  const exact = exactObject(raw, "auth", MAKER_ORDER_AUTH_KEYS);
  return {
    ...parseAuth(exact),
    makerTokenCommitment: exactString(
      exact["makerTokenCommitment"],
      "auth.makerTokenCommitment",
      BYTES32_RE,
    ),
    shareTokenCommitment: exactString(
      exact["shareTokenCommitment"],
      "auth.shareTokenCommitment",
      BYTES32_RE,
    ),
  };
}

function buildPayload(
  primaryType: string,
  fields: readonly { name: string; type: string }[],
  terms: Record<string, unknown>,
  scheme: OrderSigningScheme,
): TypedDataPayload {
  if (scheme !== "qrl-sign-message-v2")
    throw new Error("Unsupported portable V2 scheme");
  return {
    types: { [primaryType]: [...fields] },
    primaryType,
    domain: { ...ORDER_V2_DOMAIN },
    message: terms,
  };
}

function semanticDigest(
  primaryType: string,
  fields: readonly { name: string; type: string }[],
  terms: Record<string, unknown>,
): string {
  return (
    "0x" +
    Buffer.from(
      sha256(
        protocolMessageBytes(
          buildPayload(primaryType, fields, terms, "qrl-sign-message-v2"),
        ),
      ),
    ).toString("hex")
  );
}

export function buildOrderV1Payload(
  terms: SignedOrderTerms,
  scheme: OrderSigningScheme,
): TypedDataPayload {
  return buildPayload("OrderV2", ORDER_V1_FIELDS, terms, scheme);
}

export function buildFillIntentV1Payload(
  terms: FillIntentV1Terms,
  scheme: OrderSigningScheme,
): TypedDataPayload {
  return buildPayload("FillIntentV2", FILL_INTENT_V1_FIELDS, terms, scheme);
}

export function buildFillV1Payload(
  terms: FillV1Terms,
  scheme: OrderSigningScheme,
): TypedDataPayload {
  return buildPayload("FillV2", FILL_V1_FIELDS, terms, scheme);
}

export function buildCancelV1Payload(
  terms: CancelV1Terms,
  scheme: OrderSigningScheme,
): TypedDataPayload {
  return buildPayload("CancelV2", CANCEL_V1_FIELDS, terms, scheme);
}

export function orderDigest(terms: SignedOrderTerms): string {
  return semanticDigest("OrderV2", ORDER_V1_FIELDS, terms);
}

export function intentDigest(terms: FillIntentV1Terms): string {
  return semanticDigest("FillIntentV2", FILL_INTENT_V1_FIELDS, terms);
}

export function fillDigest(terms: FillV1Terms): string {
  return semanticDigest("FillV2", FILL_V1_FIELDS, terms);
}

export function cancelDigest(terms: CancelV1Terms): string {
  return semanticDigest("CancelV2", CANCEL_V1_FIELDS, terms);
}

export function computeReleaseCommitment(
  orderDigestValue: string,
  requestNonce: string,
  releaseSecret: string,
): string {
  const canonicalOrderDigest = exactString(
    orderDigestValue,
    "orderDigest",
    BYTES32_RE,
  );
  const canonicalRequestNonce = exactString(
    requestNonce,
    "requestNonce",
    BYTES32_RE,
  );
  const canonicalReleaseSecret = exactString(
    releaseSecret,
    "releaseSecret",
    BYTES32_RE,
  );
  const digest = sha256(
    concatBytes(
      RELEASE_V1_PREFIX_BYTES,
      getBytes(canonicalOrderDigest),
      getBytes(canonicalRequestNonce),
      getBytes(canonicalReleaseSecret),
    ),
  );
  return `0x${Buffer.from(digest).toString("hex")}`;
}

function verifyProof(
  signer: string,
  auth: ProtocolAuthV1,
  payload: TypedDataPayload,
): boolean {
  assertV2Deployment();
  return (
    auth.version === "2" &&
    auth.scheme === "qrl-sign-message-v2" &&
    verifyMessageForSigner({
      expectedSigner: signer,
      descriptor: auth.descriptor,
      signature: auth.signature,
      publicKey: auth.publicKey,
      messageBytes: protocolMessageBytes(payload),
    })
  );
}

export function verifyOrderV1(
  rawOrder: unknown,
  rawAuth: unknown,
  options: ProtocolVerificationOptions = {},
): VerifiedOrderV1 {
  const { body, terms: baseTerms } = canonicalOrderBody(rawOrder);
  const auth = parseMakerOrderAuth(rawAuth);
  const now = options.now ?? Math.floor(Date.now() / 1000);
  if (auth.expiresAt <= auth.issuedAt)
    invalid("signed order expiry must follow issuance");
  if (auth.expiresAt - auth.issuedAt > MAX_ORDER_LIFETIME_S) {
    invalid("signed order lifetime exceeds 48 hours");
  }
  if (auth.issuedAt > now + MAX_CLOCK_SKEW_S)
    invalid("signed order issuance is in the future");
  if (
    !options.allowExpired &&
    auth.expiresAt < now + MIN_REMAINING_LIFETIME_S
  ) {
    invalid("signed order is expired or too close to expiry");
  }
  if (
    baseTerms.prelocked &&
    auth.expiresAt > Number(baseTerms.initiatorTimeout)
  ) {
    invalid("signed order expiry exceeds the prelock timeout");
  }
  if (baseTerms.prelocked) {
    const prelockWindow = Number(baseTerms.initiatorTimeout) - auth.issuedAt;
    if (
      prelockWindow < MIN_PRELOCK_LISTING_WINDOW_S ||
      prelockWindow > MAX_PRELOCK_LISTING_WINDOW_S
    ) {
      invalid("signed prelock timeout is outside the listing window");
    }
  }

  if (auth.makerTokenCommitment === ZERO_BYTES32) {
    invalid("auth.makerTokenCommitment cannot be zero");
  }
  if (
    (baseTerms.visibility === "public" &&
      auth.shareTokenCommitment !== ZERO_BYTES32) ||
    (baseTerms.visibility === "private" &&
      auth.shareTokenCommitment === ZERO_BYTES32)
  ) {
    invalid("auth.shareTokenCommitment does not match order visibility");
  }

  const terms: SignedOrderTerms = {
    ...baseTerms,
    issuedAt: String(auth.issuedAt),
    expiresAt: String(auth.expiresAt),
    nonce: auth.nonce,
    makerTokenCommitment: auth.makerTokenCommitment,
    shareTokenCommitment: auth.shareTokenCommitment,
  };
  const payload = buildOrderV1Payload(terms, auth.scheme);
  if (!verifyProof(terms.makerQrlAccount, auth, payload)) {
    throw new ApiError(401, "maker signature is invalid");
  }

  return {
    orderId: deriveOrderV1Id(baseTerms.makerQrlAccount, auth.nonce),
    orderDigest: orderDigest(terms),
    order: body,
    auth,
    terms,
  };
}

// V2 entry points. Compatibility names above reject all V1 wire proofs.
export { ORDER_V2_DOMAIN, ORDER_V2_DEPLOYMENT, protocolMessageBytes };
export {
  verifyOrderV1 as verifyOrderV2,
  verifyFillIntentV1 as verifyFillIntentV2,
  verifyFillV1 as verifyFillV2,
  verifyCancelV1 as verifyCancelV2,
  deriveOrderV1Id as deriveOrderV2Id,
};
export type ProtocolAuthV2 = ProtocolAuthV1;
export type MakerOrderAuthV2 = MakerOrderAuthV1;

function canonicalFillIntentBody(raw: unknown): FillIntentV1Body {
  const body = exactObject(raw, "intent", [
    "orderDigest",
    "takerEthAccount",
    "takerQrlAccount",
    "releaseCommitment",
  ]);
  return {
    orderDigest: exactString(
      body["orderDigest"],
      "intent.orderDigest",
      BYTES32_RE,
    ),
    takerEthAccount: exactString(
      body["takerEthAccount"],
      "intent.takerEthAccount",
      ETH_ADDR_RE,
    ),
    takerQrlAccount: exactString(
      body["takerQrlAccount"],
      "intent.takerQrlAccount",
      QRL_ADDR_RE,
    ),
    releaseCommitment: exactString(
      body["releaseCommitment"],
      "intent.releaseCommitment",
      BYTES32_RE,
    ),
  };
}

function canonicalFillBody(raw: unknown): FillV1Body {
  const body = exactObject(raw, "fill", [
    "orderDigest",
    "intentDigest",
    "takerEthAccount",
    "takerQrlAccount",
    "releaseCommitment",
    "hashlock",
    "initiatorTimeout",
    "responderTimeout",
  ]);
  const hashlock = exactString(body["hashlock"], "fill.hashlock", HASHLOCK_RE);
  if (hashlock === EMPTY_HASHLOCK) invalid("fill.hashlock cannot be zero");
  return {
    orderDigest: exactString(
      body["orderDigest"],
      "fill.orderDigest",
      BYTES32_RE,
    ),
    intentDigest: exactString(
      body["intentDigest"],
      "fill.intentDigest",
      BYTES32_RE,
    ),
    takerEthAccount: exactString(
      body["takerEthAccount"],
      "fill.takerEthAccount",
      ETH_ADDR_RE,
    ),
    takerQrlAccount: exactString(
      body["takerQrlAccount"],
      "fill.takerQrlAccount",
      QRL_ADDR_RE,
    ),
    releaseCommitment: exactString(
      body["releaseCommitment"],
      "fill.releaseCommitment",
      BYTES32_RE,
    ),
    hashlock,
    initiatorTimeout: exactInteger(
      body["initiatorTimeout"],
      "fill.initiatorTimeout",
    ),
    responderTimeout: exactInteger(
      body["responderTimeout"],
      "fill.responderTimeout",
    ),
  };
}

function canonicalCancelBody(raw: unknown): CancelV1Body {
  const body = exactObject(raw, "cancel", ["orderDigest", "reasonCode"]);
  return {
    orderDigest: exactString(
      body["orderDigest"],
      "cancel.orderDigest",
      BYTES32_RE,
    ),
    reasonCode: exactUint8(body["reasonCode"], "cancel.reasonCode"),
  };
}

function assertInitialAcceptance(
  auth: ProtocolAuthV1,
  now: number,
  artifact: string,
  allowExpired: boolean,
): void {
  if (auth.issuedAt > now + MAX_CLOCK_SKEW_S) {
    invalid(`${artifact} issuance is in the future`);
  }
  if (!allowExpired && auth.expiresAt <= now) invalid(`${artifact} is expired`);
}

function assertOrderValidity(
  order: VerifiedOrderV1,
  artifactIssuedAt: number,
  now: number,
  allowExpired: boolean,
): void {
  if (!allowExpired && now >= order.auth.expiresAt)
    invalid("referenced order is expired");
  if (
    artifactIssuedAt < order.auth.issuedAt ||
    artifactIssuedAt >= order.auth.expiresAt
  ) {
    invalid("artifact issuance falls outside the order validity window");
  }
}

function caipEthAccount(account: string): string {
  return `eip155:${ORDER_V1_DEPLOYMENT.ethChainId}:${account}`;
}

function assertOrderReference(order: VerifiedOrderV1, digest: string): void {
  if (digest !== order.orderDigest)
    invalid("orderDigest does not match the signed order");
}

function assertAllowedTaker(
  order: VerifiedOrderV1,
  eth: string,
  qrl: string,
): void {
  if (
    order.terms.allowedTakerEth !== "" &&
    order.terms.allowedTakerEth !== eth
  ) {
    invalid("taker ETH account is not allowed by the signed order");
  }
  if (
    order.terms.allowedTakerQrl !== "" &&
    order.terms.allowedTakerQrl !== qrl
  ) {
    invalid("taker QRL account is not allowed by the signed order");
  }
}

export function verifyFillIntentV1(
  rawIntent: unknown,
  rawAuth: unknown,
  order: VerifiedOrderV1,
  options: ProtocolVerificationOptions = {},
): VerifiedFillIntentV1 {
  const intent = canonicalFillIntentBody(rawIntent);
  const auth = parseAuth(rawAuth, "auth", true);
  const now = options.now ?? Math.floor(Date.now() / 1000);
  const allowExpired = options.allowExpired ?? false;
  assertOrderReference(order, intent.orderDigest);
  assertOrderValidity(order, auth.issuedAt, now, allowExpired);
  if (auth.expiresAt <= auth.issuedAt) {
    invalid("fill intent expiry must follow issuance");
  }
  if (auth.expiresAt - auth.issuedAt > MAX_FILL_INTENT_LIFETIME_S) {
    invalid("fill intent lifetime exceeds 120 seconds");
  }
  if (auth.expiresAt > order.auth.expiresAt) {
    invalid("fill intent expiry exceeds the order validity window");
  }
  assertInitialAcceptance(auth, now, "fill intent", allowExpired);

  const takerEthAccount = caipEthAccount(intent.takerEthAccount);
  assertAllowedTaker(order, takerEthAccount, intent.takerQrlAccount);
  const terms: FillIntentV1Terms = {
    orderDigest: intent.orderDigest,
    requestNonce: auth.nonce,
    takerEthAccount,
    takerQrlAccount: intent.takerQrlAccount,
    releaseCommitment: intent.releaseCommitment,
    issuedAt: String(auth.issuedAt),
    expiresAt: String(auth.expiresAt),
    ...ORDER_V1_DEPLOYMENT,
  };
  const payload = buildFillIntentV1Payload(terms, auth.scheme);
  if (!verifyProof(intent.takerQrlAccount, auth, payload)) {
    throw new ApiError(401, "taker signature is invalid");
  }

  return {
    intentDigest: intentDigest(terms),
    intent,
    auth,
    terms,
  };
}

export function verifyFillV1(
  rawFill: unknown,
  rawAuth: unknown,
  order: VerifiedOrderV1,
  intent: VerifiedFillIntentV1,
  options: ProtocolVerificationOptions = {},
): VerifiedFillV1 {
  const fill = canonicalFillBody(rawFill);
  const auth = parseAuth(rawAuth, "auth", true);
  const now = options.now ?? Math.floor(Date.now() / 1000);
  const allowExpired = options.allowExpired ?? false;
  assertOrderReference(order, fill.orderDigest);
  assertOrderValidity(order, auth.issuedAt, now, allowExpired);
  if (fill.intentDigest !== intent.intentDigest) {
    invalid("intentDigest does not match the signed fill intent");
  }
  if (intent.terms.orderDigest !== fill.orderDigest) {
    invalid("fill intent references a different signed order");
  }
  if (
    caipEthAccount(fill.takerEthAccount) !== intent.terms.takerEthAccount ||
    fill.takerQrlAccount !== intent.terms.takerQrlAccount ||
    fill.releaseCommitment !== intent.terms.releaseCommitment
  ) {
    invalid("fill taker terms do not match the signed fill intent");
  }
  if (
    auth.issuedAt < intent.auth.issuedAt ||
    auth.issuedAt >= intent.auth.expiresAt
  ) {
    invalid("fill issuance falls outside the fill intent validity window");
  }

  const responseWindow = auth.expiresAt - auth.issuedAt;
  if (
    responseWindow < MIN_FILL_RESPONSE_S ||
    responseWindow > MAX_FILL_RESPONSE_S
  ) {
    invalid("fill respondBy must be 60 to 900 seconds after issuance");
  }
  if (auth.expiresAt > order.auth.expiresAt) {
    invalid("fill respondBy exceeds the order validity window");
  }
  assertInitialAcceptance(auth, now, "fill", allowExpired);
  if (
    fill.responderTimeout - auth.expiresAt <=
    MIN_RESPONDER_RUNWAY_AFTER_RESPONSE_S
  ) {
    invalid("responder timeout must be more than 600 seconds after respondBy");
  }

  const initiatorWindow = fill.initiatorTimeout - auth.issuedAt;
  const responderWindow = fill.responderTimeout - auth.issuedAt;
  if (responderWindow <= 0 || initiatorWindow < responderWindow) {
    invalid("fill timeouts must follow issuance");
  }
  if (responderWindow > MAX_RESPONDER_WINDOW_S) {
    invalid("fill responder timeout exceeds the maximum window");
  }
  if (!order.terms.prelocked && initiatorWindow > MAX_INITIATOR_WINDOW_S) {
    invalid("fill initiator timeout exceeds the maximum window");
  }
  if (responderWindow > Math.floor(initiatorWindow / 2)) {
    invalid(
      "initiator timeout window must be at least twice the responder window",
    );
  }

  if (order.terms.prelocked) {
    if (
      fill.hashlock !== order.terms.hashlock ||
      String(fill.initiatorTimeout) !== order.terms.initiatorTimeout
    ) {
      invalid(
        "fill hashlock and initiator timeout must match the signed prelock",
      );
    }
    if (fill.initiatorTimeout - auth.issuedAt < MIN_PRELOCK_RUNWAY_S) {
      invalid("signed prelock must provide at least 9000 seconds of runway");
    }
    if (!allowExpired && fill.initiatorTimeout - now < MIN_PRELOCK_RUNWAY_S) {
      invalid("signed prelock must retain at least 9000 seconds of runway");
    }
  }

  const terms: FillV1Terms = {
    orderDigest: fill.orderDigest,
    orderNonce: order.auth.nonce,
    intentDigest: fill.intentDigest,
    fillNonce: auth.nonce,
    takerEthAccount: caipEthAccount(fill.takerEthAccount),
    takerQrlAccount: fill.takerQrlAccount,
    releaseCommitment: fill.releaseCommitment,
    hashlock: fill.hashlock,
    initiatorTimeout: String(fill.initiatorTimeout),
    responderTimeout: String(fill.responderTimeout),
    issuedAt: String(auth.issuedAt),
    respondBy: String(auth.expiresAt),
    ...ORDER_V1_DEPLOYMENT,
  };
  const payload = buildFillV1Payload(terms, auth.scheme);
  if (!verifyProof(order.terms.makerQrlAccount, auth, payload)) {
    throw new ApiError(401, "maker signature is invalid");
  }

  return {
    fillDigest: fillDigest(terms),
    fill,
    auth,
    terms,
  };
}

export function verifyCancelV1(
  rawCancel: unknown,
  rawAuth: unknown,
  order: VerifiedOrderV1,
  options: ProtocolVerificationOptions = {},
): VerifiedCancelV1 {
  const cancel = canonicalCancelBody(rawCancel);
  const auth = parseAuth(rawAuth, "auth", true);
  const now = options.now ?? Math.floor(Date.now() / 1000);
  const allowExpired = options.allowExpired ?? false;
  assertOrderReference(order, cancel.orderDigest);
  assertOrderValidity(order, auth.issuedAt, now, allowExpired);
  if (auth.expiresAt !== order.auth.expiresAt) {
    invalid("cancel auth expiry must equal the signed order expiry");
  }
  assertInitialAcceptance(auth, now, "cancel", allowExpired);

  const terms: CancelV1Terms = {
    orderDigest: cancel.orderDigest,
    orderNonce: order.auth.nonce,
    cancelNonce: auth.nonce,
    issuedAt: String(auth.issuedAt),
    reasonCode: cancel.reasonCode,
    ...ORDER_V1_DEPLOYMENT,
  };
  const payload = buildCancelV1Payload(terms, auth.scheme);
  if (!verifyProof(order.terms.makerQrlAccount, auth, payload)) {
    throw new ApiError(401, "maker signature is invalid");
  }

  return {
    cancelDigest: cancelDigest(terms),
    cancel,
    auth,
    terms,
  };
}

// --- Made-to-size swaps: QuoteV2 and SwapRequest -----------------------------

/** Reads a member by a computed key, which the dot-notation rule leaves alone. */
function pick(record: Record<string, unknown>, key: string): unknown {
  return record[key];
}

const QUOTE_V2_BODY_KEYS = [
  "makerEthAccount",
  "makerQrlAccount",
  "asset",
  "buyWeiPerUnit",
  "sellWeiPerUnit",
  "minAssetUnits",
  "maxBuyAssetUnits",
  "maxSellAssetUnits",
  "orderLifetimeS",
  "sponsoredPayout",
] as const;
/** A quote issued this far ahead of the book's clock is refused. */
const MAX_QUOTE_FUTURE_S = 30;
/** Bounds on the life of an order made for a request, in seconds. */
/** A request is up to 30 s old when the maker signs; the book wants 60 s of life left. */
const MIN_MADE_TO_SIZE_ORDER_LIFETIME_S = 180;

export const QUOTE_V2_FIELDS = ((): readonly {
  name: string;
  type: string;
}[] => {
  const fields = PROTOCOL_V2_FIELDS.QuoteV2;
  if (fields === undefined) throw new Error("QuoteV2 schema is missing");
  return fields;
})();

/** The part of a quote that the maker chooses; the proof envelope is separate. */
export interface QuoteV2Body {
  makerEthAccount: string;
  makerQrlAccount: string;
  asset: AssetSymbol;
  buyWeiPerUnit: string;
  sellWeiPerUnit: string;
  minAssetUnits: string;
  maxBuyAssetUnits: string;
  maxSellAssetUnits: string;
  orderLifetimeS: number;
  sponsoredPayout: boolean;
}

export interface QuoteV2Terms extends ProtocolDeploymentTerms {
  makerEthAccount: string;
  makerQrlAccount: string;
  asset: string;
  buyWeiPerUnit: string;
  sellWeiPerUnit: string;
  minAssetUnits: string;
  maxBuyAssetUnits: string;
  maxSellAssetUnits: string;
  orderLifetimeS: string;
  sponsoredPayout: boolean;
  issuedAt: string;
  expiresAt: string;
  nonce: string;
}

export interface VerifiedQuoteV2 {
  quoteDigest: string;
  quote: QuoteV2Body;
  auth: ProtocolAuthV1;
  terms: QuoteV2Terms;
}

function canonicalQuoteBody(raw: unknown): QuoteV2Body {
  const input = exactObject(raw, "quote", QUOTE_V2_BODY_KEYS);
  const asset = pick(input, "asset");
  if (typeof asset !== "string" || !isKnownAsset(asset))
    invalid("quote.asset is invalid");
  const amountField = (name: (typeof QUOTE_V2_BODY_KEYS)[number]): string =>
    exactString(input[name], `quote.${name}`, AMOUNT_RE);
  const buyWeiPerUnit = amountField("buyWeiPerUnit");
  const sellWeiPerUnit = amountField("sellWeiPerUnit");
  const minAssetUnits = amountField("minAssetUnits");
  const maxBuyAssetUnits = amountField("maxBuyAssetUnits");
  const maxSellAssetUnits = amountField("maxSellAssetUnits");
  const buy = BigInt(buyWeiPerUnit);
  const sell = BigInt(sellWeiPerUnit);
  if (buy === 0n && sell === 0n) invalid("quote closes both sides");
  if (buy !== 0n && sell !== 0n && buy >= sell)
    invalid("quote buy price must be below its sell price");
  if (BigInt(minAssetUnits) < requireAsset(asset).minBaseUnits)
    invalid("quote.minAssetUnits is below the asset minimum");
  const orderLifetimeS = exactInteger(
    pick(input, "orderLifetimeS"),
    "quote.orderLifetimeS",
  );
  if (
    orderLifetimeS < MIN_MADE_TO_SIZE_ORDER_LIFETIME_S ||
    orderLifetimeS > MAX_ORDER_LIFETIME_S
  )
    invalid("quote.orderLifetimeS is out of range");
  const sponsoredPayout = pick(input, "sponsoredPayout");
  if (typeof sponsoredPayout !== "boolean")
    invalid("quote.sponsoredPayout must be a boolean");
  return {
    makerEthAccount: exactString(
      pick(input, "makerEthAccount"),
      "quote.makerEthAccount",
      ETH_ADDR_RE,
    ),
    makerQrlAccount: exactString(
      pick(input, "makerQrlAccount"),
      "quote.makerQrlAccount",
      QRL_ADDR_RE,
    ),
    asset,
    buyWeiPerUnit,
    sellWeiPerUnit,
    minAssetUnits,
    maxBuyAssetUnits,
    maxSellAssetUnits,
    orderLifetimeS,
    sponsoredPayout,
  };
}

function quoteTerms(
  quote: QuoteV2Body,
  auth: Pick<ProtocolAuthV1, "issuedAt" | "expiresAt" | "nonce">,
): QuoteV2Terms {
  return {
    makerEthAccount: `eip155:${ORDER_V1_DEPLOYMENT.ethChainId}:${quote.makerEthAccount}`,
    makerQrlAccount: quote.makerQrlAccount,
    asset: quote.asset,
    buyWeiPerUnit: quote.buyWeiPerUnit,
    sellWeiPerUnit: quote.sellWeiPerUnit,
    minAssetUnits: quote.minAssetUnits,
    maxBuyAssetUnits: quote.maxBuyAssetUnits,
    maxSellAssetUnits: quote.maxSellAssetUnits,
    orderLifetimeS: String(quote.orderLifetimeS),
    sponsoredPayout: quote.sponsoredPayout,
    issuedAt: String(auth.issuedAt),
    expiresAt: String(auth.expiresAt),
    nonce: auth.nonce,
    ...ORDER_V1_DEPLOYMENT,
  };
}

export function buildQuoteV2Payload(
  terms: QuoteV2Terms,
  scheme: OrderSigningScheme,
): TypedDataPayload {
  return buildPayload("QuoteV2", QUOTE_V2_FIELDS, terms, scheme);
}

export function quoteDigest(terms: QuoteV2Terms): string {
  return semanticDigest("QuoteV2", QUOTE_V2_FIELDS, terms);
}

/** Terms of a quote body and its envelope, as the maker signs them. */
export function quoteV2Terms(
  rawQuote: unknown,
  auth: Pick<ProtocolAuthV1, "issuedAt" | "expiresAt" | "nonce">,
): QuoteV2Terms {
  return quoteTerms(canonicalQuoteBody(rawQuote), auth);
}

export function verifyQuoteV2(
  rawQuote: unknown,
  rawAuth: unknown,
  options: ProtocolVerificationOptions = {},
): VerifiedQuoteV2 {
  const quote = canonicalQuoteBody(rawQuote);
  const auth = parseAuth(rawAuth, "auth", true);
  const now = options.now ?? Math.floor(Date.now() / 1000);
  if (auth.expiresAt <= auth.issuedAt)
    invalid("quote expiry must follow issuance");
  if (auth.expiresAt - auth.issuedAt > QUOTE_V2_MAX_LIFETIME_S)
    invalid("quote lifetime exceeds 120 seconds");
  if (auth.issuedAt > now + MAX_QUOTE_FUTURE_S)
    invalid("quote issuance is in the future");
  if (!options.allowExpired && auth.expiresAt <= now)
    invalid("quote is expired");
  const terms = quoteTerms(quote, auth);
  if (
    !verifyProof(
      quote.makerQrlAccount,
      auth,
      buildQuoteV2Payload(terms, auth.scheme),
    )
  ) {
    throw new ApiError(401, "quote signature is invalid");
  }
  return { quoteDigest: quoteDigest(terms), quote, auth, terms };
}

export interface SwapRequestV1 {
  v: 1;
  makerQrlAccount: string;
  quoteDigest: string;
  direction: "eth->qrl" | "qrl->eth";
  asset: AssetSymbol;
  fromAmount: string;
  toAmount: string;
  takerEthAccount: string;
  takerQrlAccount: string;
  payout: "sponsored" | "self";
  issuedAt: number;
  expiresAt: number;
  nonce: string;
}

export interface SwapRequestIds {
  requestDigest: string;
  orderNonce: string;
  shareToken: string;
  orderId: string;
}

/** Strict parse of an unsigned swap request; every field is required. */
export function parseSwapRequestV1(raw: unknown): SwapRequestV1 {
  const input = exactObject(raw, "request", SWAP_REQUEST_FIELDS);
  if (pick(input, "v") !== 1) invalid("request.v must be 1");
  const direction = pick(input, "direction");
  if (direction !== "eth->qrl" && direction !== "qrl->eth")
    invalid("request.direction is invalid");
  const asset = pick(input, "asset");
  if (typeof asset !== "string" || !isKnownAsset(asset))
    invalid("request.asset is invalid");
  const payout = pick(input, "payout");
  if (payout !== "sponsored" && payout !== "self")
    invalid("request.payout is invalid");
  const issuedAt = exactInteger(pick(input, "issuedAt"), "request.issuedAt");
  const expiresAt = exactInteger(pick(input, "expiresAt"), "request.expiresAt");
  if (expiresAt !== issuedAt + SWAP_REQUEST_LIFETIME_S)
    invalid("request must expire 30 seconds after issuance");
  return {
    v: 1,
    makerQrlAccount: exactString(
      pick(input, "makerQrlAccount"),
      "request.makerQrlAccount",
      QRL_ADDR_RE,
    ),
    quoteDigest: exactString(
      pick(input, "quoteDigest"),
      "request.quoteDigest",
      BYTES32_RE,
    ),
    direction,
    asset,
    fromAmount: exactString(
      pick(input, "fromAmount"),
      "request.fromAmount",
      AMOUNT_RE,
    ),
    toAmount: exactString(
      pick(input, "toAmount"),
      "request.toAmount",
      AMOUNT_RE,
    ),
    takerEthAccount: exactString(
      pick(input, "takerEthAccount"),
      "request.takerEthAccount",
      ETH_ADDR_RE,
    ),
    takerQrlAccount: exactString(
      pick(input, "takerQrlAccount"),
      "request.takerQrlAccount",
      QRL_ADDR_RE,
    ),
    payout,
    issuedAt,
    expiresAt,
    nonce: exactString(pick(input, "nonce"), "request.nonce", BYTES32_RE),
  };
}

function utf8Sha256Hex(text: string): string {
  return Buffer.from(sha256(new TextEncoder().encode(text))).toString("hex");
}

/** The canonical array the request digest covers: the values in field order. */
export function swapRequestCanonical(request: SwapRequestV1): string {
  return JSON.stringify(SWAP_REQUEST_FIELDS.map((key) => request[key]));
}

export function computeSwapRequestDigest(request: SwapRequestV1): string {
  return `0x${utf8Sha256Hex(
    SWAP_REQUEST_DIGEST_PREFIX + swapRequestCanonical(request),
  )}`;
}

export function deriveSwapRequestOrderNonce(requestDigest: string): string {
  const digest = exactString(requestDigest, "requestDigest", BYTES32_RE);
  return `0x${utf8Sha256Hex(SWAP_REQUEST_ORDER_NONCE_PREFIX + digest)}`;
}

/** Raw capability form: 64 lower-case hex characters without a prefix. */
export function deriveSwapRequestShareToken(requestDigest: string): string {
  const digest = exactString(requestDigest, "requestDigest", BYTES32_RE);
  return utf8Sha256Hex(SWAP_REQUEST_SHARE_TOKEN_PREFIX + digest);
}

export function deriveSwapRequestIds(request: SwapRequestV1): SwapRequestIds {
  const requestDigest = computeSwapRequestDigest(request);
  const orderNonce = deriveSwapRequestOrderNonce(requestDigest);
  return {
    requestDigest,
    orderNonce,
    shareToken: deriveSwapRequestShareToken(requestDigest),
    orderId: deriveOrderV1Id(request.makerQrlAccount, orderNonce),
  };
}
