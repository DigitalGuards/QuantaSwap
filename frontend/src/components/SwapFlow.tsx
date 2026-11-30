import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router";
import { formatUnits } from "ethers";
import type { BrowserProvider } from "ethers";
import { Check } from "lucide-react";
import { ETH_ASSETS, legByKey } from "@/config";
import type { LegKey } from "@/config";
import { useSwapEvents } from "@/hooks/useSwapEvents";
import {
  SwapStatus,
  buildAssignData,
  buildClaimData,
  buildLockNativeData,
  buildLockTokenData,
  buildPushCreditData,
  buildRefundData,
  buildReleaseData,
  buildWithdrawAllData,
  getConfirmedLegState,
  getLegState,
  readSwapCredit,
  unverifiedDeliveryPolicyLegs,
  type CreditReading,
  type LegState,
} from "@/lib/htlc";
import {
  makeLegSender,
  makePreflightedClaimSender,
  makeSettlementSender,
  sendEthTokenLock,
  wrongAccountMessage,
} from "@/lib/legSender";
import { isQrlAddress } from "@/lib/qrlAddress";
import {
  creditCandidates,
  creditExit,
  creditKey,
  creditViews,
  type CreditView,
} from "@/lib/payoutCredits";
import {
  hasCurrentTermBinding,
  initiatorLeg,
  responderLeg,
  swapCreditScanSinceS,
  type ActiveSwap,
} from "@/lib/activeSwap";
import { getOrder, type OrderView } from "@/lib/orderbook";
import { verifyTakerFill } from "@/components/signedOrderFlow";
import {
  CLAIM_CUTOFF_ISSUE,
  claimCutoffBlocked,
  deriveSwapMachine,
  sameAddr,
  type LegPlan,
  type LegStates,
  type StepModel,
} from "@/lib/swapMachine";
import { CLAIM_MARGIN_S } from "@/config";
import {
  CROSSED_CLAIM_NOTE,
  HOLD_END_NOTE,
  QRL_BLOCK_NOTE,
  claimedByOther,
  payoutStillOpen,
  nowLine as deriveNowLine,
} from "@/lib/swapNowLine";
import type { QrlTransport } from "@/hooks/useQrlWallet";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/UI/Card";
import { AddressFingerprint } from "@/components/AddressFingerprint";
import { Button } from "@/components/UI/Button";
import {
  AutoStartSteps,
  type AutoStartCandidate,
  type HoldingWindow,
} from "@/components/AutoStartSteps";
import { WaitMeter } from "@/components/WaitMeter";
import { useChainClock, useTxSender } from "@/hooks/useChainClock";
import { forgetFreshSwap, isFreshSwap } from "@/lib/freshSwaps";
import { cn } from "@/utils/cn";
import { errorMessage } from "@/utils/errorMessage";

interface Props {
  swap: ActiveSwap;
  ethAccount: string | null;
  qrlAccount: string | null;
  browserProvider: BrowserProvider | null;
  ensureSepolia: () => Promise<void>;
  qrlRequest: (args: { method: string; params?: unknown[] }) => Promise<unknown>;
  /** Active QRL transport; the extension needs an explicit gas limit. */
  qrlTransport: QrlTransport | null;
  onDiscard: () => void;
}

const pillStyles: Record<string, string> = {
  none: "bg-muted/40 text-muted-foreground",
  open: "bg-identity-accent/10 text-identity-accent",
  claimed: "bg-success/10 text-success",
  refunded: "bg-amber-400/10 text-amber-400",
};

/** Seconds the taker's claim waits for the maker's sponsored claim, per leg.
 *  A sponsored claim needs the maker's own claim to confirm and then a
 *  60-second QRL slot or two, so the QRL leg waits longer: 108 s observed on
 *  11 Nov 2026. */
const CLAIM_HOLD_S: Record<LegKey, number> = { qrl: 180, eth: 90 };

/** How long an own reported transaction holds its step's button. */
const PENDING_TX_WAIT_S = 180;

const statusName = ["none", "open", "claimed", "refunded"] as const;

// With confirmations 0 (testnet speed, see config.ts) there is no depth
// wait to describe; the pending state only shows while the confirmed
// snapshot catches up to the latest leg read.
const depthWait = (confirmations: number): string =>
  confirmations > 0
    ? `waiting for ${confirmations}-block confirmation depth`
    : "confirming it at the chain head";

function StatusPill({ state }: { state: LegState | undefined }) {
  const name = (state ? statusName[state.status] : undefined) ?? "none";
  return (
    <span className={cn("rounded-full px-2.5 py-0.5 text-xs font-medium", pillStyles[name])}>
      {state ? name : "…"}
    </span>
  );
}

