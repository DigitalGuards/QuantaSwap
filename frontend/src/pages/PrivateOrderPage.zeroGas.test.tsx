// @vitest-environment jsdom
// PrivateOrderPage empty-address UX: taking a private swap with 0 native
// balance on the receive leg shows clear sponsoring guidance and stays enabled,
// while 0 native balance on the pay leg blocks taking cleanly.

import { cleanup, render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LegKey } from "@/config";
import type { OrderView } from "@/lib/orderbook";
import type { useEthWallet } from "@/hooks/useEthWallet";
import type { useQrlWallet } from "@/hooks/useQrlWallet";
import { hexToQ } from "@/lib/htlc";

const MAKER_ETH = "0x1111111111111111111111111111111111111111";
const TAKER_ETH = "0x2222222222222222222222222222222222222222";
const MAKER_QRL = hexToQ(`0x${"aa".repeat(64)}`);
const TAKER_QRL = hexToQ(`0x${"bb".repeat(64)}`);

const balances: Record<LegKey, bigint> = {
  eth: 10n ** 18n,
  qrl: 0n,
};

const currentOrder: { value: OrderView } = {
  value: {
    id: "priv-1",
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
    visibility: "private",
  },
};

vi.mock("@/lib/htlc", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/htlc")>();
  return {
    ...actual,
    getNativeBalance: vi.fn((leg: LegKey) => Promise.resolve(balances[leg])),
  };
});

vi.mock("@/lib/orderbook", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/orderbook")>();
  return {
    ...actual,
    getOrder: vi.fn(() => Promise.resolve(currentOrder.value)),
  };
});

const { PrivateOrderPage } = await import("./PrivateOrderPage");

const makeEthWallet = (): ReturnType<typeof useEthWallet> => ({
  providers: [],
  account: TAKER_ETH,
  connect: vi.fn().mockResolvedValue(undefined),
  connectMetaMask: vi.fn().mockResolvedValue(undefined),
  connectWalletConnect: vi.fn().mockResolvedValue(undefined),
  walletConnectAvailable: false,
  disconnect: vi.fn().mockResolvedValue(undefined),
  ensureSepolia: vi.fn().mockResolvedValue(undefined),
  browserProvider: null,
  walletName: null,
  approvalWallet: null,
  approvalPending: false,
  error: null,
  pickerOpen: false,
  openPicker: vi.fn(),
  closePicker: vi.fn(),
  pendingId: null,
});

const makeQrlWallet = (): ReturnType<typeof useQrlWallet> => ({
  status: "connected",
  statusDetail: "connected",
  account: TAKER_QRL,
  uri: null,
  error: null,
  wallets: [],
  pickerOpen: false,
  kind: "extension",
  rdns: "com.qrlwallet.extension",
  approvalWallet: null,
  approvalPending: false,
  connect: vi.fn(),
  closePicker: vi.fn(),
  connectWallet: vi.fn().mockResolvedValue(undefined),
  newConnection: vi.fn().mockResolvedValue(undefined),
  cancelPairing: vi.fn(),
  disconnect: vi.fn().mockResolvedValue(undefined),
  request: vi.fn().mockResolvedValue(undefined),
});

const SHARE_TOKEN = "ab".repeat(32);

const renderPage = () =>
  render(
    <MemoryRouter initialEntries={[`/o/priv-1#k=${SHARE_TOKEN}`]}>
      <Routes>
        <Route
          path="/o/:id"
          element={
            <PrivateOrderPage
              eth={makeEthWallet()}
              qrl={makeQrlWallet()}
              swap={null}
              setSwap={vi.fn()}
            />
          }
        />
      </Routes>
    </MemoryRouter>,
  );

beforeEach(() => {
  balances.eth = 10n ** 18n;
  balances.qrl = 0n;
  currentOrder.value = { ...currentOrder.value, direction: "qrl->eth" };
});

afterEach(() => {
  cleanup();
});

describe("PrivateOrderPage zero-balance guidance", () => {
  it("explains maker sponsoring and stays enabled when receiving Quanta on an empty QRL address", async () => {
    renderPage();

    const note = await screen.findByTestId("private-empty-receive-note");
    expect(note.textContent).toContain("holds 0 Quanta");
    expect(note.textContent).toContain("maker can submit the final Quanta payout for you");
    const button = screen.getByRole("button", { name: "Take this swap" });
    expect(button.hasAttribute("disabled")).toBe(false);
  });

  it("blocks taking when the pay leg holds confirmed 0 balance", async () => {
    currentOrder.value = { ...currentOrder.value, direction: "eth->qrl" };
    renderPage();

    const warning = await screen.findByTestId("private-zero-pay-warning");
    expect(warning.textContent).toContain("requires locking Quanta");
    const button = screen.getByRole("button", { name: "Take this swap" });
    expect(button.hasAttribute("disabled")).toBe(true);
  });
});
