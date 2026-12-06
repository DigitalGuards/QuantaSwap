// Pure arithmetic of the made-to-size flow (contract sections 1 and 2).
// No I/O, no clock, no randomness: every input is an argument. The page and
// the book mirror these rules later; this file is the reference they are
// tested against.
//
// Units. A price is QRL wei per WHOLE asset unit. An amount is either QRL wei
// or the asset's base units (10^decimals per whole unit). Direction is the
// maker's view, as everywhere in the protocol: "qrl->eth" means the maker
// gives QRL and receives the asset (the user gives the asset).

import type { Direction } from "./policy.js";

/** QRL wei in one milli-QRL: the feed's mid is milli-QRL per whole unit. */
export const WEI_PER_MILLI_QRL = 10n ** 15n;
export const BPS_DENOMINATOR = 10_000n;
const MAX_DECIMALS = 36;

/** The economic part of a signed quote (contract section 1, fields 3 to 9). */
export interface QuoteTerms {
  asset: string;
  /** QRL wei the maker PAYS per whole asset unit; 0 closes this side. */
  buyWeiPerUnit: bigint;
  /** QRL wei the maker ASKS per whole asset unit; 0 closes this side. */
  sellWeiPerUnit: bigint;
  /** Smallest order, in asset base units. */
  minAssetUnits: bigint;
  /** Largest order when the user gives the asset, in base units. */
  maxBuyAssetUnits: bigint;
  /** Largest order when the user receives the asset, in base units. */
  maxSellAssetUnits: bigint;
}

/** The amounts of a request or an order, in the maker's view. */
export interface OrderAmounts {
  direction: Direction;
  /** What the maker gives: QRL wei for "qrl->eth", asset units otherwise. */
  fromAmount: bigint;
  /** What the maker receives: asset units for "qrl->eth", QRL wei otherwise. */
  toAmount: bigint;
}

function assertDecimals(decimals: number): void {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > MAX_DECIMALS) {
    throw new RangeError("decimals out of range");
  }
}

function assertAmount(value: bigint, name: string): void {
  if (value < 0n) throw new RangeError(`${name} must not be negative`);
}

export function ceilDiv(numerator: bigint, denominator: bigint): bigint {
  if (denominator <= 0n) throw new RangeError("denominator must be positive");
  if (numerator < 0n) throw new RangeError("numerator must not be negative");
  return (numerator + denominator - 1n) / denominator;
}

export const unitScale = (decimals: number): bigint => {
  assertDecimals(decimals);
  return 10n ** BigInt(decimals);
};

/** The two quote prices around a mid.
 *
 *  Precision: the feed's mid carries three decimals of QRL per whole asset
 *  unit (milli-QRL), so the mid itself is exact to 0.0005 QRL. For a stable
 *  asset priced near 2 QRL that is about 0.025 percent; for ETH near 1700
 *  QRL it is far below 0.0001 percent. Beyond that the arithmetic is exact:
 *  the mid is scaled to wei (times 10^15) and the spread is applied with one
 *  multiplication and one division, so no further precision is lost.
 *
 *  `buyWeiPerUnit` rounds down and `sellWeiPerUnit` rounds up, so the
 *  rounding favours the maker. With a milli mid and a whole number of basis
 *  points the division happens to be exact (10^15 is a multiple of 10^4), so
 *  the rounding only guards a future change of unit. A spread of 0 would make the two prices equal
 *  (the contract needs buy < sell when both are open) and a spread of 10000
 *  or more would close the buy side, so the spread must lie in 1..9999.
 *  Returns null for a mid or spread outside those bounds. */
export function quotePricesFromMid(args: {
  midMilli: bigint;
  spreadBps: bigint;
}): { buyWeiPerUnit: bigint; sellWeiPerUnit: bigint } | null {
  const { midMilli, spreadBps } = args;
  if (midMilli <= 0n) return null;
  if (spreadBps < 1n || spreadBps >= BPS_DENOMINATOR) return null;
  const midWei = midMilli * WEI_PER_MILLI_QRL;
  const buyWeiPerUnit =
    (midWei * (BPS_DENOMINATOR - spreadBps)) / BPS_DENOMINATOR;
  const sellWeiPerUnit = ceilDiv(
    midWei * (BPS_DENOMINATOR + spreadBps),
    BPS_DENOMINATOR,
  );
  return { buyWeiPerUnit, sellWeiPerUnit };
}

