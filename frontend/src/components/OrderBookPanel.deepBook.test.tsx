// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { MirrorBookResult, OrderView } from "@/lib/orderbook";
import { hexToQ } from "@/lib/htlc";

const MAKER_ETH = "0x1111111111111111111111111111111111111111";
const MAKER_QRL = hexToQ(`0x${"aa".repeat(64)}`);

function makeOrders(): OrderView[] {
  const nowS = Math.floor(Date.now() / 1000);
  const rows: OrderView[] = [];
  for (let i = 1; i <= 25; i += 1) {
    rows.push({
      id: `ask-${String(i)}`,
      status: "open",
      direction: "qrl->eth",
      asset: "ETH",
      fromAmount: (BigInt(100 + i * 10) * 10n ** 18n).toString(),
      toAmount: (BigInt(420 + i) * 10n ** 14n).toString(),
      makerEthAccount: MAKER_ETH,
      makerQrlAccount: MAKER_QRL,
      takerEthAccount: null,
      takerQrlAccount: null,
      hashlock: null,
      initiatorTimeout: null,
      responderTimeout: null,
      createdAt: nowS,
      updatedAt: nowS,
    });
    rows.push({
      id: `bid-${String(i)}`,
      status: "open",
      direction: "eth->qrl",
      asset: "ETH",
      fromAmount: (BigInt(415 - i) * 10n ** 14n).toString(),
      toAmount: (BigInt(100 + i * 10) * 10n ** 18n).toString(),
      makerEthAccount: MAKER_ETH,
      makerQrlAccount: MAKER_QRL,
      takerEthAccount: null,
      takerQrlAccount: null,
      hashlock: null,
      initiatorTimeout: null,
      responderTimeout: null,
      createdAt: nowS,
      updatedAt: nowS,
    });
  }
  return rows;
}

const DEEP_BOOK: MirrorBookResult = {
  orders: makeOrders(),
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

vi.mock("@/lib/orderbook", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/orderbook")>();
  return {
    ...actual,
    refreshOrderBook: () => Promise.resolve(DEEP_BOOK),
    refreshDisconnectedOrderBooks: () => Promise.resolve(DEEP_BOOK),
    openBookStream: (onBook: (b: MirrorBookResult) => void) => {
      onBook(DEEP_BOOK);
      return { close: vi.fn() };
    },
  };
});

vi.mock("@/hooks/useLegBalance", () => ({
  useLegBalance: () => 10n ** 18n,
}));

const { OrderBookPanel } = await import("./OrderBookPanel");

afterEach(cleanup);

describe("OrderBookPanel deep book ergonomics", () => {
  it("bounds both halves around the spread and supports Asks/Bids single-side focus", async () => {
    render(
      <OrderBookPanel
        ethAccount={null}
        qrlAccount={null}
        qrlRequest={vi.fn()}
        qrlWalletRdns={null}
        ownOrderId={null}
        takeDisabled={false}
        onTaken={vi.fn()}
      />,
    );

    const asksList = await screen.findByTestId("orderbook-asks-list");
    const bidsList = screen.getByTestId("orderbook-bids-list");
    expect(asksList.className).toContain("overflow-y-auto");
    expect(asksList.className).toContain("max-h-56");
    expect(bidsList.className).toContain("overflow-y-auto");
    expect(bidsList.className).toContain("max-h-56");

    // Hover explanation stays attached to every order row.
    const firstAskBtn = asksList.querySelector("button");
    expect(firstAskBtn?.getAttribute("title")).toContain("Take: you send");

    fireEvent.click(screen.getByRole("button", { name: "Asks" }));
    expect(screen.getByTestId("orderbook-asks-list").className).toContain("max-h-[28rem]");
    expect(screen.queryByTestId("orderbook-bids-list")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Bids" }));
    expect(screen.queryByTestId("orderbook-asks-list")).toBeNull();
    expect(screen.getByTestId("orderbook-bids-list").className).toContain("max-h-[28rem]");

    fireEvent.click(screen.getByRole("button", { name: "Both" }));
    expect(screen.getByTestId("orderbook-asks-list")).toBeTruthy();
    expect(screen.getByTestId("orderbook-bids-list")).toBeTruthy();
  });

  it("shows ~USD prices on QRL/ETH when ETH spot is available and toggles back to ETH", async () => {
    render(
      <OrderBookPanel
        ethAccount={null}
        qrlAccount={null}
        qrlRequest={vi.fn()}
        qrlWalletRdns={null}
        ownOrderId={null}
        takeDisabled={false}
        onTaken={vi.fn()}
        spotPrices={{
          qrl: { usd: 1.5, change24hPct: 0, updatedAtS: 1_700_000_000 },
          eth: { usd: 2000, change24hPct: 0, updatedAtS: 1_700_000_000 },
        }}
      />,
    );

    const asksList = await screen.findByTestId("orderbook-asks-list");
    const toggleBtn = screen.getByRole("button", { name: "Price (~USD)" });
    const firstAskBtn = asksList.querySelector("button");
    expect(firstAskBtn?.textContent).toContain("~$");
    expect(firstAskBtn?.getAttribute("title")).toContain("ETH/QRL (~$");

    fireEvent.click(toggleBtn);
    expect(screen.getByRole("button", { name: "Price (ETH)" })).toBeTruthy();
    expect(asksList.querySelector("button")?.textContent).not.toContain("~$");
  });
});
