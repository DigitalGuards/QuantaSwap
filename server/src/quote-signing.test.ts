import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import { ApiError } from "./errors.js";
import {
  computeShareTokenCommitment,
  deriveOrderV1Id,
  deriveSwapRequestIds,
  deriveSwapRequestOrderNonce,
  deriveSwapRequestShareToken,
  parseSwapRequestV1,
  quoteDigest,
  quoteV2Terms,
  swapRequestCanonical,
  verifyQuoteV2,
  type ProtocolAuthV1,
} from "./order-signing.js";
import {
  baseQuoteBody,
  signQuote,
  testKey,
  type QuoteBodyInput,
} from "./quote-test-helper.js";
import { ORDER_V2_DEPLOYMENT } from "./protocol-v2-wire.js";
import { loadMadeToSizeVectors } from "./vector-test-helper.js";

const vectors = loadMadeToSizeVectors();

const NOW = 1_800_000_000;
const NONCE = `0x${"46".repeat(32)}`;
const key = testKey(7);
const otherKey = testKey(9);
const envelope = { issuedAt: NOW, expiresAt: NOW + 90, nonce: NONCE };

function signed(
  overrides: QuoteBodyInput = {},
  env: { issuedAt: number; expiresAt: number; nonce: string } = envelope,
  signer = key,
): { quote: QuoteBodyInput; auth: ProtocolAuthV1 } {
  return signQuote({ ...baseQuoteBody(key), ...overrides }, env, signer);
}

/** A quote that carries a valid proof for its original body, then changed. */
function mutated(overrides: QuoteBodyInput): {
  quote: QuoteBodyInput;
  auth: ProtocolAuthV1;
} {
  const { quote, auth } = signed();
  return { quote: { ...quote, ...overrides }, auth };
}

function refuses(run: () => unknown, status: number, part: string): void {
  assert.throws(run, (error: unknown) => {
    assert.ok(error instanceof ApiError, "expected an ApiError");
    assert.equal(error.status, status);
    assert.match(error.message, new RegExp(part));
    return true;
  });
}

