import { useEffect, useState } from "react";
import type { LegKey } from "@/config";
import { getNativeBalance } from "@/lib/htlc";
import { InvalidAddressError } from "@/utils/guards";

/** Re-check interval when a connected address reads zero balance, so funding
 *  the wallet clears zero-balance guidance automatically. */
export const ZERO_BALANCE_POLL_MS = 15_000;

/** First wait before a failed read is tried again; it doubles per failure. */
export const BALANCE_RETRY_BASE_MS = 2_000;
/** The longest wait between two tries of a failing read. */
export const BALANCE_RETRY_MAX_MS = 60_000;

/** Wait before the next try after `failures` failed reads in a row. */
export const balanceRetryDelayMs = (failures: number): number =>
  Math.min(BALANCE_RETRY_MAX_MS, BALANCE_RETRY_BASE_MS * 2 ** Math.max(0, failures - 1));

/**
 * Native gas-coin balance of `address` on `leg`, or null when disconnected,
 * loading, or unreadable. Advisory only: a failed RPC read stays null so an
 * RPC outage never blocks a funded wallet. A failed read is tried again with
 * a growing wait (capped), and a read runs whenever the page becomes visible
 * after a failure or a confirmed zero. When the chain confirms a zero
 * balance, polls on `pollWhenZeroMs` until funds arrive.
 */
export function useLegBalance(
  leg: LegKey,
  address: string | null,
  pollWhenZeroMs = ZERO_BALANCE_POLL_MS,
): bigint | null {
  const key = address === null ? null : `${leg}:${address}`;
  const [reading, setReading] = useState<{ key: string; value: bigint } | null>(null);

  useEffect(() => {
    if (address === null) return undefined;
    const account = address;
    const readKey = `${leg}:${account}`;
    let alive = true;
    let running = false;
    let failures = 0;
    let lastWasZero = false;
    // The last reading that succeeded was 0: while reads fail, the retry wait
    // stays within the zero poll, so a recovery shows up as fast as it would
    // on a poll. The old 0 stays in place through the outage.
    let lastGoodWasZero = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const schedule = (delayMs: number) => {
      if (timer !== undefined) clearTimeout(timer);
      timer = setTimeout(read, delayMs);
    };

    function read() {
      if (running || !alive) return;
      if (timer !== undefined) clearTimeout(timer);
      timer = undefined;
      running = true;
      void getNativeBalance(leg, account)
        .then(
          (value) => {
            if (!alive) return;
            failures = 0;
            lastWasZero = value === 0n;
            lastGoodWasZero = lastWasZero;
            setReading((prev) =>
              prev !== null && prev.key === readKey && prev.value === value
                ? prev
                : { key: readKey, value },
            );
          },
          (err: unknown) => {
            if (!alive) return;
            lastWasZero = false;
            // A malformed address stays malformed: no retry can cure it.
            if (err instanceof InvalidAddressError) return;
            failures += 1;
          },
        )
        .finally(() => {
          running = false;
          if (!alive) return;
          if (failures > 0) {
            const wait = balanceRetryDelayMs(failures);
            schedule(lastGoodWasZero && pollWhenZeroMs > 0 ? Math.min(wait, pollWhenZeroMs) : wait);
          } else if (lastWasZero && pollWhenZeroMs > 0) schedule(pollWhenZeroMs);
        });
    }

    const onVisible = () => {
      if (document.visibilityState !== "visible") return;
      if (failures > 0 || lastWasZero) read();
    };

    read();
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      alive = false;
      if (timer !== undefined) clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [leg, address, pollWhenZeroMs]);

  return key !== null && reading?.key === key ? reading.value : null;
}
