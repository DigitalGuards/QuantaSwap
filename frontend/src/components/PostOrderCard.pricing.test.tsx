// @vitest-environment jsdom
// PostOrderCard auto-pricing from live order book snapshots:
// - Typing Quanta wanted on a bid auto-calculates ETH to give at a taker/MM-favorable rate.
// - Switching presets (Favor taker / Mid / Join book / Custom), flipping direction,
//   switching assets, and late-arriving book orders all update cleanly.

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { BrowserProvider } from "ethers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { OrderView } from "@/lib/orderbook";
import { hexToQ } from "@/lib/htlc";

const ETH_ACCOUNT = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const QRL_ACCOUNT = hexToQ(`0x${"ab".repeat(64)}`);

vi.mock("@/lib/htlc", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/htlc")>();
  return {
    ...actual,
    getNativeBalance: vi.fn(() => Promise.resolve(10n ** 18n)),
  };
});

const { PostOrderCard } = await import("./PostOrderCard");

const BOOK_ORDERS: OrderView[] = [
  {
    id: "eth-ask",
    status: "open",
    direction: "qrl->eth",
    asset: "ETH",
    fromAmount: (100n * 10n ** 18n).toString(),
    toAmount: (60n * 10n ** 15n).toString(), // 0.00060 ETH/QRL
    makerEthAccount: ETH_ACCOUNT,
    makerQrlAccount: QRL_ACCOUNT,
    takerEthAccount: null,
    takerQrlAccount: null,
    hashlock: null,
    initiatorTimeout: null,
    responderTimeout: null,
    createdAt: 1_700_000_000,
    updatedAt: 1_700_000_000,
  },
  {
    id: "eth-bid",
    status: "open",
    direction: "eth->qrl",
    asset: "ETH",
    fromAmount: (58n * 10n ** 15n).toString(), // 0.00058 ETH/QRL
    toAmount: (100n * 10n ** 18n).toString(),
    makerEthAccount: ETH_ACCOUNT,
    makerQrlAccount: QRL_ACCOUNT,
    takerEthAccount: null,
    takerQrlAccount: null,
    hashlock: null,
    initiatorTimeout: null,
    responderTimeout: null,
    createdAt: 1_700_000_000,
    updatedAt: 1_700_000_000,
  },
  {
    id: "usdc-ask",
    status: "open",
    direction: "qrl->eth",
    asset: "USDC",
    fromAmount: (100n * 10n ** 18n).toString(),
    toAmount: 185_000_000n.toString(), // 1.85 USDC/QRL
    makerEthAccount: ETH_ACCOUNT,
    makerQrlAccount: QRL_ACCOUNT,
    takerEthAccount: null,
    takerQrlAccount: null,
    hashlock: null,
    initiatorTimeout: null,
    responderTimeout: null,
    createdAt: 1_700_000_000,
    updatedAt: 1_700_000_000,
  },
];

const renderCard = (bookOrders: readonly OrderView[] = BOOK_ORDERS) => {
  const provider = new BrowserProvider({ request: vi.fn() });
  return render(
    <PostOrderCard
      ethAccount={ETH_ACCOUNT}
      qrlAccount={QRL_ACCOUNT}
      browserProvider={provider}
      ensureSepolia={vi.fn()}
      qrlRequest={vi.fn()}
      qrlTransport={null}
      qrlWalletRdns="com.qrlwallet.extension"
      bookOrders={bookOrders}
      onPosted={vi.fn()}
    />,
  );
};

const amountInputs = (): [HTMLInputElement, HTMLInputElement] => {
  const [from, to] = screen.getAllByRole("textbox");
  if (!(from instanceof HTMLInputElement) || !(to instanceof HTMLInputElement)) {
    throw new Error("expected two amount inputs");
  }
  return [from, to];
};

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  cleanup();
  localStorage.clear();
});

