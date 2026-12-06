import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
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
  capabilityCommitment,
  deriveOrderV1Id,
  deriveSwapRequestIds,
  deriveSwapRequestOrderNonce,
  deriveSwapRequestShareToken,
  normalizeQuoteBody,
  orderDigest,
  parseSwapRequestV1,
  quoteDigest,
  swapRequestCanonical,
  swapRequestOrder,
  verifyQuoteV2,
  type ProtocolAuthV1,
  type QuoteV2Body,
} from "./orderSigning";
import { protocolMessageBytes } from "./protocol-v2-wire";
import vectors from "../../../config/protocol-v2-vectors.json";

const NOW = 1_800_000_000;
const NONCE = `0x${"46".repeat(32)}`;
const hex = (bytes: Uint8Array): string => `0x${Buffer.from(bytes).toString("hex")}`;

interface TestKey {
  account: string;
  publicKey: Uint8Array;
  secretKey: Uint8Array;
}

function testKey(seed: number): TestKey {
  const publicKey = new Uint8Array(CryptoPublicKeyBytes);
  const secretKey = new Uint8Array(CryptoSecretKeyBytes);
  cryptoSignKeypair(new Uint8Array(32).fill(seed), publicKey, secretKey);
  const account = shake256(new Uint8Array([1, 0, 0, ...publicKey]), { dkLen: 64 });
  return { account: `Q${Buffer.from(account).toString("hex")}`, publicKey, secretKey };
}

const key = testKey(7);
const otherKey = testKey(9);

function quoteBody(overrides: Record<string, unknown> = {}): QuoteV2Body {
  return {
    ...normalizeQuoteBody(vectors.quote.body),
    makerQrlAccount: key.account,
    ...overrides,
  };
}

/** A validly signed quote; overrides change the body AFTER signing. */
function signed(
  signer = key,
  envelope = { issuedAt: NOW, expiresAt: NOW + 90, nonce: NONCE },
): { quote: QuoteV2Body; auth: ProtocolAuthV1 } {
  const quote = quoteBody();
  const digest = computeMessageDigest(protocolMessageBytes(buildQuoteV2Payload(quote, envelope)));
  const signature = new Uint8Array(CryptoBytes);
  cryptoSignSignature(signature, digest, signer.secretKey, false, SCHEME_TAG_MSG);
  return {
    quote,
    auth: {
      version: "2",
      scheme: "qrl-sign-message-v2",
      ...envelope,
      signature: hex(signature),
      publicKey: hex(signer.publicKey),
      descriptor: "0x010000",
    },
  };
}

