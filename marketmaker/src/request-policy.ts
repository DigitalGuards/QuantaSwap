// Pure limit policy of the made-to-size flow (contract section 5, points 1 to
// 7, as far as they are pure). One function decides whether the maker signs
// the order a request asks for: it returns "sign" with the exact economic
// fields of the OrderV2, or one refusal reason from a closed list. Time,
// balances, counters and the facts that need hashing (the digest recompute,
// the id lookup) come in as arguments; nothing here reads a clock, a chain,
// a file or a random source, and nothing here moves funds.
//
// The same helpers compute the live maxima a quote publishes, so a request
// for exactly the published maximum passes this policy in the same state and
// one base unit more is refused.

import { ASSETS, isAssetSymbol } from "./assets.js";
import type { Direction } from "./policy.js";
import {
  assetUnitsOf,
  fitsQuote,
  midIsFresh,
  quotePricesFromMid,
  unitScale,
  withinSizeLimits,
  type OrderAmounts,
  type QuoteTerms,
} from "./request-quote.js";

/** The request is valid for 30 s; the maker answers one up to 60 s old and
 *  accepts an `issuedAt` within 30 s of its own clock. */
export const REQUEST_LIFETIME_S = 30;
export const REQUEST_MAX_AGE_S = 60;
export const REQUEST_MAX_SKEW_S = 30;
/** A quote still names a valid request for this long after it expired. */
export const QUOTE_GRACE_S = 30;

export type PayoutMode = "sponsored" | "self";

/** The terms of a SwapRequest (contract section 3), as the policy needs
 *  them. The wire encoding and its parsing are another slice's work. */
export interface SwapRequestTerms extends OrderAmounts {
  makerQrlAccount: string;
  quoteDigest: string;
  asset: string;
  takerEthAccount: string;
  takerQrlAccount: string;
  payout: PayoutMode;
  issuedAt: number;
  expiresAt: number;
}

/** A quote this process published successfully. */
export interface PublishedQuote extends QuoteTerms {
  quoteDigest: string;
  makerQrlAccount: string;
  orderLifetimeS: number;
  sponsoredPayout: boolean;
  expiresAt: number;
}

/** Facts computed by the caller with the wire module's hashing. */
export interface RequestFacts {
  /** The request digest recomputes from its fields. */
  digestRecomputes: boolean;
  /** The derived order id is already in the state or the retained
   *  admissions. */
  orderIdSeen: boolean;
}

/** Operator settings the policy reads. */
export interface RequestLimits {
  /** Cap on swaps in flight; also bounds in-flight plus unanswered orders
   *  together (see `capsIssue`). */
  maxInflight: number;
  /** Cap on live made-to-size orders no taker has answered. */
  maxUnanswered: number;
  /** Largest single order, in the asset's base units. */
  perOrderMaxAssetUnits: bigint;
  /** Smallest single order; raised to the asset's protocol minimum. */
  perOrderMinAssetUnits: bigint;
  /** Asset units this maker may sign per rolling hour. */
  hourBudgetAssetUnits: bigint;
  /** Swaps this maker may take on per day. */
  dayMaxSwaps: number;
  /** Rows the maker may retain (state plus admissions). */
  maxRetainedRows: number;
}

/** Live counters, read by the caller at signing time. */
export interface LiveCounters {
  /** Swaps filled and not finished. */
  inflight: number;
  /** Made-to-size orders signed and not yet filled, cancelled or expired. */
  unanswered: number;
  /** Asset units signed in the rolling hour. */
  hourUsedAssetUnits: bigint;
  /** Swaps counted against today's budget. */
  daySwaps: number;
  /** Retained rows now. */
  retainedRows: number;
  /** Live orders that carry the sponsor marker. */
  sponsoredLive: number;
}

/** What the maker holds. Reservations cover its live and unlocked orders. */
export interface MakerFunds {
  qrl: {
    balanceWei: bigint;
    feeReserveWei: bigint;
    floorWei: bigint;
    reservedWei: bigint;
  };
  /** The asset's base units. For the native coin this is the same balance as
   *  `ethGas`. */
  asset: { balance: bigint; floor: bigint; reserved: bigint };
  /** Native ETH balance and the reserve for gas on the ETH leg. */
  ethGas: { balanceWei: bigint; reserveWei: bigint };
}

