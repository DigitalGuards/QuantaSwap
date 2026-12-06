// @vitest-environment jsdom
// Native gas-balance hook: reads once per (leg, address), fails open as null
// on RPC errors, and polls while confirmed zero until funds arrive.

import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LegKey } from "@/config";
import { InvalidAddressError } from "@/utils/guards";

const calls: string[] = [];
const answers: Record<string, bigint | Error> = {};

vi.mock("@/lib/htlc", () => ({
  getNativeBalance: vi.fn((leg: LegKey, address: string) => {
    const key = `${leg}:${address}`;
    calls.push(key);
    const next = answers[key];
    if (next instanceof Error) return Promise.reject(next);
    return Promise.resolve(next ?? 0n);
  }),
}));

const {
  BALANCE_RETRY_BASE_MS,
  BALANCE_RETRY_MAX_MS,
  ZERO_BALANCE_POLL_MS,
  balanceRetryDelayMs,
  useLegBalance,
} = await import("./useLegBalance");

const QRL_A = `Q${"a".repeat(128)}`;
const QRL_B = `Q${"b".repeat(128)}`;
const ETH_A = "0x1111111111111111111111111111111111111111";

beforeEach(() => {
  vi.useFakeTimers();
  calls.length = 0;
  for (const key of Object.keys(answers)) {
    Reflect.deleteProperty(answers, key);
  }
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("useLegBalance", () => {
  it("stays null without RPC traffic when disconnected", async () => {
    const { result } = renderHook(() => useLegBalance("qrl", null));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ZERO_BALANCE_POLL_MS * 2);
    });
    expect(result.current).toBeNull();
    expect(calls).toHaveLength(0);
  });

  it("reads once and does not poll when balance is positive", async () => {
    answers[`qrl:${QRL_A}`] = 10n ** 18n;
    const { result } = renderHook(() => useLegBalance("qrl", QRL_A));
    await act(async () => {
      await Promise.resolve();
    });
    expect(result.current).toBe(10n ** 18n);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ZERO_BALANCE_POLL_MS * 3);
    });
    expect(calls).toEqual([`qrl:${QRL_A}`]);
  });

  it("fails open as null on RPC error and tries again with a growing wait", async () => {
    answers[`eth:${ETH_A}`] = new Error("rpc down");
    const { result } = renderHook(() => useLegBalance("eth", ETH_A));
    await act(async () => {
      await Promise.resolve();
    });
    expect(result.current).toBeNull();
    expect(calls).toHaveLength(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(BALANCE_RETRY_BASE_MS - 1);
    });
    expect(calls).toHaveLength(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(calls).toHaveLength(2);
    // The second wait is twice as long as the first.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(BALANCE_RETRY_BASE_MS * 2 - 1);
    });
    expect(calls).toHaveLength(2);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(calls).toHaveLength(3);
    expect(result.current).toBeNull();
  });

  it("does not try again after an error no retry can cure, and still retries a network error", async () => {
    answers[`eth:${ETH_A}`] = new InvalidAddressError("Expected a 20-byte Ethereum address");
    answers[`qrl:${QRL_A}`] = new Error("rpc down");
    const bad = renderHook(() => useLegBalance("eth", ETH_A));
    const net = renderHook(() => useLegBalance("qrl", QRL_A));
    await act(async () => {
      await Promise.resolve();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(BALANCE_RETRY_MAX_MS * 3);
    });
    expect(calls.filter((c) => c === `eth:${ETH_A}`)).toHaveLength(1);
    expect(calls.filter((c) => c === `qrl:${QRL_A}`).length).toBeGreaterThan(2);
    expect(bad.result.current).toBeNull();
    expect(net.result.current).toBeNull();
  });

  it("caps the wait between tries of a failing read", () => {
    expect(balanceRetryDelayMs(1)).toBe(BALANCE_RETRY_BASE_MS);
    expect(balanceRetryDelayMs(2)).toBe(BALANCE_RETRY_BASE_MS * 2);
    expect(balanceRetryDelayMs(40)).toBe(BALANCE_RETRY_MAX_MS);
  });

  it("shows the balance once a retry succeeds and stops reading when it is positive", async () => {
    answers[`eth:${ETH_A}`] = new Error("rpc down");
    const { result } = renderHook(() => useLegBalance("eth", ETH_A));
    await act(async () => {
      await Promise.resolve();
    });
    answers[`eth:${ETH_A}`] = 5n;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(BALANCE_RETRY_BASE_MS);
    });
    expect(result.current).toBe(5n);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(BALANCE_RETRY_MAX_MS * 2);
    });
    expect(calls).toHaveLength(2);
  });

  it("reads again when the page becomes visible after a failed read", async () => {
    answers[`eth:${ETH_A}`] = new Error("rpc down");
    const { result } = renderHook(() => useLegBalance("eth", ETH_A));
    await act(async () => {
      await Promise.resolve();
    });
    expect(calls).toHaveLength(1);
    answers[`eth:${ETH_A}`] = 7n;
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
      await Promise.resolve();
    });
    expect(calls).toHaveLength(2);
    expect(result.current).toBe(7n);
  });

  it("leaves a positive balance alone when the page becomes visible", async () => {
    answers[`qrl:${QRL_A}`] = 10n;
    renderHook(() => useLegBalance("qrl", QRL_A));
    await act(async () => {
      await Promise.resolve();
    });
    document.dispatchEvent(new Event("visibilitychange"));
    expect(calls).toHaveLength(1);
  });

  it("stops reading after unmount while a retry is pending", async () => {
    answers[`qrl:${QRL_A}`] = new Error("rpc down");
    const { unmount } = renderHook(() => useLegBalance("qrl", QRL_A));
    await act(async () => {
      await Promise.resolve();
    });
    expect(calls).toHaveLength(1);
    unmount();
    await vi.advanceTimersByTimeAsync(BALANCE_RETRY_MAX_MS * 2);
    expect(calls).toHaveLength(1);
  });

  it("stops polling after unmount while a zero poll is pending", async () => {
    answers[`qrl:${QRL_A}`] = 0n;
    const { unmount } = renderHook(() => useLegBalance("qrl", QRL_A));
    await act(async () => {
      await Promise.resolve();
    });
    expect(vi.getTimerCount()).toBe(1);
    unmount();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(ZERO_BALANCE_POLL_MS * 2);
    expect(calls).toHaveLength(1);
  });

  it("removes its visibility listener on unmount while the balance reads zero", async () => {
    const add = vi.spyOn(document, "addEventListener");
    const remove = vi.spyOn(document, "removeEventListener");
    answers[`qrl:${QRL_A}`] = 0n;
    const { unmount } = renderHook(() => useLegBalance("qrl", QRL_A));
    await act(async () => {
      await Promise.resolve();
    });
    const added = add.mock.calls.filter(([type]) => type === "visibilitychange");
    expect(added).toHaveLength(1);
    unmount();
    const removed = remove.mock.calls.filter(([type]) => type === "visibilitychange");
    expect(removed).toHaveLength(1);
    expect(removed[0]?.[1]).toBe(added[0]?.[1]);
    add.mockRestore();
    remove.mockRestore();
  });

  it("clears a stale zero within one zero poll after a long outage", async () => {
    answers[`qrl:${QRL_A}`] = 0n;
    const { result } = renderHook(() => useLegBalance("qrl", QRL_A));
    await act(async () => {
      await Promise.resolve();
    });
    expect(result.current).toBe(0n);
    answers[`qrl:${QRL_A}`] = new Error("rpc down");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(138_000);
    });
    expect(result.current).toBe(0n);
    answers[`qrl:${QRL_A}`] = 5n * 10n ** 17n;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ZERO_BALANCE_POLL_MS);
    });
    expect(result.current).toBe(5n * 10n ** 17n);
  });

  it("polls while confirmed zero and stops once funds arrive", async () => {
    answers[`qrl:${QRL_A}`] = 0n;
    const { result } = renderHook(() => useLegBalance("qrl", QRL_A));
    await act(async () => {
      await Promise.resolve();
    });
    expect(result.current).toBe(0n);

    answers[`qrl:${QRL_A}`] = 5n * 10n ** 17n;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ZERO_BALANCE_POLL_MS);
    });
    expect(result.current).toBe(5n * 10n ** 17n);
    const countAfterFunded = calls.length;

    await act(async () => {
      await vi.advanceTimersByTimeAsync(ZERO_BALANCE_POLL_MS * 3);
    });
    expect(calls).toHaveLength(countAfterFunded);
  });

  it("clears stale balance immediately when switching accounts", async () => {
    answers[`qrl:${QRL_A}`] = 0n;
    answers[`qrl:${QRL_B}`] = 2n * 10n ** 18n;
    const { result, rerender } = renderHook(({ addr }) => useLegBalance("qrl", addr), {
      initialProps: { addr: QRL_A },
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(result.current).toBe(0n);

    rerender({ addr: QRL_B });
    expect(result.current).toBeNull();
    await act(async () => {
      await Promise.resolve();
    });
    expect(result.current).toBe(2n * 10n ** 18n);
  });
});
