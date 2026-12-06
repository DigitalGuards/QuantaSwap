// @vitest-environment jsdom
// OrderBookPanel empty-address UX: taking an ask with 0 Quanta is welcomed and
// explained (makers sponsor the QRL payout), while taking an order whose pay
// leg holds confirmed 0 native balance is blocked cleanly.

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LegKey } from "@/config";
import type { MirrorBookResult, OrderView } from "@/lib/orderbook";
import { hexToQ } from "@/lib/htlc";

const MAKER_ETH = "0x1111111111111111111111111111111111111111";
const TAKER_ETH = "0x2222222222222222222222222222222222222222";
const MAKER_QRL = hexToQ(`0x${"aa".repeat(64)}`);
const TAKER_QRL = hexToQ(`0x${"bb".repeat(64)}`);

const balances: Record<LegKey, bigint | Error> = {
  eth: 10n ** 18n,
  qrl: 0n,
};

const ASK_ORDER: OrderView = {
  id: "ask-1",
  status: "open",
  direction: "qrl->eth",
  asset: "ETH",
  fromAmount: (5n * 10n ** 18n).toString(),
  toAmount: (10n ** 18n).toString(),
  makerEthAccount: MAKER_ETH,
  makerQrlAccount: MAKER_QRL,
  takerEthAccount: null,
  takerQrlAccount: null,
  hashlock: null,
  initiatorTimeout: null,
  responderTimeout: null,
  createdAt: Math.floor(Date.now() / 1000),
  updatedAt: Math.floor(Date.now() / 1000),
};

const BID_ORDER: OrderView = {
  id: "bid-1",
  status: "open",
  direction: "eth->qrl",
  asset: "ETH",
  fromAmount: (10n ** 18n).toString(),
  toAmount: (5n * 10n ** 18n).toString(),
  makerEthAccount: MAKER_ETH,
  makerQrlAccount: MAKER_QRL,
  takerEthAccount: null,
  takerQrlAccount: null,
  hashlock: null,
  initiatorTimeout: null,
  responderTimeout: null,
  createdAt: Math.floor(Date.now() / 1000),
  updatedAt: Math.floor(Date.now() / 1000),
};

vi.mock("@/lib/htlc", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/htlc")>();
  return {
    ...actual,
    getNativeBalance: vi.fn((leg: LegKey) => {
      const value = balances[leg];
      return value instanceof Error ? Promise.reject(value) : Promise.resolve(value);
    }),
  };
});

vi.mock("@/lib/orderbook", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/orderbook")>();
  const book: MirrorBookResult = {
    orders: [ASK_ORDER, BID_ORDER],
    quarantinedIds: [],
    mirrors: [
      {
        bookId: "primary",
        availability: "available",
        stream: "open",
        lastSuccessAt: Date.now(),
      },
    ],
  };
  return {
    ...actual,
    refreshOrderBook: vi.fn(() => Promise.resolve(book)),
    refreshDisconnectedOrderBooks: vi.fn(() => Promise.resolve(book)),
    openBookStream: vi.fn(() => ({ close: vi.fn() })),
  };
});

const { OrderBookPanel } = await import("./OrderBookPanel");

const renderBook = () =>
  render(
    <OrderBookPanel
      ethAccount={TAKER_ETH}
      qrlAccount={TAKER_QRL}
      qrlRequest={vi.fn()}
      qrlWalletRdns="com.qrlwallet.extension"
      ownOrderId={null}
      takeDisabled={false}
      onTaken={vi.fn()}
    />,
  );

beforeEach(() => {
  balances.eth = 10n ** 18n;
  balances.qrl = 0n;
});

afterEach(() => {
  cleanup();
});

describe("OrderBookPanel zero-balance guidance", () => {
  it("shows an empty-QRL ask tip and keeps taking an ask enabled with a sponsored-claim note", async () => {
    renderBook();

    const tip = await screen.findByTestId("book-empty-qrl-tip");
    expect(tip.textContent).toContain("Take an ask above to receive your first Quanta");

    const rows = await screen.findAllByRole("button", { name: /0\.20/ });
    const askRow = rows[0];
    if (askRow === undefined) throw new Error("ask row missing");
    fireEvent.click(askRow);

    const note = await screen.findByTestId("take-empty-receive-note");
    expect(note.textContent).toContain("holds 0 Quanta");
    expect(note.textContent).toContain("usually sends the final Quanta payout");
    expect(note.textContent).toContain("This page cannot check that this maker does.");
    expect(note.textContent).not.toContain("automated makers");
    expect(screen.queryByTestId("take-zero-pay-warning")).toBeNull();
    const confirm = screen.getByRole("button", { name: "Confirm take" });
    expect(confirm.hasAttribute("disabled")).toBe(false);
  });

  it("words the empty-QRL tip for a token pair with the token and the fee coin", async () => {
    renderBook();
    const nativeTip = await screen.findByTestId("book-empty-qrl-tip");
    expect(nativeTip.textContent).toContain("Take an ask above to receive your first Quanta.");
    expect(nativeTip.textContent).toContain("This page cannot check that a given maker does.");
    expect(nativeTip.textContent).not.toContain("USDC");

    fireEvent.click(screen.getByRole("tab", { name: "QRL/USDC" }));
    const tokenTip = await screen.findByTestId("book-empty-qrl-tip");
    expect(tokenTip.textContent).toContain("you also need some USDC and a little ETH");
    expect(tokenTip.textContent).toContain("This page cannot check that a given maker does.");
  });

  it("blocks taking a bid when the connected QRL wallet holds 0 Quanta", async () => {
    renderBook();

    const rows = await screen.findAllByRole("button", { name: /0\.20/ });
    const bidRow = rows[1];
    if (bidRow === undefined) throw new Error("bid row missing");
    fireEvent.click(bidRow);

    const warning = await screen.findByTestId("take-zero-pay-warning");
    expect(warning.textContent).toContain("Taking a bid requires locking Quanta");
    const confirm = screen.getByRole("button", { name: "Confirm take" });
    expect(confirm.hasAttribute("disabled")).toBe(true);
  });

  it("blocks taking an ask when the connected Ethereum wallet holds 0 ETH", async () => {
    balances.eth = 0n;
    balances.qrl = 10n ** 18n;
    renderBook();

    const rows = await screen.findAllByRole("button", { name: /0\.20/ });
    const askRow = rows[0];
    if (askRow === undefined) throw new Error("ask row missing");
    fireEvent.click(askRow);

    const warning = await screen.findByTestId("take-zero-pay-warning");
    expect(warning.textContent).toContain("Taking an ask requires ETH");
    const confirm = screen.getByRole("button", { name: "Confirm take" });
    expect(confirm.hasAttribute("disabled")).toBe(true);
  });
});
