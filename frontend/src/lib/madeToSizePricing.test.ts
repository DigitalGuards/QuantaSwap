import { describe, expect, it } from "vitest";
import { MIN_QRL_AMOUNT_WEI } from "@/config";
import { ETH_ASSETS } from "@/lib/assetRegistry";
import {
  PROTOCOL_MAX_AMOUNT,
  fitsQuote,
  maxAssetUnitsFor,
  planSwap,
  quoteLimits,
  type Give,
  type Typed,
} from "@/lib/madeToSizePricing";
import { normalizeQuoteBody, type QuoteV2Body } from "@/lib/orderSigning";
import vectors from "../../../config/protocol-v2-vectors.json";

const DIGEST = `0x${"ab".repeat(32)}`;
const MAKER = `Q${"2".repeat(128)}`;

interface VectorQuote {
  asset: string;
  buy: string;
  sell: string;
  min: string;
  maxBuy: string;
  maxSell: string;
  sponsored: boolean;
}

function quoteOf(v: VectorQuote): QuoteV2Body {
  return normalizeQuoteBody({
    makerEthAccount: `0x${"1".repeat(40)}`,
    makerQrlAccount: MAKER,
    asset: v.asset,
    buyWeiPerUnit: v.buy,
    sellWeiPerUnit: v.sell,
    minAssetUnits: v.min,
    maxBuyAssetUnits: v.maxBuy,
    maxSellAssetUnits: v.maxSell,
    orderLifetimeS: 480,
    sponsoredPayout: v.sponsored,
  });
}

describe("fit check against the shared vectors", () => {
  for (const c of vectors.fitCases) {
    it(c.name, () => {
      const quote = quoteOfCase(c.quote);
      if (quote === null) {
        expect(c.fits).toBe(false);
        return;
      }
      const limits = quoteLimits(quote);
      const decimals = ETH_ASSETS[quote.asset].decimals;
      const direction = c.direction === "qrl->eth" ? "qrl->eth" : "eth->qrl";
      const fromAmount = BigInt(c.fromAmount);
      const toAmount = BigInt(c.toAmount);
      const assetUnits = direction === "qrl->eth" ? toAmount : fromAmount;
      const qrlWei = direction === "qrl->eth" ? fromAmount : toAmount;
      const max = maxAssetUnitsFor(limits, direction === "qrl->eth" ? "asset" : "qrl");
      const passes =
        fitsQuote({ direction, fromAmount, toAmount }, limits, decimals) &&
        assetUnits >= limits.minAssetUnits &&
        assetUnits <= max &&
        fromAmount > 0n &&
        toAmount > 0n &&
        qrlWei >= MIN_QRL_AMOUNT_WEI &&
        qrlWei <= PROTOCOL_MAX_AMOUNT &&
        (c.payout !== "sponsored" || quote.sponsoredPayout);
      expect(passes).toBe(c.fits);
    });
  }
});

/** A quote the shared vectors use may close a side; normalizeQuoteBody allows that. */
function quoteOfCase(v: VectorQuote): QuoteV2Body | null {
  try {
    return quoteOf(v);
  } catch {
    return null;
  }
}

const ETH_QUOTE = quoteOf({
  asset: "ETH",
  buy: "1980000000000000000000",
  sell: "2020000000000000000000",
  min: "1000000000000000",
  maxBuy: "100000000000000000",
  maxSell: "50000000000000000",
  sponsored: true,
});
const USDC_QUOTE = quoteOf({
  asset: "USDC",
  buy: "25000000000000000000",
  sell: "26000000000000000000",
  min: "1000000",
  maxBuy: "200000000",
  maxSell: "200000000",
  sponsored: false,
});

/** The plan fits, and the typed side cannot be improved by one unit. */
function isTight(
  p: { direction: "qrl->eth" | "eth->qrl"; fromAmount: bigint; toAmount: bigint },
  typed: Typed,
  limits: ReturnType<typeof quoteLimits>,
  decimals: number,
): boolean {
  const fits = (from: bigint, to: bigint) =>
    fitsQuote({ direction: p.direction, fromAmount: from, toAmount: to }, limits, decimals);
  if (!fits(p.fromAmount, p.toAmount)) return false;
  // Typed pay: one more received unit must not fit. Typed receive: one less paid must not.
  return typed === "pay"
    ? !fits(p.fromAmount + 1n, p.toAmount)
    : !fits(p.fromAmount, p.toAmount - 1n);
}