/** What the requester holds on the network it pays on. A null balance is a
 *  failed read. */
export interface RequesterBalances {
  /** Balance of the asset the requester pays (QRL wei or asset units). */
  payBalance: bigint | null;
  /** Balance of the coin that pays fees on that network. */
  payFeeBalance: bigint | null;
}

export interface SponsorSettings {
  enabled: boolean;
  /** Fee for lock, collect and push on the QRL network, in wei. */
  qrlFeeWei: bigint;
  /** The same on the ETH network. */
  ethFeeWei: bigint;
}

export const REFUSAL_REASONS = [
  "invalid-request",
  "digest-mismatch",
  "order-id-seen",
  "request-window",
  "request-too-old",
  "issued-at-skew",
  "quote-unknown",
  "maker-mismatch",
  "quote-expired",
  "asset-unknown",
  "asset-mismatch",
  "side-closed",
  "outside-fit",
  "outside-limits",
  "inflight-cap",
  "unanswered-cap",
  "hour-budget",
  "day-budget",
  "retained-rows",
  "fee-reserve",
  "inventory",
  "requester-read-failed",
  "requester-pay-balance",
  "requester-fee-balance",
  "taker-cooldown",
  "taker-in-flight",
  "sponsor-off",
  "sponsor-fee-reserve",
] as const;

export type RefusalReason = (typeof REFUSAL_REASONS)[number];

/** The economic fields of the OrderV2 the maker signs for a request. The
 *  nonce, commitments and deployment fields are the caller's. */
export interface OrderToSign {
  direction: Direction;
  asset: string;
  fromAmount: bigint;
  toAmount: bigint;
  allowedTakerEth: string;
  allowedTakerQrl: string;
  issuedAt: number;
  expiresAt: number;
  /** The persisted sponsor marker: the sponsor rule and the credit push
   *  honour it whatever the switch says later. */
  sponsored: boolean;
}

export type RequestDecision =
  | { decision: "sign"; order: OrderToSign }
  | { decision: "refuse"; reason: RefusalReason };

export interface RequestPolicyInput {
  request: SwapRequestTerms;
  facts: RequestFacts;
  /** The quote the request's digest names, or null when this process
   *  published none with that digest. */
  quote: PublishedQuote | null;
  nowS: number;
  limits: RequestLimits;
  counters: LiveCounters;
  funds: MakerFunds;
  requester: RequesterBalances;
  /** Lower-cased accounts (see `accountKey`) under cooldown. */
  cooldownAccounts: ReadonlySet<string>;
  /** Lower-cased accounts with a swap in flight with this maker. */
  inFlightAccounts: ReadonlySet<string>;
  sponsor: SponsorSettings;
}

export function accountKey(account: string): string {
  return account.toLowerCase();
}

const refuse = (reason: RefusalReason): RequestDecision => ({
  decision: "refuse",
  reason,
});

const clampZero = (value: bigint): bigint => (value > 0n ? value : 0n);

function isPayout(value: string): value is PayoutMode {
  return value === "sponsored" || value === "self";
}

function isDirection(value: string): value is Direction {
  return value === "qrl->eth" || value === "eth->qrl";
}

/** QRL the maker may still commit to new orders. */
export function qrlAvailable(funds: MakerFunds): bigint {
  const q = funds.qrl;
  return clampZero(q.balanceWei - q.feeReserveWei - q.floorWei - q.reservedWei);
}

/** Asset units the maker may still commit to new orders. On the native coin
 *  the gas reserve comes out of the same balance. */
export function assetAvailable(asset: string, funds: MakerFunds): bigint {
  const info = isAssetSymbol(asset) ? ASSETS[asset] : null;
  const native = info !== null && info.tokenAddress === null;
  const gasReserve = native ? funds.ethGas.reserveWei : 0n;
  return clampZero(
    funds.asset.balance - gasReserve - funds.asset.floor - funds.asset.reserved,
  );
}