describe("QuoteV2 in the page", () => {
  it("matches the shared vector digest", () => {
    expect(quoteDigest(normalizeQuoteBody(vectors.quote.body), vectors.quote.auth)).toBe(
      vectors.quote.expected.quoteDigest,
    );
  });

  it("verifies a signed quote and reports its digest", () => {
    const { quote, auth } = signed();
    const verified = verifyQuoteV2(quote, auth, { now: NOW });
    expect(verified.quoteDigest).toBe(quoteDigest(quote, auth));
    expect(verified.quote.makerQrlAccount).toBe(key.account);
  });

  it("refuses a changed body, a flipped signature and a foreign signer", () => {
    const { quote, auth } = signed();
    expect(() => verifyQuoteV2({ ...quote, buyWeiPerUnit: "1" }, auth, { now: NOW })).toThrow(
      /signature/,
    );
    const flipped = auth.signature.slice(0, -2) + (auth.signature.endsWith("00") ? "01" : "00");
    expect(() => verifyQuoteV2(quote, { ...auth, signature: flipped }, { now: NOW })).toThrow(
      /signature/,
    );
    const foreign = signed(otherKey);
    expect(() => verifyQuoteV2(foreign.quote, foreign.auth, { now: NOW })).toThrow(/signature/);
  });

  it("refuses an expired quote unless expiry is allowed, and a future issuance", () => {
    const { quote, auth } = signed();
    expect(() => verifyQuoteV2(quote, auth, { now: NOW + 90 })).toThrow(/expired/);
    expect(() => verifyQuoteV2(quote, auth, { now: NOW + 500, allowExpired: true })).not.toThrow();
    expect(() => verifyQuoteV2(quote, auth, { now: NOW - 31 })).toThrow(/future/);
    expect(() => verifyQuoteV2(quote, auth, { now: NOW - 30 })).not.toThrow();
  });

  it("refuses a lifetime over 120 seconds and accepts exactly 120", () => {
    const long = signed(key, { issuedAt: NOW, expiresAt: NOW + 121, nonce: NONCE });
    expect(() => verifyQuoteV2(long.quote, long.auth, { now: NOW })).toThrow(/120 seconds/);
    const edge = signed(key, { issuedAt: NOW, expiresAt: NOW + 120, nonce: NONCE });
    expect(() => verifyQuoteV2(edge.quote, edge.auth, { now: NOW })).not.toThrow();
  });

  it("refuses the body rules of the contract", () => {
    const cases: [Record<string, unknown>, RegExp][] = [
      [{ buyWeiPerUnit: "2020000000000000000000" }, /below its sell/],
      [{ buyWeiPerUnit: "0", sellWeiPerUnit: "0" }, /both sides/],
      [{ asset: "QRL" }, /asset/],
      [{ asset: undefined }, /asset/],
      [{ minAssetUnits: "999999999999999" }, /minimum/],
      [{ orderLifetimeS: 179 }, /orderLifetimeS/],
      [{ sponsoredPayout: "true" }, /boolean/],
      [{ makerEthAccount: `0x${"A".repeat(40)}` }, /makerEthAccount/],
      [{ extra: 1 }, /extra/],
    ];
    for (const [overrides, pattern] of cases) {
      expect(() => normalizeQuoteBody({ ...quoteBody(), ...overrides })).toThrow(pattern);
    }
  });

  it("accepts the minimum order lifetime of 180 seconds", () => {
    expect(() => normalizeQuoteBody(quoteBody({ orderLifetimeS: 180 }))).not.toThrow();
  });

  it("accepts one closed side", () => {
    expect(() => normalizeQuoteBody(quoteBody({ buyWeiPerUnit: "0" }))).not.toThrow();
    expect(() => normalizeQuoteBody(quoteBody({ sellWeiPerUnit: "0" }))).not.toThrow();
  });
});

describe("SwapRequest in the page", () => {
  const request = (): Record<string, unknown> => ({ ...vectors.swapRequest.request });

  it("derives the vector identifiers", () => {
    const parsed = parseSwapRequestV1(request());
    const ids = deriveSwapRequestIds(parsed);
    const expected = vectors.swapRequest.expected;
    expect(swapRequestCanonical(parsed)).toBe(expected.canonical);
    expect(ids.requestDigest).toBe(expected.requestDigest);
    expect(ids.orderNonce).toBe(expected.orderNonce);
    expect(ids.shareToken).toBe(expected.shareToken);
    expect(ids.orderId).toBe(expected.orderId);
    expect(capabilityCommitment("share", ids.shareToken)).toBe(expected.shareTokenCommitment);
    expect(deriveOrderV1Id(parsed.makerQrlAccount, ids.orderNonce)).toBe(ids.orderId);
    expect(deriveSwapRequestOrderNonce(ids.requestDigest)).toBe(ids.orderNonce);
    expect(deriveSwapRequestShareToken(ids.requestDigest)).toBe(ids.shareToken);
  });

  it("changes every identifier when any field changes", () => {
    const base = deriveSwapRequestIds(parseSwapRequestV1(request()));
    const changes: [string, unknown][] = [
      ["makerQrlAccount", `Q${"4".repeat(128)}`],
      ["quoteDigest", `0x${"11".repeat(32)}`],
      ["direction", "qrl->eth"],
      ["asset", "USDC"],
      ["fromAmount", "10000000000000001"],
      ["toAmount", "20200000000000000001"],
      ["takerEthAccount", `0x${"4".repeat(40)}`],
      ["takerQrlAccount", `Q${"5".repeat(128)}`],
      ["payout", "self"],
      ["nonce", `0x${"48".repeat(32)}`],
    ];
    for (const [field, value] of changes) {
      const ids = deriveSwapRequestIds(parseSwapRequestV1({ ...request(), [field]: value }));
      expect(ids.requestDigest, field).not.toBe(base.requestDigest);
      expect(ids.orderId, field).not.toBe(base.orderId);
    }
  });

  it("refuses unknown, missing and malformed fields", () => {
    expect(() => parseSwapRequestV1({ ...request(), extra: 1 })).toThrow(/extra/);
    const { nonce: _nonce, ...missing } = request();
    expect(() => parseSwapRequestV1(missing)).toThrow(/nonce/);
    const bad: [string, unknown][] = [
      ["v", 2],
      ["makerQrlAccount", "Q1"],
      ["quoteDigest", "0x12"],
      ["direction", "up"],
      ["asset", "QRL"],
      ["asset", undefined],
      ["fromAmount", "01"],
      ["toAmount", 5],
      ["takerEthAccount", `0x${"A".repeat(40)}`],
      ["payout", "other"],
      ["issuedAt", "1800000010"],
      ["expiresAt", 1800000041],
      ["nonce", "0x12"],
    ];
    for (const [field, value] of bad) {
      expect(() => parseSwapRequestV1({ ...request(), [field]: value }), field).toThrow(/request/);
    }
  });
});