void describe("QuoteV2", () => {
  void it("matches the shared vector digest", () => {
    const terms = quoteV2Terms(vectors.quote.body, vectors.quote.auth);
    assert.equal(quoteDigest(terms), vectors.quote.quoteDigest);
    assert.equal(terms.ethChainId, ORDER_V2_DEPLOYMENT.ethChainId);
  });

  void it("verifies a signed quote and returns its digest", () => {
    const { quote, auth } = signed();
    const verified = verifyQuoteV2(quote, auth, { now: NOW });
    assert.equal(verified.quote.makerQrlAccount, key.account);
    assert.equal(verified.quoteDigest, quoteDigest(verified.terms));
  });

  void it("changes the digest when any signed field changes", () => {
    const base = quoteDigest(quoteV2Terms(baseQuoteBody(key), envelope));
    for (const [field, value] of [
      ["buyWeiPerUnit", "1979999999999999999999"],
      ["sellWeiPerUnit", "2020000000000000000001"],
      ["minAssetUnits", "1000000000000001"],
      ["maxBuyAssetUnits", "100000000000000001"],
      ["maxSellAssetUnits", "50000000000000001"],
      ["orderLifetimeS", 481],
      ["sponsoredPayout", false],
      ["asset", "USDC"],
    ] as const) {
      const changed = quoteDigest(
        quoteV2Terms(
          {
            ...baseQuoteBody(key),
            [field]: value,
            ...(field === "asset" ? { minAssetUnits: "1000000" } : {}),
          },
          envelope,
        ),
      );
      assert.notEqual(changed, base, field);
    }
    assert.notEqual(
      quoteDigest(
        quoteV2Terms(baseQuoteBody(key), {
          ...envelope,
          nonce: `0x${"47".repeat(32)}`,
        }),
      ),
      base,
    );
  });

  void it("refuses a bad signature", () => {
    const { quote, auth } = signed();
    const flipped =
      auth.signature.slice(0, -2) +
      (auth.signature.endsWith("00") ? "01" : "00");
    refuses(
      () => verifyQuoteV2(quote, { ...auth, signature: flipped }, { now: NOW }),
      401,
      "signature",
    );
  });

  void it("refuses a quote whose body changed after signing", () => {
    const { quote, auth } = signed();
    refuses(
      () => verifyQuoteV2({ ...quote, buyWeiPerUnit: "1" }, auth, { now: NOW }),
      401,
      "signature",
    );
  });

  void it("refuses a signature by a key that is not the named signer", () => {
    const { quote, auth } = signed({}, envelope, otherKey);
    refuses(() => verifyQuoteV2(quote, auth, { now: NOW }), 401, "signature");
  });

  void it("refuses an expired quote and accepts it when expiry is allowed", () => {
    const { quote, auth } = signed();
    refuses(
      () => verifyQuoteV2(quote, auth, { now: NOW + 90 }),
      400,
      "expired",
    );
    assert.doesNotThrow(() =>
      verifyQuoteV2(quote, auth, { now: NOW + 500, allowExpired: true }),
    );
  });

  void it("refuses a lifetime over 120 seconds and accepts exactly 120", () => {
    const long = signed({}, { ...envelope, expiresAt: NOW + 121 });
    refuses(
      () => verifyQuoteV2(long.quote, long.auth, { now: NOW }),
      400,
      "120 seconds",
    );
    const edge = signed({}, { ...envelope, expiresAt: NOW + 120 });
    assert.doesNotThrow(() =>
      verifyQuoteV2(edge.quote, edge.auth, { now: NOW }),
    );
  });

  void it("refuses an expiry that does not follow issuance", () => {
    const flat = signed({}, { ...envelope, expiresAt: NOW });
    refuses(
      () => verifyQuoteV2(flat.quote, flat.auth, { now: NOW }),
      400,
      "follow issuance",
    );
  });

  void it("refuses an issuance more than 30 seconds ahead of the clock", () => {
    const { quote, auth } = signed();
    refuses(() => verifyQuoteV2(quote, auth, { now: NOW - 31 }), 400, "future");
    assert.doesNotThrow(() => verifyQuoteV2(quote, auth, { now: NOW - 30 }));
  });

  void it("refuses crossed and equal prices", () => {
    for (const [buy, sell] of [
      ["2020000000000000000000", "1980000000000000000000"],
      ["2000000000000000000000", "2000000000000000000000"],
    ]) {
      const { quote, auth } = mutated({
        buyWeiPerUnit: buy,
        sellWeiPerUnit: sell,
      });
      refuses(
        () => verifyQuoteV2(quote, auth, { now: NOW }),
        400,
        "below its sell",
      );
    }
  });

  void it("accepts the minimum order lifetime of 180 seconds", () => {
    const { quote, auth } = signed({ orderLifetimeS: 180 });
    assert.doesNotThrow(() => verifyQuoteV2(quote, auth, { now: NOW }));
  });

  void it("accepts a quote with one closed side and refuses both closed", () => {
    for (const open of [{ buyWeiPerUnit: "0" }, { sellWeiPerUnit: "0" }]) {
      const { quote, auth } = signed(open);
      assert.doesNotThrow(() => verifyQuoteV2(quote, auth, { now: NOW }));
    }
    const { quote, auth } = mutated({
      buyWeiPerUnit: "0",
      sellWeiPerUnit: "0",
    });
    refuses(() => verifyQuoteV2(quote, auth, { now: NOW }), 400, "both sides");
  });

  void it("refuses an unknown asset, QRL included", () => {
    for (const asset of ["QRL", "DOGE", "eth", ""]) {
      const { quote, auth } = mutated({ asset });
      refuses(() => verifyQuoteV2(quote, auth, { now: NOW }), 400, "asset");
    }
  });

  void it("refuses a minimum below the asset's protocol minimum", () => {
    const eth = mutated({ minAssetUnits: "999999999999999" });
    refuses(
      () => verifyQuoteV2(eth.quote, eth.auth, { now: NOW }),
      400,
      "minimum",
    );
    const usdc = mutated({ asset: "USDC", minAssetUnits: "999999" });
    refuses(
      () => verifyQuoteV2(usdc.quote, usdc.auth, { now: NOW }),
      400,
      "minimum",
    );
    const ok = signed({ asset: "USDC", minAssetUnits: "1000000" });
    assert.doesNotThrow(() => verifyQuoteV2(ok.quote, ok.auth, { now: NOW }));
  });

  void it("refuses malformed accounts", () => {
    for (const overrides of [
      { makerEthAccount: "0x1" },
      { makerEthAccount: `0x${"A".repeat(40)}` },
      { makerQrlAccount: "Q12" },
      { makerQrlAccount: `Q${"F".repeat(128)}` },
    ]) {
      const { quote, auth } = mutated(overrides);
      refuses(() => verifyQuoteV2(quote, auth, { now: NOW }), 400, "invalid");
    }
  });

  void it("refuses an unknown or missing quote field", () => {
    const { quote, auth } = signed();
    refuses(
      () => verifyQuoteV2({ ...quote, extra: 1 }, auth, { now: NOW }),
      400,
      "extra",
    );
    const missing: QuoteBodyInput = { ...quote };
    delete missing.sponsoredPayout;
    refuses(
      () => verifyQuoteV2(missing, auth, { now: NOW }),
      400,
      "sponsoredPayout",
    );
    refuses(
      () => verifyQuoteV2(quote, { ...auth, extra: 1 }, { now: NOW }),
      400,
      "extra",
    );
  });

  void it("refuses badly typed values", () => {
    for (const overrides of [
      { buyWeiPerUnit: 5 },
      { buyWeiPerUnit: "05" },
      { sellWeiPerUnit: "-1" },
      { orderLifetimeS: "480" },
      { orderLifetimeS: 179 },
      { orderLifetimeS: 48 * 3600 + 1 },
      { sponsoredPayout: "true" },
    ]) {
      const { quote, auth } = mutated(overrides);
      refuses(() => verifyQuoteV2(quote, auth, { now: NOW }), 400, "quote");
    }
  });

  void it("refuses a proof whose public key does not match the signer", () => {
    const { quote, auth } = signed();
    refuses(
      () =>
        verifyQuoteV2(
          quote,
          { ...auth, publicKey: otherKey.publicKey },
          { now: NOW },
        ),
      401,
      "signature",
    );
  });
});

