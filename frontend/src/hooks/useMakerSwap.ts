// The made-to-size run behind "Swap at this price": post the request, read the
// private order the maker signs for it, check it field by field, then take it
// with the shared take helper (contract section 6). Shared by the Post card and
// the Swap card, so both run the same steps and say the same things.

import { useEffect, useRef, useState } from "react";
import type { QuoteSigner } from "@/config";
import { saveActiveSwap, type ActiveSwap } from "@/lib/activeSwap";
import { authenticateOrder, fetchOrderRaw, postSwapRequest } from "@/lib/orderbook";
import { deriveSwapRequestIds, orderSigningSchemeForWallet } from "@/lib/orderSigning";
import type { SwapPlan } from "@/lib/madeToSizePricing";
import { quoteFor, type TrustedQuote } from "@/lib/quoteBook";
import { runSwapRequest, type RequestOutcome } from "@/lib/swapRequestFlow";
import { takeSignedOrder } from "@/components/signedOrderFlow";
import { errorMessage } from "@/utils/errorMessage";
import { earlyReleaseCooldownEnds, rememberMadeToSizeTake } from "@/lib/madeToSizeMemo";

const clockText = (ms: number): string =>
  new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

export type MakerSwapStatus =
  | { kind: "idle" }
  | { kind: "asking" }
  | { kind: "taking" }
  | { kind: "text"; text: string }
  | { kind: "price-changed" };

export interface MakerSwapArgs {
  signer: QuoteSigner | null;
  /** The newest verified quotes, for the price-changed check after an await. */
  quotes: readonly TrustedQuote[];
  ethAccount: string | null;
  qrlAccount: string | null;
  qrlRequest: (args: { method: string; params?: unknown[] }) => Promise<unknown>;
  qrlWalletRdns: string | null;
  /** Taking is disabled while the user has an order or swap of their own. */
  takeDisabled: boolean;
  onTaken: (swap: ActiveSwap) => void;
  /** Reports whether a run is asking or taking, so the page can hold other takes. */
  onBusyChange?: ((busy: boolean) => void) | undefined;
  /** The signer's own clock and quote age, by the signer's QRL account. A run
   *  reads the clock of the signer it started with, whatever the page shows later. */
  makerNow: (signerQrl: string, monoMs: number) => number | null;
  quoteAgeMs: (signerQrl: string, monoMs: number) => number | null;
  /** Called on a price change with what was sent, before the notice shows. */
  onPriceChanged?: ((sent: SwapPlan) => void) | undefined;
}

export interface MakerSwap {
  status: MakerSwapStatus;
  busy: boolean;
  /** True while a run is in flight, readable from event handlers. */
  isBusy: () => boolean;
  clearStatus: () => void;
  start: (plan: SwapPlan, quote: TrustedQuote, payout: "self" | "sponsored") => void;
}

const OFFLINE_AFTER_MS = 20_000;