/** Both fee reserves intact. */
export function feeReserveIntact(funds: MakerFunds): boolean {
  return (
    funds.qrl.balanceWei >= funds.qrl.feeReserveWei &&
    funds.ethGas.balanceWei >= funds.ethGas.reserveWei
  );
}

/** The two hard caps of contract section 5, point 3, in one place so a
 *  change of reading is a change of this function only.
 *
 *  A filled order becomes a swap in flight, and an unanswered order can fill
 *  at any moment, so capital that may sit idle is the in-flight swaps plus
 *  the unanswered orders. The first cap bounds that sum, which keeps idle
 *  capital at most the per-order cap times `maxInflight`. The second cap
 *  bounds the unanswered orders alone. */
export function capsIssue(
  limits: Pick<RequestLimits, "maxInflight" | "maxUnanswered">,
  counters: Pick<LiveCounters, "inflight" | "unanswered">,
): "inflight-cap" | "unanswered-cap" | null {
  if (counters.inflight + counters.unanswered >= limits.maxInflight)
    return "inflight-cap";
  if (counters.unanswered >= limits.maxUnanswered) return "unanswered-cap";
  return null;
}

/** Everything that closes both sides at once, independent of the order. */
export function capacityIssue(
  limits: RequestLimits,
  counters: LiveCounters,
  funds: MakerFunds,
): RefusalReason | null {
  const caps = capsIssue(limits, counters);
  if (caps !== null) return caps;
  if (counters.daySwaps >= limits.dayMaxSwaps) return "day-budget";
  if (counters.retainedRows >= limits.maxRetainedRows) return "retained-rows";
  if (!feeReserveIntact(funds)) return "fee-reserve";
  return null;
}

/** Asset units still inside the rolling-hour budget. */
export function hourRemaining(
  limits: Pick<RequestLimits, "hourBudgetAssetUnits">,
  counters: Pick<LiveCounters, "hourUsedAssetUnits">,
): bigint {
  return clampZero(limits.hourBudgetAssetUnits - counters.hourUsedAssetUnits);
}

/** The two live maxima a quote publishes, in the asset's base units, with
 *  the per-order cap, the hour budget and the inventory applied. The buy
 *  maximum (the user gives the asset, the maker pays QRL) converts the QRL
 *  inventory at the buy price, rounded down, so the QRL the fit check can
 *  demand at that size never exceeds the inventory. A closed side (price 0)
 *  has maximum 0. */
export function computeLiveMaxima(args: {
  asset: string;
  prices: { buyWeiPerUnit: bigint; sellWeiPerUnit: bigint };
  limits: RequestLimits;
  counters: LiveCounters;
  funds: MakerFunds;
}): { maxBuyAssetUnits: bigint; maxSellAssetUnits: bigint } {
  const info = isAssetSymbol(args.asset) ? ASSETS[args.asset] : null;
  if (info === null) return { maxBuyAssetUnits: 0n, maxSellAssetUnits: 0n };
  const base = minBig(
    args.limits.perOrderMaxAssetUnits,
    hourRemaining(args.limits, args.counters),
  );
  const { buyWeiPerUnit, sellWeiPerUnit } = args.prices;
  const byQrl =
    buyWeiPerUnit === 0n
      ? 0n
      : (qrlAvailable(args.funds) * unitScale(info.decimals)) / buyWeiPerUnit;
  return {
    maxBuyAssetUnits: buyWeiPerUnit === 0n ? 0n : minBig(base, byQrl),
    maxSellAssetUnits:
      sellWeiPerUnit === 0n
        ? 0n
        : minBig(base, assetAvailable(args.asset, args.funds)),
  };
}

function minBig(a: bigint, b: bigint): bigint {
  return a < b ? a : b;
}

/** The terms of the quote to publish for one asset, or null when both sides
 *  are closed. A side closes when its price rounds to 0, its live maximum is
 *  below the minimum order, or the whole maker is at a cap or short of its
 *  fee reserve. The mid must be younger than `maxMidAgeS`; a pinned mid
 *  (`atS` null) always counts as fresh. */
