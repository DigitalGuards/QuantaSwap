import { formatUnits, parseUnits } from "ethers";
import { ETH_ASSETS, type EthAssetSymbol } from "@/config";
import type { Direction } from "@/lib/activeSwap";
import type { OrderView } from "@/lib/orderbook";

/** Rate scale: quote base units per QRL wei, multiplied by 10^24. Keeps
 *  exact bigint arithmetic with at least 6 extra digits beyond 6-decimal
 *  quote assets (USDC, tUSDT) and 18-decimal ETH. */
const RATE_SCALE = 10n ** 24n;
const QRL_UNIT = 10n ** 18n;
/** Fallback one-sided spread offset (0.5%, matching marketmaker levelStepBps). */
const ONE_SIDED_OFFSET_BPS = 50n;
const BPS_BASE = 10_000n;

export type OrderPricingMode = "fast" | "mid" | "join" | "custom";

export interface BookPairQuote {
  /** Best ask rate (quote base units * RATE_SCALE / qrlWei), or null if no open asks. */
  bestAskRate: bigint | null;
  /** Best bid rate (quote base units * RATE_SCALE / qrlWei), or null if no open bids. */
  bestBidRate: bigint | null;
  /** Midpoint of best ask and best bid, or the single available side. */
  midRate: bigint;
}

export interface RateAssessment {
  /** Human-formatted quote asset per 1 QRL, e.g. "0.000591". */
  formattedRate: string;
  /** Short factual relation to the live order book, or null when no book quote exists. */
  relation: string | null;
  /** True when the user's entered price is far worse than the live book (likely fat-finger). */
  warning: boolean;
}

const ceilDiv = (num: bigint, den: bigint): bigint => (num + den - 1n) / den;

/** Parse a positive decimal string into base units, returning null if empty,
 *  zero, invalid, or carrying too many fractional digits. */
export function tryParsePositiveUnits(value: string, decimals: number): bigint | null {
  const trimmed = value.trim();
  if (trimmed === "" || !/^\d*\.?\d*$/.test(trimmed) || trimmed === ".") return null;
  const fraction = trimmed.split(".")[1];
  if (fraction !== undefined && fraction.length > decimals) return null;
  try {
    const units = parseUnits(trimmed, decimals);
    return units > 0n ? units : null;
  } catch {
    return null;
  }
}

/** Extract best ask, best bid, and midpoint rates for one pair from open book orders. */
export function deriveBookPairQuote(
  orders: readonly OrderView[],
  assetSymbol: EthAssetSymbol,
): BookPairQuote | null {
  let bestAskRate: bigint | null = null;
  let bestBidRate: bigint | null = null;

  for (const order of orders) {
    if (order.status !== "open") continue;
    if ((order.asset ?? "ETH") !== assetSymbol) continue;
    let fromUnits: bigint;
    let toUnits: bigint;
    try {
      fromUnits = BigInt(order.fromAmount);
      toUnits = BigInt(order.toAmount);
    } catch {
      continue;
    }
    if (fromUnits <= 0n || toUnits <= 0n) continue;

    if (order.direction === "qrl->eth") {
      // Ask: maker gives QRL (fromAmount), wants quote asset (toAmount).
      const rate = (toUnits * RATE_SCALE) / fromUnits;
      if (rate > 0n && (bestAskRate === null || rate < bestAskRate)) {
        bestAskRate = rate;
      }
    } else {
      // Bid: maker gives quote asset (fromAmount), wants QRL (toAmount).
      const rate = (fromUnits * RATE_SCALE) / toUnits;
      if (rate > 0n && (bestBidRate === null || rate > bestBidRate)) {
        bestBidRate = rate;
      }
    }
  }

  if (bestAskRate === null && bestBidRate === null) return null;
  const midRate =
    bestAskRate !== null && bestBidRate !== null
      ? (bestAskRate + bestBidRate) / 2n
      : (bestAskRate ?? bestBidRate ?? 0n);
  if (midRate <= 0n) return null;
  return { bestAskRate, bestBidRate, midRate };
}

/** Target quote rate for a pricing preset and order direction.
 *  - "fast": favorable to the market maker / takers (matches best ask on a bid,
 *    matches best bid on an ask; falls back to 0.5% past the single live side).
 *  - "mid": book midpoint.
 *  - "join": matches the best existing order on the same side of the book. */
