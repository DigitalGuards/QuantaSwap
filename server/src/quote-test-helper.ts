// Test helper: signs made-to-size quotes with fixed ML-DSA-87 test keys.
// The keys are derived from constant seeds inside the test process only.

import { shake256 } from "@noble/hashes/sha3.js";
import { SCHEME_TAG_MSG, computeMessageDigest } from "@qrlwallet/connect";
import {
  CryptoBytes,
  CryptoPublicKeyBytes,
  CryptoSecretKeyBytes,
  cryptoSignKeypair,
  cryptoSignSignature,
} from "@theqrl/mldsa87";
import {
  buildQuoteV2Payload,
  quoteV2Terms,
  type ProtocolAuthV1,
} from "./order-signing.js";
import { protocolMessageBytes } from "./protocol-v2-wire.js";

const DESCRIPTOR = new Uint8Array([1, 0, 0]);

export interface TestKey {
  readonly account: string;
  readonly publicKey: string;
  readonly secretKey: Uint8Array;
}

function hex(bytes: Uint8Array): string {
  return `0x${Buffer.from(bytes).toString("hex")}`;
}

/** A deterministic key pair; the account is the QIP-55 lower-case form. */
export function testKey(seedByte: number): TestKey {
  const publicKey = new Uint8Array(CryptoPublicKeyBytes);
  const secretKey = new Uint8Array(CryptoSecretKeyBytes);
  cryptoSignKeypair(new Uint8Array(32).fill(seedByte), publicKey, secretKey);
  const input = new Uint8Array(DESCRIPTOR.length + publicKey.length);
  input.set(DESCRIPTOR);
  input.set(publicKey, DESCRIPTOR.length);
  return {
    account: `Q${Buffer.from(shake256(input, { dkLen: 64 })).toString("hex")}`,
    publicKey: hex(publicKey),
    secretKey,
  };
}

export type QuoteBodyInput = Record<string, unknown>;

/** Signs the quote body with its envelope; the signer is the given key. */
export function signQuote(
  body: QuoteBodyInput,
  envelope: { issuedAt: number; expiresAt: number; nonce: string },
  key: TestKey,
): { quote: QuoteBodyInput; auth: ProtocolAuthV1 } {
  const terms = quoteV2Terms(body, envelope);
  const digest = computeMessageDigest(
    protocolMessageBytes(buildQuoteV2Payload(terms, "qrl-sign-message-v2")),
  );
  const signature = new Uint8Array(CryptoBytes);
  cryptoSignSignature(signature, digest, key.secretKey, false, SCHEME_TAG_MSG);
  return {
    quote: body,
    auth: {
      version: "2",
      scheme: "qrl-sign-message-v2",
      issuedAt: envelope.issuedAt,
      expiresAt: envelope.expiresAt,
      nonce: envelope.nonce,
      signature: hex(signature),
      publicKey: key.publicKey,
      descriptor: "0x010000",
    },
  };
}

export function baseQuoteBody(key: TestKey): QuoteBodyInput {
  return {
    makerEthAccount: `0x${"1".repeat(40)}`,
    makerQrlAccount: key.account,
    asset: "ETH",
    buyWeiPerUnit: "1980000000000000000000",
    sellWeiPerUnit: "2020000000000000000000",
    minAssetUnits: "1000000000000000",
    maxBuyAssetUnits: "100000000000000000",
    maxSellAssetUnits: "50000000000000000",
    orderLifetimeS: 480,
    sponsoredPayout: true,
  };
}
