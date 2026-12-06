// The request half of the Swap card (contract sections 3 and 6): build the
// unsigned request from a plan, post it, wait for the private order the maker
// signs for it, and check that order field by field against what was asked.
// No wallet prompt happens here. The caller starts the take only on an
// "order" outcome, and every other outcome leaves nothing signed.

import type { EthAssetSymbol } from "@/config";
import type { OrderView } from "@/lib/orderbook";
import { OrderBookBusyError, OrderBookHttpError, OrderGoneError } from "@/lib/orderbookClient";
import {
  deriveSwapRequestIds,
  orderDigest,
  parseSwapRequestV1,
  swapRequestOrder,
  type SwapRequestV1,
  type VerifiedQuoteV2,
} from "@/lib/orderSigning";
import type { SwapPlan } from "@/lib/madeToSizePricing";
import { InvalidInputError } from "@/utils/guards";

/** The wait for the maker's order, from the moment the request is accepted. */
export const ORDER_WAIT_MS = 30_000;
const POLL_MS = 1_000;
/** The book's refusal text for a source that still has a request waiting. */
const PENDING_TEXT = "pending request";

export type RequestOutcome =
  | { kind: "order"; order: OrderView; request: SwapRequestV1 }
  | { kind: "price-changed" }
  | { kind: "offline" }
  | { kind: "book-down" }
  | { kind: "refused" }
  | { kind: "no-answer" }
  | { kind: "busy"; pending: boolean }
  | { kind: "mismatch" }
  | { kind: "stopped" };

export interface RequestDeps {
  post: (request: SwapRequestV1) => Promise<{ requestDigest: string; orderId: string }>;
  /** The network call only: what the book answered, unchecked. */
  fetchOrder: (orderId: string, shareToken: string) => Promise<OrderView>;
  /** The proof check of an answer at the maker's clock; throws when it fails. */
  authenticate: (order: OrderView, makerNowS: number) => OrderView;
  /** True once the run must end silently (the card left, or another take began). */
  stop: () => boolean;
  /** The signer's clock in seconds (see QuoteBook.makerNow). */
  makerNow: () => number;
  /** Monotonic milliseconds. */
  mono: () => number;
  sleep: (ms: number) => Promise<void>;
  nonce: () => string;
  /** True while the signer's quotes still arrive: false reads as offline. */
  signerFresh: () => boolean;
}

export function buildSwapRequest(args: {
  plan: SwapPlan;
  quote: VerifiedQuoteV2;
  taker: { takerEthAccount: string; takerQrlAccount: string };
  payout: "sponsored" | "self";
  issuedAt: number;
  nonce: string;
}): SwapRequestV1 {
  const { plan, quote, taker, payout, issuedAt, nonce } = args;
  return parseSwapRequestV1({
    v: 1,
    makerQrlAccount: quote.quote.makerQrlAccount,
    quoteDigest: quote.quoteDigest,
    direction: plan.direction,
    asset: plan.asset,
    fromAmount: plan.fromAmount.toString(),
    toAmount: plan.toAmount.toString(),
    takerEthAccount: taker.takerEthAccount.toLowerCase(),
    takerQrlAccount: `Q${taker.takerQrlAccount.slice(1).toLowerCase()}`,
    payout,
    issuedAt,
    expiresAt: issuedAt + 30,
    nonce,
  });
}

/**
 * Every field of the order the maker must have signed for this request, checked
 * against the order the book returned. Only `makerTokenCommitment` is the
 * maker's own. Returns false on any difference, a missing proof or a digest
 * that does not follow from the expected terms.
 */