export function buildQuoteTerms(args: {
  asset: string;
  nowS: number;
  mid: { milli: bigint; atS: number | null } | null;
  maxMidAgeS: number;
  spreadBps: bigint;
  limits: RequestLimits;
  counters: LiveCounters;
  funds: MakerFunds;
}): QuoteTerms | null {
  if (!isAssetSymbol(args.asset)) return null;
  const info = ASSETS[args.asset];
  if (args.mid === null) return null;
  if (
    !midIsFresh({
      nowS: args.nowS,
      midAtS: args.mid.atS,
      maxAgeS: args.maxMidAgeS,
    })
  )
    return null;
  if (capacityIssue(args.limits, args.counters, args.funds) !== null)
    return null;
  const prices = quotePricesFromMid({
    midMilli: args.mid.milli,
    spreadBps: args.spreadBps,
  });
  if (prices === null) return null;
  const minAssetUnits =
    args.limits.perOrderMinAssetUnits > info.minBaseUnits
      ? args.limits.perOrderMinAssetUnits
      : info.minBaseUnits;
  const maxima = computeLiveMaxima({
    asset: args.asset,
    prices,
    limits: args.limits,
    counters: args.counters,
    funds: args.funds,
  });
  const buyOpen =
    prices.buyWeiPerUnit > 0n && maxima.maxBuyAssetUnits >= minAssetUnits;
  const sellOpen =
    prices.sellWeiPerUnit > 0n && maxima.maxSellAssetUnits >= minAssetUnits;
  if (!buyOpen && !sellOpen) return null;
  return {
    asset: args.asset,
    buyWeiPerUnit: buyOpen ? prices.buyWeiPerUnit : 0n,
    sellWeiPerUnit: sellOpen ? prices.sellWeiPerUnit : 0n,
    minAssetUnits,
    maxBuyAssetUnits: buyOpen ? maxima.maxBuyAssetUnits : 0n,
    maxSellAssetUnits: sellOpen ? maxima.maxSellAssetUnits : 0n,
  };
}

/** Does the fee reserve on the lock network cover lock, collect and push for
 *  this order and for every sponsored order already live? The lock network
 *  is the one the maker funds: QRL for "qrl->eth", ETH for "eth->qrl". */
export function sponsorFeeReserveCovers(args: {
  direction: Direction;
  funds: MakerFunds;
  sponsor: Pick<SponsorSettings, "qrlFeeWei" | "ethFeeWei">;
  sponsoredLive: number;
}): boolean {
  const qrlNetwork = args.direction === "qrl->eth";
  const reserve = qrlNetwork
    ? args.funds.qrl.feeReserveWei
    : args.funds.ethGas.reserveWei;
  const balance = qrlNetwork
    ? args.funds.qrl.balanceWei
    : args.funds.ethGas.balanceWei;
  const fee = qrlNetwork ? args.sponsor.qrlFeeWei : args.sponsor.ethFeeWei;
  const need = fee * BigInt(args.sponsoredLive + 1);
  return balance >= reserve && reserve >= need;
}

/** Asset units an order commits the maker to, for the capital bound. */
export const committedAssetUnits = (order: OrderToSign): bigint =>
  assetUnitsOf(order);

/** Decide one request. Checks run in the order of the list below and the
 *  first failure is the reason; each reason is reachable alone. */