describe("PostOrderCard live book auto-pricing", () => {
  it("auto-calculates ETH to give when entering Quanta wanted and updates across pricing presets", () => {
    renderCard();
    const [fromInput, toInput] = amountInputs();

    // Typing 50 Quanta on a bid auto-fills ETH at best ask (0.00060 ETH/QRL => 0.03 ETH).
    fireEvent.change(toInput, { target: { value: "50" } });
    expect(fromInput.value).toBe("0.03");
    const rateRow = screen.getByTestId("post-rate-row");
    expect(rateRow.textContent).toContain("0.0006 ETH / QRL");
    expect(rateRow.textContent).toContain("matches best ask (favorable to takers)");

    // Switching to Mid keeps 50 Quanta pinned and recalculates ETH to 0.0295.
    fireEvent.click(screen.getByRole("button", { name: "Mid" }));
    expect(toInput.value).toBe("50");
    expect(fromInput.value).toBe("0.0295");

    // Switching to Join book recalculates ETH to best bid (0.029).
    fireEvent.click(screen.getByRole("button", { name: "Join book" }));
    expect(toInput.value).toBe("50");
    expect(fromInput.value).toBe("0.029");

    // Custom mode lets both sides be edited independently and flags overpayment.
    fireEvent.click(screen.getByRole("button", { name: "Custom" }));
    fireEvent.change(fromInput, { target: { value: "0.1" } });
    expect(toInput.value).toBe("50");
    expect(screen.getByTestId("post-rate-row").textContent).toContain("well above best ask");
  });

  it("recalculates favorably when flipping direction or switching quote asset", () => {
    renderCard();
    const [fromInput, toInput] = amountInputs();

    fireEvent.change(toInput, { target: { value: "50" } });
    expect(fromInput.value).toBe("0.03");

    // Flipping from bid (eth->qrl) to ask (qrl->eth) keeps 50 Quanta on give and prices want at best bid.
    fireEvent.click(screen.getByRole("button", { name: "switch direction" }));
    expect(fromInput.value).toBe("50");
    expect(toInput.value).toBe("0.029");

    // Flip back to bid and switch quote asset to USDC (1.85 USDC/QRL => 92.5 USDC).
    fireEvent.click(screen.getByRole("button", { name: "switch direction" }));
    fireEvent.change(screen.getByLabelText("Asset on the Ethereum side"), {
      target: { value: "USDC" },
    });
    expect(toInput.value).toBe("50");
    expect(fromInput.value).toBe("92.5");
  });

  it("fills the empty complementary side once live book orders finish loading", () => {
    const provider = new BrowserProvider({ request: vi.fn() });
    const { rerender } = render(
      <PostOrderCard
        ethAccount={ETH_ACCOUNT}
        qrlAccount={QRL_ACCOUNT}
        browserProvider={provider}
        ensureSepolia={vi.fn()}
        qrlRequest={vi.fn()}
        qrlTransport={null}
        qrlWalletRdns="com.qrlwallet.extension"
        bookOrders={[]}
        onPosted={vi.fn()}
      />,
    );

    const [fromInput, toInput] = amountInputs();
    fireEvent.change(toInput, { target: { value: "50" } });
    expect(fromInput.value).toBe("");

    rerender(
      <PostOrderCard
        ethAccount={ETH_ACCOUNT}
        qrlAccount={QRL_ACCOUNT}
        browserProvider={provider}
        ensureSepolia={vi.fn()}
        qrlRequest={vi.fn()}
        qrlTransport={null}
        qrlWalletRdns="com.qrlwallet.extension"
        bookOrders={BOOK_ORDERS}
        onPosted={vi.fn()}
      />,
    );
    expect(fromInput.value).toBe("0.03");
  });

  it("shows an inline minimum hint when the auto-calculated ETH amount falls under the pair floor", () => {
    renderCard();
    const [fromInput, toInput] = amountInputs();

    fireEvent.change(toInput, { target: { value: "1" } });
    expect(fromInput.value).toBe("0.0006");
    expect(screen.getByTestId("post-min-hint").textContent).toContain(
      "Minimum ETH amount is 0.001 ETH.",
    );
  });
});
