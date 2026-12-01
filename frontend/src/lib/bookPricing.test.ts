import { describe, expect, it } from "vitest";
import type { OrderView } from "@/lib/orderbook";
import {
  assessOrderRate,
  computeCounterAmount,
  deriveBookPairQuote,
  targetRateForMode,
} from "./bookPricing";

const ETH_ADDR = "0x1111111111111111111111111111111111111111";
const QRL_ADDR = `Q${"a".repeat(128)}`;

const makeOrder = (overrides: Partial<OrderView>): OrderView => ({
  id: "o-1",
  status: "open",
  direction: "qrl->eth",
  asset: "ETH",
  fromAmount: (100n * 10n ** 18n).toString(),
  toAmount: (6n * 10n ** 16n).toString(), // 0.06 ETH for 100 QRL => 0.0006 ETH/QRL
  makerEthAccount: ETH_ADDR,
  makerQrlAccount: QRL_ADDR,
  takerEthAccount: null,
  takerQrlAccount: null,
  hashlock: null,
  initiatorTimeout: null,
  responderTimeout: null,
  createdAt: 1_700_000_000,
  updatedAt: 1_700_000_000,
  ...overrides,
});

// Two-sided ETH book: best bid = 0.00058 ETH/QRL, best ask = 0.00060 ETH/QRL, mid = 0.00059 ETH/QRL.
const TWO_SIDED_ETH: OrderView[] = [
  makeOrder({
    id: "ask-best",
    direction: "qrl->eth",
    fromAmount: (100n * 10n ** 18n).toString(),
    toAmount: (60n * 10n ** 15n).toString(), // 0.00060 ETH/QRL
  }),
  makeOrder({
    id: "ask-worse",
    direction: "qrl->eth",
    fromAmount: (100n * 10n ** 18n).toString(),
    toAmount: (65n * 10n ** 15n).toString(), // 0.00065 ETH/QRL
  }),
  makeOrder({
    id: "bid-best",
    direction: "eth->qrl",
    fromAmount: (58n * 10n ** 15n).toString(), // 0.00058 ETH/QRL
    toAmount: (100n * 10n ** 18n).toString(),
  }),
  makeOrder({
    id: "bid-worse",
    direction: "eth->qrl",
    fromAmount: (50n * 10n ** 15n).toString(), // 0.00050 ETH/QRL
    toAmount: (100n * 10n ** 18n).toString(),
  }),
  // Non-open order must be ignored.
  makeOrder({
    id: "ask-filled",
    status: "locking",
    direction: "qrl->eth",
    fromAmount: (100n * 10n ** 18n).toString(),
    toAmount: (1n * 10n ** 15n).toString(),
  }),
];

describe("deriveBookPairQuote", () => {
  it("picks lowest open ask, highest open bid, and exact midpoint for the selected pair", () => {
    const quote = deriveBookPairQuote(TWO_SIDED_ETH, "ETH");
    expect(quote).not.toBeNull();
    if (quote === null) return;
    expect(quote.bestAskRate).toBe(600_000_000_000_000n * 10n ** 6n);
    expect(quote.bestBidRate).toBe(580_000_000_000_000n * 10n ** 6n);
    expect(quote.midRate).toBe(590_000_000_000_000n * 10n ** 6n);
    expect(deriveBookPairQuote(TWO_SIDED_ETH, "USDC")).toBeNull();
  });

  it("handles 6-decimal USDC quotes without losing precision", () => {
    const usdcBook: OrderView[] = [
      makeOrder({
        id: "usdc-ask",
        asset: "USDC",
        direction: "qrl->eth",
        fromAmount: (100n * 10n ** 18n).toString(), // 100 QRL
        toAmount: 185_000_000n.toString(), // 185 USDC => 1.85 USDC/QRL
      }),
    ];
    const quote = deriveBookPairQuote(usdcBook, "USDC");
    expect(quote).not.toBeNull();
    if (quote === null) return;
    const rate = targetRateForMode(quote, "eth->qrl", "fast");
    expect(
      computeCounterAmount({
        editedSide: "to",
        editedValue: "50",
        direction: "eth->qrl",
        assetSymbol: "USDC",
        rate,
        mode: "fast",
      }),
    ).toBe("92.5");
  });
});

