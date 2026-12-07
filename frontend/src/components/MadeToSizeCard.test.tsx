// @vitest-environment jsdom
// The Swap card: absent unless a listed signer's valid quote exists, priced only
// by that quote, and asking for no wallet signature before the maker's order has
// been checked field by field.

import { useEffect } from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { QuoteSigner } from "@/config";
import type { OrderView } from "@/lib/orderbook";
import { OrderBookBusyError, OrderBookHttpError, OrderGoneError } from "@/lib/orderbookClient";
import { signedMadeToSizeOrder, signedQuote, testKey } from "@/lib/madeToSizeTestKit";
import { deriveSwapRequestIds, type SwapRequestV1 } from "@/lib/orderSigning";

// jsdom replaces the global Uint8Array with its own realm's, which the signing
// libraries (loaded as Node modules) refuse. The signatures here are real, so
// the global goes back to Node's before any module is evaluated.
vi.hoisted(() => {
  Object.defineProperty(globalThis, "Uint8Array", {
    value: new TextEncoder().encode("").constructor,
    configurable: true,
    writable: true,
  });
});

const NOW = 1_800_000_000;
const key = testKey(7);
const otherKey = testKey(9);
const signer: QuoteSigner = { id: "house", label: "House", qrl: key.account };
const ETH_ACCOUNT = `0x${"2".repeat(40)}`;
const QRL_ACCOUNT = `Q${"3".repeat(128)}`;

const balances: { eth: bigint | null; qrl: bigint | null } = { eth: 10n ** 18n, qrl: 10n ** 18n };

const listQuotes = vi.fn<() => Promise<unknown[]>>();
const postSwapRequest = vi.fn<(request: SwapRequestV1) => Promise<unknown>>();
const getOrder =
  vi.fn<(id: string, token: string, bookId?: string, now?: number) => Promise<OrderView>>();
const refreshOrderBook = vi.fn<() => Promise<unknown>>();
interface TakeArgs {
  order: OrderView;
  asset: string;
  now: number;
  shareToken?: string | null;
}
const takeSignedOrder = vi.fn<(args: TakeArgs) => Promise<unknown>>();

vi.mock("@/hooks/useLegBalance", () => ({
  useLegBalance: (leg: "eth" | "qrl", account: string | null) =>
    account === null ? null : balances[leg],
}));

vi.mock("@/lib/orderbook", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/orderbook")>();
  return {
    ...actual,
    listQuotes: () => listQuotes(),
    postSwapRequest: (request: SwapRequestV1) => postSwapRequest(request),
    fetchOrderRaw: (id: string, token: string) => getOrder(id, token),
    authenticateOrder: (order: OrderView) => order,
    refreshOrderBook: () => refreshOrderBook(),
    listOrders: () => refreshOrderBook(),
  };
});

vi.mock("@/components/signedOrderFlow", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/components/signedOrderFlow")>();
  return { ...actual, takeSignedOrder: (args: TakeArgs) => takeSignedOrder(args) };
});

const { MadeToSizeSlot } = await import("./MadeToSizeCard");

const USDC_BODY = {
  asset: "USDC" as const,
  buyWeiPerUnit: "25000000000000000000",
  sellWeiPerUnit: "26000000000000000000",
  minAssetUnits: "1000000",
  maxBuyAssetUnits: "200000000",
  maxSellAssetUnits: "200000000",
  sponsoredPayout: false,
};
const ethQuote = (issuedAt = NOW, nonceByte = 0x46, body = {}) =>
  signedQuote({ key, issuedAt, nonceByte, body });
// Prices that are not whole multiples of the unit scale, so every direction rounds.
const ODD_PRICES = {
  buyWeiPerUnit: "1980123456789012345678",
  sellWeiPerUnit: "2020987654321098765433",
};
const ODD_USDC_PRICES = {
  buyWeiPerUnit: "25123456789012345678",
  sellWeiPerUnit: "26123456789012345679",
};
const usdcQuote = (issuedAt = NOW, nonceByte = 0x47) =>
  signedQuote({ key, issuedAt, nonceByte, body: USDC_BODY });

interface Wallets {
  ethAccount: string | null;
  qrlAccount: string | null;
  takeDisabled: boolean;
  qrlWalletRdns: string | null;
}

const onTaken = vi.fn();

const onBusyChange = vi.fn<(busy: boolean) => void>();

function element(signers: readonly QuoteSigner[], over: Partial<Wallets> = {}) {
  const wallets: Wallets = {
    ethAccount: ETH_ACCOUNT,
    qrlAccount: QRL_ACCOUNT,
    takeDisabled: false,
    qrlWalletRdns: "com.qrlwallet.extension",
    ...over,
  };
  return (
    <MadeToSizeSlot
      signers={signers}
      qrlRequest={vi.fn()}
      onTaken={onTaken}
      onBusyChange={onBusyChange}
      {...wallets}
    >
      <div data-testid="child">the page</div>
    </MadeToSizeSlot>
  );
}

