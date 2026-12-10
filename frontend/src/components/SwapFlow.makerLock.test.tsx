// @vitest-environment jsdom
// The maker's lock while it waits for a block: the order book reports the
// broadcast hash, and the taker's step 1 links it as pending until the chain
// shows the lock. The chain read stays the only gate for the taker's lock.

import { act, cleanup, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { legByKey } from "@/config";
import type { LegState, SwapEvent } from "@/lib/htlc";
import type { ActiveSwap } from "@/lib/activeSwap";
import type { LockSentView } from "@/lib/orderbook";

const MAKER_ETH = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const TAKER_ETH = "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const MAKER_QRL = `Q${"c".repeat(128)}`;
const TAKER_QRL = `Q${"d".repeat(128)}`;
const HASHLOCK = `0x${"12".repeat(32)}`;
const PREIMAGE = `0x${"34".repeat(32)}`;
const NOW = Math.floor(Date.now() / 1000);
const ETH_AMOUNT = 10n ** 18n;
const QRL_AMOUNT = 5n * 10n ** 18n;
/** The maker's broadcast QRL lock, as the book reports it. */
const PENDING = `0x${"5a".repeat(64)}`;
/** The lock transaction the chain's events name once it is mined. */
const CONFIRMED = `0x${"6b".repeat(64)}`;
const PENDING_TEXT = "view pending transaction on explorer";
const CONFIRMED_TEXT = "view transaction on explorer";

/** Per-leg on-chain status: 0 none, 1 open, 2 claimed, 3 refunded. */
const legStatus: Record<"eth" | "qrl", LegState["status"]> = { eth: 0, qrl: 0 };
const book: { lockSent: LockSentView | null } = { lockSent: null };

vi.mock("@/lib/htlc", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/htlc")>();
  // qrl->eth: the maker locks Quanta first, the taker answers with ETH.
  const stateFor = (leg: "eth" | "qrl"): LegState => {
    const qrl = leg === "qrl";
    return {
      status: legStatus[leg],
      initiator: qrl ? `0x${MAKER_QRL.slice(1)}` : TAKER_ETH,
      recipient: qrl ? `0x${TAKER_QRL.slice(1)}` : MAKER_ETH,
      token: qrl ? actual.QRL_NATIVE_TOKEN : actual.NATIVE_TOKEN,
      amount: qrl ? QRL_AMOUNT : ETH_AMOUNT,
      timeout: NOW + (qrl ? 7200 : 3600),
      preimage: `0x${"0".repeat(64)}`,
    };
  };
  return {
    ...actual,
    getLegState: vi.fn((leg: "eth" | "qrl") => Promise.resolve(stateFor(leg))),
    getConfirmedLegState: vi.fn((leg: "eth" | "qrl") => Promise.resolve(stateFor(leg))),
    getSwapEvents: vi.fn((leg: "eth" | "qrl"): Promise<SwapEvent[]> =>
      Promise.resolve(
        leg === "qrl" && legStatus.qrl !== 0
          ? [{ kind: "locked", txHash: CONFIRMED, blockNumber: 7 }]
          : [],
      ),
    ),
    getChainClockReading: vi.fn(() =>
      Promise.resolve({ ageS: 1000, claimHeadS: Math.floor(Date.now() / 1000) }),
    ),
    readSwapCredit: vi.fn(() => Promise.resolve({ global: 0n, credited: 0n })),
  };
});

vi.mock("@/lib/orderbook", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/orderbook")>();
  return {
    ...actual,
    getOrder: vi.fn().mockRejectedValue(new Error("offline test")),
    getLockSent: vi.fn(() => Promise.resolve(book.lockSent)),
  };
});

const { SwapFlow } = await import("./SwapFlow");
const { getLockSent } = await import("@/lib/orderbook");
const lockSentCalls = () => vi.mocked(getLockSent).mock.calls;

const swap = (role: ActiveSwap["role"]): ActiveSwap => ({
  role,
  termsBindingVersion: 1,
  orderId: "order-1",
  takerToken: null,
  direction: "qrl->eth",
  ethAsset: "ETH",
  fromAmount: QRL_AMOUNT.toString(),
  toAmount: ETH_AMOUNT.toString(),
  makerEthAccount: MAKER_ETH,
  makerQrlAccount: MAKER_QRL,
  takerEthAccount: TAKER_ETH,
  takerQrlAccount: TAKER_QRL,
  preimage: role === "taker" ? null : PREIMAGE,
  hashlock: HASHLOCK,
  initiatorTimeout: NOW + 7200,
  responderTimeout: NOW + 3600,
  createdAt: NOW - 60,
  shareToken: "share-1",
  bookId: "book-1",
});

function renderFlow(role: ActiveSwap["role"]) {
  return render(
    <MemoryRouter>
      <SwapFlow
        swap={swap(role)}
        ethAccount={role === "taker" ? TAKER_ETH : MAKER_ETH}
        qrlAccount={role === "taker" ? TAKER_QRL : MAKER_QRL}
        browserProvider={null}
        ensureSepolia={vi.fn()}
        qrlRequest={vi.fn()}
        qrlTransport={null}
        onDiscard={vi.fn()}
      />
    </MemoryRouter>,
  );
}

const tick = (ms: number) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });

const linkNamed = (name: string): HTMLElement | null => screen.queryByRole("link", { name });

beforeEach(() => {
  vi.useFakeTimers();
  legStatus.eth = 0;
  legStatus.qrl = 0;
  book.lockSent = null;
  vi.clearAllMocks();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("the maker's broadcast lock", () => {
  it("links the reported hash as pending on the taker's step 1", async () => {
    book.lockSent = { leg: "qrl", txHash: PENDING, sentAt: NOW };
    renderFlow("taker");
    await tick(0);
    await tick(0);
    const link = linkNamed(PENDING_TEXT);
    expect(link).not.toBeNull();
    expect(link?.getAttribute("href")).toBe(`${legByKey("qrl").explorerTx}${PENDING}`);
    expect(linkNamed(CONFIRMED_TEXT)).toBeNull();
    // The book read carries the private order's share token to the order's
    // own book.
    expect(lockSentCalls()[0]).toEqual(["order-1", "share-1", "book-1"]);
    // Display only: the taker's lock waits for the chain.
    expect(screen.queryByRole("button", { name: /^Lock/ })).toBeNull();
    expect(screen.getAllByTestId("step-later")[0]?.textContent).toBe("Available after step 1.");
  });

  it("gives way to the confirmed link once the chain shows the lock, and stops asking", async () => {
    book.lockSent = { leg: "qrl", txHash: PENDING, sentAt: NOW };
    renderFlow("taker");
    await tick(0);
    await tick(0);
    expect(linkNamed(PENDING_TEXT)).not.toBeNull();
    legStatus.qrl = 1;
    await tick(5000);
    await tick(0);
    const link = linkNamed(CONFIRMED_TEXT);
    expect(link).not.toBeNull();
    expect(link?.getAttribute("href")).toBe(`${legByKey("qrl").explorerTx}${CONFIRMED}`);
    expect(linkNamed(PENDING_TEXT)).toBeNull();
    const asked = lockSentCalls().length;
    expect(asked).toBeGreaterThan(0);
    await tick(15_000);
    expect(lockSentCalls().length).toBe(asked);
  });

  it("shows no link while the book has no hash", async () => {
    renderFlow("taker");
    await tick(0);
    await tick(5000);
    expect(lockSentCalls().length).toBeGreaterThan(0);
    expect(linkNamed(PENDING_TEXT)).toBeNull();
    expect(linkNamed(CONFIRMED_TEXT)).toBeNull();
  });
});