describe("computeCounterAmount", () => {
  it("auto-calculates ETH to give when typing Quanta wanted on a bid (favorable to MM)", () => {
    const quote = deriveBookPairQuote(TWO_SIDED_ETH, "ETH");
    if (quote === null) throw new Error("expected quote");

    // Fast fill on a bid uses best ask (0.00060 ETH/QRL): 50 QRL -> 0.03 ETH.
    const fastRate = targetRateForMode(quote, "eth->qrl", "fast");
    expect(
      computeCounterAmount({
        editedSide: "to",
        editedValue: "50",
        direction: "eth->qrl",
        assetSymbol: "ETH",
        rate: fastRate,
        mode: "fast",
      }),
    ).toBe("0.03");

    // Mid mode uses 0.00059 ETH/QRL: 50 QRL -> 0.0295 ETH.
    const midRate = targetRateForMode(quote, "eth->qrl", "mid");
    expect(
      computeCounterAmount({
        editedSide: "to",
        editedValue: "50",
        direction: "eth->qrl",
        assetSymbol: "ETH",
        rate: midRate,
        mode: "mid",
      }),
    ).toBe("0.0295");

    // Join book uses best bid (0.00058 ETH/QRL): 50 QRL -> 0.029 ETH.
    const joinRate = targetRateForMode(quote, "eth->qrl", "join");
    expect(
      computeCounterAmount({
        editedSide: "to",
        editedValue: "50",
        direction: "eth->qrl",
        assetSymbol: "ETH",
        rate: joinRate,
        mode: "join",
      }),
    ).toBe("0.029");
  });

  it("auto-calculates Quanta to receive when typing ETH to give on a bid", () => {
    const quote = deriveBookPairQuote(TWO_SIDED_ETH, "ETH");
    if (quote === null) throw new Error("expected quote");

    const fastRate = targetRateForMode(quote, "eth->qrl", "fast");
    expect(
      computeCounterAmount({
        editedSide: "from",
        editedValue: "0.03",
        direction: "eth->qrl",
        assetSymbol: "ETH",
        rate: fastRate,
        mode: "fast",
      }),
    ).toBe("50");
  });

  it("auto-calculates favorable ask pricing (matching best bid) when selling Quanta", () => {
    const quote = deriveBookPairQuote(TWO_SIDED_ETH, "ETH");
    if (quote === null) throw new Error("expected quote");

    const fastRate = targetRateForMode(quote, "qrl->eth", "fast");
    expect(
      computeCounterAmount({
        editedSide: "from",
        editedValue: "50",
        direction: "qrl->eth",
        assetSymbol: "ETH",
        rate: fastRate,
        mode: "fast",
      }),
    ).toBe("0.029");
  });

  it("offsets by 0.5% in the taker's favor when only one side of the book has orders", () => {
    const bidOnly = TWO_SIDED_ETH.filter((o) => o.direction === "eth->qrl");
    const quote = deriveBookPairQuote(bidOnly, "ETH");
    if (quote === null) throw new Error("expected quote");

    // Best bid is 0.00058 -> fast bid adds 0.5% = 0.0005829 ETH/QRL.
    const fastBidRate = targetRateForMode(quote, "eth->qrl", "fast");
    expect(fastBidRate).toBeGreaterThan(quote.midRate);
  });
});

describe("assessOrderRate", () => {
  it("labels taker-favorable bids and warns on severe overpayment", () => {
    const quote = deriveBookPairQuote(TWO_SIDED_ETH, "ETH");
    const good = assessOrderRate({
      direction: "eth->qrl",
      assetSymbol: "ETH",
      fromAmount: "0.03",
      toAmount: "50",
      quote,
    });
    expect(good).toEqual({
      formattedRate: "0.0006",
      relation: "matches best ask (favorable to takers)",
      warning: false,
    });

    const overpay = assessOrderRate({
      direction: "eth->qrl",
      assetSymbol: "ETH",
      fromAmount: "0.1",
      toAmount: "50",
      quote,
    });
    expect(overpay?.warning).toBe(true);
    expect(overpay?.relation).toContain("well above best ask");
  });
});