function mount(signers: readonly QuoteSigner[], over: Partial<Wallets> = {}) {
  return render(element(signers, over));
}

const flush = async (ms = 0) => {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
};

const PAGE_ONLY = '<div data-testid="child">the page</div>';
const WRAPPED = `<div class="space-y-4">${PAGE_ONLY}</div>`;
const card = () => screen.queryByTestId("made-to-size-card");
const swapButton = (): HTMLButtonElement => {
  const found = screen
    .getAllByRole("button")
    .find(
      (b) =>
        b.closest("[data-testid=made-to-size-card]") !== null && b.className.includes("w-full"),
    );
  if (!(found instanceof HTMLButtonElement)) throw new Error("no swap button");
  return found;
};
const type = (testId: string, value: string) =>
  fireEvent.change(screen.getByTestId(testId), { target: { value } });
const valueOf = (testId: string): string => {
  const input = screen.getByTestId(testId);
  if (!(input instanceof HTMLInputElement)) throw new Error(`${testId} is not an input`);
  return input.value;
};

beforeEach(() => {
  vi.useFakeTimers({
    toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "performance"],
  });
  balances.eth = 10n ** 18n;
  balances.qrl = 10n ** 18n;
  listQuotes.mockReset();
  postSwapRequest.mockReset();
  getOrder.mockReset();
  refreshOrderBook.mockReset();
  takeSignedOrder.mockReset();
  onTaken.mockReset();
  onBusyChange.mockReset();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("the card is absent unless a valid quote of a listed signer exists", () => {
  it("no listed signer: the page alone, and the book is never asked", async () => {
    const view = mount([]);
    await flush(6_000);
    expect(view.container.innerHTML).toBe(PAGE_ONLY);
    expect(listQuotes).not.toHaveBeenCalled();
  });

  const absentCases: [string, () => Promise<unknown[]>][] = [
    ["a 404", () => Promise.reject(new OrderGoneError("not found"))],
    ["a network failure", () => Promise.reject(new TypeError("network"))],
    ["an empty list", () => Promise.resolve([])],
    ["an unlisted signer", () => Promise.resolve([signedQuote({ key: otherKey, issuedAt: NOW })])],
    [
      "a bad signature",
      () => {
        const q = ethQuote();
        const flip = q.auth.signature.endsWith("00") ? "01" : "00";
        return Promise.resolve([
          { ...q, auth: { ...q.auth, signature: q.auth.signature.slice(0, -2) + flip } },
        ]);
      },
    ],
    [
      "a changed price",
      () => {
        const q = ethQuote();
        return Promise.resolve([{ ...q, quote: { ...q.quote, sellWeiPerUnit: "1" } }]);
      },
    ],
    ["hostile entries", () => Promise.resolve([null, 1, "x", [], {}, { quote: {}, auth: {} }])],
  ];
  for (const [name, answer] of absentCases) {
    it(`${name}: the page renders as its children alone`, async () => {
      listQuotes.mockImplementation(answer);
      const view = mount([signer]);
      await flush(0);
      expect(card()).toBeNull();
      expect(view.container.innerHTML).toBe(WRAPPED);
    });
  }

  it("a valid quote shows the card above the page", async () => {
    listQuotes.mockResolvedValue([ethQuote()]);
    mount([signer]);
    await flush(0);
    expect(card()).not.toBeNull();
    expect(screen.getByText("Swap", { selector: "h3" })).toBeTruthy();
    expect(screen.getByText("At House's price")).toBeTruthy();
    expect(screen.getByTestId("child")).toBeTruthy();
  });

  it("an expired quote removes the card by the maker clock", async () => {
    listQuotes.mockResolvedValueOnce([ethQuote()]).mockResolvedValue([]);
    mount([signer]);
    await flush(0);
    expect(card()).not.toBeNull();
    await flush(5_000);
    expect(card()).toBeNull();
  });

  it("a quote that stays listed lapses at its expiry on the maker clock", async () => {
    listQuotes.mockResolvedValue([ethQuote()]);
    mount([signer]);
    await flush(0);
    await flush(80_000);
    expect(card()).not.toBeNull();
    await flush(11_000);
    expect(card()).toBeNull();
  });

  it("a book that keeps serving an older quote does not remove a newer held one before it expires", async () => {
    listQuotes
      .mockResolvedValueOnce([ethQuote(NOW + 10, 0x50)])
      .mockResolvedValue([ethQuote(NOW, 0x51)]);
    mount([signer]);
    await flush(0);
    expect(card()).not.toBeNull();
    await flush(5_000);
    expect(card()).not.toBeNull();
    await flush(90_000);
    expect(card()).toBeNull();
  });

  it("a slow older answer cannot undo a newer one", async () => {
    let release: (value: unknown[]) => void = () => undefined;
    const slow = new Promise<unknown[]>((resolve) => {
      release = resolve;
    });
    listQuotes.mockReturnValueOnce(slow).mockResolvedValue([ethQuote(NOW)]);
    mount([signer]);
    await flush(5_000);
    expect(card()).not.toBeNull();
    release([]);
    await flush(0);
    expect(card()).not.toBeNull();
  });

  it("the page children keep their state while the card comes and goes", async () => {
    const mounts = vi.fn();
    function Probe() {
      useEffect(() => {
        mounts();
      }, []);
      return <input data-testid="probe" />;
    }
    listQuotes.mockResolvedValueOnce([]).mockResolvedValueOnce([ethQuote()]).mockResolvedValue([]);
    render(
      <MadeToSizeSlot
        signers={[signer]}
        qrlRequest={vi.fn()}
        onTaken={onTaken}
        ethAccount={ETH_ACCOUNT}
        qrlAccount={QRL_ACCOUNT}
        takeDisabled={false}
        qrlWalletRdns="com.qrlwallet.extension"
      >
        <Probe />
      </MadeToSizeSlot>,
    );
    await flush(0);
    fireEvent.change(screen.getByTestId("probe"), { target: { value: "typed" } });
    await flush(5_000);
    expect(card()).not.toBeNull();
    await flush(5_000);
    expect(card()).toBeNull();
    expect(mounts).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("probe")).toHaveProperty("value", "typed");
  });

  it("a chosen asset stays chosen when its quote goes", async () => {
    listQuotes
      .mockResolvedValueOnce([ethQuote(NOW, 0x46), usdcQuote(NOW, 0x47)])
      .mockResolvedValue([ethQuote(NOW + 5, 0x48)]);
    mount([signer]);
    await flush(0);
    fireEvent.click(screen.getByRole("button", { name: "USDC" }));
    fireEvent.click(screen.getByLabelText("Switch direction"));
    type("swap-pay", "100");
    expect(valueOf("swap-receive")).not.toBe("");
    await flush(5_000);
    expect(valueOf("swap-receive")).toBe("");
    expect(swapButton().textContent).toBe("Not available right now");
    expect(swapButton().disabled).toBe(true);
    expect(screen.queryByText(/per swap right now/)).toBeNull();
    // The chosen asset is drawn as chosen, and the live one can be picked.
    expect(screen.getByRole("button", { name: "USDC" }).getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(screen.getByRole("button", { name: "ETH" }));
    type("swap-pay", "21");
    expect(valueOf("swap-receive")).not.toBe("");
    expect(swapButton().textContent).toBe("Swap");
  });

  it("order book rows never reach the card", async () => {
    refreshOrderBook.mockResolvedValue({
      orders: [{ id: "x", direction: "qrl->eth", fromAmount: "1", toAmount: "1" }, null, "hostile"],
    });
    listQuotes.mockResolvedValue([ethQuote()]);
    mount([signer]);
    await flush(0);
    type("swap-pay", "0.01");
    const before = document.body.innerHTML;
    await flush(5_000);
    expect(refreshOrderBook).not.toHaveBeenCalled();
    expect(document.body.innerHTML).toBe(before);
  });
});

describe("amounts and button labels", () => {
  beforeEach(() => {
    listQuotes.mockResolvedValue([ethQuote(), usdcQuote()]);
  });

  it("derives the receive amount from the quote, rounded down", async () => {
    mount([signer]);
    await flush(0);
    type("swap-pay", "0.01");
    // give ETH: the maker pays 1980 QRL per ETH
    expect(valueOf("swap-receive")).toBe("19.8");
    expect(swapButton().textContent).toBe("Swap");
    expect(screen.getByText("Up to 0.1 ETH per swap right now.")).toBeTruthy();
  });

  it("derives the pay amount when the user types what they receive, rounded up", async () => {
    mount([signer]);
    await flush(0);
    type("swap-receive", "19.8");
    expect(valueOf("swap-pay")).toBe("0.01");
    type("swap-receive", "19.800000000000000001");
    expect(valueOf("swap-pay")).toBe("0.010000000000000001");
  });

  it("states each disabled label", async () => {
    mount([signer]);
    await flush(0);
    expect(swapButton().textContent).toBe("Enter an amount");
    type("swap-pay", "0.0001");
    expect(swapButton().textContent).toBe("Minimum is 0.001 ETH");
    type("swap-pay", "0.5");
    expect(swapButton().textContent).toBe("Maximum is 0.1 ETH right now");
    expect(valueOf("swap-receive")).toBe("");
    type("swap-pay", "0.01");
    expect(swapButton().disabled).toBe(false);
  });

  it("needs both wallets", async () => {
    mount([signer], { ethAccount: null });
    await flush(0);
    expect(swapButton().textContent).toBe("Connect both wallets");
    expect(swapButton().disabled).toBe(true);
  });

  it("an empty pay wallet needs its fee coin", async () => {
    balances.eth = 0n;
    mount([signer]);
    await flush(0);
    type("swap-pay", "0.01");
    expect(swapButton().textContent).toBe("ETH needed for the fee");
    fireEvent.click(screen.getByLabelText("Switch direction"));
    balances.qrl = 0n;
    cleanup();
    mount([signer]);
    await flush(0);
    fireEvent.click(screen.getByLabelText("Switch direction"));
    type("swap-pay", "21");
    expect(swapButton().textContent).toBe("Quanta needed for the fee");
  });

  it("an empty receive wallet without a declared payout needs coin to collect", async () => {
    listQuotes.mockResolvedValue([ethQuote(NOW, 0x46, { sponsoredPayout: false })]);
    balances.qrl = 0n;
    mount([signer]);
    await flush(0);
    type("swap-pay", "0.01");
    expect(swapButton().textContent).toBe("Quanta needed to collect your payout");
    expect(screen.queryByText(/has declared/)).toBeNull();
  });

  it("an empty receive wallet with a declared payout is welcome and asks for a sponsored payout", async () => {
    listQuotes.mockResolvedValue([ethQuote(NOW, 0x46, { sponsoredPayout: true })]);
    balances.qrl = 0n;
    mount([signer]);
    await flush(0);
    type("swap-pay", "0.01");
    expect(
      screen.getByText("You hold 0 Quanta for fees. House has declared that it sends your payout."),
    ).toBeTruthy();
    expect(swapButton().disabled).toBe(false);
    const request = await pressAndCapture();
    expect(request.payout).toBe("sponsored");
  });

  it("a funded receive wallet asks for a self payout", async () => {
    listQuotes.mockResolvedValue([ethQuote(NOW, 0x46, { sponsoredPayout: true })]);
    mount([signer]);
    await flush(0);
    type("swap-pay", "0.01");
    expect(screen.queryByText(/has declared/)).toBeNull();
    expect((await pressAndCapture()).payout).toBe("self");
  });

  it("takeDisabled keeps the button off and says why", async () => {
    mount([signer], { takeDisabled: true });
    await flush(0);
    type("swap-pay", "0.01");
    expect(swapButton().disabled).toBe(true);
    expect(swapButton().textContent).toBe("Finish your open order first");
  });

  it("filters the typed text: no leading zeros, no extra places, no stray signs", async () => {
    mount([signer]);
    await flush(0);
    type("swap-pay", "05");
    expect(valueOf("swap-pay")).toBe("5");
    type("swap-pay", "00.5");
    expect(valueOf("swap-pay")).toBe("0.5");
    type("swap-pay", "0.0000000000000000001");
    expect(valueOf("swap-pay")).toBe("0.5");
    type("swap-pay", "1e5");
    expect(valueOf("swap-pay")).toBe("0.5");
    fireEvent.click(screen.getByRole("button", { name: "USDC" }));
    fireEvent.click(screen.getByLabelText("Switch direction"));
    type("swap-receive", "1.1234567");
    expect(valueOf("swap-receive")).toBe("");
    type("swap-receive", "1.123456");
    expect(valueOf("swap-receive")).toBe("1.123456");
  });

  it("a QRL side under the protocol minimum has its own label", async () => {
    listQuotes.mockResolvedValue([
      ethQuote(NOW, 0x46, {
        buyWeiPerUnit: "1000000000000000",
        sellWeiPerUnit: "2000000000000000",
      }),
    ]);
    mount([signer]);
    await flush(0);
    // 0.01 ETH is above the asset minimum, its QRL value is 1e13 wei.
    type("swap-pay", "0.01");
    expect(swapButton().textContent).toBe("Minimum is 0.001 Quanta");
  });

  it("a wallet that cannot sign messages disables the button with the Post card label", async () => {
    mount([signer], { qrlWalletRdns: "org.example.other" });
    await flush(0);
    type("swap-pay", "0.01");
    expect(swapButton().textContent).toBe("Use a compatible QRL wallet");
    expect(swapButton().disabled).toBe(true);
  });

  it("a closed side reads as not available", async () => {
    listQuotes.mockResolvedValue([ethQuote(NOW, 0x46, { buyWeiPerUnit: "0" })]);
    mount([signer]);
    await flush(0);
    type("swap-pay", "0.01");
    expect(swapButton().textContent).toBe("Not available right now");
  });
});

/** Press Swap and return the request the page posted. */
async function pressAndCapture(): Promise<SwapRequestV1> {
  postSwapRequest.mockImplementation(() => new Promise<unknown>(() => undefined));
  await act(async () => {
    fireEvent.click(swapButton());
    await vi.advanceTimersByTimeAsync(0);
  });
  const call = postSwapRequest.mock.calls[0];
  if (call === undefined) throw new Error("no request was posted");
  return call[0];
}

describe("the Swap press", () => {
  beforeEach(() => {
    listQuotes.mockResolvedValue([ethQuote(), usdcQuote()]);
  });

  async function pressWith(order: (request: SwapRequestV1) => OrderView) {
    postSwapRequest.mockImplementation((request) => {
      const ids = deriveSwapRequestIds(request);
      return Promise.resolve({ requestDigest: ids.requestDigest, orderId: ids.orderId });
    });
    getOrder.mockImplementation(() => {
      const call = postSwapRequest.mock.calls[0];
      if (call === undefined) return Promise.reject(new OrderGoneError("none"));
      return Promise.resolve(order(call[0]));
    });
    await act(async () => {
      fireEvent.click(swapButton());
      await vi.advanceTimersByTimeAsync(1_500);
    });
  }

  const entryFor = (request: SwapRequestV1) => (request.asset === "ETH" ? ethQuote() : usdcQuote());

  it("posts the request, checks the order and starts the take on the maker clock", async () => {
    takeSignedOrder.mockResolvedValue({ role: "taker" });
    mount([signer]);
    await flush(0);
    type("swap-pay", "0.01");
    await pressWith((request) => signedMadeToSizeOrder({ key, request, entry: entryFor(request) }));
    const request = postSwapRequest.mock.calls[0]?.[0];
    expect(request).toMatchObject({
      direction: "qrl->eth",
      asset: "ETH",
      toAmount: "10000000000000000",
      fromAmount: "19800000000000000000",
      takerEthAccount: ETH_ACCOUNT,
      takerQrlAccount: QRL_ACCOUNT,
      payout: "self",
    });
    expect(request?.issuedAt).toBeGreaterThanOrEqual(NOW);
    expect(request?.issuedAt).toBeLessThanOrEqual(NOW + 2);
    expect(takeSignedOrder).toHaveBeenCalledTimes(1);
    const args = takeSignedOrder.mock.calls[0]?.[0];
    if (args === undefined || request === undefined) throw new Error("the take did not start");
    expect(args.order.id).toBe(deriveSwapRequestIds(request).orderId);
    expect(args.asset).toBe("ETH");
    expect(args.shareToken).toBe(deriveSwapRequestIds(request).shareToken);
    expect(args.now).toBeGreaterThanOrEqual(NOW);
    expect(onTaken).toHaveBeenCalledWith({ role: "taker" });
  });

  it("shows the existing take text from the wallet prompt on", async () => {
    takeSignedOrder.mockImplementation(() => new Promise<unknown>(() => undefined));
    mount([signer]);
    await flush(0);
    type("swap-pay", "0.01");
    await pressWith((request) => signedMadeToSizeOrder({ key, request, entry: entryFor(request) }));
    expect(takeSignedOrder).toHaveBeenCalledTimes(1);
    expect(swapButton().textContent).toBe("Requesting…");
  });

  it("shows the asking text while it waits", async () => {
    mount([signer]);
    await flush(0);
    type("swap-pay", "0.01");
    await pressAndCapture();
    expect(swapButton().textContent).toBe("Asking House...");
  });

  it("an order that differs from the request gives the mismatch text and no wallet prompt", async () => {
    mount([signer]);
    await flush(0);
    type("swap-pay", "0.01");
    await pressWith((request) =>
      signedMadeToSizeOrder({
        key,
        request,
        entry: entryFor(request),
        tamper: { fromAmount: "19799999999999999999" },
      }),
    );
    expect(takeSignedOrder).not.toHaveBeenCalled();
    expect(
      screen.getByText("The answer did not match the request. Nothing was signed."),
    ).toBeTruthy();
  });

  it("each outcome text from its trigger", async () => {
    const run = async (post: () => Promise<unknown>, text: string, wait = 0) => {
      cleanup();
      postSwapRequest.mockReset();
      postSwapRequest.mockImplementation(post);
      getOrder.mockImplementation(() => Promise.reject(new OrderGoneError("none")));
      mount([signer]);
      await flush(0);
      type("swap-pay", "0.01");
      await act(async () => {
        fireEvent.click(swapButton());
        await vi.advanceTimersByTimeAsync(wait);
      });
      expect(screen.getByText(text), text).toBeTruthy();
    };
    const accepted = () =>
      Promise.resolve({ requestDigest: `0x${"00".repeat(32)}`, orderId: "0".repeat(64) });
    await run(
      () => Promise.reject(new TypeError("down")),
      "The order book could not take the request. Nothing was signed and nothing moved.",
    );
    await run(
      () => Promise.reject(new OrderBookHttpError("bad", 400)),
      "The order book could not take the request. Nothing was signed and nothing moved.",
    );
    await run(
      () => Promise.reject(new OrderBookBusyError("this source already has a pending request")),
      "A request from this network is still waiting. Try again in half a minute.",
    );
    await run(
      () => Promise.reject(new OrderBookBusyError("slow", 125)),
      "Too many requests from this network. Try again later.",
    );
    await run(accepted, "The answer did not match the request. Nothing was signed.");
    // Accepted, then silence while quotes keep arriving.
    listQuotes.mockImplementation(() =>
      Promise.resolve([ethQuote(NOW + Math.floor(performance.now() / 1000), 0x70)]),
    );
    await run(
      () => {
        const request = postSwapRequest.mock.calls[0]?.[0];
        if (request === undefined) return Promise.reject(new Error("no request"));
        const ids = deriveSwapRequestIds(request);
        return Promise.resolve({ requestDigest: ids.requestDigest, orderId: ids.orderId });
      },
      "House did not answer. Nothing was signed and nothing moved.",
      31_000,
    );
    // Accepted, then silence and no new quote for the whole wait: offline.
    listQuotes.mockResolvedValue([ethQuote()]);
    await run(
      () => {
        const request = postSwapRequest.mock.calls[0]?.[0];
        if (request === undefined) return Promise.reject(new Error("no request"));
        const ids = deriveSwapRequestIds(request);
        return Promise.resolve({ requestDigest: ids.requestDigest, orderId: ids.orderId });
      },
      "House is offline.",
      31_000,
    );
  });

  it("a price change offers the new price, keeping what the user pays", async () => {
    mount([signer]);
    await flush(0);
    type("swap-pay", "0.01");
    postSwapRequest.mockImplementation(async () => {
      // The maker publishes a better price while the request is in flight.
      listQuotes.mockResolvedValue([
        ethQuote(NOW + 5, 0x60, { buyWeiPerUnit: "1900000000000000000000" }),
        usdcQuote(NOW + 5, 0x61),
      ]);
      await vi.advanceTimersByTimeAsync(5_000);
      throw new OrderBookHttpError("quote is gone", 409);
    });
    await act(async () => {
      fireEvent.click(swapButton());
      await vi.advanceTimersByTimeAsync(0);
    });
    await flush(0);
    expect(
      screen.getByText("The price changed. You now receive 19 ETH.".replace("ETH", "Quanta")),
    ).toBeTruthy();
    expect(valueOf("swap-pay")).toBe("0.01");
    expect(valueOf("swap-receive")).toBe("19");
    expect(swapButton().textContent).toBe("Swap at the new price");
    expect(postSwapRequest).toHaveBeenCalledTimes(1);
  });

  it("a price change with no newer quote says the maker is offline", async () => {
    mount([signer]);
    await flush(0);
    type("swap-pay", "0.01");
    postSwapRequest.mockRejectedValue(new OrderBookHttpError("quote is gone", 409));
    await act(async () => {
      fireEvent.click(swapButton());
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(screen.getByText("House is offline.")).toBeTruthy();
  });
});

describe("a run outlives neither the card nor the take lock", () => {
  async function startWaiting() {
    listQuotes.mockResolvedValue([ethQuote(), usdcQuote()]);
    getOrder.mockImplementation(() => Promise.reject(new OrderGoneError("none")));
    postSwapRequest.mockImplementation((request) => {
      const ids = deriveSwapRequestIds(request);
      return Promise.resolve({ requestDigest: ids.requestDigest, orderId: ids.orderId });
    });
    const view = mount([signer]);
    await flush(0);
    type("swap-pay", "0.01");
    await act(async () => {
      fireEvent.click(swapButton());
      await vi.advanceTimersByTimeAsync(1_500);
    });
    return view;
  }
  const arrive = () => {
    const request = postSwapRequest.mock.calls[0]?.[0];
    if (request === undefined) throw new Error("no request");
    const order = signedMadeToSizeOrder({ key, request, entry: ethQuote() });
    getOrder.mockImplementation(() => Promise.resolve(order));
  };

  it("an unmounted card never prompts, saves or calls back", async () => {
    const view = await startWaiting();
    expect(onBusyChange).toHaveBeenLastCalledWith(true);
    view.unmount();
    arrive();
    await flush(5_000);
    expect(takeSignedOrder).not.toHaveBeenCalled();
    expect(onTaken).not.toHaveBeenCalled();
    expect(onBusyChange).toHaveBeenLastCalledWith(false);
  });

  it("a take lock that turns on during the wait stops the run silently", async () => {
    const view = await startWaiting();
    view.rerender(element([signer], { takeDisabled: true }));
    arrive();
    await flush(5_000);
    expect(takeSignedOrder).not.toHaveBeenCalled();
    expect(onTaken).not.toHaveBeenCalled();
    expect(onBusyChange).toHaveBeenLastCalledWith(false);
    expect(screen.queryByText(/Asking/)).toBeNull();
  });

  it("reports busy upward while asking and no control changes anything meanwhile", async () => {
    const view = await startWaiting();
    expect(onBusyChange).toHaveBeenCalledWith(true);
    const before = view.container.innerHTML;
    for (const button of screen.getAllByRole("button")) {
      expect(button.hasAttribute("disabled"), button.textContent ?? "").toBe(true);
    }
    fireEvent.click(screen.getByRole("button", { name: "USDC" }));
    fireEvent.click(screen.getByLabelText("Switch direction"));
    type("swap-pay", "5");
    expect(view.container.innerHTML).toBe(before);
  });
});

describe("one typed field, one derived field", () => {
  const ethQ = {
    buy: 1980123456789012345678n,
    sell: 2020987654321098765433n,
    min: 10n ** 15n,
    maxBuy: 10n ** 17n,
    maxSell: 5n * 10n ** 16n,
    decimals: 18n,
  };
  const usdcQ = {
    buy: 25123456789012345678n,
    sell: 26123456789012345679n,
    min: 10n ** 6n,
    maxBuy: 200n * 10n ** 6n,
    maxSell: 200n * 10n ** 6n,
    decimals: 6n,
  };
  const ceil = (a: bigint, b: bigint) => (a + b - 1n) / b;
  const fmt = (units: bigint, decimals: number): string => {
    const base = 10n ** BigInt(decimals);
    const whole = units / base;
    const frac = (units % base).toString().padStart(decimals, "0").replace(/0+$/, "");
    return frac === "" ? whole.toString() : `${whole.toString()}.${frac}`;
  };

  /** An independent oracle: what the card must show for one state, or null. */
  function oracle(
    q: typeof ethQ,
    give: "asset" | "qrl",
    typed: "pay" | "receive",
    value: bigint,
  ): { pay: bigint; receive: bigint; asset: bigint; request: { from: bigint; to: bigint } } | null {
    const scale = 10n ** q.decimals;
    let from: bigint;
    let to: bigint;
    if (give === "asset") {
      if (typed === "pay") {
        to = value;
        from = (to * q.buy) / scale;
      } else {
        from = value;
        to = ceil(from * scale, q.buy);
      }
    } else if (typed === "pay") {
      to = value;
      from = (to * scale) / q.sell;
    } else {
      from = value;
      to = ceil(from * q.sell, scale);
    }
    const asset = give === "asset" ? to : from;
    const qrl = give === "asset" ? from : to;
    const max = give === "asset" ? q.maxBuy : q.maxSell;
    if (asset < q.min || asset > max || qrl < 10n ** 15n || from === 0n || to === 0n) return null;
    return { pay: to, receive: from, asset, request: { from, to } };
  }

  it("never shows or posts an amount that belongs to another pair (random sequences)", async () => {
    listQuotes.mockResolvedValue([
      ethQuote(NOW, 0x46, ODD_PRICES),
      signedQuote({
        key,
        issuedAt: NOW,
        nonceByte: 0x47,
        body: { ...USDC_BODY, ...ODD_USDC_PRICES },
      }),
    ]);
    let seed = 99;
    const rand = (n: number): number => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return Math.floor(seed / 65536) % n;
    };
    let compared = 0;
    let derivedEmpty = 0;
    let pressed = 0;
    for (let round = 0; round < 16; round += 1) {
      cleanup();
      postSwapRequest.mockReset();
      mount([signer]);
      await flush(0);
      let asset: "ETH" | "USDC" = "ETH";
      let give: "asset" | "qrl" = "asset";
      let typed: "pay" | "receive" = "pay";
      let typedUnits: bigint | null = null;
      const decimalsOf = () => {
        const assetDecimals = asset === "ETH" ? 18 : 6;
        return {
          pay: give === "asset" ? assetDecimals : 18,
          receive: give === "asset" ? 18 : assetDecimals,
        };
      };
      for (let step = 0; step < 8; step += 1) {
        const op = rand(4);
        if (op === 0) {
          asset = asset === "ETH" ? "USDC" : "ETH";
          fireEvent.click(screen.getByRole("button", { name: asset }));
          typed = "pay";
          typedUnits = null;
          expect(valueOf("swap-pay")).toBe("");
          expect(valueOf("swap-receive")).toBe("");
          continue;
        }
        if (op === 1) {
          give = give === "asset" ? "qrl" : "asset";
          fireEvent.click(screen.getByLabelText("Switch direction"));
          typed = "pay";
          typedUnits = null;
          expect(valueOf("swap-pay")).toBe("");
          expect(valueOf("swap-receive")).toBe("");
          continue;
        }
        typed = op === 2 ? "pay" : "receive";
        const decimals = typed === "pay" ? decimalsOf().pay : decimalsOf().receive;
        const isAssetField = (typed === "pay") === (give === "asset");
        // Mostly amounts near the live bounds, sometimes far outside them.
        const wholeUnits = 10n ** BigInt(decimals);
        typedUnits = isAssetField
          ? (wholeUnits * BigInt(rand(asset === "ETH" ? 130 : 260) + 1)) /
            (asset === "ETH" ? 1000n : 1n)
          : wholeUnits * BigInt(rand(250) + 1) + BigInt(rand(1000));
        type(typed === "pay" ? "swap-pay" : "swap-receive", fmt(typedUnits, decimals));
        const q = asset === "ETH" ? ethQ : usdcQ;
        const expected = oracle(q, give, typed, typedUnits);
        const derivedId = typed === "pay" ? "swap-receive" : "swap-pay";
        if (expected === null) {
          expect(valueOf(derivedId), `${asset} ${give} ${typed} ${fmt(typedUnits, decimals)}`).toBe(
            "",
          );
          derivedEmpty += 1;
        } else {
          const want =
            typed === "pay"
              ? fmt(expected.receive, decimalsOf().receive)
              : fmt(expected.pay, decimalsOf().pay);
          expect(valueOf(derivedId), `${asset} ${give} ${typed} ${fmt(typedUnits, decimals)}`).toBe(
            want,
          );
          compared += 1;
        }
      }
      // Press when the button is live: the request must match what is on screen.
      const button = swapButton();
      if (!button.disabled && button.textContent === "Swap") {
        postSwapRequest.mockImplementation(() => new Promise<unknown>(() => undefined));
        await act(async () => {
          fireEvent.click(button);
          await vi.advanceTimersByTimeAsync(0);
        });
        const request = postSwapRequest.mock.calls[0]?.[0];
        expect(request).toBeDefined();
        if (request === undefined) continue;
        pressed += 1;
        expect(request.asset).toBe(asset);
        expect(request.direction).toBe(give === "asset" ? "qrl->eth" : "eth->qrl");
        const d = decimalsOf();
        expect(fmt(BigInt(request.toAmount), d.pay)).toBe(valueOf("swap-pay"));
        expect(fmt(BigInt(request.fromAmount), d.receive)).toBe(valueOf("swap-receive"));
        const q = asset === "ETH" ? ethQ : usdcQ;
        expect(typedUnits).not.toBeNull();
        if (typedUnits !== null) {
          const again = oracle(q, give, typed, typedUnits);
          expect(request.fromAmount).toBe(String(again?.request.from));
          expect(request.toAmount).toBe(String(again?.request.to));
        }
      }
    }
    // The run must actually have exercised the paths it claims to.
    expect(compared).toBeGreaterThan(10);
    expect(derivedEmpty).toBeGreaterThan(3);
    expect(pressed).toBeGreaterThan(2);
  });
});

describe("the take helper has one home", () => {
  it("all three take paths go through takeSignedOrder and none signs a fill request itself", async () => {
    const { readFileSync } = await import("node:fs");
    const read = (file: string) => readFileSync(new URL(file, import.meta.url), "utf8");
    for (const file of [
      "./OrderBookPanel.tsx",
      "../pages/PrivateOrderPage.tsx",
      "../hooks/useMakerSwap.ts",
    ]) {
      const source = read(file);
      expect(source, file).toContain("takeSignedOrder(");
      expect(source, file).not.toContain("signFillIntentV1(");
      expect(source, file).not.toContain("submitFillIntent(");
    }
    // The Post card swaps at the maker's price through the hook only.
    const post = read("./PostOrderCard.tsx");
    expect(post).toContain("useMakerSwap(");
    expect(post).not.toContain("signFillIntentV1(");
    expect(post).not.toContain("submitFillIntent(");
  });
});
