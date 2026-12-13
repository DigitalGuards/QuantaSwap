// Verdict derivation for the public /swap/<hashlock> permalink page.
// Pure over the two on-chain leg snapshots so the whole matrix is
// unit-testable; the page does the IO. A snapshot is null when its RPC
// could not be reached (fail closed into a partial verdict, never a
// confident one).

import { QRL_LEG } from "@/config";
import { SwapStatus, type LegState } from "./htlc";

export type LegSnapshot = LegState | null;

export interface SwapVerdict {
  headline: string;
  detail: string;
  tone: "success" | "pending" | "neutral" | "warn";
}

export const HASHLOCK_RE = /^0x[0-9a-fA-F]{64}$/;

const statusOf = (s: LegSnapshot): number | null => (s === null ? null : s.status);

export function deriveVerdict(qrl: LegSnapshot, eth: LegSnapshot): SwapVerdict {
  const a = statusOf(qrl);
  const b = statusOf(eth);

  if (a === null || b === null) {
    const down = a === null && b === null ? "either chain" : a === null ? QRL_LEG.name : "Sepolia";
    return {
      headline: "Status incomplete",
      detail: `Could not read ${down} right now; this page keeps retrying.`,
      tone: "neutral",
    };
  }

  const both = (s: number) => a === s && b === s;
  const has = (s: number) => a === s || b === s;

  if (both(SwapStatus.Claimed)) {
    return {
      headline: "The swap is complete",
      detail: "Both sides collected with the same code.",
      tone: "success",
    };
  }
  if (has(SwapStatus.Claimed) && has(SwapStatus.Open)) {
    return {
      headline: "Code revealed; one side still has to collect",
      detail:
        "One side has collected, so the code is public. Until the time runs out, anyone can send the other payout to its receiver.",
      tone: "pending",
    };
  }
  if (has(SwapStatus.Claimed) && has(SwapStatus.Refunded)) {
    return {
      headline: "Settled unevenly",
      detail:
        "One side collected and the other was taken back: one side missed its time to collect.",
      tone: "warn",
    };
  }
  if (has(SwapStatus.Claimed)) {
    return {
      headline: "One side collected",
      detail: "The other side never locked.",
      tone: "warn",
    };
  }
  if (both(SwapStatus.Open)) {
    return {
      headline: "Both sides are locked",
      detail: "Waiting for the first side to collect, which reveals the code.",
      tone: "pending",
    };
  }
  if (has(SwapStatus.Open) && has(SwapStatus.Refunded)) {
    return {
      headline: "One side taken back",
      detail: "The remaining lock goes back to whoever locked it when its time runs out.",
      tone: "warn",
    };
  }
  if (has(SwapStatus.Open)) {
    return {
      headline: "One side is locked",
      detail: "Waiting for the other side to lock.",
      tone: "pending",
    };
  }
  if (has(SwapStatus.Refunded)) {
    return {
      headline: "Swap expired",
      detail: both(SwapStatus.Refunded)
        ? "Both sides were taken back."
        : "The locked side was taken back; the other never locked.",
      tone: "neutral",
    };
  }
  return {
    headline: "No swap found for this hash",
    detail: "Nothing is locked for this swap yet.",
    tone: "neutral",
  };
}