export function targetRateForMode(
  quote: BookPairQuote,
  direction: Direction,
  mode: Exclude<OrderPricingMode, "custom">,
): bigint {
  if (mode === "mid") return quote.midRate;
  if (direction === "eth->qrl") {
    // Posting a bid (giving quote asset, wanting QRL): higher quote/QRL is favorable to takers.
    if (mode === "fast") {
      if (quote.bestAskRate !== null) return quote.bestAskRate;
      return ceilDiv(quote.midRate * (BPS_BASE + ONE_SIDED_OFFSET_BPS), BPS_BASE);
    }
    // Join book: match best bid (or 0.5% below best ask if only asks exist).
    if (quote.bestBidRate !== null) return quote.bestBidRate;
    return (quote.midRate * (BPS_BASE - ONE_SIDED_OFFSET_BPS)) / BPS_BASE;
  }
  // Posting an ask (giving QRL, wanting quote asset): lower quote/QRL is favorable to takers.
  if (mode === "fast") {
    if (quote.bestBidRate !== null) return quote.bestBidRate;
    return (quote.midRate * (BPS_BASE - ONE_SIDED_OFFSET_BPS)) / BPS_BASE;
  }
  if (quote.bestAskRate !== null) return quote.bestAskRate;
  return ceilDiv(quote.midRate * (BPS_BASE + ONE_SIDED_OFFSET_BPS), BPS_BASE);
}

/** Round base units to a clean display precision in the requested direction
 *  ("up" on give side / "down" on want side for fast fills so rounding never
 *  makes an order worse for the counterparty). */
function roundBaseUnits(
  units: bigint,
  decimals: number,
  maxFractionDigits: number,
  rounding: "up" | "down" | "nearest",
): bigint {
  const drop = decimals - Math.min(decimals, maxFractionDigits);
  if (drop <= 0) return units;
  const step = 10n ** BigInt(drop);
  if (rounding === "up") return ceilDiv(units, step) * step;
  if (rounding === "down") return (units / step) * step;
  return ((units + step / 2n) / step) * step;
}

function displayFractionDigits(units: bigint, decimals: number): number {
  const wholeUnit = 10n ** BigInt(decimals);
  if (decimals === 18) {
    if (units >= wholeUnit * 10n) return 4;
    if (units >= wholeUnit / 100n) return 6;
    return 8;
  }
  return units >= wholeUnit * 10n ? 2 : 4;
}

/** Format base units into a clean editable input string with trailing zeros stripped. */
export function formatEditableUnits(
  units: bigint,
  decimals: number,
  rounding: "up" | "down" | "nearest" = "nearest",
): string {
  if (units <= 0n) return "";
  const maxFrac = displayFractionDigits(units, decimals);
  const rounded = roundBaseUnits(units, decimals, maxFrac, rounding);
  const finalUnits = rounded > 0n ? rounded : units;
  const raw = formatUnits(finalUnits, decimals);
  if (!raw.includes(".")) return raw;
  return raw.replace(/\.?0+$/, "");
}

/** Compute the complementary form field from an edited amount and a live target rate. */
export function computeCounterAmount(args: {
  editedSide: "from" | "to";
  editedValue: string;
  direction: Direction;
  assetSymbol: EthAssetSymbol;
  rate: bigint;
  mode: Exclude<OrderPricingMode, "custom">;
}): string {
  const { editedSide, editedValue, direction, assetSymbol, rate, mode } = args;
  if (editedValue.trim() === "") return "";
  const asset = ETH_ASSETS[assetSymbol];
  const fromIsEth = direction === "eth->qrl";
  const editedIsEth = editedSide === "from" ? fromIsEth : !fromIsEth;
  const editedDecimals = editedIsEth ? asset.decimals : 18;
  const targetDecimals = editedIsEth ? 18 : asset.decimals;

  const editedUnits = tryParsePositiveUnits(editedValue, editedDecimals);
  if (editedUnits === null || rate <= 0n) return "";

  // When computing the "from" (give) side in fast mode, round up so the
  // order stays at least as favorable as the target rate; when computing
  // the "to" (want) side in fast mode, round down for the same reason.
  const rounding: "up" | "down" | "nearest" =
    mode === "fast" ? (editedSide === "to" ? "up" : "down") : "nearest";

  let targetUnits: bigint;
  if (editedIsEth) {
    // Given quote asset units -> compute QRL wei = quoteUnits * RATE_SCALE / rate.
    targetUnits =
      rounding === "up"
        ? ceilDiv(editedUnits * RATE_SCALE, rate)
        : (editedUnits * RATE_SCALE) / rate;
  } else {
    // Given QRL wei -> compute quote asset units = qrlWei * rate / RATE_SCALE.
    targetUnits =
      rounding === "up"
        ? ceilDiv(editedUnits * rate, RATE_SCALE)
        : (editedUnits * rate) / RATE_SCALE;
  }

  if (targetUnits <= 0n) return "";
  return formatEditableUnits(targetUnits, targetDecimals, rounding);
}

