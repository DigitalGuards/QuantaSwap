import { useEffect, useState } from "react";
import type { LegKey } from "@/config";
import { getNativeBalance } from "@/lib/htlc";

/** Re-check interval when a connected address reads zero balance, so funding
 *  the wallet clears zero-balance guidance automatically. */
export const ZERO_BALANCE_POLL_MS = 15_000;

/**
 * Native gas-coin balance of `address` on `leg`, or null when disconnected,
 * loading, or unreadable. Advisory only: a failed RPC read stays null so an
 * RPC outage never blocks a funded wallet. When the chain confirms a zero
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
    const readKey = `${leg}:${address}`;
    let alive = true;
    void getNativeBalance(leg, address).then(
      (value) => {
        if (!alive) return;
        setReading((prev) =>
          prev !== null && prev.key === readKey && prev.value === value
            ? prev
            : { key: readKey, value },
        );
      },
      () => undefined,
    );
    return () => {
      alive = false;
    };
  }, [leg, address]);

  const confirmedZero = key !== null && reading?.key === key && reading.value === 0n;

  useEffect(() => {
    if (!confirmedZero || address === null || pollWhenZeroMs <= 0) {
      return undefined;
    }
    const readKey = `${leg}:${address}`;
    let alive = true;
    let running = false;
    const poll = () => {
      if (running) return;
      running = true;
      void getNativeBalance(leg, address)
        .then(
          (value) => {
            if (!alive) return;
            setReading((prev) =>
              prev !== null && prev.key === readKey && prev.value === value
                ? prev
                : { key: readKey, value },
            );
          },
          () => undefined,
        )
        .finally(() => {
          running = false;
        });
    };
    const timer = setInterval(poll, pollWhenZeroMs);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [confirmedZero, leg, address, pollWhenZeroMs]);

  return key !== null && reading?.key === key ? reading.value : null;
}
