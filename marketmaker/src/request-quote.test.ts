// Reference tests for the made-to-size arithmetic. The slow reference below
// uses exact fractions and a binary search over the forward conversion, so it
// shares no formula with the cross-multiplication in request-quote.ts.

import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import {
  assetInForQrlOut,
  assetOutForQrlIn,
  assetUnitsOf,
  ceilDiv,
  fitsQuote,
  midIsFresh,
  passesQuote,
  qrlInForAssetOut,
  qrlOutForAssetIn,
  quotePricesFromMid,
  withinSizeLimits,
  type OrderAmounts,
  type QuoteTerms,
} from "./request-quote.js";

function gcd(a: bigint, b: bigint): bigint {
  let x = a < 0n ? -a : a;
  let y = b < 0n ? -b : b;
  while (y !== 0n) [x, y] = [y, x % y];
  return x;
}

/** An exact non-negative fraction, reduced. */
class Frac {
  readonly n: bigint;
  readonly d: bigint;
  constructor(n: bigint, d: bigint) {
    const g = gcd(n, d);
    this.n = n / g;
    this.d = d / g;
  }
  floor(): bigint {
    return this.n / this.d;
  }
  ceil(): bigint {
    return this.n % this.d === 0n ? this.n / this.d : this.n / this.d + 1n;
  }
}

/** Smallest x in [0, hi] with ok(x), for a monotone predicate. */
function smallest(hi: bigint, ok: (x: bigint) => boolean): bigint {
  let lo = 0n;
  let top = hi;
  while (lo < top) {
    const mid = (lo + top) / 2n;
    if (ok(mid)) top = mid;
    else lo = mid + 1n;
  }
  return lo;
}

/** Deterministic generator: bigint below `bound`, from a fixed seed. */
function makeRng(seed: bigint): (bound: bigint) => bigint {
  let state = seed;
  return (bound) => {
    let acc = 0n;
    for (let i = 0; i < 4; i += 1) {
      state = (state * 6364136223846793005n + 1442695040888963407n) % 2n ** 64n;
      acc = (acc << 44n) | (state >> 20n);
    }
    return acc % bound;
  };
}

const E18 = 10n ** 18n;
const E6 = 10n ** 6n;

const fixtures = [
  { name: "18 decimals", decimals: 18, scale: E18 },
  { name: "6 decimals", decimals: 6, scale: E6 },
];

void describe("quotePricesFromMid", () => {
  void it("scales the milli mid to wei and applies the spread on each side", () => {
    assert.deepEqual(
      quotePricesFromMid({ midMilli: 1_700_000n, spreadBps: 100n }),
      {
        buyWeiPerUnit: 1_683n * 10n ** 18n,
        sellWeiPerUnit: 1_717n * 10n ** 18n,
      },
    );
    assert.deepEqual(quotePricesFromMid({ midMilli: 2_000n, spreadBps: 50n }), {
      buyWeiPerUnit: 1_990n * 10n ** 15n,
      sellWeiPerUnit: 2_010n * 10n ** 15n,
    });
  });

  void it("keeps buy below sell for every mid and spread in range", () => {
    const rng = makeRng(11n);
    for (let i = 0; i < 500; i += 1) {
      const midMilli = 1n + rng(10n ** 9n);
      const spreadBps = 1n + rng(9_999n);
      const prices = quotePricesFromMid({ midMilli, spreadBps });
      assert.notEqual(prices, null);
      if (prices === null) continue;
      assert.ok(prices.buyWeiPerUnit < prices.sellWeiPerUnit);
      const exactBuy = new Frac(
        midMilli * 10n ** 15n * (10_000n - spreadBps),
        10_000n,
      );
      const exactSell = new Frac(
        midMilli * 10n ** 15n * (10_000n + spreadBps),
        10_000n,
      );
      assert.equal(prices.buyWeiPerUnit, exactBuy.floor());
      assert.equal(prices.sellWeiPerUnit, exactSell.ceil());
    }
  });

  void it("refuses a mid or a spread outside the bounds", () => {
    assert.equal(quotePricesFromMid({ midMilli: 0n, spreadBps: 100n }), null);
    assert.equal(quotePricesFromMid({ midMilli: -5n, spreadBps: 100n }), null);
    assert.equal(quotePricesFromMid({ midMilli: 1_000n, spreadBps: 0n }), null);
    assert.equal(
      quotePricesFromMid({ midMilli: 1_000n, spreadBps: 10_000n }),
      null,
    );
    assert.notEqual(
      quotePricesFromMid({ midMilli: 1_000n, spreadBps: 1n }),
      null,
    );
    assert.notEqual(
      quotePricesFromMid({ midMilli: 1_000n, spreadBps: 9_999n }),
      null,
    );
  });
});

