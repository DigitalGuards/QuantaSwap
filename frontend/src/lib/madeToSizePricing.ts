// Pure pricing of the Swap card (contract sections 1 and 2). No I/O, no clock.
// The only input that carries a price is a verified quote: order book rows
// never reach this file. The integer rules mirror marketmaker/src/request-quote.ts,
// and the shared fit vectors in config/protocol-v2-vectors.json pin them in the
// tests.
//
// Units. A price is QRL wei per WHOLE asset unit. An amount is QRL wei or the
// asset's base units. `direction` is the maker's view, as everywhere in the
// protocol: "qrl->eth" means the maker gives QRL, so the user gives the asset.

import { MIN_QRL_AMOUNT_WEI } from "@/config";
import { ETH_ASSETS } from "@/lib/assetRegistry";
import type { Direction } from "@/lib/activeSwap";
import type { QuoteV2Body } from "@/lib/orderSigning";

/** The protocol's largest amount on either leg, in base units. */
export const PROTOCOL_MAX_AMOUNT = 10n ** 24n;

export type Give = "asset" | "qrl";
/** Which of the two fields the user typed. */
export type Typed = "pay" | "receive";

export interface QuoteLimits {
  asset: QuoteV2Body["asset"];
  buyWeiPerUnit: bigint;
  sellWeiPerUnit: bigint;
  minAssetUnits: bigint;
  maxBuyAssetUnits: bigint;
  maxSellAssetUnits: bigint;
}

export function quoteLimits(quote: QuoteV2Body): QuoteLimits {
  return {
    asset: quote.asset,
    buyWeiPerUnit: BigInt(quote.buyWeiPerUnit),
    sellWeiPerUnit: BigInt(quote.sellWeiPerUnit),
    minAssetUnits: BigInt(quote.minAssetUnits),
    maxBuyAssetUnits: BigInt(quote.maxBuyAssetUnits),
    maxSellAssetUnits: BigInt(quote.maxSellAssetUnits),
  };
}

export const unitScale = (decimals: number): bigint => 10n ** BigInt(decimals);

export function ceilDiv(numerator: bigint, denominator: bigint): bigint {
  if (denominator <= 0n || numerator < 0n) throw new RangeError("ceilDiv out of range");
  return (numerator + denominator - 1n) / denominator;
}

/** The fit check of contract section 2, by cross-multiplication, no tolerance.
 *  "qrl->eth": fromAmount * 10^d <= toAmount * buyWeiPerUnit
 *  "eth->qrl": toAmount * 10^d >= fromAmount * sellWeiPerUnit
 *  A closed side (price 0) fits nothing. */
export function fitsQuote(
  amounts: { direction: Direction; fromAmount: bigint; toAmount: bigint },
  prices: { buyWeiPerUnit: bigint; sellWeiPerUnit: bigint },
  decimals: number,
): boolean {
  const scale = unitScale(decimals);
  const { fromAmount, toAmount } = amounts;
  if (fromAmount < 0n || toAmount < 0n) return false;
  if (amounts.direction === "qrl->eth") {
    if (prices.buyWeiPerUnit <= 0n) return false;
    return fromAmount * scale <= toAmount * prices.buyWeiPerUnit;
  }
  if (prices.sellWeiPerUnit <= 0n) return false;
  return toAmount * scale >= fromAmount * prices.sellWeiPerUnit;
}

export interface SwapPlan {
  quoteDigest: string;
  direction: Direction;
  asset: QuoteV2Body["asset"];
  /** The order's amounts, in the maker's view. */
  fromAmount: bigint;
  toAmount: bigint;
  /** What the user pays and receives, in the user's view. */
  pay: bigint;
  receive: bigint;
  /** The size of the order in asset base units, and the live bounds for it. */
  assetUnits: bigint;
  minAssetUnits: bigint;
  maxAssetUnits: bigint;
}

export type PlanRefusal =
  | { reason: "empty" }
  | { reason: "closed"; maxAssetUnits: bigint; minAssetUnits: bigint }
  | { reason: "below-min"; maxAssetUnits: bigint; minAssetUnits: bigint }
  | { reason: "below-min-qrl"; maxAssetUnits: bigint; minAssetUnits: bigint }
  | { reason: "above-max"; maxAssetUnits: bigint; minAssetUnits: bigint };