void describe("SwapRequest", () => {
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
      computeShareTokenCommitment(ids.shareToken),
      expected.shareTokenCommitment,
    );
    assert.equal(
      deriveOrderV1Id(parsed.makerQrlAccount, ids.orderNonce),
      ids.orderId,
    );
  });

  void it("uses the three contract prefixes", () => {
    const digest = deriveSwapRequestIds(
      parseSwapRequestV1(request()),
    ).requestDigest;
    assert.notEqual(
      deriveSwapRequestOrderNonce(digest).slice(2),
      deriveSwapRequestShareToken(digest),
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
      ["issuedAt", 1800000011],
      ["nonce", `0x${"48".repeat(32)}`],
    ] as const) {
      const changed = { ...request(), [field]: value };
      if (field === "issuedAt") changed.expiresAt = 1800000041;
      const ids = deriveSwapRequestIds(parseSwapRequestV1(changed));
      assert.notEqual(ids.requestDigest, base.requestDigest, field);
      assert.notEqual(ids.orderNonce, base.orderNonce, field);
      assert.notEqual(ids.shareToken, base.shareToken, field);
      assert.notEqual(ids.orderId, base.orderId, field);
    }
  });

  void it("refuses an unknown field, a missing field and a non-object", () => {
    refuses(() => parseSwapRequestV1({ ...request(), extra: 1 }), 400, "extra");
    const { nonce: _nonce, ...missing } = request();
    refuses(() => parseSwapRequestV1(missing), 400, "nonce");
    refuses(() => parseSwapRequestV1("text"), 400, "object");
    refuses(() => parseSwapRequestV1(null), 400, "object");
    refuses(() => parseSwapRequestV1([]), 400, "object");
  });

  void it("refuses each malformed field", () => {
    for (const [field, value] of [
      ["v", 2],
      ["v", "1"],
      ["makerQrlAccount", "Q1"],
      ["makerQrlAccount", `Q${"A".repeat(128)}`],
      ["quoteDigest", "0x12"],
      ["quoteDigest", `0x${"AA".repeat(32)}`],
      ["direction", "up"],
      ["asset", "QRL"],
      ["fromAmount", "01"],
      ["fromAmount", 5],
      ["toAmount", "-1"],
      ["toAmount", "1".repeat(31)],
      ["takerEthAccount", `0x${"A".repeat(40)}`],
      ["takerQrlAccount", "Q"],
      ["payout", "other"],
      ["issuedAt", "1800000010"],
      ["issuedAt", -1],
      ["expiresAt", 1800000041],
      ["expiresAt", 1800000039],
      ["nonce", "0x12"],
    ] as const) {
      refuses(
        () => parseSwapRequestV1({ ...request(), [field]: value }),
        400,
        "request",
      );
    }
  });
});
