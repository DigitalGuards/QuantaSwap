// @vitest-environment jsdom
// The Post card at the maker's price: "You want" fills in from a listed
// signer's verified quote, a kept price swaps at once through the made-to-size
// run, a typed price posts an order as before, and without a listed signer the
// form is the plain order form.

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { BrowserProvider } from "ethers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { QuoteSigner } from "@/config";
import type { OrderView } from "@/lib/orderbook";
import { OrderGoneError } from "@/lib/orderbookClient";
import { signedMadeToSizeOrder, signedQuote, testKey } from "@/lib/madeToSizeTestKit";
import { deriveSwapRequestIds, type SwapRequestV1 } from "@/lib/orderSigning";
import { noteTakeReleased, rememberMadeToSizeTake } from "@/lib/madeToSizeMemo";

// jsdom replaces the global Uint8Array with its own realm's, which the signing
// libraries refuse; the signatures here are real.
vi.hoisted(() => {
  Object.defineProperty(globalThis, "Uint8Array", {
    value: new TextEncoder().encode("").constructor,
    configurable: true,
    writable: true,
  });
});

const NOW = 1_800_000_000;
const key = testKey(7);
const signer: QuoteSigner = { id: "house", label: "QuantaSwap maker", qrl: key.account };
const ETH_ACCOUNT = `0x${"2".repeat(40)}`;
const QRL_ACCOUNT = `Q${"3".repeat(128)}`;

const balances: { eth: bigint | null; qrl: bigint | null } = { eth: 10n ** 18n, qrl: 10n ** 18n };
const listQuotes = vi.fn<() => Promise<unknown[]>>();
const postSwapRequest = vi.fn<(request: SwapRequestV1) => Promise<unknown>>();
const getOrder = vi.fn<(id: string, token: string) => Promise<OrderView>>();
interface TakeArgs {
  order: OrderView;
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
  };
});

vi.mock("@/components/signedOrderFlow", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/components/signedOrderFlow")>();
  return { ...actual, takeSignedOrder: (args: TakeArgs) => takeSignedOrder(args) };
});

const { PostOrderCard } = await import("./PostOrderCard");

const ethQuote = () => signedQuote({ key, issuedAt: NOW, nonceByte: 0x46 });
const onTaken = vi.fn();

function mount(
  signers: readonly QuoteSigner[],
  withTaken = true,
  prefill: {
    direction: "eth->qrl" | "qrl->eth";
    asset: "ETH";
    fromAmount: string;
    toAmount: string;
  } | null = null,
) {
  return render(
    <PostOrderCard
      ethAccount={ETH_ACCOUNT}
      qrlAccount={QRL_ACCOUNT}
      browserProvider={new BrowserProvider({ request: vi.fn() })}
      ensureSepolia={vi.fn()}
      qrlRequest={vi.fn()}
      qrlTransport={null}
      qrlWalletRdns="com.qrlwallet.extension"
      onPosted={vi.fn()}
      quoteSigners={signers}
      prefill={prefill}
      {...(withTaken ? { onTaken } : {})}
    />,
  );
}

const flush = async (ms = 0) => {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
};
const fields = (): HTMLInputElement[] =>
  screen
    .getAllByRole("textbox")
    .filter((el): el is HTMLInputElement => el instanceof HTMLInputElement);
const field = (index: number): HTMLInputElement => {
  const input = fields()[index];
  if (input === undefined) throw new Error(`no field ${String(index)}`);
  return input;
};
const give = () => field(0);
const want = () => field(1);
const typeIn = (input: HTMLInputElement, value: string) =>
  fireEvent.change(input, { target: { value } });
const mainButton = (): HTMLButtonElement => {
  const found = screen
    .getAllByRole("button")
    .filter((b) => b.className.includes("w-full"))
    .pop();
  if (!(found instanceof HTMLButtonElement)) throw new Error("no main button");
  return found;
};

beforeEach(() => {
  vi.useFakeTimers({
    toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "performance"],
  });
  localStorage.clear();
  balances.eth = 10n ** 18n;
  balances.qrl = 10n ** 18n;
  listQuotes.mockReset();
  postSwapRequest.mockReset();
  getOrder.mockReset();
  takeSignedOrder.mockReset();
  onTaken.mockReset();
  listQuotes.mockResolvedValue([ethQuote()]);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  localStorage.clear();
});

