// @vitest-environment jsdom
// Posting an order as maker requires gas on both chains (give leg to lock and
// receive leg to claim and reveal the secret). Confirmed zero balance blocks
// posting with clear guidance; RPC errors fail open.

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { BrowserProvider } from "ethers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LegKey } from "@/config";
import { hexToQ } from "@/lib/htlc";

const ETH_ACCOUNT = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const QRL_ACCOUNT = hexToQ(`0x${"ab".repeat(64)}`);

const balances: Record<LegKey, bigint | Error> = {
  eth: 10n ** 18n,
  qrl: 10n ** 18n,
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

const { PostOrderCard } = await import("./PostOrderCard");

const renderCard = () => {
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
      onPosted={vi.fn()}
    />,
  );
};

const fillAmounts = () => {
  const [from, to] = screen.getAllByRole("textbox");
  if (from === undefined || to === undefined) throw new Error("amount inputs missing");
  fireEvent.change(from, { target: { value: "1" } });
  fireEvent.change(to, { target: { value: "5" } });
};

beforeEach(() => {
  localStorage.clear();
  balances.eth = 10n ** 18n;
  balances.qrl = 10n ** 18n;
});

afterEach(() => {
  cleanup();
  localStorage.clear();
});

describe("PostOrderCard zero-balance guards", () => {
  it("blocks posting an eth->qrl order when the QRL wallet holds 0 Quanta and points to asks", async () => {
    balances.qrl = 0n;
    renderCard();
    fillAmounts();

    const warning = await screen.findByTestId("post-zero-gas-warning");
    expect(warning.textContent).toContain("Posting needs Quanta for fees");
    expect(warning.textContent).toContain("take an ask from the order book");
    const button = screen.getByRole("button", { name: /Quanta needed for fees to post/ });
    expect(button.hasAttribute("disabled")).toBe(true);
  });

  it("blocks posting a qrl->eth order when the Ethereum wallet holds 0 ETH", async () => {
    balances.eth = 0n;
    renderCard();
    fireEvent.click(screen.getByRole("button", { name: "switch direction" }));
    fillAmounts();

    const warning = await screen.findByTestId("post-zero-gas-warning");
    expect(warning.textContent).toContain("Posting needs ETH for fees");
    expect(warning.textContent).toContain("take a bid from the order book");
    const button = screen.getByRole("button", { name: /ETH needed for fees to post/ });
    expect(button.hasAttribute("disabled")).toBe(true);
  });

  it("shows a combined fee warning when both connected wallets hold 0 balance", async () => {
    balances.eth = 0n;
    balances.qrl = 0n;
    renderCard();
    fillAmounts();

    const warning = await screen.findByTestId("post-zero-gas-warning");
    expect(warning.textContent).toContain(
      "Posting needs ETH and Quanta for fees. Add a little of each, or take an order from the book.",
    );
    const button = screen.getByRole("button", { name: /Need fees on both networks to post/ });
    expect(button.hasAttribute("disabled")).toBe(true);
  });

  it("fails open when balance RPC reads fail", async () => {
    balances.eth = new Error("offline");
    balances.qrl = new Error("offline");
    renderCard();
    fillAmounts();

    await waitFor(() => {
      const button = screen.getByRole("button", { name: /Lock and post order/ });
      expect(button.hasAttribute("disabled")).toBe(false);
    });
    expect(screen.queryByTestId("post-zero-gas-warning")).toBeNull();
  });

  it("allows posting when both wallets hold positive native balances", async () => {
    renderCard();
    fillAmounts();

    await waitFor(() => {
      const button = screen.getByRole("button", { name: /Lock and post order/ });
      expect(button.hasAttribute("disabled")).toBe(false);
    });
    expect(screen.queryByTestId("post-zero-gas-warning")).toBeNull();
  });
});