export function decideRequest(x: RequestPolicyInput): RequestDecision {
  const r = x.request;
  const { nowS } = x;

  // Point 1: the request itself.
  if (
    !isDirection(r.direction) ||
    !isPayout(r.payout) ||
    r.fromAmount < 0n ||
    r.toAmount < 0n ||
    !Number.isSafeInteger(r.issuedAt) ||
    !Number.isSafeInteger(r.expiresAt)
  )
    return refuse("invalid-request");
  if (!x.facts.digestRecomputes) return refuse("digest-mismatch");
  if (x.facts.orderIdSeen) return refuse("order-id-seen");
  if (r.expiresAt !== r.issuedAt + REQUEST_LIFETIME_S)
    return refuse("request-window");
  if (nowS - r.issuedAt > REQUEST_MAX_AGE_S) return refuse("request-too-old");
  if (Math.abs(nowS - r.issuedAt) > REQUEST_MAX_SKEW_S)
    return refuse("issued-at-skew");

  // Point 2: the quote it names, and its fit and limits.
  const quote = x.quote;
  if (quote?.quoteDigest !== r.quoteDigest) return refuse("quote-unknown");
  if (quote.makerQrlAccount !== r.makerQrlAccount)
    return refuse("maker-mismatch");
  if (nowS - quote.expiresAt >= QUOTE_GRACE_S) return refuse("quote-expired");
  if (!isAssetSymbol(r.asset)) return refuse("asset-unknown");
  if (r.asset !== quote.asset) return refuse("asset-mismatch");
  const info = ASSETS[r.asset];
  const price =
    r.direction === "qrl->eth" ? quote.buyWeiPerUnit : quote.sellWeiPerUnit;
  if (price === 0n) return refuse("side-closed");
  if (!fitsQuote(r, quote, info.decimals)) return refuse("outside-fit");
  if (!withinSizeLimits(r, quote)) return refuse("outside-limits");

  // Point 3: hard caps and budgets.
  const caps = capsIssue(x.limits, x.counters);
  if (caps !== null) return refuse(caps);
  const units = assetUnitsOf(r);
  if (x.counters.hourUsedAssetUnits + units > x.limits.hourBudgetAssetUnits)
    return refuse("hour-budget");
  if (x.counters.daySwaps >= x.limits.dayMaxSwaps) return refuse("day-budget");
  if (x.counters.retainedRows >= x.limits.maxRetainedRows)
    return refuse("retained-rows");

  // Point 4: inventory and the fee reserve.
  if (!feeReserveIntact(x.funds)) return refuse("fee-reserve");
  const available =
    r.direction === "qrl->eth"
      ? qrlAvailable(x.funds)
      : assetAvailable(r.asset, x.funds);
  if (r.fromAmount > available) return refuse("inventory");

  // Point 5: the requester can pay.
  const { payBalance, payFeeBalance } = x.requester;
  if (payBalance === null || payFeeBalance === null)
    return refuse("requester-read-failed");
  if (payBalance < r.toAmount) return refuse("requester-pay-balance");
  // When the pay coin is also the fee coin (QRL, or native ETH), the fee
  // balance is what is left after paying.
  const payIsFeeCoin = r.direction === "eth->qrl" || info.tokenAddress === null;
  const feeLeft = payIsFeeCoin ? payFeeBalance - r.toAmount : payFeeBalance;
  if (feeLeft <= 0n) return refuse("requester-fee-balance");

  // Point 6: cooldown and swaps in flight.
  const accounts = [
    accountKey(r.takerEthAccount),
    accountKey(r.takerQrlAccount),
  ];
  if (accounts.some((a) => x.cooldownAccounts.has(a)))
    return refuse("taker-cooldown");
  if (accounts.some((a) => x.inFlightAccounts.has(a)))
    return refuse("taker-in-flight");

  // Point 7: a sponsored payout needs the switch, the quote's declaration
  // and a fee reserve that covers lock, collect and push.
  const sponsored = r.payout === "sponsored";
  if (sponsored) {
    if (!x.sponsor.enabled || !quote.sponsoredPayout)
      return refuse("sponsor-off");
    if (
      !sponsorFeeReserveCovers({
        direction: r.direction,
        funds: x.funds,
        sponsor: x.sponsor,
        sponsoredLive: x.counters.sponsoredLive,
      })
    )
      return refuse("sponsor-fee-reserve");
  }

  return {
    decision: "sign",
    order: {
      direction: r.direction,
      asset: r.asset,
      fromAmount: r.fromAmount,
      toAmount: r.toAmount,
      allowedTakerEth: r.takerEthAccount,
      allowedTakerQrl: r.takerQrlAccount,
      issuedAt: r.issuedAt,
      expiresAt: r.issuedAt + quote.orderLifetimeS,
      sponsored,
    },
  };
}
