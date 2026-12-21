// @vitest-environment jsdom
// OrderBookPanel with orders read from the QRL chain: one list with the
// book, the "Listed on" row, the book-down header and sentence, and the
// request sent on the QRL chain with its live network fee.

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LegKey } from "@/config";
import type { ActiveSwap } from "@/lib/activeSwap";
import {
  EMPTY_CHAIN_BOOK,
  bookOrderKey,
  foldRegistryLogs,
  type ChainBookState,
  type RegistryLogRecord,
} from "@/lib/chainBook";
import type { MirrorBookResult, OrderView } from "@/lib/orderbook";
import fixture from "../../../server/src/registry-rc1-fixture.json";

const TAKER_ETH = "0x2222222222222222222222222222222222222222";
const TAKER_QRL = `Q${"bb".repeat(64)}`;
const quantity = (value: string): number => Number(BigInt(value));
const timestamps = new Map(
  fixture.blocks.map((block) => [quantity(block.number), quantity(block.timestamp)]),
);
// Ten seconds after block 3686, which holds the second order of the run.
const NOW = (timestamps.get(3686) ?? 0) + 10;
const CHAIN: ChainBookState = (() => {
  const logs: RegistryLogRecord[] = fixture.logs
    .map((log) => ({
      address: log.address,
      blockNumber: quantity(log.blockNumber),
      blockHash: log.blockHash.toLowerCase(),
      logIndex: quantity(log.logIndex),
      transactionHash: log.transactionHash.toLowerCase(),
      topics: log.topics.map((topic) => topic.toLowerCase()),
      data: log.data,
    }))
    .filter((log) => log.blockNumber <= 3686);
  const { orders, closed } = foldRegistryLogs(logs, (n) => timestamps.get(n), NOW);
  return { orders, closed, ready: true };
})();
const CHAIN_VIEW: OrderView = (() => {
  const view = CHAIN.orders[0]?.view;
  if (view === undefined) throw new Error("fixture order missing");
  return view;
})();
const FEE = 63_668n * 2_500_000_007n;

const state: {
  chain: ChainBookState;
  book: MirrorBookResult | null;
  balances: Record<LegKey, bigint>;
  fee: () => Promise<bigint>;
} = {
  chain: EMPTY_CHAIN_BOOK,
  book: null,
  balances: { eth: 10n ** 18n, qrl: 10n ** 18n },
  fee: () => Promise.resolve(FEE),
};

const mirror = (availability: "available" | "checking" | "unavailable") => ({
  bookId: "primary",
  availability,
  stream:
    availability === "available"
      ? ("open" as const)
      : availability === "checking"
        ? ("connecting" as const)
        : ("closed" as const),
  lastSuccessAt: availability === "available" ? Date.now() : null,
});

// The live book stream the panel opened, so a test can push a new result.
const stream: { push: ((result: MirrorBookResult) => void) | null } = { push: null };
const pushBook = (result: MirrorBookResult) => {
  const push = stream.push;
  if (push === null) throw new Error("the panel opened no book stream");
  state.book = result;
  act(() => {
    push(result);
  });
};
const BOOK_DOWN = "The order book could not be reached.";

vi.mock("@/lib/htlc", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/htlc")>();
  return {
    ...actual,
    getNativeBalance: vi.fn((leg: LegKey) => Promise.resolve(state.balances[leg])),
  };
});

vi.mock("@/lib/orderbook", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/orderbook")>();
  return {
    ...actual,
    refreshOrderBook: vi.fn(() => Promise.resolve(state.book)),
    refreshDisconnectedOrderBooks: vi.fn(() => Promise.resolve(state.book)),
    openBookStream: vi.fn((onBook: (result: MirrorBookResult) => void) => {
      stream.push = onBook;
      return { close: vi.fn(), isLive: () => true };
    }),
    takeOrder: vi.fn(() => Promise.reject(new Error(BOOK_DOWN))),
  };
});

