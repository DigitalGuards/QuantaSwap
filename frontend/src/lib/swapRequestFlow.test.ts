import { describe, expect, it, vi } from "vitest";
import { deriveSwapRequestIds, verifyQuoteV2, type VerifiedQuoteV2 } from "@/lib/orderSigning";
import { OrderBookBusyError, OrderBookHttpError, OrderGoneError } from "@/lib/orderbookClient";
import type { MakerOrderAuthV1, OrderView } from "@/lib/orderbook";
import { planSwap, type SwapPlan } from "@/lib/madeToSizePricing";
import { signedMadeToSizeOrder, signedQuote, testKey } from "@/lib/madeToSizeTestKit";
import {
  ORDER_WAIT_MS,
  buildSwapRequest,
  orderMatchesRequest,
  runSwapRequest,
  type RequestDeps,
} from "@/lib/swapRequestFlow";
import { InvalidInputError } from "@/utils/guards";

const NOW = 1_800_000_000;
const key = testKey(7);
const entry = signedQuote({ key, issuedAt: NOW });
const quote: VerifiedQuoteV2 = verifyQuoteV2(entry.quote, entry.auth, { now: NOW });
const taker = {
  takerEthAccount: `0x${"2".repeat(40)}`,
  takerQrlAccount: `Q${"3".repeat(128)}`,
};

function planOf(give: "asset" | "qrl", units: bigint): SwapPlan {
  const result = planSwap({
    quote: quote.quote,
    quoteDigest: quote.quoteDigest,
    give,
    typed: "pay",
    typedUnits: units,
  });
  if (!result.ok) throw new Error("expected a plan");
  return result.plan;
}

const plan = planOf("qrl", 20_200_000_000_000_000_000n);
const request = buildSwapRequest({
  plan,
  quote,
  taker,
  payout: "self",
  issuedAt: NOW + 10,
  nonce: `0x${"47".repeat(32)}`,
});
const ids = deriveSwapRequestIds(request);
const goodOrder = (): OrderView => signedMadeToSizeOrder({ key, request, entry });

describe("buildSwapRequest", () => {
  it("carries exactly the plan, with the frozen spellings", () => {
    expect(request).toMatchObject({
      v: 1,
      makerQrlAccount: key.account,
      quoteDigest: quote.quoteDigest,
      direction: "eth->qrl",
      asset: "ETH",
      fromAmount: plan.fromAmount.toString(),
      toAmount: plan.toAmount.toString(),
      takerEthAccount: taker.takerEthAccount,
      takerQrlAccount: taker.takerQrlAccount,
      payout: "self",
      issuedAt: NOW + 10,
      expiresAt: NOW + 40,
    });
  });

  it("lower-cases a mixed-case wallet account", () => {
    const mixed = buildSwapRequest({
      plan,
      quote,
      taker: {
        takerEthAccount: `0x${"AB".repeat(20)}`,
        takerQrlAccount: `Q${"CD".repeat(64)}`,
      },
      payout: "sponsored",
      issuedAt: NOW,
      nonce: `0x${"47".repeat(32)}`,
    });
    expect(mixed.takerEthAccount).toBe(`0x${"ab".repeat(20)}`);
    expect(mixed.takerQrlAccount).toBe(`Q${"cd".repeat(64)}`);
  });
});