void describe("midIsFresh", () => {
  void it("accepts a mid up to the bound and refuses it one second later", () => {
    assert.equal(midIsFresh({ nowS: 1600, midAtS: 1000, maxAgeS: 600 }), true);
    assert.equal(midIsFresh({ nowS: 1601, midAtS: 1000, maxAgeS: 600 }), false);
  });

  void it("counts a pinned mid (feed off) as fresh at any time", () => {
    assert.equal(
      midIsFresh({ nowS: 9_999_999_999, midAtS: null, maxAgeS: 600 }),
      true,
    );
  });
});

void describe("conversions and their rounding", () => {
  void it("floors what the user receives (pinned values)", () => {
    // 3e17 units at 1234567890123456789012 wei per 1e18 units:
    // 370370367037037036703.6 floors to ...703.
    assert.equal(
      qrlOutForAssetIn(3n * 10n ** 17n, 1_234_567_890_123_456_789_012n, 18),
      370_370_367_037_037_036_703n,
    );
    // 1e18 wei at 2.1 QRL per unit: 476190.476 floors to 476190.
    assert.equal(
      assetOutForQrlIn(E18, 2_100_000_000_000_000_000n, 6),
      476_190n,
    );
  });

  void it("ceils what the user must give for a typed receive amount (pinned values)", () => {
    // 476190 units at 2100000000000000001 wei per unit: 999999000000000000.476
    // ceils to ...001.
    assert.equal(
      qrlInForAssetOut(476_190n, 2_100_000_000_000_000_001n, 6),
      999_999_000_000_000_001n,
    );
    // 3e17 units pay out ...703 (see above), so ...704 needs one unit more.
    assert.equal(
      assetInForQrlOut(
        370_370_367_037_037_036_704n,
        1_234_567_890_123_456_789_012n,
        18,
      ),
      300_000_000_000_000_001n,
    );
  });

  void it("returns null on a closed side and rejects negative amounts", () => {
    assert.equal(qrlOutForAssetIn(5n, 0n, 18), null);
    assert.equal(assetOutForQrlIn(5n, 0n, 6), null);
    assert.equal(assetInForQrlOut(5n, 0n, 18), null);
    assert.equal(qrlInForAssetOut(5n, 0n, 6), null);
    assert.throws(() => qrlOutForAssetIn(-1n, 5n, 18), RangeError);
    assert.throws(() => assetOutForQrlIn(1n, 5n, -1), RangeError);
    assert.throws(() => ceilDiv(1n, 0n), RangeError);
  });

  for (const fx of fixtures) {
    void it(`matches the exact-fraction reference with ${fx.name}`, () => {
      const rng = makeRng(BigInt(fx.decimals) + 3n);
      for (let i = 0; i < 300; i += 1) {
        const price = 1n + rng(10n ** 22n);
        const amount = rng(10n ** 24n);
        assert.equal(
          qrlOutForAssetIn(amount, price, fx.decimals),
          new Frac(amount * price, fx.scale).floor(),
        );
        assert.equal(
          assetOutForQrlIn(amount, price, fx.decimals),
          new Frac(amount * fx.scale, price).floor(),
        );
      }
    });

    void it(`gives the smallest fitting amount for a typed receive amount with ${fx.name}`, () => {
      const rng = makeRng(BigInt(fx.decimals) + 101n);
      for (let i = 0; i < 200; i += 1) {
        const price = 1n + rng(10n ** 22n);
        const want = 1n + rng(10n ** 22n);
        // User receives QRL (gives the asset), maker view "qrl->eth".
        const give = assetInForQrlOut(want, price, fx.decimals);
        assert.notEqual(give, null);
        if (give === null) continue;
        const reference = smallest(
          want * fx.scale,
          (a) => new Frac(a * price, fx.scale).floor() >= want,
        );
        assert.equal(give, reference);
        const prices = { buyWeiPerUnit: price, sellWeiPerUnit: price + 1n };
        const fits = (g: bigint): boolean =>
          fitsQuote(
            { direction: "qrl->eth", fromAmount: want, toAmount: g },
            prices,
            fx.decimals,
          );
        assert.equal(fits(give), true);
        if (give > 0n) assert.equal(fits(give - 1n), false);

        // User receives the asset (gives QRL), maker view "eth->qrl".
        const pay = qrlInForAssetOut(want, price, fx.decimals);
        assert.notEqual(pay, null);
        if (pay === null) continue;
        const payReference = smallest(
          want * price,
          (q) => new Frac(q * fx.scale, price).floor() >= want,
        );
        assert.equal(pay, payReference);
        const fitsSell = (q: bigint): boolean =>
          fitsQuote(
            { direction: "eth->qrl", fromAmount: want, toAmount: q },
            { buyWeiPerUnit: price - 1n, sellWeiPerUnit: price },
            fx.decimals,
          );
        assert.equal(fitsSell(pay), true);
        if (pay > 0n) assert.equal(fitsSell(pay - 1n), false);
      }
    });

    void it(`agrees with the fraction reference on the fit check with ${fx.name}`, () => {
      const rng = makeRng(BigInt(fx.decimals) + 977n);
      for (let i = 0; i < 400; i += 1) {
        const price = 1n + rng(10n ** 21n);
        const units = 1n + rng(10n ** 20n);
        // Straddle the exact boundary for both directions.
        const exactOut = new Frac(units * price, fx.scale);
        for (const delta of [-1n, 0n, 1n]) {
          const from = exactOut.floor() + delta;
          if (from < 0n) continue;
          assert.equal(
            fitsQuote(
              { direction: "qrl->eth", fromAmount: from, toAmount: units },
              { buyWeiPerUnit: price, sellWeiPerUnit: price + 1n },
              fx.decimals,
            ),
            from <= exactOut.floor(),
          );
        }
        const exactIn = new Frac(units * price, fx.scale);
        for (const delta of [-1n, 0n, 1n]) {
          const to = exactIn.ceil() + delta;
          if (to < 0n) continue;
          assert.equal(
            fitsQuote(
              { direction: "eth->qrl", fromAmount: units, toAmount: to },
              { buyWeiPerUnit: price - 1n, sellWeiPerUnit: price },
              fx.decimals,
            ),
            to >= exactIn.ceil(),
          );
        }
      }
    });
  }

  void it("fits at exact equality and not one unit short, in both directions", () => {
    // User gives 5 USDC at 1.98 QRL: the maker pays exactly 9.9 QRL.
    const buy = 1_980_000_000_000_000_000n;
    const sell = 2_020_000_000_000_000_000n;
    const prices = { buyWeiPerUnit: buy, sellWeiPerUnit: sell };
    const exactOut = 9_900_000_000_000_000_000n;
    const sellSide = (to: bigint): boolean =>
      fitsQuote(
        { direction: "eth->qrl", fromAmount: 5_000_000n, toAmount: to },
        prices,
        6,
      );
    const buySide = (from: bigint): boolean =>
      fitsQuote(
        { direction: "qrl->eth", fromAmount: from, toAmount: 5_000_000n },
        prices,
        6,
      );
    assert.equal(buySide(exactOut), true);
    assert.equal(buySide(exactOut + 1n), false);
    // User pays exactly 10.1 QRL for 5 USDC at 2.02 QRL.
    const exactIn = 10_100_000_000_000_000_000n;
    assert.equal(sellSide(exactIn), true);
    assert.equal(sellSide(exactIn - 1n), false);
  });

  void it("treats a closed side as fitting nothing and refuses negative amounts", () => {
    const closedBuy = { buyWeiPerUnit: 0n, sellWeiPerUnit: 5n };
    const closedSell = { buyWeiPerUnit: 5n, sellWeiPerUnit: 0n };
    const qrlEth: OrderAmounts = {
      direction: "qrl->eth",
      fromAmount: 0n,
      toAmount: 1n,
    };
    const ethQrl: OrderAmounts = {
      direction: "eth->qrl",
      fromAmount: 0n,
      toAmount: 1n,
    };
    assert.equal(fitsQuote(qrlEth, closedBuy, 18), false);
    assert.equal(fitsQuote(ethQrl, closedSell, 18), false);
    assert.equal(
      fitsQuote({ ...qrlEth, fromAmount: -1n }, closedSell, 18),
      false,
    );
  });
});

