import { strict as assert } from "node:assert";
import { existsSync, readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { V2_TEST_EXTENDED_SEED } from "./protocol-v2-test-helper.js";
import { loadMadeToSizeVectors } from "./vector-test-helper.js";
import {
  MAKER_CAPABILITY_DOMAIN,
  ProtocolSigner,
  SHARE_CAPABILITY_DOMAIN,
  buildOrderV1Payload,
  capabilityCommitment,
  computeOrderDigest,
  computeQuoteDigest,
  deriveOrderV1Id,
  deriveSwapRequestIds,
  deriveSwapRequestOrderNonce,
  deriveSwapRequestShareToken,
  normalizeQuoteBody,
  parseSwapRequestV1,
  swapRequestCanonical,
  swapRequestOrder,
  verifyQuoteV2,
  type QuoteV2Body,
  type SignedQuoteV2,
} from "./protocol-signing.js";

const vectors = loadMadeToSizeVectors();

const NOW = 1_800_000_000;
const NONCE = `0x${"46".repeat(32)}`;
const signer = new ProtocolSigner(V2_TEST_EXTENDED_SEED);

function body(overrides: Record<string, unknown> = {}): QuoteV2Body {
  return {
    ...normalizeQuoteBody(vectors.quote.body),
    makerQrlAccount: signer.address,
    ...overrides,
  };
}

function signed(overrides: Record<string, unknown> = {}): SignedQuoteV2 {
  return signer.signQuoteV2(body(overrides), {
    issuedAt: NOW,
    expiresAt: NOW + 90,
    nonce: NONCE,
  });
}

function refuses(run: () => unknown, part: string): void {
  assert.throws(run, (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.match(error.message, new RegExp(part));
    return true;
  });
}

void describe("QuoteV2 in the maker kit", () => {
  void it("matches the shared vector digest", () => {
    assert.equal(
      computeQuoteDigest(
        normalizeQuoteBody(vectors.quote.body),
        vectors.quote.auth,
      ),
      vectors.quote.quoteDigest,
    );
  });

  void it("signs a quote that verifies and reports the same digest", () => {
    const { quote, auth } = signed();
    const verified = verifyQuoteV2(quote, auth, { now: NOW });
    assert.equal(verified.quoteDigest, computeQuoteDigest(quote, auth));
    assert.equal(verified.quote.makerQrlAccount, signer.address);
  });

  void it("refuses to sign a quote that names another maker", () => {
    refuses(
      () =>
        signer.signQuoteV2(body({ makerQrlAccount: `Q${"2".repeat(128)}` }), {
          issuedAt: NOW,
          expiresAt: NOW + 90,
        }),
      "does not match",
    );
  });

  void it("refuses to sign a lifetime over 120 seconds", () => {
    refuses(
      () => signer.signQuoteV2(body(), { issuedAt: NOW, expiresAt: NOW + 121 }),
      "120 seconds",
    );
  });

  void it("refuses a changed body, a flipped signature and an expired quote", () => {
    const { quote, auth } = signed();
    refuses(
      () => verifyQuoteV2({ ...quote, buyWeiPerUnit: "1" }, auth, { now: NOW }),
      "signature",
    );
    const flipped =
      auth.signature.slice(0, -2) +
      (auth.signature.endsWith("00") ? "01" : "00");
    refuses(
      () => verifyQuoteV2(quote, { ...auth, signature: flipped }, { now: NOW }),
      "signature",
    );
    refuses(() => verifyQuoteV2(quote, auth, { now: NOW + 90 }), "expired");
    assert.doesNotThrow(() =>
      verifyQuoteV2(quote, auth, { now: NOW + 500, allowExpired: true }),
    );
  });

  void it("refuses an issuance more than 30 seconds ahead", () => {
    const { quote, auth } = signed();
    refuses(() => verifyQuoteV2(quote, auth, { now: NOW - 31 }), "future");
    assert.doesNotThrow(() => verifyQuoteV2(quote, auth, { now: NOW - 30 }));
  });

  void it("refuses the body rules of the contract", () => {
    for (const [overrides, part] of [
      [{ buyWeiPerUnit: "2020000000000000000000" }, "below its sell"],
      [{ buyWeiPerUnit: "0", sellWeiPerUnit: "0" }, "both sides"],
      [{ asset: "QRL" }, "asset"],
      [{ minAssetUnits: "999999999999999" }, "minimum"],
      [{ orderLifetimeS: 179 }, "orderLifetimeS"],
      [{ sponsoredPayout: "true" }, "boolean"],
      [{ makerEthAccount: `0x${"A".repeat(40)}` }, "makerEthAccount"],
      [{ extra: 1 }, "extra"],
    ] as const) {
      refuses(() => normalizeQuoteBody({ ...body(), ...overrides }), part);
    }
  });

  void it("accepts the minimum order lifetime of 180 seconds", () => {
    assert.doesNotThrow(() =>
      normalizeQuoteBody(body({ orderLifetimeS: 180 })),
    );
  });

  void it("accepts one closed side", () => {
    for (const open of [{ buyWeiPerUnit: "0" }, { sellWeiPerUnit: "0" }]) {
      const { quote, auth } = signed(open);
      assert.doesNotThrow(() => verifyQuoteV2(quote, auth, { now: NOW }));
    }
  });
});

void describe("SwapRequest in the maker kit", () => {
  const request = (): Record<string, unknown> => ({
    ...vectors.swapRequest.request,
  });

  void it("derives the vector identifiers", () => {
    const parsed = parseSwapRequestV1(request());
    const ids = deriveSwapRequestIds(parsed);
    const expected = vectors.swapRequest;
    assert.equal(swapRequestCanonical(parsed), expected.canonical);
    assert.equal(ids.requestDigest, expected.requestDigest);
    assert.equal(ids.orderNonce, expected.orderNonce);
    assert.equal(ids.shareToken, expected.shareToken);
    assert.equal(ids.orderId, expected.orderId);
    assert.equal(
      capabilityCommitment(SHARE_CAPABILITY_DOMAIN, ids.shareToken),
      expected.shareTokenCommitment,
    );
    assert.equal(
      deriveOrderV1Id(parsed.makerQrlAccount, ids.orderNonce),
      ids.orderId,
    );
    assert.equal(
      deriveSwapRequestOrderNonce(ids.requestDigest),
      ids.orderNonce,
    );
    assert.equal(
      deriveSwapRequestShareToken(ids.requestDigest),
      ids.shareToken,
    );
  });

  void it("changes every identifier when any field changes", () => {
    const base = deriveSwapRequestIds(parseSwapRequestV1(request()));
    for (const [field, value] of [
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
    ] as const) {
      const ids = deriveSwapRequestIds(
        parseSwapRequestV1({ ...request(), [field]: value }),
      );
      assert.notEqual(ids.requestDigest, base.requestDigest, field);
      assert.notEqual(ids.orderId, base.orderId, field);
    }
  });

  void it("refuses unknown, missing and malformed fields", () => {
    refuses(() => parseSwapRequestV1({ ...request(), extra: 1 }), "extra");
    const { nonce: _nonce, ...missing } = request();
    refuses(() => parseSwapRequestV1(missing), "nonce");
    for (const [field, value] of [
      ["v", 2],
      ["makerQrlAccount", "Q1"],
      ["quoteDigest", "0x12"],
      ["direction", "up"],
      ["asset", "QRL"],
      ["fromAmount", "01"],
      ["toAmount", 5],
      ["takerEthAccount", `0x${"A".repeat(40)}`],
      ["payout", "other"],
      ["issuedAt", "1800000010"],
      ["expiresAt", 1800000041],
      ["nonce", "0x12"],
    ] as const) {
      refuses(
        () => parseSwapRequestV1({ ...request(), [field]: value }),
        "request",
      );
    }
  });
});

void describe("the order a request stands for", () => {
  const quote = (): QuoteV2Body => body();
  const envelope = vectors.quote.auth;
  const parsed = () =>
    parseSwapRequestV1({
      ...vectors.swapRequest.request,
      makerQrlAccount: signer.address,
      quoteDigest: computeQuoteDigest(quote(), envelope),
    });
  const MAKER_TOKEN_COMMITMENT = capabilityCommitment(
    MAKER_CAPABILITY_DOMAIN,
    "ab".repeat(32),
  );

  void it("fills every field the contract table names", () => {
    const request = parsed();
    const ids = deriveSwapRequestIds(request);
    const { order, auth } = swapRequestOrder(
      request,
      quote(),
      envelope,
      MAKER_TOKEN_COMMITMENT,
    );
    assert.deepEqual(order, {
      direction: request.direction,
      asset: request.asset,
      fromAmount: request.fromAmount,
      toAmount: request.toAmount,
      makerEthAccount: quote().makerEthAccount,
      makerQrlAccount: signer.address,
      visibility: "private",
      allowedTakerEth: request.takerEthAccount,
      allowedTakerQrl: request.takerQrlAccount,
    });
    assert.equal(order.prelock, undefined);
    assert.equal(auth.issuedAt, request.issuedAt);
    assert.equal(auth.expiresAt, request.issuedAt + 480);
    assert.equal(auth.nonce, ids.orderNonce);
    assert.equal(auth.makerTokenCommitment, MAKER_TOKEN_COMMITMENT);
    assert.equal(
      auth.shareTokenCommitment,
      capabilityCommitment(SHARE_CAPABILITY_DOMAIN, ids.shareToken),
    );
    assert.equal(
      deriveOrderV1Id(order.makerQrlAccount, auth.nonce),
      ids.orderId,
    );
    // The digest is computable from this alone, so the page can predict all
    // of it except the maker's token commitment.
    assert.match(computeOrderDigest(order, auth), /^0x[0-9a-f]{64}$/);
    assert.equal(
      buildOrderV1Payload(order, auth).message.visibility,
      "private",
    );
  });

  void it("refuses a request that names another quote", () => {
    refuses(
      () =>
        swapRequestOrder(
          { ...parsed(), quoteDigest: `0x${"11".repeat(32)}` },
          quote(),
          envelope,
          MAKER_TOKEN_COMMITMENT,
        ),
      "does not name",
    );
    refuses(
      () =>
        swapRequestOrder(
          parsed(),
          { ...quote(), buyWeiPerUnit: "1" },
          envelope,
          MAKER_TOKEN_COMMITMENT,
        ),
      "does not name",
    );
  });

  void it("refuses a request that does not belong to the quote", () => {
    refuses(
      () =>
        swapRequestOrder(
          { ...parsed(), makerQrlAccount: `Q${"7".repeat(128)}` },
          quote(),
          envelope,
          MAKER_TOKEN_COMMITMENT,
        ),
      "maker",
    );
    refuses(
      () =>
        swapRequestOrder(
          { ...parsed(), asset: "USDC" },
          quote(),
          envelope,
          MAKER_TOKEN_COMMITMENT,
        ),
      "asset",
    );
  });
});

// A checkout has all three copies. The packaged image carries compiled tests
// and no sources, so the check skips itself there.
const wireSources = [
  new URL("./protocol-v2-wire.ts", import.meta.url.replace("/dist/", "/src/")),
  new URL(
    "../../server/src/protocol-v2-wire.ts",
    import.meta.url.replace("/dist/", "/src/"),
  ),
  new URL(
    "../../frontend/src/lib/protocol-v2-wire.ts",
    import.meta.url.replace("/dist/", "/src/"),
  ),
];

void it(
  "keeps the three copies of the wire file byte-identical",
  { skip: !wireSources.every((source) => existsSync(source)) },
  () => {
    const [own, ...others] = wireSources.map((source) => readFileSync(source));
    assert.ok(own !== undefined);
    assert.equal(others.length, 2);
    for (const other of others) {
      assert.equal(Buffer.compare(own, other), 0);
    }
  },
);