describe("Post card at the maker's price", () => {
  it("is the plain order form with no listed signer", async () => {
    mount([]);
    await flush(0);
    typeIn(give(), "0.01");
    expect(want().value).toBe("");
    expect(screen.queryByTestId("post-maker-price")).toBeNull();
    expect(screen.getByText("Lock now")).toBeTruthy();
    expect(listQuotes).not.toHaveBeenCalled();
  });

  it("is the plain order form when the page gives no onTaken", async () => {
    mount([signer], false);
    await flush(0);
    typeIn(give(), "0.01");
    expect(want().value).toBe("");
    expect(screen.queryByTestId("post-maker-price")).toBeNull();
  });

  it("fills 'You want' from the quote and offers the swap at that price", async () => {
    mount([signer]);
    await flush(0);
    typeIn(give(), "0.01");
    // 0.01 ETH at 1980 Quanta per ETH, the quote's buy price.
    expect(want().value).toBe("19.8");
    expect(screen.getByTestId("post-maker-price").textContent).toBe(
      "At the QuantaSwap maker's price. Change it to post your own order.",
    );
    expect(screen.queryByText("Lock now")).toBeNull();
    expect(screen.queryByText("Order signature")).toBeNull();
    expect(screen.queryByTestId("post-happens-details")).toBeNull();
    expect(mainButton().textContent).toBe("Swap at this price");
    expect(mainButton().disabled).toBe(false);
  });

  it("a typed price is the user's own order; clearing it returns to the maker's price", async () => {
    mount([signer]);
    await flush(0);
    typeIn(give(), "0.01");
    typeIn(want(), "25");
    expect(want().value).toBe("25");
    expect(screen.getByTestId("post-own-price").textContent).toBe(
      "Your own price. The order waits on the book for someone to take it.",
    );
    expect(screen.getByText("Lock now")).toBeTruthy();
    expect(mainButton().textContent).toContain("Lock and post order");
    typeIn(want(), "");
    expect(want().value).toBe("19.8");
    expect(screen.getByTestId("post-maker-price")).toBeTruthy();
  });

  it("lets the user switch directly to Post order mode to access Lock now and Private swap", async () => {
    mount([signer]);
    await flush(0);
    typeIn(give(), "0.01");
    expect(want().value).toBe("19.8");
    expect(screen.queryByText("Lock now")).toBeNull();

    fireEvent.click(screen.getByRole("tab", { name: "Post order" }));
    expect(want().value).toBe("19.8");
    expect(screen.getByText("Lock now")).toBeTruthy();
    expect(screen.getByText("Private swap")).toBeTruthy();

    fireEvent.click(screen.getByRole("tab", { name: "Market" }));
    expect(screen.queryByText("Lock now")).toBeNull();
    expect(screen.getByTestId("post-maker-price")).toBeTruthy();
  });

  it("names the maker's limit and fills nothing above it", async () => {
    mount([signer]);
    await flush(0);
    typeIn(give(), "0.5");
    expect(want().value).toBe("");
    expect(screen.getByTestId("post-maker-limit").textContent).toBe(
      "The QuantaSwap maker takes up to 0.1 ETH per swap. Type your own price to post an order.",
    );
    expect(screen.getByText("Lock now")).toBeTruthy();
  });

  it("swaps at the maker's price: the request carries the shown amounts and the take gets the share token", async () => {
    takeSignedOrder.mockResolvedValue({ role: "taker" });
    postSwapRequest.mockImplementation((request) => {
      const ids = deriveSwapRequestIds(request);
      return Promise.resolve({ requestDigest: ids.requestDigest, orderId: ids.orderId });
    });
    getOrder.mockImplementation(() => {
      const call = postSwapRequest.mock.calls[0];
      if (call === undefined) return Promise.reject(new OrderGoneError("none"));
      return Promise.resolve(signedMadeToSizeOrder({ key, request: call[0], entry: ethQuote() }));
    });
    mount([signer]);
    await flush(0);
    typeIn(give(), "0.01");
    await act(async () => {
      fireEvent.click(mainButton());
      await vi.advanceTimersByTimeAsync(1_500);
    });
    const request = postSwapRequest.mock.calls[0]?.[0];
    if (request === undefined) throw new Error("no request");
    // The request names the maker's order: the maker gives Quanta for the user's ETH.
    expect(request.direction).toBe("qrl->eth");
    expect(request.fromAmount).toBe("19800000000000000000");
    expect(request.toAmount).toBe("10000000000000000");
    expect(takeSignedOrder.mock.calls[0]?.[0]).toMatchObject({
      shareToken: deriveSwapRequestIds(request).shareToken,
    });
    expect(onTaken).toHaveBeenCalledTimes(1);
  });

  it("keeps the address inside its row on a narrow screen", async () => {
    mount([]);
    await flush(0);
    const row = screen.getByText(/^Receive .* to$/).parentElement;
    const value = row?.querySelector("span.text-right");
    expect(value?.className).toContain("break-all");
  });
});