export function orderMatchesRequest(
  order: OrderView,
  request: SwapRequestV1,
  quote: VerifiedQuoteV2,
): boolean {
  try {
    const auth = order.makerAuth;
    if (auth === undefined || order.orderDigest === undefined) return false;
    const expected = swapRequestOrder(request, quote.quote, quote.auth, auth.makerTokenCommitment);
    const ids = deriveSwapRequestIds(request);
    const body = expected.order;
    const asset: EthAssetSymbol | undefined = order.asset;
    if (
      order.id !== ids.orderId ||
      order.status !== "open" ||
      order.direction !== body.direction ||
      asset !== body.asset ||
      order.fromAmount !== body.fromAmount ||
      order.toAmount !== body.toAmount ||
      order.makerEthAccount !== body.makerEthAccount ||
      order.makerQrlAccount !== body.makerQrlAccount ||
      order.visibility !== "private" ||
      order.allowedTakerEth !== body.allowedTakerEth ||
      order.allowedTakerQrl !== body.allowedTakerQrl ||
      order.prelocked === true ||
      order.hashlock !== null ||
      order.initiatorTimeout !== null ||
      auth.issuedAt !== expected.auth.issuedAt ||
      auth.expiresAt !== expected.auth.expiresAt ||
      auth.nonce !== expected.auth.nonce ||
      auth.shareTokenCommitment !== expected.auth.shareTokenCommitment
    ) {
      return false;
    }
    // The digest the page recomputes from the expected terms and the maker's
    // own commitment must equal the digest of the received order.
    return order.orderDigest === orderDigest(body, expected.auth);
  } catch {
    return false;
  }
}

/** A read that failed for a reason that may pass: keep waiting. Anything else
 *  is an answer the page cannot trust. */
function isTransient(error: unknown): boolean {
  if (error instanceof OrderGoneError || error instanceof OrderBookBusyError) return true;
  if (error instanceof OrderBookHttpError) return error.status >= 500;
  if (error instanceof InvalidInputError) return false;
  if (error instanceof TypeError) return true;
  return (
    error instanceof DOMException && (error.name === "TimeoutError" || error.name === "AbortError")
  );
}

export async function runSwapRequest(
  deps: RequestDeps,
  args: {
    plan: SwapPlan;
    quote: VerifiedQuoteV2;
    taker: { takerEthAccount: string; takerQrlAccount: string };
    payout: "sponsored" | "self";
  },
): Promise<RequestOutcome> {
  let request: SwapRequestV1;
  try {
    request = buildSwapRequest({ ...args, issuedAt: deps.makerNow(), nonce: deps.nonce() });
  } catch {
    return { kind: "mismatch" };
  }
  const ids = deriveSwapRequestIds(request);
  try {
    const accepted = await deps.post(request);
    if (deps.stop()) return { kind: "stopped" };
    if (accepted.requestDigest !== ids.requestDigest || accepted.orderId !== ids.orderId) {
      return { kind: "mismatch" };
    }
  } catch (error) {
    if (deps.stop()) return { kind: "stopped" };
    if (error instanceof OrderBookBusyError) {
      return { kind: "busy", pending: error.message.includes(PENDING_TEXT) };
    }
    if (error instanceof OrderBookHttpError) {
      if (error.status === 409) return { kind: "price-changed" };
      if (error.status === 400) return { kind: "refused" };
    }
    return { kind: "book-down" };
  }
  const started = deps.mono();
  while (deps.mono() - started < ORDER_WAIT_MS) {
    if (deps.stop()) return { kind: "stopped" };
    await deps.sleep(POLL_MS);
    if (deps.stop()) return { kind: "stopped" };
    let received: OrderView;
    try {
      received = await deps.fetchOrder(ids.orderId, ids.shareToken);
    } catch (error) {
      // Only a failure of the network call itself may pass and be tried again.
      if (isTransient(error)) continue;
      return { kind: "mismatch" };
    }
    if (deps.stop()) return { kind: "stopped" };
    // From here an answer is in hand: any failure of the check is a mismatch.
    let order: OrderView;
    try {
      order = deps.authenticate(received, deps.makerNow());
    } catch {
      return { kind: "mismatch" };
    }
    return orderMatchesRequest(order, request, args.quote)
      ? { kind: "order", order, request }
      : { kind: "mismatch" };
  }
  return deps.signerFresh() ? { kind: "no-answer" } : { kind: "offline" };
}