export type PlanResult = { ok: true; plan: SwapPlan } | ({ ok: false } & PlanRefusal);

/** The live maximum for the user's direction, in asset base units. 0 when that
 *  side is closed. */
export function maxAssetUnitsFor(limits: QuoteLimits, give: Give): bigint {
  if (give === "asset") return limits.buyWeiPerUnit === 0n ? 0n : limits.maxBuyAssetUnits;
  return limits.sellWeiPerUnit === 0n ? 0n : limits.maxSellAssetUnits;
}

/**
 * The one function that turns a typed amount into order terms. The displayed
 * amounts and the posted request both come from the object it returns, taken
 * at the moment of the press.
 *
 * Rounding favours the maker:
 *  - the user types what they PAY: the receive amount rounds down;
 *  - the user types what they RECEIVE: the pay amount is the smallest one
 *    that satisfies the fit check (round up).
 */
export function planSwap(args: {
  quote: QuoteV2Body;
  quoteDigest: string;
  give: Give;
  typed: Typed;
  /** The typed amount in base units of the field it was typed in, or null. */
  typedUnits: bigint | null;
}): PlanResult {
  const { quote, quoteDigest, give, typed, typedUnits } = args;
  const limits = quoteLimits(quote);
  const decimals = ETH_ASSETS[quote.asset].decimals;
  const scale = unitScale(decimals);
  const maxAssetUnits = maxAssetUnitsFor(limits, give);
  const bounds = { maxAssetUnits, minAssetUnits: limits.minAssetUnits };
  if (typedUnits === null || typedUnits <= 0n) return { ok: false, reason: "empty" };
  if (maxAssetUnits === 0n) return { ok: false, reason: "closed", ...bounds };

  let direction: Direction;
  let fromAmount: bigint;
  let toAmount: bigint;
  let pay: bigint;
  let receive: bigint;
  if (give === "asset") {
    direction = "qrl->eth";
    const price = limits.buyWeiPerUnit;
    if (typed === "pay") {
      toAmount = typedUnits;
      fromAmount = (toAmount * price) / scale;
    } else {
      fromAmount = typedUnits;
      toAmount = ceilDiv(fromAmount * scale, price);
    }
    pay = toAmount;
    receive = fromAmount;
  } else {
    direction = "eth->qrl";
    const price = limits.sellWeiPerUnit;
    if (typed === "pay") {
      toAmount = typedUnits;
      fromAmount = (toAmount * scale) / price;
    } else {
      fromAmount = typedUnits;
      toAmount = ceilDiv(fromAmount * price, scale);
    }
    pay = toAmount;
    receive = fromAmount;
  }
  const assetUnits = give === "asset" ? toAmount : fromAmount;
  if (assetUnits < limits.minAssetUnits) return { ok: false, reason: "below-min", ...bounds };
  if (assetUnits > maxAssetUnits) return { ok: false, reason: "above-max", ...bounds };
  const qrlWei = give === "asset" ? fromAmount : toAmount;
  if (qrlWei < MIN_QRL_AMOUNT_WEI) return { ok: false, reason: "below-min-qrl", ...bounds };
  if (fromAmount === 0n || toAmount === 0n) return { ok: false, reason: "empty" };
  if (fromAmount > PROTOCOL_MAX_AMOUNT || toAmount > PROTOCOL_MAX_AMOUNT) {
    return { ok: false, reason: "above-max", ...bounds };
  }
  // Defence in depth: whatever the arithmetic above did, a plan that does not
  // pass the fit check is never returned.
  if (!fitsQuote({ direction, fromAmount, toAmount }, limits, decimals)) {
    return { ok: false, reason: "empty" };
  }
  return {
    ok: true,
    plan: {
      quoteDigest,
      direction,
      asset: quote.asset,
      fromAmount,
      toAmount,
      pay,
      receive,
      assetUnits,
      minAssetUnits: limits.minAssetUnits,
      maxAssetUnits,
    },
  };
}