/** Is a mid fresh enough to publish a quote? `midAtS` is the upstream
 *  timestamp the feed tracks, or null when the mid is configured and the feed
 *  is switched off (then the mid always counts as fresh). */
export function midIsFresh(args: {
  nowS: number;
  midAtS: number | null;
  maxAgeS: number;
}): boolean {
  if (args.midAtS === null) return true;
  return args.nowS - args.midAtS <= args.maxAgeS;
}

/** The user gives `assetUnits` and receives QRL wei, rounded down for the
 *  maker. Null when the side is closed (price 0). */
export function qrlOutForAssetIn(
  assetUnits: bigint,
  buyWeiPerUnit: bigint,
  decimals: number,
): bigint | null {
  assertAmount(assetUnits, "assetUnits");
  assertAmount(buyWeiPerUnit, "buyWeiPerUnit");
  if (buyWeiPerUnit === 0n) return null;
  return (assetUnits * buyWeiPerUnit) / unitScale(decimals);
}

/** The user gives `qrlWei` and receives asset base units, rounded down for
 *  the maker. Null when the side is closed (price 0). */
export function assetOutForQrlIn(
  qrlWei: bigint,
  sellWeiPerUnit: bigint,
  decimals: number,
): bigint | null {
  assertAmount(qrlWei, "qrlWei");
  assertAmount(sellWeiPerUnit, "sellWeiPerUnit");
  if (sellWeiPerUnit === 0n) return null;
  return (qrlWei * unitScale(decimals)) / sellWeiPerUnit;
}

/** The user types the QRL wei to RECEIVE (and gives the asset): the smallest
 *  asset amount that satisfies the fit check, rounded up. */
export function assetInForQrlOut(
  qrlWei: bigint,
  buyWeiPerUnit: bigint,
  decimals: number,
): bigint | null {
  assertAmount(qrlWei, "qrlWei");
  assertAmount(buyWeiPerUnit, "buyWeiPerUnit");
  if (buyWeiPerUnit === 0n) return null;
  return ceilDiv(qrlWei * unitScale(decimals), buyWeiPerUnit);
}

/** The user types the asset units to RECEIVE (and gives QRL): the smallest
 *  QRL amount that satisfies the fit check, rounded up. */
export function qrlInForAssetOut(
  assetUnits: bigint,
  sellWeiPerUnit: bigint,
  decimals: number,
): bigint | null {
  assertAmount(assetUnits, "assetUnits");
  assertAmount(sellWeiPerUnit, "sellWeiPerUnit");
  if (sellWeiPerUnit === 0n) return null;
  return ceilDiv(assetUnits * sellWeiPerUnit, unitScale(decimals));
}

/** The fit check of contract section 2, by cross-multiplication with no
 *  tolerance. A closed side fits nothing.
 *   "qrl->eth": fromAmount * 10^d <= toAmount * buyWeiPerUnit
 *   "eth->qrl": toAmount * 10^d >= fromAmount * sellWeiPerUnit */
export function fitsQuote(
  amounts: OrderAmounts,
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

/** The order's size in asset base units, whichever way it points. */
export function assetUnitsOf(amounts: OrderAmounts): bigint {
  return amounts.direction === "qrl->eth"
    ? amounts.toAmount
    : amounts.fromAmount;
}

/** The size limits of contract section 2: the order's asset amount between
 *  the quote's minimum and the maximum of the matching side. */
export function withinSizeLimits(
  amounts: OrderAmounts,
  quote: Pick<
    QuoteTerms,
    "minAssetUnits" | "maxBuyAssetUnits" | "maxSellAssetUnits"
  >,
): boolean {
  const units = assetUnitsOf(amounts);
  const max =
    amounts.direction === "qrl->eth"
      ? quote.maxBuyAssetUnits
      : quote.maxSellAssetUnits;
  return units >= quote.minAssetUnits && units <= max;
}

/** Fit check and size limits together, as the book and the maker apply them
 *  to a request. */
export function passesQuote(
  amounts: OrderAmounts,
  quote: QuoteTerms,
  decimals: number,
): boolean {
  return (
    fitsQuote(amounts, quote, decimals) && withinSizeLimits(amounts, quote)
  );
}