describe("the order a request stands for", () => {
  const envelope = vectors.quote.auth;
  const request = () =>
    parseSwapRequestV1({
      ...vectors.swapRequest.request,
      makerQrlAccount: key.account,
      quoteDigest: quoteDigest(quoteBody(), envelope),
    });
  const makerCommitment = capabilityCommitment("maker", "ab".repeat(32));

  it("fills every field the contract table names", () => {
    const parsed = request();
    const ids = deriveSwapRequestIds(parsed);
    const { order, auth } = swapRequestOrder(parsed, quoteBody(), envelope, makerCommitment);
    expect(order).toEqual({
      direction: parsed.direction,
      asset: parsed.asset,
      fromAmount: parsed.fromAmount,
      toAmount: parsed.toAmount,
      makerEthAccount: quoteBody().makerEthAccount,
      makerQrlAccount: key.account,
      visibility: "private",
      allowedTakerEth: parsed.takerEthAccount,
      allowedTakerQrl: parsed.takerQrlAccount,
    });
    expect(auth.issuedAt).toBe(parsed.issuedAt);
    expect(auth.expiresAt).toBe(parsed.issuedAt + 480);
    expect(auth.nonce).toBe(ids.orderNonce);
    expect(auth.makerTokenCommitment).toBe(makerCommitment);
    expect(auth.shareTokenCommitment).toBe(capabilityCommitment("share", ids.shareToken));
    expect(deriveOrderV1Id(order.makerQrlAccount, auth.nonce)).toBe(ids.orderId);
    expect(orderDigest(order, auth)).toMatch(/^0x[0-9a-f]{64}$/);
  });

  it("refuses a request that names another quote", () => {
    expect(() =>
      swapRequestOrder(
        { ...request(), quoteDigest: `0x${"11".repeat(32)}` },
        quoteBody(),
        envelope,
        makerCommitment,
      ),
    ).toThrow(/does not name/);
    expect(() =>
      swapRequestOrder(request(), quoteBody({ buyWeiPerUnit: "1" }), envelope, makerCommitment),
    ).toThrow(/does not name/);
  });

  it("refuses a request that does not belong to the quote", () => {
    expect(() =>
      swapRequestOrder(
        { ...request(), makerQrlAccount: `Q${"7".repeat(128)}` },
        quoteBody(),
        envelope,
        makerCommitment,
      ),
    ).toThrow(/maker/);
    expect(() =>
      swapRequestOrder({ ...request(), asset: "USDC" }, quoteBody(), envelope, makerCommitment),
    ).toThrow(/asset/);
  });
});

describe("the shared wire file", () => {
  const sources = [
    new URL("./protocol-v2-wire.ts", import.meta.url),
    new URL("../../../server/src/protocol-v2-wire.ts", import.meta.url),
    new URL("../../../marketmaker/src/protocol-v2-wire.ts", import.meta.url),
  ];

  it.skipIf(!sources.every((source) => existsSync(source)))(
    "is byte-identical in the page, the book and the maker kit",
    () => {
      const [own, ...others] = sources.map((source) => readFileSync(source));
      expect(own).toBeDefined();
      expect(others).toHaveLength(2);
      for (const other of others) {
        expect(Buffer.compare(own ?? Buffer.alloc(0), other)).toBe(0);
      }
    },
  );
});