const estimateRegistryCallFee = vi.fn((_from: string, _data: string) => state.fee());
vi.mock("@/lib/chainBook", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/chainBook")>();
  return {
    ...actual,
    useChainBook: () => state.chain,
    estimateRegistryCallFee: (from: string, data: string) => estimateRegistryCallFee(from, data),
  };
});

const takeChainOrder = vi.fn<(args: unknown) => Promise<ActiveSwap>>();
vi.mock("@/lib/chainTake", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/chainTake")>();
  return { ...actual, takeChainOrder: (args: unknown) => takeChainOrder(args) };
});

const { OrderBookPanel } = await import("./OrderBookPanel");

const renderBook = (onTaken = vi.fn()) => {
  render(
    <OrderBookPanel
      ethAccount={TAKER_ETH}
      qrlAccount={TAKER_QRL}
      qrlRequest={vi.fn()}
      qrlWalletRdns="com.qrlwallet.extension"
      qrlTransport="extension"
      ownOrderId={null}
      takeDisabled={false}
      onTaken={onTaken}
    />,
  );
  return onTaken;
};

const chainRow = () => screen.findByTitle(/you send 100 Quanta, receive 0\.05 ETH/);

const OTHER_BOOK_ORDER: OrderView = {
  ...CHAIN_VIEW,
  id: "cc".repeat(32),
  fromAmount: "40000000000000000",
  orderDigest: `0x${"0c".repeat(32)}`,
};

