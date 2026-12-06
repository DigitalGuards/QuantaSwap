// What the Swap card shows for one state of its inputs and one verified quote.
// Pure: the component renders this object and the Swap press posts the plan
// inside it, so the amounts on screen and the amounts in the request cannot
// come apart.

import { formatUnits, parseUnits } from "ethers";
import type { EthAssetSymbol } from "@/config";
import { ETH_ASSETS } from "@/lib/assetRegistry";
import type { TrustedQuote } from "@/lib/quoteBook";
import {
  planSwap,
  type Give,
  type PlanResult,
  type SwapPlan,
  type Typed,
} from "@/lib/madeToSizePricing";

export interface CardInput {
  give: Give;
  asset: EthAssetSymbol;
  typed: Typed;
  text: string;
}

export interface CardView {
  plan: PlanResult;
  /** The text of the derived field: empty unless a valid quote filled it. */
  derivedText: string;
  /** Decimals of the field the user types in and of the derived field. */
  typedDecimals: number;
}

const QRL_DECIMALS = 18;
const DECIMAL_RE = /^(?:0|[1-9][0-9]*)?(?:\.[0-9]*)?$/;

export const trimAmount = (units: bigint, decimals: number): string => {
  const s = formatUnits(units, decimals);
  return s.endsWith(".0") ? s.slice(0, -2) : s;
};

/** Decimals of the pay field and of the receive field for these inputs. */
export function fieldDecimals(give: Give, asset: EthAssetSymbol): { pay: number; receive: number } {
  const assetDecimals = ETH_ASSETS[asset].decimals;
  return give === "asset"
    ? { pay: assetDecimals, receive: QRL_DECIMALS }
    : { pay: QRL_DECIMALS, receive: assetDecimals };
}

/** The typed text as base units, or null when it is empty or has too many places. */
export function parseTyped(text: string, decimals: number): bigint | null {
  if (text === "" || text === "." || !DECIMAL_RE.test(text)) return null;
  const fraction = text.split(".")[1];
  if (fraction !== undefined && fraction.length > decimals) return null;
  try {
    return parseUnits(text.endsWith(".") ? text.slice(0, -1) : text, decimals);
  } catch {
    return null;
  }
}

export function deriveCardView(input: CardInput, quote: TrustedQuote | null): CardView {
  const decimals = fieldDecimals(input.give, input.asset);
  const typedDecimals = input.typed === "pay" ? decimals.pay : decimals.receive;
  const empty: CardView = { plan: { ok: false, reason: "empty" }, derivedText: "", typedDecimals };
  if (quote === null) return empty;
  if (quote.verified.quote.asset !== input.asset) return empty;
  const plan = planSwap({
    quote: quote.verified.quote,
    quoteDigest: quote.verified.quoteDigest,
    give: input.give,
    typed: input.typed,
    typedUnits: parseTyped(input.text, typedDecimals),
  });
  const derivedText = plan.ok
    ? input.typed === "pay"
      ? trimAmount(plan.plan.receive, decimals.receive)
      : trimAmount(plan.plan.pay, decimals.pay)
    : "";
  return { plan, derivedText, typedDecimals };
}

export function planOf(view: CardView): SwapPlan | null {
  return view.plan.ok ? view.plan.plan : null;
}