// Prices that are not whole multiples of the unit scale, so every direction rounds.
const ODD_ETH_QUOTE = {
  ...ETH_QUOTE,
  buyWeiPerUnit: "1980123456789012345678",
  sellWeiPerUnit: "2020987654321098765433",
};
const ODD_USDC_QUOTE = {
  ...USDC_QUOTE,
  buyWeiPerUnit: "25123456789012345678",
  sellWeiPerUnit: "26123456789012345679",
};

function plan(quote: QuoteV2Body, give: Give, typed: Typed, units: bigint) {
  return planSwap({ quote, quoteDigest: DIGEST, give, typed, typedUnits: units });
}

describe("rounding favours the maker", () => {
  it("user gives ETH and types what they pay: receive rounds down, one more does not fit", () => {
    // 0.0100000003 ETH: the exact receive is not a whole wei of QRL.
    const typed = 10_000_000_300_000_000n - 7n;
    const result = plan(ETH_QUOTE, "asset", "pay", typed);
    if (!result.ok) throw new Error("expected a plan");
    const limits = quoteLimits(ETH_QUOTE);
    expect(result.plan.toAmount).toBe(typed);
    expect(result.plan.fromAmount).toBe((typed * limits.buyWeiPerUnit) / 10n ** 18n);
    const fits = (from: bigint) =>
      fitsQuote({ direction: "qrl->eth", fromAmount: from, toAmount: typed }, limits, 18);
    expect(fits(result.plan.fromAmount)).toBe(true);
    expect(fits(result.plan.fromAmount + 1n)).toBe(false);
  });

  it("user gives QRL and types what they pay: receive rounds down, one more does not fit", () => {
    const typed = 20_201_234_567_891_234_567n;
    const result = plan(ETH_QUOTE, "qrl", "pay", typed);
    if (!result.ok) throw new Error("expected a plan");
    const limits = quoteLimits(ETH_QUOTE);
    const fits = (from: bigint) =>
      fitsQuote({ direction: "eth->qrl", fromAmount: from, toAmount: typed }, limits, 18);
    expect(fits(result.plan.fromAmount)).toBe(true);
    expect(fits(result.plan.fromAmount + 1n)).toBe(false);
  });

  it("user types what they receive: the pay amount is the smallest that fits (6 decimals)", () => {
    const limits = quoteLimits(USDC_QUOTE);
    // Receive 1.234567 USDC for QRL: pay rounds up.
    const recvAsset = plan(USDC_QUOTE, "qrl", "receive", 1_234_567n);
    if (!recvAsset.ok) throw new Error("expected a plan");
    const fitsQrl = (to: bigint) =>
      fitsQuote({ direction: "eth->qrl", fromAmount: 1_234_567n, toAmount: to }, limits, 6);
    expect(fitsQrl(recvAsset.plan.toAmount)).toBe(true);
    expect(fitsQrl(recvAsset.plan.toAmount - 1n)).toBe(false);
    // Receive 33.3 QRL for USDC: pay rounds up.
    const recvQrl = plan(USDC_QUOTE, "asset", "receive", 33_333_333_333_333_333_333n);
    if (!recvQrl.ok) throw new Error("expected a plan");
    const fitsUsdc = (to: bigint) =>
      fitsQuote(
        { direction: "qrl->eth", fromAmount: 33_333_333_333_333_333_333n, toAmount: to },
        limits,
        6,
      );
    expect(fitsUsdc(recvQrl.plan.toAmount)).toBe(true);
    expect(fitsUsdc(recvQrl.plan.toAmount - 1n)).toBe(false);
  });

  it("tightness holds over many random amounts, both directions, 18 and 6 decimals", () => {
    let seed = 12345n;
    const next = (bound: bigint): bigint => {
      seed = (seed * 6364136223846793005n + 1442695040888963407n) % (1n << 64n);
      return seed % bound;
    };
    for (const quote of [ETH_QUOTE, USDC_QUOTE, ODD_ETH_QUOTE, ODD_USDC_QUOTE]) {
      const limits = quoteLimits(quote);
      const decimals = ETH_ASSETS[quote.asset].decimals;
      for (let i = 0; i < 200; i += 1) {
        const asset = limits.minAssetUnits + next(limits.maxSellAssetUnits - limits.minAssetUnits);
        const qrl = (asset * limits.sellWeiPerUnit) / 10n ** BigInt(decimals) + next(10n ** 18n);
        for (const [give, typed, units] of [
          ["asset", "pay", asset],
          ["asset", "receive", qrl],
          ["qrl", "pay", qrl],
          ["qrl", "receive", asset],
        ] as const) {
          const result = plan(quote, give, typed, units);
          if (!result.ok) continue;
          expect(isTight(result.plan, typed, limits, decimals)).toBe(true);
        }
      }
    }
  });

  it("a flipped rounding direction fails the tightness check", () => {
    const limits = quoteLimits(USDC_QUOTE);
    // Receive 33.333333333333333333 QRL for USDC: the exact pay is not whole.
    const receive = plan(USDC_QUOTE, "asset", "receive", 33_333_333_333_333_333_333n);
    if (!receive.ok) throw new Error("expected a plan");
    expect(isTight(receive.plan, "receive", limits, 6)).toBe(true);
    // A pay amount rounded down leaves the fit check unmet.
    expect(
      isTight({ ...receive.plan, toAmount: receive.plan.toAmount - 1n }, "receive", limits, 6),
    ).toBe(false);
    // Typed pay: rounding the receive amount UP breaks the fit check.
    const pay = plan(USDC_QUOTE, "asset", "pay", 1_234_567n);
    if (!pay.ok) throw new Error("expected a plan");
    expect(isTight(pay.plan, "pay", limits, 6)).toBe(true);
    expect(isTight({ ...pay.plan, fromAmount: pay.plan.fromAmount + 1n }, "pay", limits, 6)).toBe(
      false,
    );
  });
});