describe("Post card at the maker's price, review round", () => {
  it("a drafted row keeps its own price while the maker quotes", async () => {
    mount([signer], true, {
      direction: "eth->qrl",
      asset: "ETH",
      fromAmount: "0.01",
      toAmount: "25",
    });
    await flush(0);
    expect(want().value).toBe("25");
    expect(screen.getByTestId("post-own-price")).toBeTruthy();
    expect(screen.queryByTestId("post-swap-at-maker")).toBeNull();
  });

  it("a price typed before the first quote stays the user's own", async () => {
    mount([signer]);
    typeIn(give(), "0.01");
    typeIn(want(), "25");
    await flush(0);
    expect(want().value).toBe("25");
    expect(screen.queryByTestId("post-swap-at-maker")).toBeNull();
  });

  it("never posts a hidden amount: after a flip outside the limits the want field is empty and posting waits for it", async () => {
    mount([signer]);
    await flush(0);
    typeIn(give(), "0.01");
    typeIn(want(), "25");
    fireEvent.click(screen.getByRole("button", { name: "switch direction" }));
    typeIn(give(), "100000");
    expect(want().value).toBe("");
    expect(screen.getByTestId("post-maker-limit")).toBeTruthy();
    expect(mainButton().textContent).toContain("Enter the ETH amount");
    expect(mainButton().disabled).toBe(true);
  });

  it("refuses more decimals than the asset has at the maker's price", async () => {
    mount([signer]);
    await flush(0);
    typeIn(give(), "0.01");
    typeIn(give(), "0.0100000000000000001");
    expect(give().value).toBe("0.01");
    expect(want().value).toBe("19.8");
  });

  it("keeps the run on screen when the quote lapses while asking", async () => {
    postSwapRequest.mockImplementation(() => new Promise(() => undefined));
    mount([signer]);
    await flush(0);
    typeIn(give(), "0.01");
    fireEvent.click(mainButton());
    listQuotes.mockResolvedValue([]);
    await flush(120_000);
    const button = screen.getByTestId("post-swap-at-maker");
    expect(button.textContent).toBe("Asking the QuantaSwap maker…");
    expect(screen.queryByText("Lock now")).toBeNull();
  });
});

describe("Post card at the maker's price, the short cooldown", () => {
  it("names the pause after this browser released a take with that maker", async () => {
    postSwapRequest.mockImplementation((request) => {
      const ids = deriveSwapRequestIds(request);
      return Promise.resolve({ requestDigest: ids.requestDigest, orderId: ids.orderId });
    });
    getOrder.mockRejectedValue(new OrderGoneError("none"));
    // The maker keeps publishing fresh quotes: it is online and quiet.
    let nonce = 0x50;
    listQuotes.mockImplementation(() => {
      nonce += 1;
      return Promise.resolve([
        signedQuote({
          key,
          issuedAt: NOW + Math.floor(performance.now() / 1000),
          nonceByte: nonce,
        }),
      ]);
    });
    rememberMadeToSizeTake("earlier-order", signer.qrl, QRL_ACCOUNT);
    noteTakeReleased("earlier-order");
    mount([signer]);
    await flush(0);
    typeIn(give(), "0.01");
    await act(async () => {
      fireEvent.click(mainButton());
      await vi.advanceTimersByTimeAsync(31_000);
    });
    const status = screen.getByRole("status").textContent ?? "";
    expect(status).toBe(
      "You cancelled a swap a few minutes ago, so the QuantaSwap maker is not taking requests from this wallet for now. Try again later.",
    );
  });
});