/** Format a scaled quote-per-QRL rate for display in the order summary. */
export function formatQuoteRate(rate: bigint, quoteDecimals: number): string {
  const quoteUnitsPerWholeQrl = (rate * QRL_UNIT) / RATE_SCALE;
  if (quoteUnitsPerWholeQrl <= 0n) {
    const floatPrice = Number(rate) / 10 ** (24 - 18 + quoteDecimals);
    return floatPrice.toPrecision(4);
  }
  const maxFrac = quoteDecimals === 18 ? 6 : 4;
  return formatEditableUnits(quoteUnitsPerWholeQrl, quoteDecimals, "nearest").replace(
    new RegExp(`(\\.\\d{${maxFrac}})\\d+$`),
    "$1",
  );
}

/** Compute implied quote-per-QRL rate and its factual relation to the live book. */
export function assessOrderRate(args: {
  direction: Direction;
  assetSymbol: EthAssetSymbol;
  fromAmount: string;
  toAmount: string;
  quote: BookPairQuote | null;
}): RateAssessment | null {
  const { direction, assetSymbol, fromAmount, toAmount, quote } = args;
  const asset = ETH_ASSETS[assetSymbol];
  const fromIsEth = direction === "eth->qrl";
  const ethUnits = tryParsePositiveUnits(fromIsEth ? fromAmount : toAmount, asset.decimals);
  const qrlWei = tryParsePositiveUnits(fromIsEth ? toAmount : fromAmount, 18);
  if (ethUnits === null || qrlWei === null) return null;

  const impliedRate = (ethUnits * RATE_SCALE) / qrlWei;
  if (impliedRate <= 0n) return null;
  const formattedRate = formatQuoteRate(impliedRate, asset.decimals);

  if (quote === null) {
    return { formattedRate, relation: null, warning: false };
  }

  const diffBps = Number(((impliedRate - quote.midRate) * BPS_BASE) / quote.midRate);
  const absPct = Math.abs(diffBps / 100);
  const signedPct = `${diffBps >= 0 ? "+" : "-"}${absPct.toFixed(absPct >= 10 ? 1 : 2)}%`;

  if (direction === "eth->qrl") {
    // Bid (buying QRL with quote asset).
    if (quote.bestAskRate !== null && impliedRate > (quote.bestAskRate * 10_500n) / BPS_BASE) {
      return {
        formattedRate,
        relation: `${signedPct} vs mid (well above best ask)`,
        warning: true,
      };
    }
    if (quote.bestAskRate !== null && impliedRate >= quote.bestAskRate) {
      return {
        formattedRate,
        relation: "matches best ask (favorable to takers)",
        warning: false,
      };
    }
    if (Math.abs(diffBps) <= 10) {
      return { formattedRate, relation: "near book mid", warning: false };
    }
    if (diffBps <= -500) {
      return {
        formattedRate,
        relation: `${signedPct} vs mid (may sit unfilled)`,
        warning: false,
      };
    }
    return { formattedRate, relation: `${signedPct} vs mid`, warning: false };
  }

  // Ask (selling QRL for quote asset).
  if (quote.bestBidRate !== null && impliedRate < (quote.bestBidRate * 9_500n) / BPS_BASE) {
    return {
      formattedRate,
      relation: `${signedPct} vs mid (well below best bid)`,
      warning: true,
    };
  }
  if (quote.bestBidRate !== null && impliedRate <= quote.bestBidRate) {
    return {
      formattedRate,
      relation: "matches best bid (favorable to takers)",
      warning: false,
    };
  }
  if (Math.abs(diffBps) <= 10) {
    return { formattedRate, relation: "near book mid", warning: false };
  }
  if (diffBps >= 500) {
    return {
      formattedRate,
      relation: `${signedPct} vs mid (may sit unfilled)`,
      warning: false,
    };
  }
  return { formattedRate, relation: `${signedPct} vs mid`, warning: false };
}