describe("orderMatchesRequest", () => {
  it("accepts the order the maker signs for the request", () => {
    expect(orderMatchesRequest(goodOrder(), request, quote)).toBe(true);
  });

  const omitasset = ({ asset: _drop, ...rest }: OrderView): OrderView => rest;
  const omitallowedTakerEth = ({ allowedTakerEth: _drop, ...rest }: OrderView): OrderView => rest;
  const omitallowedTakerQrl = ({ allowedTakerQrl: _drop, ...rest }: OrderView): OrderView => rest;
  const omitorderDigest = ({ orderDigest: _drop, ...rest }: OrderView): OrderView => rest;
  const omitmakerAuth = ({ makerAuth: _drop, ...rest }: OrderView): OrderView => rest;
  const patchAuth = (o: OrderView, patch: Partial<MakerOrderAuthV1>): OrderView => {
    if (o.makerAuth === undefined) throw new Error("fixture has no proof");
    return { ...o, makerAuth: { ...o.makerAuth, ...patch } };
  };
  const single: [string, (o: OrderView) => OrderView][] = [
    ["id", (o) => ({ ...o, id: "0".repeat(64) })],
    ["status", (o) => ({ ...o, status: "accepted" })],
    ["direction", (o) => ({ ...o, direction: "qrl->eth" })],
    ["asset", (o) => ({ ...o, asset: "USDC" })],
    ["asset missing", (o) => omitasset(o)],
    ["fromAmount", (o) => ({ ...o, fromAmount: String(BigInt(o.fromAmount) + 1n) })],
    ["toAmount", (o) => ({ ...o, toAmount: String(BigInt(o.toAmount) - 1n) })],
    ["makerEthAccount", (o) => ({ ...o, makerEthAccount: `0x${"9".repeat(40)}` })],
    ["makerQrlAccount", (o) => ({ ...o, makerQrlAccount: `Q${"9".repeat(128)}` })],
    ["visibility", (o) => ({ ...o, visibility: "public" })],
    ["allowedTakerEth", (o) => ({ ...o, allowedTakerEth: `0x${"9".repeat(40)}` })],
    ["allowedTakerEth missing", (o) => omitallowedTakerEth(o)],
    ["allowedTakerQrl", (o) => ({ ...o, allowedTakerQrl: `Q${"9".repeat(128)}` })],
    ["allowedTakerQrl missing", (o) => omitallowedTakerQrl(o)],
    ["prelocked", (o) => ({ ...o, prelocked: true })],
    ["hashlock", (o) => ({ ...o, hashlock: `0x${"11".repeat(32)}` })],
    ["initiatorTimeout", (o) => ({ ...o, initiatorTimeout: NOW + 99 })],
    ["orderDigest", (o) => ({ ...o, orderDigest: `0x${"11".repeat(32)}` })],
    ["orderDigest missing", (o) => omitorderDigest(o)],
    ["proof missing", (o) => omitmakerAuth(o)],
    ["auth.issuedAt", (o) => patchAuth(o, { issuedAt: NOW + 11 })],
    ["auth.expiresAt", (o) => patchAuth(o, { expiresAt: NOW + 999 })],
    ["auth.nonce", (o) => patchAuth(o, { nonce: `0x${"11".repeat(32)}` })],
    [
      "auth.shareTokenCommitment",
      (o) => patchAuth(o, { shareTokenCommitment: `0x${"11".repeat(32)}` }),
    ],
  ];
  for (const [name, mutate] of single) {
    it(`refuses an order that differs in ${name}`, () => {
      expect(orderMatchesRequest(mutate(goodOrder()), request, quote)).toBe(false);
    });
  }

  it("refuses a validly signed order with a worse price and the right id", () => {
    const cheat = signedMadeToSizeOrder({
      key,
      request,
      entry,
      tamper: { fromAmount: String(plan.fromAmount - 1n) },
    });
    expect(cheat.id).toBe(ids.orderId);
    expect(orderMatchesRequest(cheat, request, quote)).toBe(false);
  });

  it("refuses a validly signed order that names another taker", () => {
    const cheat = signedMadeToSizeOrder({
      key,
      request,
      entry,
      tamper: { allowedTakerQrl: `Q${"8".repeat(128)}` },
    });
    expect(orderMatchesRequest(cheat, request, quote)).toBe(false);
  });

  it("refuses an order against a request that names another quote", () => {
    const other = signedQuote({ key, issuedAt: NOW + 5, nonceByte: 0x50 });
    const otherQuote = verifyQuoteV2(other.quote, other.auth, { now: NOW + 5 });
    expect(orderMatchesRequest(goodOrder(), request, otherQuote)).toBe(false);
  });
});

function deps(over: Partial<RequestDeps> = {}): RequestDeps & { clock: { ms: number } } {
  const clock = { ms: 0 };
  return {
    clock,
    post: vi.fn(() => Promise.resolve({ requestDigest: ids.requestDigest, orderId: ids.orderId })),
    fetchOrder: vi.fn(() => Promise.resolve(goodOrder())),
    authenticate: (order: OrderView) => order,
    stop: () => false,
    makerNow: () => NOW + 10,
    mono: () => clock.ms,
    sleep: (ms: number) => {
      clock.ms += ms;
      return Promise.resolve();
    },
    nonce: () => `0x${"47".repeat(32)}`,
    signerFresh: () => true,
    ...over,
  };
}

const args = { plan, quote, taker, payout: "self" as const };