void describe("size limits", () => {
  const quote: QuoteTerms = {
    asset: "ETH",
    buyWeiPerUnit: 1_683n * E18,
    sellWeiPerUnit: 1_717n * E18,
    minAssetUnits: 10n ** 15n,
    maxBuyAssetUnits: 10n ** 17n,
    maxSellAssetUnits: 5n * 10n ** 16n,
  };
  const give = (units: bigint): OrderAmounts => ({
    direction: "qrl->eth",
    fromAmount: 0n,
    toAmount: units,
  });
  const receive = (units: bigint): OrderAmounts => ({
    direction: "eth->qrl",
    fromAmount: units,
    toAmount: 0n,
  });

  void it("reads the asset side of each direction", () => {
    assert.equal(assetUnitsOf(give(7n)), 7n);
    assert.equal(assetUnitsOf(receive(9n)), 9n);
  });

  void it("holds both edges of the band for the user giving the asset", () => {
    assert.equal(withinSizeLimits(give(10n ** 15n - 1n), quote), false);
    assert.equal(withinSizeLimits(give(10n ** 15n), quote), true);
    assert.equal(withinSizeLimits(give(10n ** 17n), quote), true);
    assert.equal(withinSizeLimits(give(10n ** 17n + 1n), quote), false);
  });

  void it("holds both edges of the band for the user receiving the asset", () => {
    assert.equal(withinSizeLimits(receive(10n ** 15n - 1n), quote), false);
    assert.equal(withinSizeLimits(receive(10n ** 15n), quote), true);
    assert.equal(withinSizeLimits(receive(5n * 10n ** 16n), quote), true);
    assert.equal(withinSizeLimits(receive(5n * 10n ** 16n + 1n), quote), false);
  });

  void it("passesQuote needs both the fit and the band", () => {
    const units = 10n ** 16n;
    const exactFrom = qrlOutForAssetIn(units, quote.buyWeiPerUnit, 18);
    assert.notEqual(exactFrom, null);
    if (exactFrom === null) return;
    const ok: OrderAmounts = {
      direction: "qrl->eth",
      fromAmount: exactFrom,
      toAmount: units,
    };
    assert.equal(passesQuote(ok, quote, 18), true);
    assert.equal(
      passesQuote({ ...ok, fromAmount: exactFrom + 1n }, quote, 18),
      false,
    );
    assert.equal(
      passesQuote({ ...ok, toAmount: quote.maxBuyAssetUnits + 1n }, quote, 18),
      false,
    );
  });
});