beforeEach(() => {
  stream.push = null;
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW * 1000);
  state.chain = CHAIN;
  state.book = { orders: [], quarantinedIds: [], mirrors: [mirror("unavailable")] };
  state.balances = { eth: 10n ** 18n, qrl: 10n ** 18n };
  state.fee = () => Promise.resolve(FEE);
  estimateRegistryCallFee.mockClear();
  takeChainOrder.mockReset();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("orders read from the QRL chain", () => {
  it("lists the chain's orders when the order book is not answering", async () => {
    renderBook();
    await chainRow();
    expect(screen.getByText("Order book not answering.")).toBeTruthy();
    expect(
      screen.getByText(
        "The order book is not answering, so these orders are read from the QRL chain.",
      ),
    ).toBeTruthy();
    expect(screen.getByText("1 open · QRL/ETH")).toBeTruthy();
    expect(screen.queryByText("Order discovery unavailable.")).toBeNull();
  });

  it("sends the request on the QRL chain with a live fee", async () => {
    const swap: ActiveSwap = {
      role: "taker",
      termsBindingVersion: 1,
      orderId: CHAIN_VIEW.id,
      takerToken: null,
      direction: "eth->qrl",
      ethAsset: "ETH",
      fromAmount: CHAIN_VIEW.fromAmount,
      toAmount: CHAIN_VIEW.toAmount,
      makerEthAccount: CHAIN_VIEW.makerEthAccount,
      makerQrlAccount: CHAIN_VIEW.makerQrlAccount,
      takerEthAccount: TAKER_ETH,
      takerQrlAccount: TAKER_QRL,
      preimage: null,
      hashlock: null,
      initiatorTimeout: null,
      responderTimeout: null,
      createdAt: NOW,
    };
    takeChainOrder.mockResolvedValue(swap);
    const onTaken = renderBook();
    fireEvent.click(await chainRow());

    expect(screen.getByText("Listed on").nextSibling?.textContent).toBe("QRL chain");
    expect(screen.getByText("Request goes to").nextSibling?.textContent).toBe("QRL chain");
    await screen.findByText("about 0.00016");
    expect(estimateRegistryCallFee).toHaveBeenCalledTimes(1);
    expect(estimateRegistryCallFee.mock.calls[0]?.[0]).toBe(TAKER_QRL);
    expect(
      screen.getByText(
        "The order book is not answering, so confirming sends your fill request on the QRL chain. The maker may answer it or may not. The network fee is paid either way. No swap funds move at this step.",
      ),
    ).toBeTruthy();
    expect(
      screen.getByText(
        "Posted on the QRL chain by the maker's own account; checked in this browser.",
      ),
    ).toBeTruthy();

    const send = screen.getByRole("button", { name: "Send request on QRL chain" });
    expect(send.hasAttribute("disabled")).toBe(false);
    fireEvent.click(send);
    await waitFor(() => expect(onTaken).toHaveBeenCalledWith(swap));
    expect(takeChainOrder).toHaveBeenCalledTimes(1);
    expect(takeChainOrder.mock.calls[0]?.[0]).toMatchObject({
      order: CHAIN.orders[0],
      asset: "ETH",
      taker: { takerEthAccount: TAKER_ETH, takerQrlAccount: TAKER_QRL },
      handles: {
        qrlAccount: TAKER_QRL,
        qrlTransport: "extension",
        ownAccounts: { qrl: TAKER_QRL },
      },
    });
  });

  it("adds a chain-only order to an answering book and says the book does not list it", async () => {
    state.book = { orders: [OTHER_BOOK_ORDER], quarantinedIds: [], mirrors: [mirror("available")] };
    renderBook();
    await screen.findByTitle(/receive 0\.04 ETH/);
    expect(screen.getByText("2 open · QRL/ETH")).toBeTruthy();
    fireEvent.click(await chainRow());
    expect(screen.getByText("Listed on").nextSibling?.textContent).toBe("QRL chain");
    expect(
      screen.getByText(/^The order book does not list this order, so confirming sends/),
    ).toBeTruthy();
  });

  it("marks an order in both places once and takes it through the book", async () => {
    state.book = { orders: [CHAIN_VIEW], quarantinedIds: [], mirrors: [mirror("available")] };
    renderBook();
    fireEvent.click(await chainRow());
    expect(screen.getAllByTitle(/you send 100 Quanta/)).toHaveLength(1);
    expect(screen.getByText("Listed on").nextSibling?.textContent).toBe("Order book and QRL chain");
    expect(screen.queryByText("Request goes to")).toBeNull();
    expect(screen.getByRole("button", { name: "Confirm take" })).toBeTruthy();
    expect(estimateRegistryCallFee).not.toHaveBeenCalled();
  });

  it("shows no status line while every book answers", async () => {
    state.book = { orders: [CHAIN_VIEW], quarantinedIds: [], mirrors: [mirror("available")] };
    renderBook();
    await chainRow();
    expect(screen.queryByText(/All mirrors available/)).toBeNull();
    expect(screen.queryByText("Order book not answering.")).toBeNull();
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("keeps an open take box on its book row while the mirrors are only checking", async () => {
    state.book = { orders: [OTHER_BOOK_ORDER], quarantinedIds: [], mirrors: [mirror("available")] };
    renderBook();
    fireEvent.click(await screen.findByTitle(/receive 0\.04 ETH/));
    expect(screen.getByText("Listed on").nextSibling?.textContent).toBe("Order book");

    pushBook({ orders: [], quarantinedIds: [], mirrors: [mirror("checking")] });
    expect(screen.getByText("Listed on").nextSibling?.textContent).toBe("Order book");
    expect(screen.getByRole("button", { name: "Confirm take" })).toBeTruthy();

    pushBook({ orders: [], quarantinedIds: [], mirrors: [mirror("unavailable")] });
    expect(screen.queryByText("Listed on")).toBeNull();
  });

  it("keeps the book path of an open take box when the book stops answering", async () => {
    state.book = { orders: [CHAIN_VIEW], quarantinedIds: [], mirrors: [mirror("available")] };
    renderBook();
    fireEvent.click(await chainRow());
    expect(screen.getByRole("button", { name: "Confirm take" })).toBeTruthy();

    pushBook({ orders: [], quarantinedIds: [], mirrors: [mirror("unavailable")] });
    expect(screen.getByText("Listed on").nextSibling?.textContent).toBe("QRL chain");
    expect(screen.queryByText("Request goes to")).toBeNull();
    expect(screen.queryByRole("button", { name: "Send request on QRL chain" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Confirm take" }));
    await screen.findByText(BOOK_DOWN);
    expect(takeChainOrder).not.toHaveBeenCalled();
    expect(estimateRegistryCallFee).not.toHaveBeenCalled();
  });

  it("drops a book row the chain closed", async () => {
    state.chain = { orders: [], closed: new Set([bookOrderKey(OTHER_BOOK_ORDER)]), ready: true };
    state.book = { orders: [OTHER_BOOK_ORDER], quarantinedIds: [], mirrors: [mirror("available")] };
    renderBook();
    await screen.findByText("0 open · QRL/ETH");
    expect(screen.queryByTitle(/receive 0\.04 ETH/)).toBeNull();
  });

  it("blocks the request when the wallet holds too little Quanta for the fee", async () => {
    state.balances.qrl = FEE;
    renderBook();
    fireEvent.click(await chainRow());
    await screen.findByText("Your QRL wallet holds too little Quanta for the network fee.");
    const send = screen.getByRole("button", { name: "Send request on QRL chain" });
    expect(send.hasAttribute("disabled")).toBe(true);
  });

  it("blocks the request when the fee cannot be estimated", async () => {
    state.fee = () => Promise.reject(new Error("execution reverted"));
    renderBook();
    fireEvent.click(await chainRow());
    await screen.findByText(
      "The network fee could not be estimated, so the request cannot be sent right now.",
    );
    expect(screen.getByText("not available")).toBeTruthy();
    const send = screen.getByRole("button", { name: "Send request on QRL chain" });
    expect(send.hasAttribute("disabled")).toBe(true);
  });

  it("names the missing fee money when an empty wallet makes the estimate fail", async () => {
    state.balances.qrl = 0n;
    state.balances.eth = 10n ** 18n;
    state.fee = () => Promise.reject(new Error("insufficient funds"));
    state.book = { orders: [], quarantinedIds: [], mirrors: [mirror("unavailable")] };
    state.chain = {
      ...CHAIN,
      orders: CHAIN.orders.map((entry) => ({
        ...entry,
        view: {
          ...entry.view,
          direction: "qrl->eth",
          fromAmount: entry.view.toAmount,
          toAmount: entry.view.fromAmount,
        },
      })),
    };
    renderBook();
    fireEvent.click(await screen.findByTitle(/you send 0\.05 ETH, receive 100 Quanta/));
    await screen.findByText("Your QRL wallet holds too little Quanta for the network fee.");
    expect(
      screen.queryByText(
        "The network fee could not be estimated, so the request cannot be sent right now.",
      ),
    ).toBeNull();
    const send = screen.getByRole("button", { name: "Send request on QRL chain" });
    expect(send.hasAttribute("disabled")).toBe(true);
  });

  it("refuses an order with too little time left", async () => {
    vi.setSystemTime((CHAIN.orders[0]?.order.terms.expiresAt ?? 0) * 1000 - 299_000);
    renderBook();
    fireEvent.click(await chainRow());
    expect(
      screen.getByText(
        "This order expires too soon to take on the QRL chain. Pick an order with more time left.",
      ),
    ).toBeTruthy();
    const send = screen.getByRole("button", { name: "Send request on QRL chain" });
    expect(send.hasAttribute("disabled")).toBe(true);
  });

  it("shows the book's own error when the chain has nothing either", async () => {
    state.chain = EMPTY_CHAIN_BOOK;
    renderBook();
    expect(await screen.findAllByText("Order discovery unavailable.")).not.toHaveLength(0);
    expect(screen.queryByText("Order book not answering.")).toBeNull();
  });
});