export function SwapFlow({
  swap,
  ethAccount,
  qrlAccount,
  browserProvider,
  ensureSepolia,
  qrlRequest,
  qrlTransport,
  onDiscard,
}: Props) {
  const [legs, setLegs] = useState<LegStates>({});
  // Snapshot at `confirmations` blocks behind the head; the gate for the
  // two irreversible responses (taker locks, maker reveals the secret).
  const [confirmedLegs, setConfirmedLegs] = useState<LegStates>({});
  const [busy, setBusy] = useState<string | null>(null);
  // Sub-step progress for multi-transaction lock flows (ERC-20 legs need
  // approve, sometimes an approvalRace reset first, then lockToken); shown
  // on the busy button so the user knows which wallet prompt this is.
  const [lockStage, setLockStage] = useState<string | null>(null);
  // Hash of this user's own lock, assign or claim as soon as the wallet
  // returns it, keyed like the busy state (`lock-eth`). It feeds the pending
  // explorer link until the mined event takes over. Not persisted.
  // `atS` is when the hash was reported; it bounds how long the step waits on it.
  const [sentTx, setSentTx] = useState<Readonly<Record<string, { hash: string; atS: number }>>>({});
  // Claims the wallet reported in this session, by step key. Kept apart from
  // sentTx because a failed retry that reported nothing drops its sentTx entry.
  const [ownClaimReported, setOwnClaimReported] = useState<
    Readonly<Record<string, readonly string[]>>
  >({});
  useEffect(() => {
    setSentTx({});
    setOwnClaimReported({});
  }, [swap.hashlock]);
  // A swap created in this page session: its first own step opens the wallet.
  const [freshSwap] = useState(() => swap.hashlock !== null && isFreshSwap(swap.hashlock));
  useEffect(() => {
    if (swap.hashlock !== null) forgetFreshSwap(swap.hashlock);
  }, [swap.hashlock]);
  // Steps inside their hold window before an automatic start.
  const [holdingWindows, setHoldingWindows] = useState<readonly HoldingWindow[]>([]);
  // The wallet reported a hash for the action that is running now. Unlike
  // sentTx it belongs to the current attempt only, so a retry does not read
  // as sent before the wallet has shown anything.
  const [reportedNow, setReportedNow] = useState(false);
  const [errorState, setErrorState] = useState<{ key: string; message: string } | null>(null);
  const [showSecret, setShowSecret] = useState(false);
  const [nowS, setNowS] = useState(() => Math.floor(Date.now() / 1000));
  // The order-book view of this swap, polled alongside chain state. Used to
  // notice a taker walk-away (released) before the maker locks; funds are
  // still governed on-chain, so this is advisory only.
  const [order, setOrder] = useState<OrderView | null>(null);
  // HTLCv3 payout credits, polled like swap state: a Claimed or Refunded
  // leg whose delivery failed holds the amount as a credit for its payee.
  const [credits, setCredits] = useState<ReadonlyMap<string, CreditReading>>(new Map());
  // Legs whose credit read has completed at least once. Until a leg is in
  // here nothing on this page may claim its payout arrived: an empty map
  // and a delivered payout look identical.
  const [creditReadOk, setCreditReadOk] = useState<ReadonlyMap<LegKey, boolean>>(new Map());
  // The leg statuses that were on chain when the last fully successful credit
  // read ran. A reading taken before a leg settled says nothing about that
  // leg's payout, so it must not silence the poll or confirm the outcome.
  const [creditReadStatuses, setCreditReadStatuses] = useState<string | null>(null);
  // Destination for a withdrawal, per credit. Empty means the payee's own
  // address, which is the default the contract would pay anyway.
  const [withdrawTo, setWithdrawTo] = useState<Record<string, string>>({});

  const { hashlock, initiatorTimeout } = swap;

  const iLeg = initiatorLeg(swap.direction);
  const rLeg = responderLeg(swap.direction);

  const machine = useMemo(
    () => deriveSwapMachine({ swap, legs, confirmed: confirmedLegs, nowS }),
    [swap, legs, confirmedLegs, nowS],
  );

  const refresh = useCallback(async () => {
    if (!hashlock) return;
    try {
      const [i, r] = await Promise.all([getLegState(iLeg, hashlock), getLegState(rLeg, hashlock)]);
      setLegs({ [iLeg]: i, [rLeg]: r });
      setNowS(Math.floor(Date.now() / 1000));
    } catch {
      // transient RPC failure; next poll retries
      return;
    }
    // Confirmation-depth snapshot, fail-closed per leg: a failed historical
    // read leaves that leg unconfirmed rather than reusing a stale value,
    // so an RPC hiccup can never enable an irreversible step.
    const [ci, cr] = await Promise.allSettled([
      getConfirmedLegState(iLeg, hashlock),
      getConfirmedLegState(rLeg, hashlock),
    ]);
    const confirmed: LegStates = {};
    if (ci.status === "fulfilled") confirmed[iLeg] = ci.value;
    if (cr.status === "fulfilled") confirmed[rLeg] = cr.value;
    setConfirmedLegs(confirmed);
  }, [iLeg, rLeg, hashlock]);

  useEffect(() => {
    void refresh();
    const t = setInterval(() => void refresh(), 5000);
    return () => clearInterval(t);
  }, [refresh]);

  // HTLCv3 payout credits, polled on the same cadence as swap state. A
  // credit can appear without this browser sending anything (the maker may
  // sponsor the taker's claim), so both payees of both legs are polled
  // whichever role this is. The candidate set is keyed by its identities so
  // the poll does not restart on every clock tick.
  const machineRef = useRef(machine);
  machineRef.current = machine;
  const candidateKey = useMemo(
    () =>
      machine === null
        ? ""
        : creditCandidates(machine)
            .map((candidate) => creditKey(candidate.leg, candidate.token, candidate.account))
            .join("|"),
    [machine],
  );
  const creditSinceS = swapCreditScanSinceS(swap);
  const refreshCredits = useCallback(async () => {
    const current = machineRef.current;
    if (current === null || !hashlock) return;
    // Captured before the reads, so a settlement that lands during them
    // leaves the result marked as belonging to the older chain state.
    const readStatuses = statusKeyRef.current;
    const candidates = creditCandidates(current);
    const results = await Promise.allSettled(
      candidates.map((candidate) =>
        // Nothing could have credited this swap before `creditSinceS`, so
        // it bounds the log scan.
        readSwapCredit(candidate.leg, candidate.token, candidate.account, hashlock, creditSinceS),
      ),
    );
    setCredits((previous) => {
      const next = new Map(previous);
      candidates.forEach((candidate, index) => {
        // A failed read keeps the last known reading: a credit that vanished
        // from the panel on an RPC hiccup would read as a payout that never
        // happened.
        const result = results[index];
        if (result?.status === "fulfilled") {
          next.set(creditKey(candidate.leg, candidate.token, candidate.account), result.value);
        }
      });
      return next;
    });
    setCreditReadOk((previous) => {
      const next = new Map(previous);
      candidates.forEach((candidate, index) => {
        if (results[index]?.status === "fulfilled") next.set(candidate.leg, true);
      });
      return next;
    });
    if (results.every((result) => result.status === "fulfilled")) {
      setCreditReadStatuses(readStatuses);
    }
  }, [candidateKey, hashlock, creditSinceS]);

  // Only poll once a leg is terminal. Before that there is nothing to
  // credit, so this would be 4 reads every 5 seconds for the whole swap.
  const terminalLeg = (leg: LegKey): boolean => {
    const status = legs[leg]?.status;
    return status === SwapStatus.Claimed || status === SwapStatus.Refunded;
  };
  const bothLegsLoaded = legs[iLeg] !== undefined && legs[rLeg] !== undefined;
  const anyLegTerminal = bothLegsLoaded && [iLeg, rLeg].some(terminalLeg);
  const allLegsTerminal = bothLegsLoaded && [iLeg, rLeg].every(terminalLeg);
  // Identity of the current chain state. A reading is only about the state it
  // was taken in, so this is what tells a stale reading from a current one.
  const statusKey = `${String(legs[iLeg]?.status ?? "?")}:${String(legs[rLeg]?.status ?? "?")}`;
  const statusKeyRef = useRef(statusKey);
  statusKeyRef.current = statusKey;
  const creditsRead = creditReadStatuses === statusKey;
  // Stop watching only when every leg has settled AND the reads that found
  // nothing were taken with all of them already settled. Going quiet after the
  // first settlement would miss the second one, which is the ordinary
  // sponsored-claim shape: the counterparty settles our leg afterwards, and a
  // payout that defers there would never be seen.
  const creditsQuiet =
    allLegsTerminal &&
    creditsRead &&
    credits.size > 0 &&
    [...credits.values()].every((reading) => reading.global === 0n);
  const creditPollActive = candidateKey !== "" && anyLegTerminal && !creditsQuiet;

  useEffect(() => {
    if (!creditPollActive) return undefined;
    // A log scan can outlast the interval. A tick that finds one still
    // running waits for the next, so scans of the same range never stack up.
    let running = false;
    const tick = () => {
      if (running) return;
      running = true;
      void refreshCredits().finally(() => {
        running = false;
      });
    };
    tick();
    const t = setInterval(tick, 5000);
    return () => clearInterval(t);
  }, [creditPollActive, refreshCredits]);

  // Advance the clock on the wall, independent of RPC success: the time
  // gates (secret reveal, refund availability) must keep tightening even
  // through an RPC outage, or they would evaluate against a frozen `nowS`
  // and stay open past their real deadline.
  useEffect(() => {
    const t = setInterval(() => setNowS(Math.floor(Date.now() / 1000)), 1000);
    return () => clearInterval(t);
  }, []);

  // Explorer links for every step, recovered from the HTLCs' own events
  // (indexed by hashlock), so the counterparty's transactions get links
  // too, not just our own. Refetched when a leg's status changes.
  const legEvents = useSwapEvents(hashlock === "" ? null : hashlock, legs);
  // How old the counterparty's claim on the responder leg is (the moment the
  // secret became public), on the chains' own clocks. A taker's claim hold
  // runs in page time from it, so a reload during the hold neither restarts
  // nor skips the window and the device clock cannot move it.
  const clock = useChainClock(
    rLeg,
    // Only a taker's claim hold uses it.
    swap.role === "taker"
      ? (legEvents[rLeg].find((e) => e.kind === "claimed")?.blockNumber ?? null)
      : null,
    iLeg,
  );
  // The sender of the transaction that claimed the initiator leg, read only
  // when this session reported an own claim (it decides the crossed note).
  const claimTxHash = legEvents[iLeg].find((e) => e.kind === "claimed")?.txHash ?? null;
  const claimSender = useTxSender(
    iLeg,
    swap.role === "taker" && (ownClaimReported[`claim-${iLeg}`]?.length ?? 0) > 0
      ? claimTxHash
      : null,
  );

  // Poll the order-book view so a maker sees a taker's walk-away (released)
  // before committing funds. Best-effort: chain state remains authoritative.
  const orderId = swap.orderId;
  useEffect(() => {
    if (!orderId) return undefined;
    let stop = false;
    const poll = async () => {
      try {
        const view = await getOrder(orderId, swap.shareToken ?? undefined, swap.bookId);
        if (!stop) setOrder(view);
      } catch {
        // transient or gone; ignore, the chain governs the funds
      }
    };
    void poll();
    const t = setInterval(() => void poll(), 5000);
    return () => {
      stop = true;
      clearInterval(t);
    };
  }, [orderId, swap.shareToken, swap.bookId]);

  // The accounts an own lock must come from, and the escrow's on-chain
  // initiator, which is the only account the contract lets assign(). Plain
  // strings, so the senders below are not rebuilt on every refresh.
  const ownEthAddr = machine?.ownEth;
  const ownQrlAddr = machine?.ownQrl;
  const assignInitiator = legs[iLeg]?.initiator;
  const qrlAccountRef = useRef(qrlAccount);
  qrlAccountRef.current = qrlAccount;
  const liveQrlAccount = useCallback(() => qrlAccountRef.current, []);

  // Shared with the prelock post flow; see lib/legSender.ts for the
  // transport quirks (extension gas shape, approve targeting).
  const sendOnLeg = useMemo(
    () =>
      makeLegSender({
        browserProvider,
        ensureSepolia,
        qrlAccount,
        qrlTransport,
        qrlRequest,
        ownAccounts:
          ownEthAddr !== undefined && ownQrlAddr !== undefined
            ? { eth: ownEthAddr, qrl: ownQrlAddr }
            : undefined,
        liveQrlAccount,
      }),
    [
      browserProvider,
      ensureSepolia,
      qrlRequest,
      qrlAccount,
      qrlTransport,
      ownEthAddr,
      ownQrlAddr,
      liveQrlAccount,
    ],
  );
  // assign() accepts only the escrow's on-chain initiator, which can differ
  // from the recorded own account.
  const assignOnLeg = useMemo(
    () =>
      makeLegSender({
        browserProvider,
        ensureSepolia,
        qrlAccount,
        qrlTransport,
        qrlRequest,
        ownAccounts:
          assignInitiator !== undefined
            ? { [iLeg]: assignInitiator }
            : ownEthAddr !== undefined && ownQrlAddr !== undefined
              ? { eth: ownEthAddr, qrl: ownQrlAddr }
              : undefined,
        liveQrlAccount,
      }),
    [
      browserProvider,
      ensureSepolia,
      qrlRequest,
      qrlAccount,
      qrlTransport,
      assignInitiator,
      iLeg,
      ownEthAddr,
      ownQrlAddr,
      liveQrlAccount,
    ],
  );
  const sendClaimOnLeg = useMemo(
    () =>
      makePreflightedClaimSender({
        browserProvider,
        ensureSepolia,
        qrlAccount,
        qrlTransport,
        qrlRequest,
      }),
    [browserProvider, ensureSepolia, qrlRequest, qrlAccount, qrlTransport],
  );
  // Refunds, releases and credit moves carry the HTLCv3 settlement gas rule
  // so a payout that can be delivered is not deferred into a credit.
  const settleOnLeg = useMemo(
    () =>
      makeSettlementSender({
        browserProvider,
        ensureSepolia,
        qrlAccount,
        qrlTransport,
        qrlRequest,
      }),
    [browserProvider, ensureSepolia, qrlRequest, qrlAccount, qrlTransport],
  );

  const runAction = (key: string, fn: (onSent: (hash: string) => void) => Promise<void>) => {
    setErrorState(null);
    setBusy(key);
    setReportedNow(false);
    let reported = false;
    const onSent = (hash: string) => {
      reported = true;
      setReportedNow(true);
      setSentTx((m) => ({ ...m, [key]: { hash, atS: Math.floor(Date.now() / 1000) } }));
      // Every reported own claim hash is kept: any of them can be the claim
      // that lands, and a failed retry that reported nothing drops none.
      if (key.startsWith("claim"))
        setOwnClaimReported((m) => ({ ...m, [key]: [...(m[key] ?? []), hash] }));
    };
    void fn(onSent)
      .then(async () => {
        await refresh();
        await refreshCredits();
      })
      .catch((err: unknown) => {
        if (!reported) setSentTx(({ [key]: _dropped, ...rest }) => rest);
        setErrorState({ key, message: errorMessage(err) });
      })
      .finally(() => {
        setBusy(null);
        setReportedNow(false);
        setLockStage(null);
      });
  };

  if (!machine || !hashlock || initiatorTimeout === null) {
    return null;
  }

  const {
    steps,
    complete,
    revealedPreimage,
    refundableLegs,
    releasableLegs,
    ownLockedLegs,
    ownEth,
    ownQrl,
    legPlan,
  } = machine;

  // The taker released their take before we (the maker) committed to
  // them: classic flow, nothing of ours on chain; prelocked flow, escrow
  // on chain but still unassigned (assigning now would strand it until
  // T1 for a taker who already left; release instead).
  const takerWalkedAway =
    swap.role === "maker" &&
    (order?.released === true || order?.status === "cancelled") &&
    (swap.prelocked === true ? releasableLegs.length > 0 : ownLockedLegs.length === 0);
  const iCfg = legByKey(iLeg);
  const rCfg = legByKey(rLeg);
  const iState = legs[iLeg];
  const rState = legs[rLeg];
  // A prelocked maker's escrow is Open from the first render, but `legs`
  // starts empty and stays empty through an RPC outage (refresh swallows
  // errors). Until a successful read proves otherwise, treat the initiator
  // leg as possibly-live and refuse to discard: an unknown state must fail
  // closed, or the maker could delete the only copy of the hashlock while
  // the escrow is still Open. Once loaded, an Open escrow flows into
  // ownLockedLegs (warning + release) and a settled one frees the discard.
  const prelockChainUnknown =
    swap.prelocked === true && swap.role === "maker" && iState === undefined;
  const ethAsset = ETH_ASSETS[swap.ethAsset];
  const iPlan = legPlan[iLeg];
  const rPlan = legPlan[rLeg];
  const fmtLeg = (plan: LegPlan) => `${formatUnits(plan.amount, plan.decimals)} ${plan.symbol}`;
  const termsBound = hasCurrentTermBinding(swap);
  let signedFillIssue: string | null = null;
  if (swap.role !== "sandbox" && swap.intent !== undefined) {
    if (
      order === null ||
      swap.orderDigest === undefined ||
      swap.intentDigest === undefined ||
      swap.fill === undefined ||
      swap.fillDigest === undefined
    ) {
      signedFillIssue = "Checking the signed FillV1 before funding.";
    } else if (order.released === true) {
      signedFillIssue = "This signed fill was released. Funding is blocked.";
    } else {
      try {
        const verified = verifyTakerFill(
          order,
          {
            orderDigest: swap.orderDigest,
            intent: swap.intent,
            intentDigest: swap.intentDigest,
          },
          { now: nowS },
        );
        if (
          verified === null ||
          verified.digest !== swap.fillDigest ||
          verified.signed.fill.hashlock !== swap.fill.fill.hashlock
        ) {
          signedFillIssue = "The live FillV1 no longer matches local recovery data.";
        }
      } catch (err) {
        signedFillIssue = err instanceof Error ? err.message : "FillV1 verification failed.";
      }
    }
  }
  const requireBoundTerms = () => {
    if (!termsBound) {
      throw new Error(
        "This swap predates local term binding. Only refund or release recovery is allowed.",
      );
    }
  };

  const lockLeg = (leg: LegKey) =>
    runAction(`lock-${leg}`, async (onSent) => {
      requireBoundTerms();
      if (
        swap.intent !== undefined &&
        ((swap.role === "taker" && leg === rLeg) || (swap.role === "maker" && leg === iLeg))
      ) {
        if (signedFillIssue !== null) throw new Error(signedFillIssue);
      }
      const plan = legPlan[leg];
      const timeout = leg === iLeg ? initiatorTimeout : (swap.responderTimeout ?? 0);
      if (leg === "eth" && ethAsset.address !== null) {
        // The USDT-safe approve/reset/lock sequencer lives in legSender.ts
        // (shared with the prelock post flow); only the calldata differs.
        await sendEthTokenLock({
          send: sendOnLeg,
          ethAccount,
          token: ethAsset.address,
          symbol: ethAsset.symbol,
          amount: plan.amount,
          approvalRace: ethAsset.quirks.approvalRace,
          lockData: buildLockTokenData(
            hashlock,
            plan.recipient,
            ethAsset.address,
            plan.amount,
            timeout,
          ),
          onStage: setLockStage,
          onSent,
        });
      } else {
        await sendOnLeg(
          leg,
          buildLockNativeData(leg, hashlock, plan.recipient, timeout),
          plan.amount,
          undefined,
          onSent,
        );
      }
    });

  const claimLeg = (leg: LegKey, preimage: string) =>
    runAction(`claim-${leg}`, async (onSent) => {
      // An unmarked taker may recover the initiator payout only after the
      // maker's responder-chain claim made the secret public. This reveals
      // nothing new and is the only safe advancement for a legacy record.
      const legacyPublicSecretRecovery =
        !termsBound &&
        swap.role === "taker" &&
        leg === iLeg &&
        revealedPreimage !== null &&
        preimage === revealedPreimage;
      if (!legacyPublicSecretRecovery) requireBoundTerms();
      // The hard claim cutoff, re-checked at broadcast as well as when this
      // step was composed: the escrow's own on-chain timeout is read
      // again from the chain immediately before the secret goes out, and a
      // claim inside the margin is abandoned in favour of the refund path
      // (docs/FINALITY.md section 3.3).
      const guard = async (): Promise<void> => {
        const fresh = await getLegState(leg, hashlock);
        if (
          fresh.status === SwapStatus.Open &&
          claimCutoffBlocked(fresh.timeout, Math.floor(Date.now() / 1000), CLAIM_MARGIN_S)
        ) {
          throw new Error(`The ${legByKey(leg).name} claim was abandoned: ${CLAIM_CUTOFF_ISSUE}.`);
        }
      };
      try {
        await sendClaimOnLeg(leg, buildClaimData(leg, hashlock, preimage), 0n, guard, onSent);
      } catch (err) {
        // Anyone may submit a claim once the secret is public, and it can
        // only pay the recipient fixed at lock time; market makers do this
        // for takers. A claim that lost that race already paid out.
        const current = await getLegState(leg, hashlock).catch(() => null);
        if (current?.status === SwapStatus.Claimed) return;
        throw err;
      }
    });

  const refundLeg = (leg: LegKey) =>
    runAction(`refund-${leg}`, async () => {
      await settleOnLeg(leg, buildRefundData(leg, hashlock), 0n);
    });

  // HTLCv3 credit exits. `withdrawAll` is the credited account moving its
  // own credit to a destination it names, defaulting to itself.
  // `pushCredit` is permissionless and has no destination, so it can only
  // pay the credited account: it finishes a payout for a counterparty who
  // holds no gas on that chain without gaining any redirect authority.
  const withdrawCredit = (view: CreditView, to: string) =>
    runAction(`credit-${creditKey(view.leg, view.token, view.account)}`, async () => {
      // Say plainly what a mistyped destination is, before the codec throws
      // its own message at a user who is trying to recover funds.
      const wellFormed = view.leg === "eth" ? /^0x[0-9a-fA-F]{40}$/.test(to) : isQrlAddress(to);
      if (!wellFormed) {
        throw new Error(
          view.leg === "eth"
            ? "Enter a 20-byte Ethereum address, or leave the field empty to pay your own."
            : "Enter an uppercase Q address with 128 hexadecimal characters, or leave the field empty to pay your own.",
        );
      }
      await settleOnLeg(view.leg, buildWithdrawAllData(view.leg, view.token, to), 0n);
    });

  const pushCredit = (view: CreditView) =>
    runAction(`credit-${creditKey(view.leg, view.token, view.account)}`, async () => {
      await settleOnLeg(view.leg, buildPushCreditData(view.leg, view.token, view.account), 0n);
    });

  // Prelocked swaps only: one-time recipient assignment on the maker's
  // pre-funded escrow, and the on-demand escrow reclaim (the abort path
  // while unassigned).
  const assignLeg = (leg: LegKey) =>
    runAction(`assign-${leg}`, async (onSent) => {
      requireBoundTerms();
      if (swap.role === "maker" && swap.intent !== undefined && signedFillIssue !== null) {
        throw new Error(signedFillIssue);
      }
      await assignOnLeg(
        leg,
        buildAssignData(leg, hashlock, legPlan[leg].recipient),
        0n,
        undefined,
        onSent,
      );
    });

  const releaseLeg = (leg: LegKey) =>
    runAction(`release-${leg}`, async () => {
      await settleOnLeg(leg, buildReleaseData(leg, hashlock), 0n);
    });

  /** Busy-state key for a step's own action button. */
  const actionKey = (key: StepModel["key"], leg: LegKey): string =>
    `${key.startsWith("lock") ? "lock" : key.startsWith("assign") ? "assign" : "claim"}-${leg}`;

  const who = (ownStep: boolean) => (ownStep ? "You" : "The counterparty");

  // Presentation for each machine step: copy, action wiring, pending text.
  const initiatorRefundAt = iState?.timeout ?? initiatorTimeout;

  const presentation: Record<
    StepModel["key"],
    {
      title: string;
      desc: string;
      label: string;
      action: () => void;
      pendingText: string | null;
      /** Shown to the party who does NOT sign this step while it is the
       *  live step, so waiting reads as progress, not a stall. */
      waitingText: string;
    }
  > = {
    "lock-initiator": {
      title: `Lock ${iPlan.symbol} on ${iCfg.name}`,
      desc: `${who(steps[0].own)} (initiator) escrow${steps[0].own ? "" : "s"} ${fmtLeg(iPlan)} under the hashlock${iLeg === "eth" && ethAsset.address !== null ? ", approving the HTLC for the exact amount first" : ""}. Refundable after ${new Date(initiatorRefundAt * 1000).toLocaleTimeString()}.`,
      label: `Lock ${iPlan.symbol}`,
      action: () => lockLeg(iLeg),
      pendingText: null,
      waitingText: `The maker published the hashlock and is broadcasting their lock on ${iCfg.name}; blocks there confirm in about a minute.`,
    },
    "assign-initiator": {
      title: `Assign the taker on ${iCfg.name}`,
      desc: `${who(steps[0].own)} pre-funded ${fmtLeg(iPlan)} at post time; ${steps[0].own ? "you now fix" : "they now fix"} the taker as its recipient with a one-time on-chain assignment. Until that lands, the escrow stays releasable on demand.`,
      label: "Assign taker",
      action: () => assignLeg(iLeg),
      pendingText: `Assignment detected on ${iCfg.name}; ${depthWait(iCfg.confirmations)} before it is safe to respond.`,
      waitingText: "Waiting for the maker to assign your address to the pre-funded escrow…",
    },
    "lock-responder": {
      title: `Lock ${rPlan.symbol} on ${rCfg.name}`,
      desc: `${who(steps[1].own)} (responder) verif${steps[1].own ? "y" : "ies"} the initiator lock on-chain, then escrow${steps[1].own ? "" : "s"} ${fmtLeg(rPlan)} under the same hashlock with the shorter timeout${rLeg === "eth" && ethAsset.address !== null ? ", approving the HTLC for the exact amount first" : ""}.`,
      label: `Lock ${rPlan.symbol}`,
      action: () => lockLeg(rLeg),
      pendingText: `Initiator lock detected on ${iCfg.name}; ${depthWait(iCfg.confirmations)} before it is safe to respond.`,
      waitingText: "Waiting for the taker to lock their leg…",
    },
    "claim-responder": {
      title: `Claim ${rPlan.symbol} (reveals the secret)`,
      desc: `${who(steps[2].own)} (initiator) claim${steps[2].own ? "" : "s"} the responder leg. The preimage becomes public on-chain; from here the swap can only complete.`,
      label: `Claim ${rPlan.symbol}`,
      action: () => swap.preimage && claimLeg(rLeg, swap.preimage),
      pendingText: `Responder lock detected on ${rCfg.name}; ${depthWait(rCfg.confirmations)} before the secret is safe to reveal.`,
      waitingText: "Waiting for the maker to claim and reveal the secret…",
    },
    "claim-initiator": {
      title: `Claim ${iPlan.symbol} with the revealed secret`,
      desc: `${who(steps[3].own)} read${steps[3].own ? "" : "s"} the now-public preimage from the other chain and claim${steps[3].own ? "" : "s"} the initiator leg. No trust required at any point.${steps[3].own && swap.role === "taker" ? " Your maker may submit this claim for you at its own gas cost; it can only pay your address." : ""}`,
      label: `Claim ${iPlan.symbol}`,
      action: () => revealedPreimage && claimLeg(iLeg, revealedPreimage),
      pendingText: null,
      waitingText: "Waiting for the taker to claim…",
    },
  };

  const accountMismatch =
    (ethAccount && !sameAddr(ethAccount, ownEth)) || (qrlAccount && !sameAddr(qrlAccount, ownQrl));

  const creditList = creditViews(creditCandidates(machine), credits);
  // A payout is confirmed only once every terminal leg's credit read has
  // completed. An empty reading map and a delivered payout are the same
  // shape, so painting the green banner before the read lands would tell
  // the user their funds arrived on no evidence at all.
  // Confirmed means a completed read taken with the chain in exactly this
  // state. A read from before the last settlement proves nothing about it.
  const payoutsConfirmed =
    creditsRead && [iLeg, rLeg].every((leg) => creditReadOk.get(leg) === true);
  const ownAccountOn = (leg: LegKey): string => (leg === "eth" ? ownEth : ownQrl);
  const connectedOn = (leg: LegKey): string | null => (leg === "eth" ? ethAccount : qrlAccount);

  // Own-step gate shared by the action button and the status line: every
  // disabled term of the button except canRun and busy.
  const stepGatedOther = (step: Pick<StepModel, "key">): boolean =>
    (!termsBound &&
      !(swap.role === "taker" && step.key === "claim-initiator" && revealedPreimage !== null)) ||
    (step.key === "lock-responder" && swap.role === "taker" && signedFillIssue !== null) ||
    ((step.key === "lock-initiator" || step.key === "assign-initiator") &&
      swap.role === "maker" &&
      signedFillIssue !== null) ||
    ((step.key === "lock-initiator" || step.key === "assign-initiator") && takerWalkedAway);
  const stepGated = (step: Pick<StepModel, "key" | "leg" | "own">): boolean =>
    stepGatedOther(step) || wrongAccountFor(step);

  // The fill banner explains a gate on one step, so it shows while that step
  // for this role is open. A released fill stays visible after the step: it
  // is how a maker who already locked learns the taker left.
  const fillGatedKeys: readonly StepModel["key"][] =
    swap.role === "taker"
      ? ["lock-responder"]
      : swap.role === "maker"
        ? ["lock-initiator", "assign-initiator"]
        : [];
  const showFillIssue =
    signedFillIssue !== null &&
    !complete &&
    (steps.some((step) => fillGatedKeys.includes(step.key) && !step.done) ||
      order?.released === true);

  // An own transaction the wallet has reported and that has not mined yet.
  // For PENDING_TX_WAIT_S the step waits on it; after that a dropped
  // transaction can be retried.
  const awaitingOwnTx = (step: Pick<StepModel, "key" | "leg" | "done">): boolean => {
    const sent = sentTx[actionKey(step.key, step.leg)];
    return sent !== undefined && !step.done && nowS - sent.atS < PENDING_TX_WAIT_S;
  };

  const legRefunded =
    iState?.status === SwapStatus.Refunded || rState?.status === SwapStatus.Refunded;
  // The button's own terms: gate and canRun. The automatic start adds the
  // swap-level stops below and is never looser than the button.
  // An own lock is sent from the connected account of its leg, so that
  // account has to be the swap's own; an assign has to come from the escrow's
  // on-chain initiator. Claims stay open: claim() pays the recipient fixed in
  // the escrow whoever sends it, and refund() pays the escrow's initiator
  // whoever sends it.
  const requiredAccountFor = (step: Pick<StepModel, "key" | "leg" | "own">): string | null => {
    if (!step.own) return null;
    if (step.key.startsWith("assign")) return legs[step.leg]?.initiator ?? ownAccountOn(step.leg);
    return step.key.startsWith("lock") ? ownAccountOn(step.leg) : null;
  };
  function wrongAccountFor(step: Pick<StepModel, "key" | "leg" | "own">): boolean {
    const required = requiredAccountFor(step);
    const connected = connectedOn(step.leg);
    return required !== null && connected !== null && !sameAddr(connected, required);
  }
  const stepRunnable = (step: Pick<StepModel, "key" | "leg" | "own" | "canRun">): boolean =>
    step.canRun && !stepGated(step);
  const ownStepActionable = (step: StepModel): boolean =>
    step.own &&
    !step.done &&
    stepRunnable(step) &&
    step.issue === null &&
    !complete &&
    refundableLegs.length === 0 &&
    !takerWalkedAway &&
    !legRefunded;

  const ownLegs: LegKey[] =
    swap.role === "maker" ? [iLeg] : swap.role === "taker" ? [rLeg] : [iLeg, rLeg];
  const legTimeout: Partial<Record<LegKey, number>> = {};
  for (const leg of [iLeg, rLeg]) {
    const state = legs[leg];
    if (state !== undefined) legTimeout[leg] = state.timeout;
  }
  const openIdx = steps.findIndex((step) => !step.done);
  // An automatic start waits while the own transaction is awaited, the wallet
  // of the leg is missing or the connected account differs from the swap's.
  const autoBlocked = (step: Pick<StepModel, "key" | "leg" | "done">): boolean =>
    awaitingOwnTx(step) || connectedOn(step.leg) === null || Boolean(accountMismatch);
  const heldStepIdx = steps.findIndex(
    (step) => step.own && holdingWindows.some((w) => w.key === step.key),
  );
  const heldStep = heldStepIdx >= 0 ? steps[heldStepIdx] : undefined;
  const heldWindow =
    heldStep === undefined ? undefined : holdingWindows.find((w) => w.key === heldStep.key);
  const {
    line: nowLine,
    highlightIdx,
    carriedIdx,
    stalled,
  } = deriveNowLine({
    steps,
    complete,
    busy,
    busySent: busy !== null && reportedNow,
    actionKey: (step) => actionKey(step.key, step.leg),
    stepGated,
    pendingOwnStepIdx: steps.findIndex((step) => step.own && awaitingOwnTx(step)),
    holdingOwnStepIdx: heldStepIdx,
    // The wallet clause only where an automatic start can really follow.
    holdKind:
      heldWindow?.checking === true
        ? "checking"
        : heldWindow?.auto === true && heldStep !== undefined && !autoBlocked(heldStep)
          ? "auto"
          : "button",
    holdLeftS: heldWindow === undefined ? 0 : Math.max(0, heldWindow.endS - nowS),
    copy: presentation,
    chainName: { eth: legByKey("eth").name, qrl: legByKey("qrl").name },
    symbol:
      iLeg === "eth"
        ? { eth: iPlan.symbol, qrl: rPlan.symbol }
        : { eth: rPlan.symbol, qrl: iPlan.symbol },
    refundableLegs,
    releasableLegs,
    ownLockedLegs,
    ownLegsKnown: ownLegs.every((leg) => legs[leg] !== undefined),
    legTimeout,
    takerWalkedAway,
    legRefunded,
    nowS,
    responderTimeout: swap.responderTimeout ?? undefined,
  });

  // One decision for the outcome banner and the card's heading, so the two
  // cannot disagree. "unread": both legs are claimed and the payout reads
  // are still out. "stalled" is the status line's own notion of a swap that
  // cannot go on to completion.
  const outcome: "credit" | "confirmed" | "unread" | "stalled" | "running" = complete
    ? creditList.length > 0
      ? "credit"
      : payoutsConfirmed
        ? "confirmed"
        : "unread"
    : stalled
      ? "stalled"
      : "running";
  const swapTitle = {
    credit: "Swap complete",
    confirmed: "Swap complete",
    unread: "Swap settled",
    stalled: "Swap stopped",
    running: "Swap in progress",
  }[outcome];

  // Own lock, assign and claim steps that open the wallet by themselves once
  // they turn actionable. Refund, release, discard and credit stay manual.
  // A missing wallet or an account mismatch holds a step back without
  // spending its one automatic start.
  const autoStart: AutoStartCandidate[] = steps.flatMap((step) =>
    ownStepActionable(step)
      ? [
          {
            key: step.key,
            busyKey: actionKey(step.key, step.leg),
            run: presentation[step.key].action,
            blocked: autoBlocked(step),
            // The house makers claim for the taker right after their own
            // claim, so the taker's claim gets a grace period first.
            holdS:
              swap.role === "taker" && step.key === "claim-initiator" ? CLAIM_HOLD_S[step.leg] : 0,
            holdAge: clock === undefined ? undefined : { ageS: clock.ageS, readAtS: clock.readAtS },
            // Time left on the claim leg: the smaller of the page-clock and the
            // chain-clock reading, so a stale chain head cannot add time.
            holdTimeLeftS:
              legs[step.leg] === undefined
                ? undefined
                : Math.min(
                    (legs[step.leg]?.timeout ?? 0) - nowS,
                    (legs[step.leg]?.timeout ?? 0) -
                      (clock === undefined ? nowS : clock.claimHeadS + (nowS - clock.readAtS)),
                  ),
          },
        ]
      : [],
  );
  // The signed-fill gate reads the order, so a swap with a signed intent has
  // no trustworthy baseline before the order was read once.
  const autoStartReady =
    bothLegsLoaded &&
    [iLeg, rLeg].every((leg) => confirmedLegs[leg] !== undefined) &&
    (swap.intent === undefined || order !== null);

  // A step error stops showing once it can no longer be true: the step it
  // belongs to is done, or the swap completed. Refund, release and credit
  // errors stay until the next action, because a completed swap can still
  // hold a payout credit to withdraw.
  const erroredStep =
    errorState === null
      ? undefined
      : steps.find((step) => actionKey(step.key, step.leg) === errorState.key);
  const error =
    errorState === null || (erroredStep !== undefined && (complete || erroredStep.done))
      ? null
      : errorState.message;

  // A taker whose payout claim is still open after the secret went public:
  // discarding would delete the preimage-free record this page claims from.
  const claimStepIdx = steps.findIndex((step) => step.key === "claim-initiator");
  const takerPayoutOpen =
    swap.role === "taker" &&
    revealedPreimage !== null &&
    payoutStillOpen(iState?.status) &&
    // After the leg's timeout the claim is closed and only a refund can follow.
    (iState === undefined || nowS < iState.timeout) &&
    claimStepIdx >= 0 &&
    steps[claimStepIdx]?.done === false;
  const roleLabel =
    swap.role === "maker" ? "your order" : swap.role === "taker" ? "taken order" : "sandbox";

  return (
    <Card className="surface-ember">
      <AutoStartSteps
        key={hashlock}
        candidates={autoStart}
        ready={autoStartReady}
        busy={busy}
        nowS={nowS}
        fresh={freshSwap}
        onHolding={setHoldingWindows}
      />
      <CardHeader className="pb-4">
        <div className="flex items-center justify-between">
          <CardTitle className="text-xl" data-testid="swap-title">
            {swapTitle}
          </CardTitle>
          <span className="text-xs text-muted-foreground">
            {roleLabel} ·{" "}
            <Link
              to={`/swap/${hashlock}`}
              className="font-data underline-offset-4 hover:underline"
              title="Shareable status page for this swap"
            >
              {hashlock.slice(0, 14)}…
            </Link>
          </span>
        </div>
        <div className="space-y-1.5 text-sm text-muted-foreground">
          <div className="flex items-center gap-2">
            <span>{iCfg.name} leg</span>
            <StatusPill state={iState} />
          </div>
          <div className="flex items-center gap-2">
            <span>{rCfg.name} leg</span>
            <StatusPill state={rState} />
          </div>
        </div>
      </CardHeader>
      <CardContent className="space-y-1">
        {!termsBound ? (
          <p className="mb-3 rounded-md border border-amber-400/40 bg-amber-400/10 p-3 text-xs text-amber-400">
            This saved swap predates local term binding. New locks, assignments, and
            secret-revealing claims are disabled. Keep this record for refund, release, or a taker's
            public-secret claim recovery.
          </p>
        ) : null}
        {showFillIssue ? (
          <p className="mb-3 rounded-md border border-amber-400/40 bg-amber-400/10 p-3 text-xs text-amber-400">
            {signedFillIssue}
          </p>
        ) : null}
        {outcome === "credit" ? (
          // Both legs are terminal, so the swap is complete, but one payout
          // is still sitting in the contract as a credit. Saying "complete"
          // on its own here would read as "funds received", which is the
          // exact mis-accounting HTLCV3_SCOPE.md A13 warns about.
          <div
            className="mb-3 rounded-md border border-amber-400/40 bg-amber-400/10 p-3 text-center text-sm font-semibold text-amber-400"
            data-testid="swap-outcome"
          >
            Atomic swap complete on both chains, with a payout still to collect below
          </div>
        ) : outcome === "confirmed" ? (
          <div
            className="mb-3 rounded-md border border-success/40 bg-success/10 p-3 text-center text-sm font-semibold text-success"
            data-testid="swap-outcome"
          >
            Atomic swap complete on both chains
          </div>
        ) : outcome === "unread" ? (
          // Terminal on chain, payout still unread. Under HTLCv3 that is a
          // real open question, so it gets its own state.
          <div
            className="mb-3 rounded-md border border-border bg-muted/30 p-3 text-center text-sm font-medium text-muted-foreground"
            data-testid="swap-outcome"
          >
            Both legs are settled on chain. Confirming the payouts actually landed…
          </div>
        ) : null}

        {nowLine !== null ? (
          <p
            role="status"
            aria-live="polite"
            data-testid="swap-now"
            className={cn(
              "mb-3 text-sm leading-relaxed",
              nowLine.tone === "turn" ? "font-medium text-identity-accent" : "text-foreground",
            )}
          >
            {nowLine.text}
          </p>
        ) : null}

        {accountMismatch ? (
          <div className="mb-2 rounded-md border border-amber-400/40 bg-amber-400/10 p-2 text-xs text-amber-400">
            <p>
              A connected wallet differs from the address this swap was agreed with. Payouts still
              go to the agreed addresses (
              <AddressFingerprint address={ownEth} /> / <AddressFingerprint address={ownQrl} />
              ).
            </p>
            <details className="mt-2">
              <summary className="cursor-pointer font-medium">Show full agreed addresses</summary>
              <dl className="mt-1 space-y-1 font-data text-[11px]">
                <div>
                  <dt className="inline font-sans">Ethereum: </dt>
                  <dd className="inline break-all select-text">{ownEth}</dd>
                </div>
                <div>
                  <dt className="inline font-sans">QRL: </dt>
                  <dd className="inline break-all select-text">{ownQrl}</dd>
                </div>
              </dl>
            </details>
          </div>
        ) : null}

        {steps.map((step, i) => {
          const view = presentation[step.key];
          const stepTxHash =
            legEvents[step.leg].find(
              (e) =>
                e.kind ===
                (step.key.startsWith("lock")
                  ? "locked"
                  : step.key.startsWith("assign")
                    ? "assigned"
                    : "claimed"),
            )?.txHash ?? null;
          const pendingHash = step.own
            ? (sentTx[actionKey(step.key, step.leg)]?.hash ?? null)
            : null;
          const linkHash = stepTxHash ?? (step.done ? null : pendingHash);
          const holdWin = step.own ? holdingWindows.find((w) => w.key === step.key) : undefined;
          const crossed =
            step.done &&
            step.own &&
            swap.role === "taker" &&
            step.key === "claim-initiator" &&
            claimedByOther(
              ownClaimReported[actionKey(step.key, step.leg)] ?? [],
              stepTxHash,
              typeof claimSender === "string",
              typeof claimSender === "string" && sameAddr(claimSender, ownAccountOn(step.leg)),
            );
          const stepError =
            errorState !== null &&
            error !== null &&
            errorState.key === actionKey(step.key, step.leg);
          const sentEntry = step.own ? sentTx[actionKey(step.key, step.leg)] : undefined;
          return (
            <div
              key={step.key}
              className="flex gap-3 border-b border-border/60 py-3.5 last:border-b-0"
            >
              <div
                className={cn(
                  "flex h-7 w-7 shrink-0 items-center justify-center rounded-full border text-xs font-semibold",
                  step.done
                    ? "border-success/60 bg-success/10 text-success"
                    : i === highlightIdx
                      ? "border-identity-accent text-identity-accent ring-2 ring-identity-accent/40 motion-safe:animate-pulse"
                      : step.own && step.canRun
                        ? "border-identity-accent/60 text-identity-accent"
                        : "border-border text-muted-foreground",
                )}
              >
                {step.done ? <Check className="h-3.5 w-3.5" /> : i + 1}
              </div>
              <div className="flex-1 space-y-1">
                <h3 className="text-sm font-medium">{view.title}</h3>
                <p className="text-xs leading-relaxed text-muted-foreground">{view.desc}</p>
                {step.issue ? (
                  <p className="text-xs text-destructive">
                    {step.key === "claim-initiator"
                      ? // The margin closes the claim well before the timeout,
                        // so say plainly what happens next and when, or this
                        // reads as a dead end with funds inside.
                        `Not safe to proceed: ${step.issue}. Claiming this close to the deadline risks publishing the secret into a claim that reverts. The escrow refunds to its initiator from ${new Date(initiatorRefundAt * 1000).toLocaleString()}, and the Refund button appears here then.`
                      : `Not safe to proceed: the counterparty lock failed verification, ${step.issue}.`}
                  </p>
                ) : null}
                {!step.done &&
                !step.issue &&
                step.awaitingDepth &&
                view.pendingText &&
                i !== carriedIdx ? (
                  <p className="text-xs text-amber-400">{view.pendingText}</p>
                ) : null}
                {linkHash !== null ? (
                  <p>
                    <a
                      className="text-xs text-muted-foreground underline-offset-4 hover:underline"
                      href={`${legByKey(step.leg).explorerTx}${linkHash}`}
                      target="_blank"
                      rel="noreferrer"
                    >
                      {stepTxHash !== null
                        ? "view transaction on explorer"
                        : "view pending transaction on explorer"}
                    </a>
                  </p>
                ) : null}
                {crossed ? (
                  <p
                    className="text-xs leading-relaxed text-muted-foreground"
                    data-testid="crossed-claim-note"
                  >
                    {CROSSED_CLAIM_NOTE}
                  </p>
                ) : null}
                {!step.done &&
                  (step.own && i !== openIdx && !step.canRun ? (
                    highlightIdx >= 0 ? (
                      <p className="text-xs text-muted-foreground" data-testid="step-later">
                        Available after step {openIdx + 1}.
                      </p>
                    ) : null
                  ) : step.own ? (
                    <div className="space-y-1">
                      {(step.key === "lock-initiator" || step.key === "assign-initiator") &&
                      takerWalkedAway ? (
                        <p className="text-xs text-amber-400">
                          {step.key === "assign-initiator"
                            ? "The taker walked away. Do not assign (it would commit your escrow to them until the timeout); release your escrow below."
                            : "The taker walked away before you locked. Do not lock; discard this swap below."}
                        </p>
                      ) : null}
                      {holdWin !== undefined &&
                      busy !== actionKey(step.key, step.leg) &&
                      !awaitingOwnTx(step) ? (
                        holdWin.checking ? (
                          <WaitMeter
                            testId="claim-hold"
                            label="Checking for your maker's claim"
                            elapsedS={nowS - holdWin.startS}
                          />
                        ) : (
                          <WaitMeter
                            testId="claim-hold"
                            label="Waiting for your maker's claim"
                            elapsedS={Math.max(
                              0,
                              Math.min(holdWin.endS - holdWin.startS, nowS - holdWin.startS),
                            )}
                            totalS={holdWin.endS - holdWin.startS}
                            note={
                              step.leg === "qrl"
                                ? `${QRL_BLOCK_NOTE} ${HOLD_END_NOTE}`
                                : HOLD_END_NOTE
                            }
                          />
                        )
                      ) : (
                        <>
                          {sentEntry !== undefined && awaitingOwnTx(step) && !stepError ? (
                            <WaitMeter
                              testId="own-tx-wait"
                              label="Waiting for the transaction to confirm."
                              elapsedS={nowS - sentEntry.atS}
                              note={step.leg === "qrl" ? QRL_BLOCK_NOTE : undefined}
                            />
                          ) : null}
                          {wrongAccountFor(step) &&
                          step.canRun &&
                          !stepGatedOther(step) &&
                          step.issue === null &&
                          !takerWalkedAway &&
                          !legRefunded &&
                          !awaitingOwnTx(step) ? (
                            <p className="text-xs text-amber-400" data-testid="wrong-account-hint">
                              {wrongAccountMessage(
                                step.leg,
                                requiredAccountFor(step) ?? ownAccountOn(step.leg),
                              )}
                            </p>
                          ) : null}
                          <Button
                            size="sm"
                            className="mt-1"
                            disabled={!stepRunnable(step) || busy !== null || awaitingOwnTx(step)}
                            onClick={view.action}
                          >
                            {busy === actionKey(step.key, step.leg)
                              ? lockStage !== null
                                ? `${lockStage}…`
                                : reportedNow
                                  ? "Waiting for confirmation…"
                                  : "Waiting for wallet…"
                              : view.label}
                          </Button>
                        </>
                      )}
                    </div>
                  ) : (step.canRun || i === highlightIdx) &&
                    !(step.awaitingDepth && view.pendingText !== null) &&
                    i !== carriedIdx ? (
                    <p className="text-xs text-identity-accent">{view.waitingText}</p>
                  ) : null)}
              </div>
            </div>
          );
        })}

        {unverifiedDeliveryPolicyLegs().length > 0 ? (
          <p className="mt-3 rounded-md border border-amber-400/40 bg-amber-400/10 p-3 text-xs text-amber-400">
            The delivery gas policy could not be read from the{" "}
            {unverifiedDeliveryPolicyLegs()
              .map((leg) => legByKey(leg).name)
              .join(" and ")}{" "}
            HTLC, so the settlement gas buffer is unconfirmed against the deployed contract.
            Settlements still carry it, and the next one retries the check. A payout may defer into
            a credit, which this page will show.
          </p>
        ) : null}

        {creditList.length > 0 ? (
          <div
            className="mt-3 space-y-3 rounded-md border border-amber-400/40 bg-amber-400/5 p-3"
            data-testid="payout-credits"
          >
            <div className="space-y-1">
              <h3 className="text-sm font-medium text-amber-400">Deferred payout</h3>
              <p className="text-xs leading-relaxed text-muted-foreground">
                A settled leg could not deliver its payout, so the HTLC is holding the amount as a
                credit for the address it was owed to. The swap is final either way: the credit is
                fully backed and nobody else can redirect it.
              </p>
            </div>
            {creditList.map((view) => {
              const key = creditKey(view.leg, view.token, view.account);
              const destination = withdrawTo[key] ?? "";
              return (
                <div
                  key={key}
                  className="space-y-1.5 border-t border-border/60 pt-2 first:border-t-0 first:pt-0"
                >
                  <dl className="space-y-1 text-xs">
                    <div>
                      <dt className="inline text-muted-foreground">Amount: </dt>
                      <dd className="inline font-medium">{view.display}</dd>
                    </div>
                    <div>
                      <dt className="inline text-muted-foreground">Chain: </dt>
                      <dd className="inline">{legByKey(view.leg).name}</dd>
                    </div>
                    <div>
                      <dt className="inline text-muted-foreground">Owed to: </dt>
                      <dd className="inline">
                        <AddressFingerprint address={view.account} />
                        {view.own ? " (you)" : " (the counterparty)"}
                      </dd>
                    </div>
                    {view.otherSwaps > 0n ? (
                      <div>
                        <dt className="inline text-muted-foreground">
                          Also held for this address:{" "}
                        </dt>
                        <dd className="inline">
                          {view.otherSwapsDisplay} from other swaps. Moving this credit moves the
                          whole balance, because the contract keeps one ledger per address and
                          asset.
                        </dd>
                      </div>
                    ) : null}
                  </dl>
                  {creditExit(view, connectedOn(view.leg)) === "connect" ? (
                    <p className="text-xs text-amber-400">
                      Connect a wallet on {legByKey(view.leg).name} to move this credit. Anyone can
                      pay it to the address that owns it, and only that address can send it
                      somewhere else.
                    </p>
                  ) : creditExit(view, connectedOn(view.leg)) === "withdraw" ? (
                    <div className="space-y-1.5">
                      <label className="block text-xs text-muted-foreground">
                        Send it to
                        <input
                          className="mt-1 w-full rounded-md border border-border bg-transparent px-2 py-1 font-data text-xs"
                          value={destination}
                          placeholder={view.account}
                          aria-label={`Withdrawal destination on ${legByKey(view.leg).name}`}
                          onChange={(event) =>
                            setWithdrawTo((previous) => ({
                              ...previous,
                              [key]: event.target.value,
                            }))
                          }
                        />
                      </label>
                      <Button
                        size="sm"
                        disabled={busy !== null}
                        onClick={() =>
                          withdrawCredit(
                            view,
                            destination.trim() === "" ? view.account : destination.trim(),
                          )
                        }
                      >
                        {busy === `credit-${key}` ? "Waiting for wallet…" : "Withdraw"}
                      </Button>
                      <p className="text-xs text-muted-foreground">
                        Only you can move this credit, and you choose where it lands. Leave the
                        field empty to pay your own address.
                      </p>
                    </div>
                  ) : (
                    <div className="space-y-1.5">
                      <Button size="sm" disabled={busy !== null} onClick={() => pushCredit(view)}>
                        {busy === `credit-${key}` ? "Waiting for wallet…" : "Push to recipient"}
                      </Button>
                      <p className="text-xs text-muted-foreground">
                        {view.own
                          ? "This credit is yours, and only the wallet holding it can choose where it goes. Connect that wallet to pick a destination, or push it now to pay that address from here."
                          : "This pays their own address at your gas cost. It takes no destination, so it cannot send their credit anywhere else."}
                      </p>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        ) : null}

        {refundableLegs.length > 0 && !complete ? (
          <div className="flex gap-2 pt-3">
            {refundableLegs.map((leg) => (
              <Button
                key={leg}
                variant="destructive"
                size="sm"
                disabled={busy !== null}
                onClick={() => refundLeg(leg)}
              >
                {busy === `refund-${leg}`
                  ? "Waiting for wallet…"
                  : `Refund ${legPlan[leg].symbol} leg`}
              </Button>
            ))}
          </div>
        ) : null}

        {releasableLegs.length > 0 && !complete && swap.role !== "taker" ? (
          <div className="space-y-1.5 pt-3">
            <div className="flex gap-2">
              {releasableLegs.map((leg) => (
                <Button
                  key={leg}
                  variant="destructive"
                  size="sm"
                  disabled={busy !== null}
                  onClick={() => releaseLeg(leg)}
                >
                  {busy === `release-${leg}`
                    ? "Waiting for wallet…"
                    : `Release ${legPlan[leg].symbol} escrow`}
                </Button>
              ))}
            </div>
            <p className="text-xs text-muted-foreground">
              Your pre-funded escrow is still unassigned: releasing returns it to your wallet
              immediately and abandons this swap.
            </p>
          </div>
        ) : null}

        {error !== null ? (
          <p className="pt-2 text-sm break-words text-destructive">{error}</p>
        ) : null}

        <div className="flex items-center justify-between pt-4">
          {swap.preimage ? (
            <Button
              variant="link"
              size="sm"
              className="h-auto p-0"
              onClick={() => setShowSecret((v) => !v)}
            >
              {showSecret ? "Hide secret" : "Reveal secret (stays in this browser)"}
            </Button>
          ) : (
            <span className="text-xs text-muted-foreground">The secret stays with the maker</span>
          )}
          {complete ? (
            <Button variant="link" size="sm" className="h-auto p-0" onClick={onDiscard}>
              New swap
            </Button>
          ) : ownLockedLegs.length > 0 ? (
            <span className="max-w-[60%] text-right text-xs text-amber-400">
              Your {ownLockedLegs.map((leg) => legPlan[leg].symbol).join(" and ")} is locked
              on-chain.{" "}
              {releasableLegs.length > 0
                ? "Release it below before discarding: discarding deletes the hashlock the escrow needs."
                : "Refund it below once the timeout opens before discarding: discarding now deletes the hashlock this swap needs to refund."}
            </span>
          ) : prelockChainUnknown ? (
            <span className="max-w-[60%] text-right text-xs text-amber-400">
              Checking your pre-funded escrow on-chain before allowing discard. If your funds are
              still locked, a Release button appears here.
            </span>
          ) : takerPayoutOpen ? (
            <span className="max-w-[60%] text-right text-xs text-muted-foreground">
              Your payout is still open, so this swap cannot be discarded yet.
            </span>
          ) : (
            <Button
              variant="link"
              size="sm"
              className="h-auto p-0"
              onClick={() => {
                if (
                  window.confirm(
                    "Discard this swap? Nothing is locked on your side, so no funds are at risk. Local swap state is deleted.",
                  )
                )
                  onDiscard();
              }}
            >
              Discard swap
            </Button>
          )}
        </div>
        {showSecret && swap.preimage ? (
          <p className="font-data text-xs break-all text-muted-foreground">{swap.preimage}</p>
        ) : null}
      </CardContent>
    </Card>
  );
}
