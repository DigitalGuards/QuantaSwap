// @vitest-environment jsdom
// The taker's waiting card for a request sent on the QRL chain.

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ActiveSwap } from "@/lib/activeSwap";
import type { ChainAnswer } from "@/lib/chainTake";

const answers: (ChainAnswer | Error)[] = [];
const saveActiveSwap = vi.fn();

vi.mock("@/lib/activeSwap", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/activeSwap")>();
  return {
    ...actual,
    saveActiveSwap: (swap: ActiveSwap): void => {
      saveActiveSwap(swap);
    },
  };
});

vi.mock("@/lib/chainTake", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/chainTake")>();
  class ChainAnswerReader {
    poll(): Promise<ChainAnswer> {
      const next = answers.length > 1 ? answers.shift() : answers[0];
      if (next === undefined) return Promise.resolve({ kind: "waiting" });
      return next instanceof Error ? Promise.reject(next) : Promise.resolve(next);
    }
  }
  return { ...actual, ChainAnswerReader };
});

const { ChainAwaitFill } = await import("./ChainAwaitFill");

const TX = `0x${"ab".repeat(64)}`;
const SWAP: ActiveSwap = {
  role: "taker",
  termsBindingVersion: 1,
  orderId: "01".repeat(32),
  takerToken: null,
  direction: "eth->qrl",
  ethAsset: "ETH",
  fromAmount: "50000000000000000",
  toAmount: "100000000000000000000",
  makerEthAccount: "0x1111111111111111111111111111111111111111",
  makerQrlAccount: `Q${"c".repeat(128)}`,
  takerEthAccount: "0x2222222222222222222222222222222222222222",
  takerQrlAccount: `Q${"d".repeat(128)}`,
  preimage: null,
  hashlock: null,
  initiatorTimeout: null,
  responderTimeout: null,
  createdAt: 1_800_000_000,
  chainTake: {
    registry: `Q${"ab".repeat(64)}`,
    maker: `Q${"c".repeat(128)}`,
    orderId: `0x${"01".repeat(32)}`,
    orderBytes: "0x51",
    intentBytes: "0x52",
    intentId: `0x${"02".repeat(32)}`,
    intentIssuedAt: 1_800_000_000,
    intentExpiresAt: 1_800_000_120,
    releaseSecret: `0x${"03".repeat(32)}`,
    fromBlock: 3684,
    txHash: TX,
  },
};

// The request expires at 1_800_000_120; the reader waits for an answer until
// 60 s later, and a fill could be locked against until 900 s after expiry.
const ANSWER_ENDS_AT = 1_800_000_180;
const LATEST_LEAVE_AT = 1_800_001_020;
const FOR_GOOD = "Leaving ends this match for good. The maker can post a new order.";
const leave = () => screen.getByRole("button", { name: "Leave" });