describe("limits and closed sides", () => {
  it("refuses under the minimum and over the live maximum with the bounds", () => {
    const low = plan(ETH_QUOTE, "asset", "pay", 999_999_999_999_999n);
    expect(low).toMatchObject({ ok: false, reason: "below-min", minAssetUnits: 10n ** 15n });
    const high = plan(ETH_QUOTE, "asset", "pay", 100_000_000_000_000_001n);
    expect(high).toMatchObject({ ok: false, reason: "above-max", maxAssetUnits: 10n ** 17n });
    const highQrl = plan(ETH_QUOTE, "qrl", "pay", 102_000_000_000_000_000_000n);
    expect(highQrl).toMatchObject({ ok: false, reason: "above-max" });
  });

  it("a QRL side under the protocol minimum is its own refusal", () => {
    const cheap = {
      ...ETH_QUOTE,
      buyWeiPerUnit: "1000000000000000",
      sellWeiPerUnit: "2000000000000000",
    };
    expect(plan(cheap, "asset", "pay", 10n ** 16n)).toMatchObject({
      ok: false,
      reason: "below-min-qrl",
    });
  });

  it("a closed side fits nothing", () => {
    const closed = { ...ETH_QUOTE, buyWeiPerUnit: "0" };
    expect(plan(closed, "asset", "pay", 10n ** 16n)).toMatchObject({
      ok: false,
      reason: "closed",
      maxAssetUnits: 0n,
    });
    expect(plan(closed, "qrl", "pay", 21n * 10n ** 18n).ok).toBe(true);
  });

  it("an empty or zero amount is empty", () => {
    expect(plan(ETH_QUOTE, "asset", "pay", 0n)).toMatchObject({ ok: false, reason: "empty" });
    expect(
      planSwap({
        quote: ETH_QUOTE,
        quoteDigest: DIGEST,
        give: "asset",
        typed: "pay",
        typedUnits: null,
      }),
    ).toMatchObject({ ok: false, reason: "empty" });
  });

  it("refuses an amount over the protocol maximum", () => {
    const wide = { ...ETH_QUOTE, maxBuyAssetUnits: (10n ** 30n).toString() };
    expect(plan(wide, "asset", "pay", 10n ** 25n)).toMatchObject({
      ok: false,
      reason: "above-max",
    });
  });
});