const randomNonce = (): string => {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return `0x${Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")}`;
};

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export function useMakerSwap(args: MakerSwapArgs): MakerSwap {
  const { signer, ethAccount, qrlAccount, qrlRequest, qrlWalletRdns, onTaken, onBusyChange } = args;
  const [status, setStatus] = useState<MakerSwapStatus>({ kind: "idle" });
  const busyRef = useRef(false);
  // The newest values, for code that runs after an await.
  const latest = useRef(args);
  latest.current = args;
  // The run in flight: a run that outlived its place on the page ends
  // silently, with no prompt, no save and no callback.
  const runRef = useRef<{ left: boolean } | null>(null);
  useEffect(
    () => () => {
      if (runRef.current !== null) runRef.current.left = true;
    },
    [],
  );

  const busy = status.kind === "asking" || status.kind === "taking";
  useEffect(() => {
    onBusyChange?.(busy);
    return () => onBusyChange?.(false);
  }, [busy, onBusyChange]);

  const signingScheme = orderSigningSchemeForWallet(qrlWalletRdns);

  const outcomeStatus = (
    runSigner: QuoteSigner,
    outcome: RequestOutcome,
    sent: SwapPlan,
    sentQuote: TrustedQuote,
  ): MakerSwapStatus => {
    const label = runSigner.label;
    switch (outcome.kind) {
      case "price-changed": {
        const current = latest.current;
        const next = quoteFor(current.quotes, runSigner.id, sent.asset);
        if (next === null || next.verified.quoteDigest === sentQuote.verified.quoteDigest) {
          return { kind: "text", text: `${label} is offline.` };
        }
        current.onPriceChanged?.(sent);
        return { kind: "price-changed" };
      }
      case "offline":
        return { kind: "text", text: `${label} is offline.` };
      case "no-answer": {
        // A take this browser released before the maker locked puts the
        // wallet on the maker's short cooldown; say so with its end time.
        const taker = latest.current.qrlAccount;
        const ends = taker === null ? null : earlyReleaseCooldownEnds(runSigner.qrl, taker);
        if (ends !== null) {
          return {
            kind: "text",
            text: `You cancelled a swap a few minutes ago. The ${label} takes new requests from this wallet again after ${clockText(ends)}.`,
          };
        }
        return {
          kind: "text",
          text: `${label} did not answer. Nothing was signed and nothing moved.`,
        };
      }
      case "busy":
        return {
          kind: "text",
          text: outcome.pending
            ? "A request from this network is still waiting. Try again in half a minute."
            : "Too many requests from this network. Try again later.",
        };
      case "book-down":
      case "refused":
        return {
          kind: "text",
          text: "The order book could not take the request. Nothing was signed and nothing moved.",
        };
      case "stopped":
        return { kind: "idle" };
      case "mismatch":
      case "order":
        return { kind: "text", text: "The answer did not match the request. Nothing was signed." };
    }
  };

  const run = async (
    plan: SwapPlan,
    quote: TrustedQuote,
    payout: "self" | "sponsored",
  ): Promise<void> => {
    if (busyRef.current || signer === null || !ethAccount || !qrlAccount) return;
    if (signingScheme === null) return;
    busyRef.current = true;
    const runSigner = signer;
    const handle = { left: false };
    runRef.current = handle;
    // A run ends silently once its place has left the page or another take has begun.
    const stop = () => handle.left || latest.current.takeDisabled;
    setStatus({ kind: "asking" });
    const taker = { takerEthAccount: ethAccount, takerQrlAccount: qrlAccount };
    const clockNow = (): number => {
      const now = latest.current.makerNow(runSigner.qrl, performance.now());
      if (now === null) throw new Error("no quote clock");
      return now;
    };
    try {
      const outcome = await runSwapRequest(
        {
          post: postSwapRequest,
          fetchOrder: fetchOrderRaw,
          authenticate: authenticateOrder,
          stop,
          makerNow: clockNow,
          mono: () => performance.now(),
          sleep,
          nonce: randomNonce,
          signerFresh: () =>
            (latest.current.quoteAgeMs(runSigner.qrl, performance.now()) ?? Infinity) <
            OFFLINE_AFTER_MS,
        },
        { plan, quote: quote.verified, taker, payout },
      );
      if (outcome.kind === "stopped" || stop()) {
        if (!handle.left) setStatus({ kind: "idle" });
        return;
      }
      if (outcome.kind !== "order") {
        setStatus(outcomeStatus(runSigner, outcome, plan, quote));
        return;
      }
      setStatus({ kind: "taking" });
      const held: { swap: ActiveSwap | null } = { swap: null };
      try {
        const swapRecord = await takeSignedOrder({
          order: outcome.order,
          asset: plan.asset,
          taker,
          signingScheme,
          walletRdns: qrlWalletRdns,
          request: qrlRequest,
          now: clockNow(),
          shareToken: deriveSwapRequestIds(outcome.request).shareToken,
          onRecovery: (record) => {
            held.swap = record;
            saveActiveSwap(record);
            if (record.orderId !== null) {
              rememberMadeToSizeTake(record.orderId, runSigner.qrl, taker.takerQrlAccount);
            }
          },
        });
        onTaken(swapRecord);
      } catch (error) {
        if (held.swap !== null) {
          onTaken(held.swap);
          return;
        }
        if (!handle.left) setStatus({ kind: "text", text: errorMessage(error) });
      }
    } finally {
      busyRef.current = false;
    }
  };

  return {
    status,
    busy,
    isBusy: () => busyRef.current,
    clearStatus: () => setStatus({ kind: "idle" }),
    start: (plan, quote, payout) => {
      if (busyRef.current || latest.current.takeDisabled) return;
      void run(plan, quote, payout);
    },
  };
}