describe("runSwapRequest", () => {
  it("posts the request and returns the verified order", async () => {
    const d = deps();
    const outcome = await runSwapRequest(d, args);
    expect(outcome.kind).toBe("order");
    expect(d.post).toHaveBeenCalledWith(request);
    expect(d.fetchOrder).toHaveBeenCalledWith(ids.orderId, ids.shareToken);
  });

  it("waits through not-found answers and transient failures", async () => {
    let calls = 0;
    const d = deps({
      fetchOrder: () => {
        calls += 1;
        if (calls === 1) return Promise.reject(new OrderGoneError("order not found"));
        if (calls === 2) return Promise.reject(new TypeError("network"));
        if (calls === 3) return Promise.reject(new OrderBookHttpError("down", 503));
        return Promise.resolve(goodOrder());
      },
    });
    expect((await runSwapRequest(d, args)).kind).toBe("order");
    expect(calls).toBe(4);
  });

  it("no answer in 30 s while quotes still arrive", async () => {
    const d = deps({ fetchOrder: () => Promise.reject(new OrderGoneError("order not found")) });
    expect((await runSwapRequest(d, args)).kind).toBe("no-answer");
    expect(d.clock.ms).toBeGreaterThanOrEqual(ORDER_WAIT_MS);
  });

  it("no answer in 30 s and no fresh quote reads as offline", async () => {
    const d = deps({
      fetchOrder: () => Promise.reject(new OrderGoneError("order not found")),
      signerFresh: () => false,
    });
    expect((await runSwapRequest(d, args)).kind).toBe("offline");
  });

  it("a book that cannot be reached or answers 5xx or 404 on the post is down", async () => {
    for (const error of [
      new TypeError("network"),
      new OrderBookHttpError("down", 500),
      new OrderGoneError("not found"),
    ]) {
      const d = deps({ post: () => Promise.reject(error) });
      expect((await runSwapRequest(d, args)).kind).toBe("book-down");
      expect(d.fetchOrder).not.toHaveBeenCalled();
    }
  });

  it("a 409 on the post means the price changed and a 400 means refused", async () => {
    const stale = deps({ post: () => Promise.reject(new OrderBookHttpError("no", 409)) });
    expect((await runSwapRequest(stale, args)).kind).toBe("price-changed");
    const bad = deps({ post: () => Promise.reject(new OrderBookHttpError("no", 400)) });
    expect((await runSwapRequest(bad, args)).kind).toBe("refused");
  });

  it("a rate limit tells a waiting request of yours from the general limit", async () => {
    const waiting = deps({
      post: () =>
        Promise.reject(new OrderBookBusyError("this source already has a pending request")),
    });
    expect(await runSwapRequest(waiting, args)).toEqual({ kind: "busy", pending: true });
    const general = deps({
      post: () => Promise.reject(new OrderBookBusyError("too many swap requests")),
    });
    expect(await runSwapRequest(general, args)).toEqual({ kind: "busy", pending: false });
    const shed = deps({ post: () => Promise.reject(new OrderBookBusyError("slow", 125)) });
    expect(await runSwapRequest(shed, args)).toEqual({ kind: "busy", pending: false });
  });

  it("a check that throws after an answer arrived is a mismatch at once", async () => {
    for (const error of [new TypeError("bad shape"), new Error("bad proof")]) {
      const d = deps({
        authenticate: () => {
          throw error;
        },
      });
      expect((await runSwapRequest(d, args)).kind).toBe("mismatch");
      expect(d.fetchOrder).toHaveBeenCalledTimes(1);
    }
  });

  it("a run that must stop ends silently at each await", async () => {
    let calls = 0;
    const afterPost = deps({ stop: () => (calls += 1) > 0 });
    expect((await runSwapRequest(afterPost, args)).kind).toBe("stopped");
    expect(afterPost.fetchOrder).not.toHaveBeenCalled();
    let seen = 0;
    const duringWait = deps({
      stop: () => (seen += 1) > 2,
      fetchOrder: () => Promise.reject(new OrderGoneError("none")),
    });
    expect((await runSwapRequest(duringWait, args)).kind).toBe("stopped");
  });

  it("an accepted answer with other identifiers is a mismatch and no order is read", async () => {
    const d = deps({
      post: () => Promise.resolve({ requestDigest: ids.requestDigest, orderId: "0".repeat(64) }),
    });
    expect((await runSwapRequest(d, args)).kind).toBe("mismatch");
    expect(d.fetchOrder).not.toHaveBeenCalled();
  });

  it("an order that differs from the request is a mismatch", async () => {
    const cheat = signedMadeToSizeOrder({
      key,
      request,
      entry,
      tamper: { toAmount: String(plan.toAmount + 1n) },
    });
    const d = deps({ fetchOrder: () => Promise.resolve(cheat) });
    expect((await runSwapRequest(d, args)).kind).toBe("mismatch");
  });

  it("an invalid proof or a malformed row is a mismatch and is never retried", async () => {
    for (const error of [new InvalidInputError("bad"), new Error("invalid portable maker proof")]) {
      const d = deps({ fetchOrder: vi.fn(() => Promise.reject(error)) });
      expect((await runSwapRequest(d, args)).kind).toBe("mismatch");
      expect(d.fetchOrder).toHaveBeenCalledTimes(1);
    }
  });
});
