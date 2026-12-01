// @vitest-environment jsdom
// Native gas-balance hook: reads once per (leg, address), fails open as null
// on RPC errors, and polls while confirmed zero until funds arrive.

import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LegKey } from "@/config";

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

const { useLegBalance, ZERO_BALANCE_POLL_MS } = await import("./useLegBalance");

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

  it("fails open as null on RPC error without polling", async () => {
    answers[`eth:${ETH_A}`] = new Error("rpc down");
    const { result } = renderHook(() => useLegBalance("eth", ETH_A));
    await act(async () => {
      await Promise.resolve();
    });
    expect(result.current).toBeNull();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ZERO_BALANCE_POLL_MS * 2);
    });
    expect(calls).toEqual([`eth:${ETH_A}`]);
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