beforeEach(() => {
  answers.length = 0;
  saveActiveSwap.mockClear();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime((ANSWER_ENDS_AT - 95) * 1000);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("ChainAwaitFill", () => {
  it("waits for the maker's answer, links the request and keeps Leave closed", async () => {
    const onAbort = vi.fn();
    render(<ChainAwaitFill swap={SWAP} onReady={vi.fn()} onAbort={onAbort} />);
    expect(screen.getByText("Request sent on QRL chain")).toBeTruthy();
    expect(
      screen.getByText(
        "Waiting for the maker to answer your request on the QRL chain. Before you can lock anything, this browser checks the maker's answer, your request and the deadlines.",
      ),
    ).toBeTruthy();
    expect(screen.getByRole("link").getAttribute("href")).toBe(`https://shorscan.com/tx/${TX}`);
    expect(
      screen.getByText(
        "This page waits 1:35 more for the maker's answer. An answer locks the maker's funds for you, so you cannot leave yet. If none comes, this page ends the request after checking the QRL chain.",
      ),
    ).toBeTruthy();
    expect(screen.queryByText(FOR_GOOD)).toBeNull();
    expect(leave().hasAttribute("disabled")).toBe(true);
    fireEvent.click(leave());
    await act(async () => {
      await Promise.resolve();
    });
    expect(onAbort).not.toHaveBeenCalled();
  });

  it("keeps Leave closed past the answer window while the reader finds no answer yet", async () => {
    vi.setSystemTime((ANSWER_ENDS_AT + 5) * 1000);
    const onAbort = vi.fn();
    render(<ChainAwaitFill swap={SWAP} onReady={vi.fn()} onAbort={onAbort} />);
    await act(async () => {
      await Promise.resolve();
    });
    expect(
      screen.getByText(
        "Checking the QRL chain for the maker's answer. If there is none, this page ends the request by itself, at the latest in about 3:55.",
      ),
    ).toBeTruthy();
    expect(screen.queryByText(FOR_GOOD)).toBeNull();
    expect(leave().hasAttribute("disabled")).toBe(true);
    expect(onAbort).not.toHaveBeenCalled();
  });

  it("moves from the countdown to the chain check when the answer window ends", async () => {
    vi.setSystemTime((ANSWER_ENDS_AT - 1) * 1000);
    render(<ChainAwaitFill swap={SWAP} onReady={vi.fn()} onAbort={vi.fn()} />);
    expect(screen.getByText(/^This page waits 0:01 more for the maker's answer\./)).toBeTruthy();
    vi.setSystemTime((ANSWER_ENDS_AT + 1) * 1000);
    await screen.findByText(
      "Checking the QRL chain for the maker's answer. If there is none, this page ends the request by itself, at the latest in about 3:59.",
      undefined,
      { timeout: 3000 },
    );
    expect(leave().hasAttribute("disabled")).toBe(true);
  });

  it("names the latest leave time while the chain cannot be read", async () => {
    vi.setSystemTime((LATEST_LEAVE_AT - 30) * 1000);
    answers.push(new Error("node down"));
    render(<ChainAwaitFill swap={SWAP} onReady={vi.fn()} onAbort={vi.fn()} />);
    await screen.findByText(
      "You cannot leave until this page has checked the QRL chain for the maker's answer. If the chain stays unreadable, you can leave in 0:30.",
    );
    expect(screen.queryByText(FOR_GOOD)).toBeNull();
    expect(leave().hasAttribute("disabled")).toBe(true);
  });

  it("opens Leave once no fill of the request could still be locked against", async () => {
    vi.setSystemTime(LATEST_LEAVE_AT * 1000);
    answers.push(new Error("node down"));
    const onAbort = vi.fn();
    render(<ChainAwaitFill swap={SWAP} onReady={vi.fn()} onAbort={onAbort} />);
    await screen.findByText("The QRL chain could not be read just now. This page tries again.");
    expect(screen.getByText(FOR_GOOD)).toBeTruthy();
    expect(leave().hasAttribute("disabled")).toBe(false);
    fireEvent.click(leave());
    expect(onAbort).toHaveBeenCalledWith(null);
  });

  it("saves and hands over the swap once the maker's fill checks out", async () => {
    const ready = { ...SWAP, hashlock: `0x${"a7".repeat(32)}` };
    answers.push({ kind: "ready", swap: ready });
    const onReady = vi.fn();
    render(<ChainAwaitFill swap={SWAP} onReady={onReady} onAbort={vi.fn()} />);
    expect(leave().hasAttribute("disabled")).toBe(true);
    await waitFor(() => expect(onReady).toHaveBeenCalledWith(ready));
    expect(saveActiveSwap).toHaveBeenCalledWith(ready);
  });

  it("ends with the reason when the request finds no answer", async () => {
    answers.push({ kind: "abort", reason: "Your request expired before the maker picked it." });
    const onAbort = vi.fn();
    render(<ChainAwaitFill swap={SWAP} onReady={vi.fn()} onAbort={onAbort} />);
    await waitFor(() =>
      expect(onAbort).toHaveBeenCalledWith("Your request expired before the maker picked it."),
    );
  });

  it("says so when the chain cannot be read, and keeps waiting", async () => {
    answers.push(new Error("node down"));
    const onAbort = vi.fn();
    render(<ChainAwaitFill swap={SWAP} onReady={vi.fn()} onAbort={onAbort} />);
    await screen.findByText("The QRL chain could not be read just now. This page tries again.");
    expect(onAbort).not.toHaveBeenCalled();
  });
});
