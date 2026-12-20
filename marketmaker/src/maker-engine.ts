// The maker lifecycle: advance one managed order (fill, lock, claim,
// sponsor, refund), refill the ladder, and run one tick. Moved out of
// index.ts unchanged so a test can drive it with injected collaborators;
// index.ts keeps the process wiring (config, keys, lease, signals).

import { createHash, randomBytes } from "node:crypto";
import { assetInfo, type AssetSymbol } from "./assets.js";
import { REGISTRY_SLOT_S, type Config } from "./config.js";
import type { LegSender, SendOptions } from "./chains.js";
import { cancelOpenListing } from "./drain.js";
import {
  NATIVE_TOKEN,
  QRL_NATIVE_TOKEN,
  getCredit,
  isContractRejection,
  readSwapCredit,
  encodeApprove,
  encodeClaim,
  encodeLock,
  encodeLockToken,
  encodePushCredit,
  encodeRefund,
  encodeWithdrawAll,
  erc20Allowance,
  erc20BalanceOf,
  getConfirmedSwapState,
  getSwapState,
  submitPreflightedClaim,
  SwapStatus,
  type LegKey,
  type LegRpc,
  type LegState,
} from "./htlc.js";
import {
  OrderBookUnavailableError,
  OrderGoneError,
  type OrderBookClient,
  type OrderView,
} from "./orderbook.js";
import { needsReprice, type PriceFeed } from "./price.js";
import {
  MAX_CREDIT_ATTEMPTS,
  canContinueWithoutBook,
  decide,
  pushParked,
  withdrawParked,
  earliestValidFillIntent,
  earliestValidRegistryIntent,
  levelQuote,
  fundsShort,
  inventoryShort,
  shouldPost,
  type BookStatus,
  type Direction,
  type ManagedOrder,
  type ManagedProtocolV1,
  type RegistryIntentV1,
  type SelectedFillIntentV1,
} from "./policy.js";
import {
  allowedTakerOf,
  computeOrderDigest,
  deriveOrderV1Id,
  verifyFillIntentV1,
  verifyRegistryFillIntentV1,
  type FillIntentV1Body,
  type ProtocolSigner,
  type SignedCancelV1,
  type SignedFillV1,
} from "./protocol-signing.js";
import { isRegistryPublishable } from "./registry-calls.js";
import {
  BATCH_MIN_LIFE_S,
  type RegistryFillState,
} from "./registry-publisher.js";
import { decideFillSelection } from "./request-policy.js";
import {
  countInFlight,
  daySwapCount,
  hourUsedUnits,
  inFlightAccounts,
} from "./request-state.js";
import {
  StateFilePoisonedError,
  StateLeaseLostError,
  StateLeaseUnverifiableError,
  type RelistMark,
  type StateFile,
} from "./state.js";
import type { MakerHealth } from "./health.js";
import {
  canRetireExpiredUnfundedQuote,
  LOCAL_RETAINED_ORDER_BUDGET,
  type AdmissionBackoff,
} from "./admission.js";
import type { DeploymentIdentity } from "./deployment.js";

export interface EngineControl {
  /** Set the moment this process stops owning the state lease. */
  leaseLost: boolean;
  stopping: boolean;
  running: boolean;
}

export interface EngineDeps {
  cfg: Config;
  deployment: DeploymentIdentity;
  book: OrderBookClient;
  eth: LegSender;
  qrl: LegSender;
  protocolSigner: ProtocolSigner;
  state: StateFile;
  health: MakerHealth;
  feed: PriceFeed;
  legRpc: Record<LegKey, LegRpc>;
  admissionBackoff: AdmissionBackoff;
  control: EngineControl;
  nowS: () => number;
  log: (...args: unknown[]) => void;
  requestStop: (reason: string, exitCode: number) => void;
  exitOnLostLease: (reason: string) => void;
  /** Request mode only: runs once per tick where the ladder runs its refill. */
  requestStep?: () => Promise<void>;
  /** Present when the OrderRegistry publisher is on. */
  registry?: EngineRegistry;
}

/** The OrderRegistry as the engine sees it. With it, the registry side of a
 *  quote goes on while the book does not answer. */
export interface EngineRegistry {
  /** Requests takers posted on chain for this order, earliest first by
   *  block and log index; absent when MM_REGISTRY_INTENTS is off. */
  requests?: (orderId: string) => readonly RegistryIntentV1[];
  /** Whether the publisher can still record a fill of this order. */
  canRecordFill: (orderId: string) => boolean;
  /** Where the publisher's fill of this order stands. */
  fillState: (orderId: string) => RegistryFillState;
}

export interface MakerEngine {
  advance(managed: ManagedOrder): Promise<OrderView | null>;
  refill(views: Map<string, OrderView | null>): Promise<void>;
  tick(): Promise<void>;
  /** Persist and publish a signed order that is already in the state. */
  publishSignedOrder(managed: ManagedOrder): Promise<OrderView | null>;
}

/** The maker's last look at the price before it answers a taker: go on,
 *  wait for a fresh price (the taker's proposal or request stays
 *  unanswered), or withdraw the order at the moved mid. */
type LastLook =
  | { kind: "go" }
  | { kind: "wait"; why: string }
  | { kind: "reprice"; mid: bigint };

export function createMakerEngine(deps: EngineDeps): MakerEngine {
  const {
    cfg,
    deployment,
    book,
    eth,
    qrl,
    protocolSigner,
    state,
    health,
    feed,
    legRpc,
    admissionBackoff,
    control,
    nowS,
    log,
  } = deps;
  // Read through functions so a check made earlier in a long async body is
  // not narrowed away: the flags change while an await is pending.
  const leaseIsLost = (): boolean => control.leaseLost;
  // The fill-proof check is repeated after awaits on purpose: it is the last
  // read before a FillV1 is signed, so it reads the field through a function.
  const fillProofMissing = (p: ManagedProtocolV1): boolean =>
    p.fillProof === undefined;
  const isHalted = (): boolean => control.leaseLost || control.stopping;

  const initiatorLeg = (d: Direction): LegKey =>
    d === "eth->qrl" ? "eth" : "qrl";
  const responderLeg = (d: Direction): LegKey =>
    d === "eth->qrl" ? "qrl" : "eth";
  const sender = (leg: LegKey) => (leg === "eth" ? eth : qrl);
  const myAddress = (leg: LegKey): string =>
    leg === "eth" ? eth.address : qrl.address;

  const short = (id: string): string => id.slice(0, 8);
  const CANCEL_REASON_OPERATOR = 1;
  const FILL_RESPONSE_TARGET_S = 5 * 60;
  // Pair directions currently too thin to quote, so the operator gets one
  // log line per change and no silent empty ladder.
  const underfunded = new Set<string>();
  const fmtUnits = (value: bigint, decimals: number): string => {
    const scale = 10n ** BigInt(decimals);
    const fraction = ((value % scale) * 10_000n) / scale;
    return `${value / scale}.${fraction.toString().padStart(4, "0")}`;
  };

  function newSecret(): { preimage: string; hashlock: string } {
    const raw = randomBytes(32);
    const digest = createHash("sha256").update(raw).digest("hex");
    return { preimage: `0x${raw.toString("hex")}`, hashlock: `0x${digest}` };
  }

  const registry = deps.registry;
  // MM_REFILL_BATCH: only with the registry on, where the publisher batches
  // what one tick stores.
  const refillBatch =
    cfg.refillBatch && cfg.registry !== null && registry !== undefined;
  const tickS = Math.ceil(cfg.tickMs / 1000);
  // MM_REFILL_BATCH: the clock reading of the running tick, so siblings due
  // within one tick are withdrawn in that tick together.
  let tickClockS: number | undefined;
  // The publisher sends a fill no later than two slots before its response
  // deadline; a request is taken only while a tick more is left on top.
  const REGISTRY_FILL_LEAD_S =
    2 * REGISTRY_SLOT_S + Math.ceil(cfg.tickMs / 1000);
  // Registry on: once the book did not answer, quotes skip their own read of
  // it for the rest of the tick, so a book that hangs costs one timeout per
  // tick, and a quote with a request waiting on chain does not wait for it
  // at all. One read per tick finds the book again.
  let bookUnavailable = false;
  let bookProbedInTick = false;

  /** Registry on: a public ladder quote with nothing sent for it, either
   *  undecided or withdrawn with a signed cancellation. The registry side
   *  carries these alone while the book does not answer. */
  function registryQuote(
    managed: ManagedOrder,
  ): { protocol: ManagedProtocolV1; withdrawn: boolean } | undefined {
    const protocol = managed.protocol;
    if (
      registry === undefined ||
      protocol === undefined ||
      !isRegistryPublishable(managed) ||
      protocol.selectedIntent !== undefined ||
      protocol.registryIntent !== undefined ||
      protocol.fillProof !== undefined ||
      managed.lockSentAt !== null
    ) {
      return undefined;
    }
    return { protocol, withdrawn: protocol.cancelProof !== undefined };
  }

  /** A registry quote neither withdrawn nor expired: it holds its rung on
   *  chain whatever the book reports. */
  function liveRegistryQuote(managed: ManagedOrder): boolean {
    const quote = registryQuote(managed);
    return (
      quote !== undefined &&
      !quote.withdrawn &&
      quote.protocol.orderAuth.expiresAt > nowS()
    );
  }

  /** Requests posted on chain for this order (MM_REGISTRY_INTENTS). */
  function registryRequests(
    managed: ManagedOrder,
  ): readonly RegistryIntentV1[] {
    return registry?.requests?.(managed.id) ?? [];
  }

  /** The secret and the swap terms of a selected proposal, set on the record
   *  the caller persists with the selection, before any fill is signed. */
  function adoptProposal(
    managed: ManagedOrder,
    intent: FillIntentV1Body,
  ): void {
    const secret = newSecret();
    const selectedAt = nowS();
    managed.preimage = secret.preimage;
    managed.hashlock = secret.hashlock;
    managed.initiatorTimeout = selectedAt + cfg.initiatorWindowS;
    managed.responderTimeout = selectedAt + cfg.responderWindowS;
    managed.announcedAt = selectedAt;
    managed.takerEthAccount = intent.takerEthAccount;
    managed.takerQrlAccount = intent.takerQrlAccount;
  }

  /** Forget a selected proposal whose window closed before its fill. */
  function forgetProposal(managed: ManagedOrder): void {
    managed.preimage = null;
    managed.hashlock = null;
    managed.initiatorTimeout = null;
    managed.responderTimeout = null;
    managed.announcedAt = null;
    managed.takerEthAccount = null;
    managed.takerQrlAccount = null;
  }

  /** The response deadline of a fill signed at `issuedAt`. */
  function fillRespondBy(
    issuedAt: number,
    protocol: ManagedProtocolV1,
  ): number {
    const responseWindowS = Math.min(
      FILL_RESPONSE_TARGET_S,
      cfg.responderWindowS - 601,
    );
    if (responseWindowS < 60) {
      throw new Error("responder window is too short for a portable fill");
    }
    return Math.min(issuedAt + responseWindowS, protocol.orderAuth.expiresAt);
  }

  /** The FillV2 for the selected proposal, from the book or the chain. */
  function signFill(
    managed: ManagedOrder,
    protocol: ManagedProtocolV1,
    answer:
      | { selectedIntent: SelectedFillIntentV1 }
      | { registryIntent: RegistryIntentV1 },
    issuedAt: number,
    respondBy: number,
  ): SignedFillV1 {
    if (
      managed.hashlock === null ||
      managed.initiatorTimeout === null ||
      managed.responderTimeout === null
    ) {
      throw new Error(
        `order ${short(managed.id)} lost its persisted fill terms`,
      );
    }
    const selected =
      "selectedIntent" in answer
        ? answer.selectedIntent
        : answer.registryIntent;
    return protocolSigner.signFillV1(
      {
        orderDigest: protocol.orderDigest,
        intentDigest: selected.intentDigest,
        takerEthAccount: selected.intent.takerEthAccount,
        takerQrlAccount: selected.intent.takerQrlAccount,
        releaseCommitment: selected.intent.releaseCommitment,
        hashlock: managed.hashlock,
        initiatorTimeout: managed.initiatorTimeout,
        responderTimeout: managed.responderTimeout,
      },
      {
        order: { order: protocol.order, auth: protocol.orderAuth },
        ...answer,
        issuedAt,
        respondBy,
        ...(managed.request === undefined ? {} : { restricted: true }),
      },
    );
  }

  /** The mid a quote reprices at: its pair's mid moved past the threshold
   *  since it was signed. A null quotedMidMilli (pre-feed record) always
   *  reprices. Null when it stays. */
  function repriceMid(managed: ManagedOrder): bigint | null {
    const mid = feed.current(nowS(), managed.asset);
    if (
      managed.request === undefined &&
      mid !== null &&
      (managed.quotedMidMilli === null ||
        needsReprice(
          BigInt(managed.quotedMidMilli),
          mid,
          cfg.repriceThresholdBps,
        ))
    ) {
      return mid;
    }
    return null;
  }

  /** The last look before a ladder order answers a taker. The reprice check
   *  of a tick reads the cached mid, which can be minutes old; here the
   *  maker must have fetched the pair's mid at most MM_FILL_PRICE_MAX_AGE_S
   *  ago, and fetches it first when the last fetch is older. The age runs
   *  from the fetch: a source whose own timestamps trail (CoinGecko,
   *  CoinPaprika) still answers with the newest price it has. A made-to-size
   *  order keeps its own terms. */
  async function lastLook(managed: ManagedOrder): Promise<LastLook> {
    if (managed.request !== undefined) return { kind: "go" };
    await feed.refreshIfOlder(nowS, managed.asset, cfg.fillPriceMaxAgeS);
    const now = nowS();
    const mid = feed.current(now, managed.asset);
    if (mid === null) return { kind: "wait", why: "no price" };
    const fetchedAtS = feed.fetchedAtS(managed.asset);
    if (fetchedAtS !== null && now - fetchedAtS > cfg.fillPriceMaxAgeS) {
      return { kind: "wait", why: `last fetched ${now - fetchedAtS}s ago` };
    }
    if (
      managed.quotedMidMilli === null ||
      needsReprice(BigInt(managed.quotedMidMilli), mid, cfg.repriceThresholdBps)
    ) {
      return { kind: "reprice", mid };
    }
    return { kind: "go" };
  }

  /** Cancel a listing whose pair's mid moved past the threshold; refill
   *  reposts the rung at the current price. A failed cancel keeps the
   *  managed record so the next tick retries: a stale-priced ghost row left
   *  open on the book is one a taker could take and then wait on forever. */
  async function repriceOffBook(
    managed: ManagedOrder,
    mid: bigint,
    when: string,
  ): Promise<void> {
    try {
      await cancelManaged(managed);
    } catch (err) {
      if (!(err instanceof OrderGoneError)) {
        log(
          `order ${short(managed.id)} reprice cancel failed, keeping to retry:`,
          err instanceof Error ? err.message : err,
        );
        return;
      }
    }
    state.delete(managed.id);
    log(
      `order ${short(managed.id)} repriced off the book${when} (quoted mid ${managed.quotedMidMilli ?? "unknown"}, now ${mid})`,
    );
  }

  /** The signed life left on a ladder rung due for its refresh: withdrawn
   *  near its expiry and reposted, since a take in its last minute would
   *  meet the expiry check of the fill. The extra tick covers a skipped one.
   *  Null while it stays. */
  function refreshDue(
    managed: ManagedOrder,
    protocol: ManagedProtocolV1,
  ): number | null {
    const lifeLeftS = protocol.orderAuth.expiresAt - nowS();
    if (refillBatch && tickClockS !== undefined) {
      // MM_REFILL_BATCH: judged at the tick's clock reading with one more
      // tick of margin, so rungs that share an expiry are withdrawn in the
      // same tick while the tick's own awaits take less than a tick. The
      // real clock keeps today's rule (lead plus one tick), so a rung never
      // stays longer than without the setting; at most one tick less.
      const tickLifeS = protocol.orderAuth.expiresAt - tickClockS;
      if (
        managed.request !== undefined ||
        (tickLifeS >= cfg.orderRefreshLeadS + 2 * tickS &&
          lifeLeftS >= cfg.orderRefreshLeadS + tickS)
      ) {
        return null;
      }
      return lifeLeftS;
    }
    if (
      managed.request !== undefined ||
      lifeLeftS >= cfg.orderRefreshLeadS + Math.ceil(cfg.tickMs / 1000)
    ) {
      return null;
    }
    return lifeLeftS;
  }

  /** Persist a ladder listing's fill proof. With MM_REFILL_BATCH the same
   *  write marks its rung, which then comes back at the paced rate. */
  function persistLadderFill(managed: ManagedOrder): void {
    if (refillBatch && managed.request === undefined) {
      state.upsertTaken(managed, {
        orderId: managed.id,
        asset: managed.asset,
        direction: managed.direction,
        level: managed.level,
      });
      return;
    }
    state.upsert(managed);
  }

  function requireMakerToken(managed: ManagedOrder): string {
    if (managed.token === null) {
      throw new Error(`legacy order ${short(managed.id)} has no maker token`);
    }
    return managed.token;
  }

  function privateMakerToken(managed: ManagedOrder): string | undefined {
    return managed.protocol?.order.visibility === "private"
      ? (managed.token ?? undefined)
      : undefined;
  }

  /**
   * Send options for this order's initiator lock: the moment the node holds
   * the lock, its hash goes to the book, so the taker's page can link it
   * during the block or so before the chain shows it. Display only, and best
   * effort: the post never delays or fails the lock, and a book that refuses
   * it or cannot be reached costs the link and one log line. Only an order
   * under a maker-signed fill is reported, since the book takes no other.
   */
  function lockReport(managed: ManagedOrder, leg: LegKey): SendOptions {
    const token = managed.token;
    // A fill that answers a request posted on chain is unknown to the book.
    if (
      managed.protocol?.fillProof === undefined ||
      managed.protocol.registryIntent !== undefined ||
      token === null
    )
      return {};
    return {
      onSent: (hash) => {
        book
          .lockSent(managed.id, token, { leg, txHash: hash.toLowerCase() })
          .catch((err: unknown) => {
            log(
              `order ${short(managed.id)} lock not reported to the book:`,
              err instanceof Error ? err.message : err,
            );
          });
      },
    };
  }

  async function cancelManaged(managed: ManagedOrder): Promise<OrderView> {
    const protocol = managed.protocol;
    if (protocol === undefined) {
      return book.cancel(managed.id, requireMakerToken(managed));
    }
    if (protocol.fillProof !== undefined) {
      throw new Error(`order ${short(managed.id)} already has a signed fill`);
    }
    return book.cancelSigned(
      managed.id,
      signCancellation(managed, protocol),
      { order: protocol.order, auth: protocol.orderAuth },
      privateMakerToken(managed),
    );
  }

  /** The maker's signed cancellation of this order, issued now. */
  function cancellationOf(protocol: ManagedProtocolV1): SignedCancelV1 {
    return protocolSigner.signCancelV1(
      {
        orderDigest: protocol.orderDigest,
        reasonCode: CANCEL_REASON_OPERATOR,
      },
      {
        orderNonce: protocol.orderAuth.nonce,
        expiresAt: protocol.orderAuth.expiresAt,
        issuedAt: nowS(),
      },
    );
  }

  function signCancellation(
    managed: ManagedOrder,
    protocol: ManagedProtocolV1,
  ): SignedCancelV1 {
    if (protocol.cancelProof === undefined) {
      protocol.cancelProof = cancellationOf(protocol);
      // A cancellation signature is a terminal maker decision. Persist the
      // exact proof before publishing it so every retry is byte-for-byte the
      // same after a timeout, disconnect, or process crash.
      state.upsert(managed);
    }
    return protocol.cancelProof;
  }

  /** Registry on: withdraw a quote while the book does not answer. The
   *  publisher cancels it on chain while enough of its life is left, and the
   *  book gets the same signed cancellation once it answers again. */
  function withdrawWithoutBook(
    managed: ManagedOrder,
    protocol: ManagedProtocolV1,
    reason: string,
  ): void {
    signCancellation(managed, protocol);
    log(
      `order ${short(managed.id)} withdrawn without the book (${reason}); the book gets the signed cancellation once it answers`,
    );
  }

  /**
   * Once a request posted on chain is selected and its fill signed, the
   * order's book listing is withdrawn with a signed cancellation, so a taker
   * proposing there stops waiting on it. Best effort and never awaited: the
   * fill goes out on chain whatever the book does. The cancellation stays out
   * of the order's state, which holds the fill, so the registry record is
   * never cancelled for it.
   */
  function withdrawBookListing(
    managed: ManagedOrder,
    protocol: ManagedProtocolV1,
  ): void {
    const id = managed.id;
    const token = privateMakerToken(managed);
    void (async () => {
      try {
        await book.cancelSigned(
          id,
          cancellationOf(protocol),
          { order: protocol.order, auth: protocol.orderAuth },
          token,
        );
        log(
          `order ${short(id)} withdrawn from the book; its fill answers a request posted on chain`,
        );
      } catch (err) {
        // A listing the book does not hold needs no withdrawal.
        if (err instanceof OrderGoneError) return;
        log(
          `order ${short(id)} listing not withdrawn from the book:`,
          err instanceof Error ? err.message : err,
        );
      }
    })();
  }

  /** The earliest valid request a taker posted on chain for this quote
   *  (MM_REGISTRY_INTENTS) that the maker can still answer, with the
   *  acceptance checks of a book proposal: the same window, order and taker
   *  rules. Null when there is none. */
  function registryRequestToAnswer(
    managed: ManagedOrder,
    protocol: ManagedProtocolV1,
  ): RegistryIntentV1 | null {
    const requests = registryRequests(managed);
    if (registry === undefined || requests.length === 0) return null;
    const now = nowS();
    // A quote this close to its expiry takes no request: the fill could not
    // reach the chain before its response deadline. Its refresh withdraws it.
    if (fillRespondBy(now, protocol) - now <= REGISTRY_FILL_LEAD_S) return null;
    if (!registry.canRecordFill(managed.id)) return null;
    return earliestValidRegistryIntent(
      requests,
      protocol.orderDigest,
      now,
      (candidate) =>
        verifyRegistryFillIntentV1(
          candidate.intent,
          candidate.terms,
          protocol.orderDigest,
          {
            now,
            orderIssuedAt: protocol.orderAuth.issuedAt,
            orderExpiresAt: protocol.orderAuth.expiresAt,
          },
        ),
    );
  }

  /**
   * Answer the earliest valid request posted on chain for this quote after
   * the last look at the price, with the same secret and swap terms and the
   * same FillV2 as a book proposal. "answered" once a request is selected
   * and its fill signed; the publisher sends `fill` from there. A price past
   * the reprice threshold returns the mid to withdraw the quote at; "none"
   * leaves any request unanswered for now.
   */
  async function answerRegistryRequest(
    managed: ManagedOrder,
    protocol: ManagedProtocolV1,
  ): Promise<"answered" | "none" | { reprice: bigint }> {
    if (registryRequestToAnswer(managed, protocol) === null) return "none";
    const look = await lastLook(managed);
    if (look.kind === "reprice") return { reprice: look.mid };
    if (look.kind === "wait") {
      log(
        `order ${short(managed.id)} leaves a request posted on chain for now: no fresh price (${look.why})`,
      );
      return "none";
    }
    // The last look waited on the feed: choose again on what holds now.
    const chosen = registryRequestToAnswer(managed, protocol);
    if (chosen === null) return "none";
    // As for a book proposal: the secret and the selection reach disk before
    // the fill is signed, and the fill before anything is sent.
    adoptProposal(managed, chosen.intent);
    protocol.registryIntent = structuredClone(chosen);
    state.upsert(managed);
    log(
      `order ${short(managed.id)} selected the earliest valid request posted on chain (block ${chosen.block}, log ${chosen.logIndex})`,
    );
    signRegistryFill(managed, protocol);
    return protocol.fillProof !== undefined ? "answered" : "none";
  }

  /** Sign the fill of a request selected on chain, or forget the selection
   *  when its window closed first: a restart can come between the two. */
  function signRegistryFill(
    managed: ManagedOrder,
    protocol: ManagedProtocolV1,
  ): void {
    const chosen = protocol.registryIntent;
    if (chosen === undefined || !fillProofMissing(protocol)) return;
    const issuedAt = nowS();
    const respondBy = fillRespondBy(issuedAt, protocol);
    // The taker's reader takes a fill issued inside the request's window.
    if (
      registry === undefined ||
      issuedAt < chosen.terms.issuedAt ||
      issuedAt >= chosen.terms.expiresAt ||
      respondBy - issuedAt <= REGISTRY_FILL_LEAD_S ||
      !registry.canRecordFill(managed.id)
    ) {
      delete protocol.registryIntent;
      forgetProposal(managed);
      state.upsert(managed);
      log(
        `order ${short(managed.id)} request posted on chain passed before its fill was signed`,
      );
      return;
    }
    protocol.fillProof = signFill(
      managed,
      protocol,
      { registryIntent: chosen },
      issuedAt,
      respondBy,
    );
    persistLadderFill(managed);
    log(
      `order ${short(managed.id)} signed the fill of a request posted on chain; the registry sends it`,
    );
    withdrawBookListing(managed, protocol);
  }

  /** A fill that answers a request posted on chain runs from the chain
   *  alone. It counts as acknowledged once the publisher reports `fill`
   *  mined with success, and the order is dropped without a lock when that
   *  transaction failed or can no longer be sent. False once dropped. */
  function followRegistryFill(
    managed: ManagedOrder,
    protocol: ManagedProtocolV1,
  ): boolean {
    signRegistryFill(managed, protocol);
    if (
      protocol.registryIntent === undefined ||
      protocol.fillProof === undefined ||
      protocol.fillAcknowledged ||
      managed.lockSentAt !== null
    ) {
      return true;
    }
    const fill = registry?.fillState(managed.id) ?? "none";
    if (fill === "on-chain") {
      // Staged on a clone, as a book acknowledgment is: the live record
      // grants the lock only once the state file holds it.
      const staged = structuredClone(managed);
      if (staged.protocol === undefined) {
        throw new Error(
          `order ${short(managed.id)} lost its portable protocol state`,
        );
      }
      staged.protocol.fillAcknowledged = true;
      state.upsert(staged);
      protocol.fillAcknowledged = true;
      log(`order ${short(managed.id)} fill is on chain; the lock follows`);
      return true;
    }
    if (fill === "failed") {
      state.delete(managed.id);
      log(
        `order ${short(managed.id)} fill did not reach the chain; dropped without a lock`,
      );
      return false;
    }
    return true;
  }

  /** Registry on: one pass over an undecided quote while the book does not
   *  answer, in the book's own order: drain and reprice withdraw it, then a
   *  request posted on chain is answered (or the quote withdrawn when the
   *  last look finds the price moved), then a rung near its expiry is
   *  refreshed. True once it no longer holds its rung. */
  async function advanceQuoteWithoutBook(
    managed: ManagedOrder,
    protocol: ManagedProtocolV1,
  ): Promise<boolean> {
    const reason = cfg.drain
      ? "drain"
      : repriceMid(managed) !== null
        ? "reprice"
        : undefined;
    if (reason !== undefined) {
      withdrawWithoutBook(managed, protocol, reason);
      return true;
    }
    const answer = await answerRegistryRequest(managed, protocol);
    if (answer === "answered") return true;
    if (answer !== "none") {
      withdrawWithoutBook(
        managed,
        protocol,
        `reprice at the last look, now ${answer.reprice}`,
      );
      return true;
    }
    if (refreshDue(managed, protocol) !== null) {
      withdrawWithoutBook(managed, protocol, "refresh");
      return true;
    }
    return false;
  }

  /** Registry on: a quote withdrawn while the book does not answer keeps
   *  its signed cancellation for the book and holds no rung meanwhile. It
   *  goes once its signed expiry passes. */
  function withdrawnWithoutBook(
    managed: ManagedOrder,
    protocol: ManagedProtocolV1,
  ): true {
    if (protocol.orderAuth.expiresAt <= nowS()) {
      state.delete(managed.id);
      log(
        `order ${short(managed.id)} expired before its signed cancellation reached the book`,
      );
    }
    return true;
  }

  async function publishFill(managed: ManagedOrder): Promise<OrderView> {
    const protocol = managed.protocol;
    if (
      protocol?.selectedIntent === undefined ||
      protocol.fillProof === undefined
    ) {
      throw new Error(
        `order ${short(managed.id)} has incomplete signed fill state`,
      );
    }
    const filled = await book.fill(
      managed.id,
      protocol.fillProof,
      protocol.selectedIntent,
      { order: protocol.order, auth: protocol.orderAuth },
      privateMakerToken(managed),
    );
    persistAuthenticatedFillObservation(managed, filled);
    return filled;
  }

  function persistAuthenticatedFillObservation(
    managed: ManagedOrder,
    view: OrderView,
  ): void {
    const protocol = managed.protocol;
    if (
      protocol?.fillProof === undefined ||
      view.status !== "locking" ||
      view.fillDigest === undefined
    ) {
      return;
    }
    const fillAcknowledged = true;
    const releaseObserved = protocol.releaseObserved || view.released === true;
    if (
      protocol.fillAcknowledged === fillAcknowledged &&
      protocol.releaseObserved === releaseObserved
    ) {
      return;
    }

    // Stage acknowledgment on a clone. The live decision object changes only
    // after StateFile has durably committed it, so a failed write cannot grant
    // funding authority for this process tick.
    const staged = structuredClone(managed);
    if (staged.protocol === undefined) {
      throw new Error(
        `order ${short(managed.id)} lost its portable protocol state`,
      );
    }
    staged.protocol.fillAcknowledged = fillAcknowledged;
    staged.protocol.releaseObserved = releaseObserved;
    state.upsert(staged);
    protocol.fillAcknowledged = fillAcknowledged;
    protocol.releaseObserved = releaseObserved;
  }

  async function publishSignedOrder(
    managed: ManagedOrder,
  ): Promise<OrderView | null> {
    const protocol = managed.protocol;
    if (protocol === undefined)
      throw new Error("portable order state is missing");
    if (managed.token === null)
      throw new Error("portable order maker capability is missing");
    if (!admissionBackoff.canAttempt(nowS())) return null;
    let created;
    try {
      created =
        managed.request === undefined
          ? await book.createSigned(
              { order: protocol.order, auth: protocol.orderAuth },
              managed.token,
            )
          : await book.createSignedRestricted(
              { order: protocol.order, auth: protocol.orderAuth },
              managed.token,
              managed.request.shareToken,
            );
      admissionBackoff.succeeded();
    } catch (error) {
      if (!(error instanceof OrderBookUnavailableError)) throw error;
      admissionBackoff.failed(nowS());
      log("quote publication deferred; settlement remains active");
      return null;
    }
    if (created.order.id !== managed.id) {
      throw new Error(
        "signed order book response changed the deterministic order id",
      );
    }
    managed.token = created.makerToken;
    state.upsert(managed);
    return created.order;
  }

  async function fetchBook(
    managed: ManagedOrder,
  ): Promise<{ status: BookStatus; view: OrderView | null }> {
    try {
      const protocol = managed.protocol;
      const view =
        protocol === undefined
          ? await book.get(managed.id)
          : await book.getSigned(
              managed.id,
              { order: protocol.order, auth: protocol.orderAuth },
              protocol.fillProof !== undefined &&
                protocol.selectedIntent !== undefined
                ? { fill: protocol.fillProof, intent: protocol.selectedIntent }
                : protocol.cancelProof !== undefined
                  ? { cancel: protocol.cancelProof }
                  : undefined,
              managed.request?.shareToken,
            );
      return { status: view.status, view };
    } catch (err) {
      if (err instanceof OrderGoneError) return { status: "gone", view: null };
      throw err; // network/book outage: skip this order this tick
    }
  }

  async function legStateOrNull(
    leg: LegRpc,
    hashlock: string,
    confirmed: boolean,
  ): Promise<LegState | null> {
    try {
      return confirmed
        ? await getConfirmedSwapState(leg, hashlock, cfg.confirmations)
        : await getSwapState(leg, hashlock);
    } catch {
      return null; // fail closed; decide() treats null as "not verified"
    }
  }

  /** The token a leg escrows for this order: the compiled-in registry address
   *  on the Ethereum leg, the native sentinel on QRL. Never book-provided.
   *  Payout credits are per token, so this is also the credit's key. */
  function legToken(leg: LegKey, asset: AssetSymbol): string {
    return leg === "eth"
      ? (assetInfo(asset).tokenAddress ?? NATIVE_TOKEN)
      : QRL_NATIVE_TOKEN;
  }

  /**
   * The credit this swap left for `account`, in this leg's token. The ledger is
   * keyed only by (token, account), so the amount is attributed to this order's
   * hashlock through its PayoutCredited log and capped by what the ledger still
   * holds. Without that attribution one order would be pinned open by another
   * swap's credit, and a push here could hand another swap's credit to this
   * taker.
   */
  async function creditOrNull(
    leg: LegRpc,
    token: string,
    account: string | null,
    hashlock: string,
    notLockedBeforeS: number,
  ): Promise<bigint | null> {
    if (account === null) return null;
    try {
      const reading = await readSwapCredit(
        leg,
        token,
        account,
        hashlock,
        notLockedBeforeS,
      );
      return reading.credited < reading.global
        ? reading.credited
        : reading.global;
    } catch {
      return null; // fail closed; decide() never retires a record on an unknown credit
    }
  }

  /** A taker whose signed proposal was filled and who never locked their
   *  leg waits out a cooldown before a new request is answered. Two ends
   *  count: this maker locked and the taker's window to lock has closed (the
   *  long cooldown: our capital sat locked), or this maker never locked
   *  because the taker released the take (the short one, and the fill gives
   *  its place in the hour and day budgets back). A response window that ran
   *  out with no lock of ours and no release is our miss and says nothing
   *  about the taker. */
  function noteTakerNeverLocked(
    managed: ManagedOrder,
    rState: LegState | null,
    walkedAway: boolean,
  ): void {
    const requestMode = cfg.requestMode;
    if (requestMode === null || managed.request === undefined) return;
    if (managed.protocol?.fillProof === undefined) return;
    if (rState?.status !== SwapStatus.None) return;
    const t2 = managed.responderTimeout;
    const taker = managed.takerQrlAccount;
    if (t2 === null || taker === null) return;
    if (managed.lockSentAt === null ? !walkedAway : nowS() < t2) return;
    if (managed.lockSentAt !== null) {
      state.addCooldown(taker, nowS() + requestMode.cooldownS);
      return;
    }
    // Released before our lock: a short pause, and the fill leaves the
    // budgets, so repeated early releases cannot use up a day's swaps.
    state.addEarlyReleaseCooldown(
      taker,
      nowS() + requestMode.earlyReleaseCooldownS,
      managed.id,
    );
  }

  async function advance(managed: ManagedOrder): Promise<OrderView | null> {
    if (canRetireExpiredUnfundedQuote(managed, nowS())) {
      state.delete(managed.id);
      log(`portable quote ${short(managed.id)} reached its signed expiry`);
      return null;
    }
    const iLeg = initiatorLeg(managed.direction);
    const rLeg = responderLeg(managed.direction);
    const protocol = managed.protocol;
    // A fill that answers a request posted on chain never consults the book,
    // which did not see that request: the chain and the publisher drive it.
    if (
      protocol?.registryIntent !== undefined &&
      !followRegistryFill(managed, protocol)
    ) {
      return null;
    }
    const chainFill = protocol?.registryIntent !== undefined;
    const quote = registryQuote(managed);
    let bookStatus: BookStatus = "locking";
    let view: OrderView | null = null;
    let bookError: OrderBookUnavailableError | undefined;
    if (
      !chainFill &&
      quote !== undefined &&
      bookUnavailable &&
      (bookProbedInTick || registryRequests(managed).length > 0)
    ) {
      bookError = new OrderBookUnavailableError(
        "order book did not answer earlier in this tick",
      );
    } else if (!chainFill) {
      if (quote !== undefined && bookUnavailable) bookProbedInTick = true;
      try {
        const snapshot = await fetchBook(managed);
        bookStatus = snapshot.status;
        view = snapshot.view;
        bookUnavailable = false;
      } catch (error) {
        if (!(error instanceof OrderBookUnavailableError)) throw error;
        bookError = error;
        // This failed read is the tick's one look at the book: the quotes
        // after it go on without the book until the next tick.
        if (registry !== undefined) {
          bookUnavailable = true;
          bookProbedInTick = true;
        }
      }
    }
    if (view !== null) persistAuthenticatedFillObservation(managed, view);
    // The moment this maker first saw the taker's release: a cooldown for a
    // walk-away counts only a release seen before the fill's response window
    // ended.
    if (
      managed.request !== undefined &&
      managed.request.releaseSeenAt === undefined &&
      (view?.released === true || protocol?.releaseObserved === true)
    ) {
      managed.request.releaseSeenAt = nowS();
      state.upsert(managed);
    }

    const hashlock = managed.hashlock;
    // Payout credits are read alongside chain state: the deferred half of a
    // settlement is invisible in getSwap, which reports Claimed either way.
    const takerOnInitiatorLeg =
      iLeg === "eth" ? managed.takerEthAccount : managed.takerQrlAccount;
    const [
      iState,
      rState,
      rConfirmed,
      ourResponderCredit,
      ourInitiatorCredit,
      takerCredit,
    ] = hashlock
      ? await Promise.all([
          legStateOrNull(legRpc[iLeg], hashlock, false),
          legStateOrNull(legRpc[rLeg], hashlock, false),
          legStateOrNull(legRpc[rLeg], hashlock, true),
          creditOrNull(
            legRpc[rLeg],
            legToken(rLeg, managed.asset),
            myAddress(rLeg),
            hashlock,
            managed.createdAt,
          ),
          creditOrNull(
            legRpc[iLeg],
            legToken(iLeg, managed.asset),
            myAddress(iLeg),
            hashlock,
            managed.createdAt,
          ),
          creditOrNull(
            legRpc[iLeg],
            legToken(iLeg, managed.asset),
            takerOnInitiatorLeg,
            hashlock,
            managed.createdAt,
          ),
        ])
      : [null, null, null, null, null, null];

    if (bookError !== undefined && !canContinueWithoutBook(managed, iState)) {
      // Registry on: the registry side of a quote goes on alone. Requests
      // posted on chain are answered, and quotes are withdrawn and replaced
      // on their usual schedule, on chain only. A quote that stays keeps its
      // rung through this error, as it does without the registry.
      if (
        quote !== undefined &&
        (quote.withdrawn
          ? withdrawnWithoutBook(managed, quote.protocol)
          : await advanceQuoteWithoutBook(managed, quote.protocol))
      ) {
        return null;
      }
      throw bookError;
    }
    if (bookError !== undefined) {
      log(
        `order ${short(managed.id)} book unavailable; continuing from durable settlement state`,
      );
    }
    let newLockBlockedByBook = false;

    if (
      protocol !== undefined &&
      protocol.orderAuth.expiresAt <= nowS() &&
      protocol.fillProof === undefined &&
      protocol.cancelProof === undefined &&
      !canContinueWithoutBook(managed, iState)
    ) {
      state.delete(managed.id);
      log(
        `portable order ${short(managed.id)} expired before a signed terminal decision`,
      );
      return view;
    }

    // A signed listing is persisted before its first publish. A missing row
    // therefore means the prior create request never landed, and the exact
    // OrderV1 can be retried without minting another nonce or listing.
    if (
      bookStatus === "gone" &&
      protocol !== undefined &&
      protocol.selectedIntent === undefined &&
      protocol.fillProof === undefined &&
      protocol.cancelProof === undefined
    ) {
      if (protocol.orderAuth.expiresAt <= nowS()) {
        state.delete(managed.id);
        return null;
      }
      // The book lost this listing; the chain did not. The registry side
      // takes its turn first (drain and reprice withdraw it, a request
      // posted on chain is answered, a rung near its expiry is refreshed),
      // then the listing goes back to the book.
      if (
        quote !== undefined &&
        !quote.withdrawn &&
        (await advanceQuoteWithoutBook(managed, quote.protocol))
      ) {
        return null;
      }
      const published = await publishSignedOrder(managed);
      if (published !== null)
        log(
          `recovered portable order ${short(managed.id)} with its original proof`,
        );
      return published;
    }

    // Terminal protocol decisions take precedence over changing operator or
    // market conditions. Once persisted, publish the identical artifact on
    // every uncertain retry and never sign the opposite terminal action.
    if (protocol?.cancelProof !== undefined) {
      if (bookStatus === "cancelled") {
        state.delete(managed.id);
        return view;
      }
      // Past its signed expiry the book takes no cancellation: it refuses one
      // as expired and later drops the row. Nothing is left to publish then,
      // so the record goes, unless a selected proposal or a fill holds it.
      const unheld =
        protocol.selectedIntent === undefined &&
        protocol.fillProof === undefined;
      if (bookStatus === "gone") {
        if (unheld && protocol.orderAuth.expiresAt <= nowS()) {
          state.delete(managed.id);
          log(
            `order ${short(managed.id)} expired before its signed cancellation landed`,
          );
        }
        return view;
      }
      if (bookStatus !== "open") {
        throw new Error(
          `order ${short(managed.id)} conflicts with its signed cancellation`,
        );
      }
      try {
        await book.cancelSigned(
          managed.id,
          protocol.cancelProof,
          { order: protocol.order, auth: protocol.orderAuth },
          privateMakerToken(managed),
        );
      } catch (error) {
        const refusedAsExpired =
          error instanceof OrderGoneError ||
          (error instanceof Error &&
            error.message === "referenced order is expired");
        if (
          !refusedAsExpired ||
          !unheld ||
          protocol.orderAuth.expiresAt > nowS()
        ) {
          throw error;
        }
        state.delete(managed.id);
        log(
          `order ${short(managed.id)} expired before its signed cancellation landed`,
        );
        return view;
      }
      state.delete(managed.id);
      log(`order ${short(managed.id)} signed cancellation published`);
      return view;
    }
    if (protocol?.fillProof !== undefined && bookStatus === "open") {
      try {
        const filled = await publishFill(managed);
        log(`order ${short(managed.id)} signed fill published`);
        return filled;
      } catch (error) {
        if (
          !(error instanceof OrderBookUnavailableError) ||
          !canContinueWithoutBook(managed, iState)
        ) {
          throw error;
        }
        newLockBlockedByBook = true;
        log(
          `order ${short(managed.id)} fill publication unavailable; continuing settlement checks`,
        );
      }
    }

    // Drain is an explicit operator state: pull unfunded exposure from the
    // book, but keep every accepted or funded lifecycle under management
    // until it reaches its normal terminal state.
    if (cfg.drain && protocol?.fillProof === undefined) {
      try {
        const cancelled = await cancelOpenListing(
          true,
          bookStatus,
          () => cancelManaged(managed),
          (err) => err instanceof OrderGoneError,
        );
        if (cancelled) {
          state.delete(managed.id);
          log(`order ${short(managed.id)} cancelled for drain`);
          return view;
        }
      } catch (err) {
        log(
          `order ${short(managed.id)} drain cancel failed, keeping to retry:`,
          err instanceof Error ? err.message : err,
        );
        return view;
      }
    }

    // Reprice a still-open listing when ITS pair's mid drifted past the
    // threshold: cancel it and let refill repost the rung at the current
    // price. A null quotedMidMilli (pre-feed record) always reprices.
    if (bookStatus === "open" && protocol?.fillProof === undefined) {
      const mid = repriceMid(managed);
      if (mid !== null) {
        await repriceOffBook(managed, mid, "");
        return view;
      }
      // Liveness ping so the listing stays in the take-by-terms matchable
      // set; every tick is well inside the book's presence TTL.
      if (managed.token !== null) {
        await book.heartbeat(managed.id, managed.token).catch(() => undefined);
      }
    }

    // Portable listings use signed taker intents and a maker-signed FillV1.
    // The generated secret plus chosen intent reaches disk first. The exact
    // fill body and authorization then reaches disk before any network send.
    if (
      bookStatus === "open" &&
      protocol !== undefined &&
      protocol.fillProof === undefined
    ) {
      let selected = protocol.selectedIntent;
      if (
        selected !== undefined &&
        fillProofMissing(protocol) &&
        selected.auth.expiresAt <= nowS()
      ) {
        delete protocol.selectedIntent;
        forgetProposal(managed);
        state.upsert(managed);
        selected = undefined;
      }
      if (selected === undefined) {
        let candidates: SelectedFillIntentV1[] = [];
        try {
          candidates = await book.intents(
            managed.id,
            privateMakerToken(managed),
          );
        } catch (err) {
          // Registry on: a book that lists the quote but cannot serve its
          // proposals holds up no request posted on chain. The quote goes on
          // as one with no valid proposal. Otherwise the error stands.
          if (
            !(err instanceof OrderBookUnavailableError) ||
            quote === undefined
          ) {
            throw err;
          }
          bookUnavailable = true;
        }
        const chooseProposal = () =>
          earliestValidFillIntent(
            candidates,
            protocol.orderDigest,
            nowS(),
            (candidate) =>
              verifyFillIntentV1(
                candidate.intent,
                candidate.auth,
                protocol.orderDigest,
                {
                  now: nowS(),
                  orderIssuedAt: protocol.orderAuth.issuedAt,
                  orderExpiresAt: protocol.orderAuth.expiresAt,
                  // A made-to-size order answers its two named accounts only.
                  ...(managed.request === undefined
                    ? {}
                    : { allowedTaker: allowedTakerOf(protocol.order) }),
                },
              ),
          );
        let selectedNow = chooseProposal();
        if (selectedNow === null) {
          // No valid book proposal: a request posted on chain comes next.
          if (quote !== undefined && !quote.withdrawn) {
            const answer = await answerRegistryRequest(managed, quote.protocol);
            if (answer === "answered") return null;
            if (answer !== "none") {
              await repriceOffBook(
                managed,
                answer.reprice,
                " at the last look",
              );
              return view;
            }
          }
          // Proposals are served above, so this runs only when none is
          // valid. A ladder rung near its signed expiry is withdrawn here and
          // refill reposts its level in this tick: a take in the rung's last
          // minute would meet the expiry check below and be cancelled. The
          // extra tick covers a skipped tick: a take served two ticks after
          // this check still finds at least the lead minus one tick, which
          // the config keeps at 60 s or more.
          const lifeLeftS = refreshDue(managed, protocol);
          if (lifeLeftS === null) return view;
          try {
            await cancelManaged(managed);
          } catch (err) {
            if (!(err instanceof OrderGoneError)) {
              // Keep the record with its persisted cancellation for the next
              // tick. Its level stays reserved, so no second rung is posted.
              log(
                `order ${short(managed.id)} refresh cancel failed, keeping to retry:`,
                err instanceof Error ? err.message : err,
              );
              return view;
            }
          }
          state.delete(managed.id);
          log(
            `order ${short(managed.id)} refreshed off the book with ${lifeLeftS}s of signed life left`,
          );
          return view;
        }

        // The last look runs before the selection reaches disk, as the fill
        // gate below does: without a fresh price the proposal stays on the
        // book for a later tick, and a moved price withdraws the order.
        const look = await lastLook(managed);
        if (look.kind === "wait") {
          log(
            `order ${short(managed.id)} leaves a proposal for now: no fresh price (${look.why})`,
          );
          return view;
        }
        if (look.kind === "reprice") {
          await repriceOffBook(managed, look.mid, " at the last look");
          return view;
        }
        // The fetch can take seconds: choose again, so a proposal that
        // lapsed meanwhile never reaches disk.
        selectedNow = chooseProposal();
        if (selectedNow === null) {
          log(
            `order ${short(managed.id)} proposal lapsed during the last look`,
          );
          return view;
        }

        // The fill gate runs before the selection reaches disk: a declined
        // proposal leaves no selected intent behind, which a stored
        // cancellation could not coexist with.
        if (managed.request !== undefined && cfg.requestMode !== null) {
          const limits = cfg.requestMode.assetLimits.get(managed.asset);
          if (limits === undefined) {
            throw new Error(`order ${short(managed.id)} has no asset limits`);
          }
          const fills = state.fills();
          const gate = decideFillSelection({
            inflight: countInFlight(state.all(), managed.id),
            maxInflight: cfg.requestMode.maxInflight,
            orderExpiresAt: protocol.orderAuth.expiresAt,
            nowS: nowS(),
            orderAssetUnits: BigInt(managed.request.assetUnits),
            hourUsedAssetUnits: hourUsedUnits(fills, managed.asset, nowS()),
            daySwaps: daySwapCount(fills, nowS()),
            hourBudgetAssetUnits: limits.hourBudget,
            dayMaxSwaps: cfg.requestMode.dayMaxSwaps,
          });
          // One account holds one swap at a time: another order of this
          // maker already in flight for this taker declines the selection.
          const takerHasSwap = inFlightAccounts(
            state.all().filter((o) => o.id !== managed.id),
          ).has(selectedNow.intent.takerQrlAccount.toLowerCase());
          if (takerHasSwap) {
            log(
              `order ${short(managed.id)} proposal declined (taker-in-flight); order cancelled`,
            );
            return cancelManaged(managed);
          }
          if (gate.decision === "decline") {
            log(
              `order ${short(managed.id)} proposal declined (${gate.reason}); order cancelled`,
            );
            return cancelManaged(managed);
          }
        }

        adoptProposal(managed, selectedNow.intent);
        protocol.selectedIntent = selectedNow;
        state.upsert(managed);
        selected = selectedNow;
      }

      if (fillProofMissing(protocol)) {
        const issuedAt = nowS();
        if (issuedAt >= selected.auth.expiresAt) return view;
        const respondBy = fillRespondBy(issuedAt, protocol);
        if (respondBy - issuedAt < 60) {
          const cancelled = await cancelManaged(managed);
          state.delete(managed.id);
          log(
            `order ${short(managed.id)} cancelled before fill: signed order expiry is too near`,
          );
          return cancelled;
        }
        protocol.fillProof = signFill(
          managed,
          protocol,
          { selectedIntent: selected },
          issuedAt,
          respondBy,
        );
        if (managed.request === undefined) {
          persistLadderFill(managed);
        } else {
          // The fill spends the hour and day budgets, so the log entry and
          // the proof reach disk in one write.
          state.upsertFilled(managed, {
            orderId: managed.id,
            asset: managed.asset,
            at: issuedAt,
            assetUnits: managed.request.assetUnits,
          });
        }
      }
      const filled = await publishFill(managed);
      log(
        `order ${short(managed.id)} selected the earliest valid signed intent`,
      );
      return filled;
    }

    // A persisted FillV1 is the portable coordination record. Once signed,
    // its lifecycle remains locking even if this mirror disappears or lies
    // about terminal status. Chain state and the local proof take over.
    const lifecycleBookStatus: BookStatus =
      protocol?.fillProof === undefined ? bookStatus : "locking";
    const fillResponseExpired =
      protocol?.fillProof !== undefined &&
      nowS() >= protocol.fillProof.auth.expiresAt;
    const sponsorMarginS = Math.ceil(cfg.txTimeoutMs / 1000) + 60;
    // The taker's own release. A response window that ran out with no lock
    // of ours and no release is this maker's miss and writes no cooldown.
    const releaseSeenAt = managed.request?.releaseSeenAt;
    const responseEndsAt = protocol?.fillProof?.auth.expiresAt;
    const walkedAway =
      releaseSeenAt !== undefined &&
      responseEndsAt !== undefined &&
      releaseSeenAt < responseEndsAt;
    const decision = decide({
      bookStatus: lifecycleBookStatus,
      released: Boolean(view?.released) || fillResponseExpired,
      managed,
      iState,
      rState,
      rConfirmed,
      expectedRecipient: myAddress(rLeg),
      expectedAmountWei: BigInt(managed.toAmount),
      // We receive the order's ETH-leg asset only when the taker locks the
      // ETH leg (direction qrl->eth); the QRL leg is always native. The
      // address comes from the compiled-in registry, never from the book.
      expectedToken: legToken(rLeg, managed.asset),
      nowS: nowS(),
      resendAfterS: cfg.resendAfterS,
      claimSafetyS: cfg.claimSafetyS,
      lockGraceS: cfg.lockGraceS,
      // A made-to-size order carries its own marker, set when it was signed,
      // so the switch can change later without changing what the taker was
      // promised.
      sponsorClaims: managed.request?.sponsored ?? cfg.sponsorClaims,
      ourInitiator: myAddress(iLeg),
      takerOnInitiatorLeg,
      sponsorMarginS,
      ourResponderCredit,
      ourInitiatorCredit,
      takerCredit,
    });

    switch (decision) {
      case "wait":
        break;

      case "announce": {
        if (protocol !== undefined) {
          throw new Error(
            `portable order ${short(managed.id)} entered the legacy accepted state`,
          );
        }
        if (view === null) break;
        if (managed.preimage === null || managed.hashlock === null) {
          // Crash safety: the secret hits disk before the book ever sees
          // the hashlock, mirroring the frontend maker flow.
          const secret = newSecret();
          managed.preimage = secret.preimage;
          managed.hashlock = secret.hashlock;
          state.upsert(managed);
        }
        const t1 = nowS() + cfg.initiatorWindowS;
        const t2 = nowS() + cfg.responderWindowS;
        const announced = await book.announceHashlock(managed.id, {
          token: requireMakerToken(managed),
          hashlock: managed.hashlock,
          initiatorTimeout: t1,
          responderTimeout: t2,
        });
        // Taker addresses come from the announce response, not the earlier
        // view: the pairing is only frozen once the order is locking, and a
        // release + re-accept in between could have swapped takers.
        managed.takerEthAccount =
          announced.takerEthAccount ?? view.takerEthAccount;
        managed.takerQrlAccount =
          announced.takerQrlAccount ?? view.takerQrlAccount;
        managed.initiatorTimeout = t1;
        managed.responderTimeout = t2;
        managed.announcedAt = nowS();
        state.upsert(managed);
        log(
          `order ${short(managed.id)} taken; hashlock announced, t2 in ${cfg.responderWindowS}s`,
        );
        break;
      }

      case "lock": {
        if (newLockBlockedByBook) break;
        const recipient =
          iLeg === "eth" ? managed.takerEthAccount : managed.takerQrlAccount;
        if (
          !recipient ||
          managed.hashlock === null ||
          managed.initiatorTimeout === null
        )
          break;
        // Final walk-away check against a release that landed since the tick's
        // book read. An acknowledged portable fill may keep progressing during
        // a coordination outage because its exact terminal proof is durable.
        let fresh: Awaited<ReturnType<typeof fetchBook>> | null = null;
        // A fill that answers a request posted on chain has no book row to
        // read: the book never saw it.
        if (!chainFill) {
          try {
            fresh = await fetchBook(managed);
          } catch (error) {
            if (!(error instanceof OrderBookUnavailableError)) throw error;
            if (!canContinueWithoutBook(managed, iState)) throw error;
          }
        }
        if (fresh !== null && fresh.view !== null) {
          persistAuthenticatedFillObservation(managed, fresh.view);
        }
        if (
          (protocol?.fillProof !== undefined &&
            nowS() >= protocol.fillProof.auth.expiresAt) ||
          protocol?.releaseObserved === true ||
          fresh?.view?.released ||
          (protocol?.fillProof !== undefined &&
            managed.lockSentAt === null &&
            fresh !== null &&
            fresh.status !== "locking") ||
          (protocol === undefined &&
            fresh !== null &&
            (fresh.status === "gone" || fresh.status === "cancelled"))
        ) {
          log(
            `order ${short(managed.id)} not locking: response window closed or taker released`,
          );
          break;
        }
        const token =
          iLeg === "eth" ? assetInfo(managed.asset).tokenAddress : null;
        if (token !== null) {
          // ERC-20 leg: exact-amount approve, then lockToken with value 0.
          // The allowance read happens before lockSentAt is persisted (it is
          // just a read); the sends happen after, exactly like the native
          // path, so a crash mid-sequence never double-spends: on resume an
          // allowance already equal to the amount skips the approve, and a
          // landed lockToken flips iState so decide() never re-locks.
          const amount = BigInt(managed.fromAmount);
          const allowance = await erc20Allowance(
            legRpc.eth,
            token,
            eth.address,
            cfg.ethHtlc,
          );
          managed.lockSentAt = nowS();
          state.upsert(managed);
          if (allowance !== amount) {
            if (
              allowance !== 0n &&
              assetInfo(managed.asset).quirks.approvalRace
            ) {
              // USDT-style tokens revert on nonzero -> nonzero approve;
              // reset to 0 first and wait for it to land.
              await eth.send(encodeApprove(cfg.ethHtlc, 0n), 0n, token);
            }
            await eth.send(encodeApprove(cfg.ethHtlc, amount), 0n, token);
          }
          const hash = await eth.send(
            encodeLockToken(
              managed.hashlock,
              recipient,
              token,
              amount,
              managed.initiatorTimeout,
            ),
            0n,
            undefined,
            lockReport(managed, "eth"),
          );
          log(
            `order ${short(managed.id)} locked ${managed.asset} on ${iLeg} leg, tx ${hash}`,
          );
          break;
        }
        managed.lockSentAt = nowS();
        state.upsert(managed);
        const hash = await sender(iLeg).send(
          encodeLock(
            iLeg,
            managed.hashlock,
            recipient,
            managed.initiatorTimeout,
          ),
          BigInt(managed.fromAmount),
          undefined,
          lockReport(managed, iLeg),
        );
        log(`order ${short(managed.id)} locked ${iLeg} leg, tx ${hash}`);
        break;
      }

      case "claim": {
        if (managed.hashlock === null || managed.preimage === null) break;
        const claimData = encodeClaim(rLeg, managed.hashlock, managed.preimage);
        // A reverted claim rolls the HTLC state back to Open while calldata
        // may expose the preimage. Simulate the exact transaction from the
        // actual sender against latest state immediately before submission,
        // and fail closed on every RPC/EVM error. Issuer policy or other
        // chain state can still change between this check and mining, so the
        // timeout safety margin remains required.
        const hash = await submitPreflightedClaim(
          legRpc[rLeg],
          myAddress(rLeg),
          claimData,
          async () => {
            managed.claimSentAt = nowS();
            state.upsert(managed);
            return sender(rLeg).send(claimData, 0n, undefined, {
              settlement: true,
            });
          },
          // The claim cutoff, re-checked against a fresh read of the escrow's
          // own deadline immediately before the secret goes out. A margin
          // checked when this decision was taken is not a margin at broadcast
          // (docs/FINALITY.md section 3.3).
          { hashlock: managed.hashlock, marginS: cfg.claimSafetyS, nowS },
        );
        log(
          `order ${short(managed.id)} claimed ${rLeg} leg (secret revealed), tx ${hash}`,
        );
        break;
      }

      case "sponsor": {
        if (managed.hashlock === null || managed.preimage === null) break;
        // The preimage is already public; this pays the taker their leg at
        // our gas cost. Same simulate-then-send path as our own claim. It is
        // an optional courtesy on a swap we were already paid for, so the
        // attempt is recorded up front (spacing retries by resendAfterS) and
        // a failure, such as the taker having claimed first, is only logged.
        managed.sponsorSentAt = nowS();
        state.upsert(managed);
        const claimData = encodeClaim(iLeg, managed.hashlock, managed.preimage);
        try {
          const hash = await submitPreflightedClaim(
            legRpc[iLeg],
            myAddress(iLeg),
            claimData,
            // A sponsored claim carries the settlement buffer above all: the
            // taker holds no gas on this chain, so a payout deferred into a
            // credit would leave them behind a withdrawal they cannot send.
            () =>
              sender(iLeg).send(claimData, 0n, undefined, { settlement: true }),
            { hashlock: managed.hashlock, marginS: sponsorMarginS, nowS },
          );
          log(
            `order ${short(managed.id)} claimed ${iLeg} leg for the taker (sponsored gas), tx ${hash}`,
          );
        } catch (err) {
          // The usual cause is benign: the taker's own claim was already in
          // flight when the preflight passed, and it landed first. The send
          // also throws when the receipt wait times out after the broadcast,
          // and the maker's own claim can still be mined after that. Re-read
          // the escrow so a claimed leg is not logged as a failure, and name
          // no claimer, because the read cannot tell the two cases apart. A
          // read error falls back to the original message; nothing here is
          // retried or decided.
          let claimedAlready = false;
          try {
            const now = await getSwapState(legRpc[iLeg], managed.hashlock);
            claimedAlready = now.status === SwapStatus.Claimed;
          } catch {
            // Unknown state: keep the original message.
          }
          if (claimedAlready) {
            log(
              `order ${short(managed.id)} sponsored claim not needed: the ${iLeg} leg is already claimed`,
            );
          } else {
            log(
              `order ${short(managed.id)} sponsored claim skipped:`,
              err instanceof Error ? err.message : err,
            );
          }
        }
        break;
      }

      case "refund": {
        if (managed.hashlock === null) break;
        noteTakerNeverLocked(managed, rState, walkedAway);
        managed.refundSentAt = nowS();
        state.upsert(managed);
        const hash = await sender(iLeg).send(
          encodeRefund(iLeg, managed.hashlock),
          0n,
          undefined,
          { settlement: true },
        );
        log(
          `order ${short(managed.id)} refunded ${iLeg} leg (taker never finished), tx ${hash}`,
        );
        break;
      }

      case "withdraw": {
        // A settlement could not deliver and credited us. The credit is ours
        // and only we can move it, so it goes straight to our own address. It
        // sits on the responder leg after a claim of the taker's escrow, and on
        // the leg we funded after a refund or a release of our own.
        const leg = (ourResponderCredit ?? 0n) > 0n ? rLeg : iLeg;
        managed.withdrawSentAt = nowS();
        state.upsert(managed);
        const token = legToken(leg, managed.asset);
        try {
          const hash = await sender(leg).send(
            encodeWithdrawAll(leg, token, myAddress(leg)),
            0n,
            undefined,
            { settlement: true },
          );
          log(
            `order ${short(managed.id)} withdrew a deferred payout on the ${leg} leg, tx ${hash}`,
          );
        } catch (err) {
          // A credit that will not move is conserved on chain. Throwing here
          // would abort the whole tick and flip health to degraded on a
          // condition only an operator can resolve. Only the contract refusing
          // the call counts towards giving up: a timeout or an unreachable node
          // says nothing about whether this credit can move.
          const rejected = isContractRejection(err);
          if (rejected) {
            managed.withdrawAttempts = (managed.withdrawAttempts ?? 0) + 1;
            managed.withdrawFirstRejectedAt =
              managed.withdrawFirstRejectedAt ?? nowS();
            state.upsert(managed);
          }
          log(
            `order ${short(managed.id)} credit withdrawal failed (${
              rejected
                ? `contract rejection ${managed.withdrawAttempts ?? 0} of ${MAX_CREDIT_ATTEMPTS}`
                : "transient, cap untouched"
            }):`,
            err instanceof Error ? err.message : err,
          );
          if (withdrawParked(managed, nowS())) {
            log(
              `ATTENTION order ${short(managed.id)}: giving up on a deferred payout owed to this maker on the ${leg} leg after ${MAX_CREDIT_ATTEMPTS} contract rejections over at least a day. The value is conserved in the HTLC credit ledger and needs an operator; the order is released so it cannot hold a listing slot.`,
            );
            state.recordStrandedCredit({
              orderId: managed.id,
              leg,
              token,
              account: myAddress(leg),
              hashlock: managed.hashlock ?? "",
              amount: String(
                (leg === rLeg ? ourResponderCredit : ourInitiatorCredit) ?? 0n,
              ),
              parkedAt: nowS(),
              owner: "maker",
            });
          }
        }
        break;
      }

      case "push": {
        // The taker's payout deferred into a credit. pushCredit is
        // permissionless and takes no destination, so this can only pay the
        // taker: it finishes the sponsored claim without gaining any redirect
        // authority. A courtesy on a swap we were already paid for, so a
        // failure is logged and retried on the marker's own spacing.
        if (takerOnInitiatorLeg === null) break;
        managed.pushSentAt = nowS();
        state.upsert(managed);
        const token = legToken(iLeg, managed.asset);
        try {
          const hash = await sender(iLeg).send(
            encodePushCredit(iLeg, token, takerOnInitiatorLeg),
            0n,
            undefined,
            { settlement: true },
          );
          log(
            `order ${short(managed.id)} pushed the taker's deferred payout on the ${iLeg} leg, tx ${hash}`,
          );
        } catch (err) {
          const rejected = isContractRejection(err);
          if (rejected) {
            managed.pushAttempts = (managed.pushAttempts ?? 0) + 1;
            managed.pushFirstRejectedAt = managed.pushFirstRejectedAt ?? nowS();
            state.upsert(managed);
          }
          log(
            `order ${short(managed.id)} credit push skipped (${
              rejected
                ? `contract rejection ${managed.pushAttempts ?? 0} of ${MAX_CREDIT_ATTEMPTS}`
                : "transient, cap untouched"
            }):`,
            err instanceof Error ? err.message : err,
          );
          if (pushParked(managed, nowS())) {
            log(
              `ATTENTION order ${short(managed.id)}: giving up on pushing a deferred payout to the taker on the ${iLeg} leg after ${MAX_CREDIT_ATTEMPTS} contract rejections over at least a day. The credit is conserved and the taker can still collect it themselves; this order is released.`,
            );
            state.recordStrandedCredit({
              orderId: managed.id,
              leg: iLeg,
              token,
              account: takerOnInitiatorLeg,
              hashlock: managed.hashlock ?? "",
              amount: String(takerCredit ?? 0n),
              parkedAt: nowS(),
              // The taker's own payout. If their address can never receive, no
              // action by anyone clears this, so it is reported and it never
              // gates a drain.
              owner: "counterparty",
            });
          }
        }
        break;
      }

      case "finish":
      case "abort": {
        if (
          decision === "abort" &&
          bookStatus !== "gone" &&
          bookStatus !== "cancelled"
        ) {
          try {
            if (protocol?.fillProof === undefined) {
              await cancelManaged(managed);
            }
          } catch (err) {
            if (!(err instanceof OrderGoneError)) {
              // Keep the record and retry the cancel next tick, so no live
              // listing is orphaned that no maker will service.
              log(
                `order ${short(managed.id)} abort cancel failed, keeping to retry:`,
                err instanceof Error ? err.message : err,
              );
              break;
            }
          }
        }
        noteTakerNeverLocked(managed, rState, walkedAway);
        state.delete(managed.id);
        log(
          `order ${short(managed.id)} ${decision === "finish" ? "settled" : "dropped"}`,
        );
        break;
      }
    }
    return view;
  }

  /** The ladder's balances for one refill: native coin on each leg and each
   *  configured token on the Ethereum leg. */
  interface RefillFunds {
    balances: Record<LegKey, bigint>;
    tokenBalances: Map<AssetSymbol, bigint>;
  }

  /** The quote of one rung and the inputs of its post decision. Logs once
   *  when the pair direction turns too thin to quote, and once when it is
   *  funded again. */
  function rungDecision(args: {
    asset: AssetSymbol;
    direction: Direction;
    level: number;
    mid: bigint;
    myOpenCount: number;
    inflight: number;
    funds: RefillFunds;
  }): {
    quote: ReturnType<typeof levelQuote>;
    refillInput: Parameters<typeof shouldPost>[0];
  } {
    const { asset, direction, level, mid, myOpenCount, inflight, funds } = args;
    const { balances, tokenBalances } = funds;
    const info = assetInfo(asset);
    const policy = cfg.assetPolicies.get(asset);
    if (policy === undefined) throw new Error(`${asset} has no ladder policy`);
    const fromLeg = initiatorLeg(direction);
    const quote = levelQuote({
      direction,
      level,
      baseUnits: policy.baseUnits,
      midPriceMilli: mid,
      stepBps: cfg.levelStepBps,
      assetDecimals: info.decimals,
    });
    // From-side inventory is the asset's ERC-20 balance when the maker
    // escrows a token, native coin otherwise. The ETH native balance is
    // always the gas budget for a token pair's ETH-leg actions (approve,
    // lockToken, claim), so it must hold its reserve even when the
    // listed inventory is a token.
    const fromToken = direction === "eth->qrl" && info.tokenAddress !== null;
    const balanceWei = fromToken
      ? (tokenBalances.get(asset) ?? 0n)
      : balances[fromLeg];
    const reserveWei = fromToken
      ? policy.reserveUnits
      : fromLeg === "eth"
        ? cfg.ethReserveWei
        : cfg.qrlReserveWei;
    const [gasBalanceWei, gasReserveWei] =
      info.tokenAddress !== null
        ? [balances.eth, cfg.ethReserveWei]
        : [balanceWei, reserveWei];
    const refillInput = {
      direction,
      myOpenCount,
      ordersPerDirection: policy.ordersPerDirection,
      ordersPerLevel: cfg.ordersPerLevel,
      inflightCount: inflight,
      maxInflight: cfg.maxInflight,
      balanceWei,
      reserveWei,
      orderWei: BigInt(quote.fromAmount),
      gasBalanceWei,
      gasReserveWei,
    };
    const shortKey = `${asset} ${direction}`;
    if (inventoryShort(refillInput)) {
      if (!underfunded.has(shortKey)) {
        underfunded.add(shortKey);
        const fromSymbol = direction === "eth->qrl" ? asset : "QRL";
        const fromDecimals = direction === "eth->qrl" ? info.decimals : 18;
        const needed = reserveWei + BigInt(quote.fromAmount);
        const reasons: string[] = [];
        if (balanceWei < needed) {
          reasons.push(
            `${fromSymbol} ${fmtUnits(balanceWei, fromDecimals)} below ${fmtUnits(needed, fromDecimals)} ` +
              `(rung ${level} listing plus reserve)`,
          );
        }
        if (info.tokenAddress !== null && gasBalanceWei < gasReserveWei) {
          reasons.push(
            `ETH gas ${fmtUnits(gasBalanceWei, 18)} below reserve ${fmtUnits(gasReserveWei, 18)}`,
          );
        }
        log(
          `${shortKey} not quoting: ${reasons.join("; ")}; fund the wallet or lower the order size`,
        );
      }
    } else if (!fundsShort(refillInput) && underfunded.delete(shortKey)) {
      log(`${shortKey} funded again; quoting resumes`);
    }
    return { quote, refillInput };
  }

  /** A signed ladder listing, ready to persist. `createdAt` defaults to a
   *  clock reading taken after signing. */
  function signListing(args: {
    asset: AssetSymbol;
    direction: Direction;
    level: number;
    mid: bigint;
    quote: ReturnType<typeof levelQuote>;
    issuedAt: number;
    expiresAt: number;
    createdAt?: number;
  }): ManagedOrder {
    const { asset, direction, level, mid, quote, issuedAt, expiresAt } = args;
    const makerToken = randomBytes(32).toString("hex");
    const signed = protocolSigner.signOrderV1(
      {
        direction,
        asset,
        fromAmount: quote.fromAmount,
        toAmount: quote.toAmount,
        makerEthAccount: eth.address,
        makerQrlAccount: qrl.address,
      },
      { makerToken, issuedAt, expiresAt },
    );
    const orderDigest = computeOrderDigest(signed.order, signed.auth);
    return {
      id: deriveOrderV1Id(signed.order.makerQrlAccount, signed.auth.nonce),
      deployment,
      token: makerToken,
      protocol: {
        version: 2,
        orderDigest,
        order: signed.order,
        orderAuth: signed.auth,
        fillAcknowledged: false,
        releaseObserved: false,
      },
      direction,
      asset,
      level,
      quotedMidMilli: mid.toString(),
      fromAmount: quote.fromAmount,
      toAmount: quote.toAmount,
      preimage: null,
      hashlock: null,
      initiatorTimeout: null,
      responderTimeout: null,
      announcedAt: null,
      takerEthAccount: null,
      takerQrlAccount: null,
      lockSentAt: null,
      claimSentAt: null,
      sponsorSentAt: null,
      refundSentAt: null,
      withdrawSentAt: null,
      pushSentAt: null,
      withdrawAttempts: 0,
      pushAttempts: 0,
      createdAt: args.createdAt ?? nowS(),
    };
  }

  /** Listings that hold a rung of their pair this tick, per level. An
   *  unknown row may be a persisted signed create whose response was lost.
   *  Its rung stays reserved until advance() resolves or retries it, so an
   *  outage cannot make the bot mint duplicate listings. With the registry
   *  on, a quote the book has not taken yet is live on chain and keeps its
   *  rung too. */
  function rungHolders(
    managed: readonly ManagedOrder[],
    views: Map<string, OrderView | null>,
    asset: AssetSymbol,
    direction: Direction,
  ): ManagedOrder[] {
    return managed.filter((m) => {
      if (m.direction !== direction || m.asset !== asset) return false;
      const knownView = views.get(m.id);
      return !(
        knownView !== undefined &&
        knownView?.status !== "open" &&
        !liveRegistryQuote(m)
      );
    });
  }

  async function refill(views: Map<string, OrderView | null>): Promise<void> {
    // Registry on: the publisher posts every quote signed here, so the
    // ladder is refilled while the book defers new listings; the book gets
    // them once it answers again.
    if (
      cfg.drain ||
      control.leaseLost ||
      control.stopping ||
      (registry === undefined && !admissionBackoff.canAttempt(nowS()))
    )
      return;
    const managed = state.all();
    const inflight = managed.filter((m) => {
      const v = views.get(m.id);
      return (
        m.lockSentAt !== null ||
        m.protocol?.fillProof !== undefined ||
        (v !== null &&
          v !== undefined &&
          (v.status === "accepted" || v.status === "locking"))
      );
    }).length;

    const balances: Record<LegKey, bigint> = {
      eth: await eth.balance(),
      qrl: await qrl.balance(),
    };
    const tokenBalances = new Map<AssetSymbol, bigint>();
    for (const symbol of cfg.assets) {
      const address = assetInfo(symbol).tokenAddress;
      if (address !== null) {
        tokenBalances.set(
          symbol,
          await erc20BalanceOf(legRpc.eth, address, eth.address),
        );
      }
    }
    const funds: RefillFunds = { balances, tokenBalances };
    if (refillBatch) {
      await refillRound(managed, views, inflight, funds);
      return;
    }

    for (const asset of cfg.assets) {
      const policy = cfg.assetPolicies.get(asset);
      if (policy === undefined) continue; // loadConfig builds one per asset

      // Never quote blind, per pair: no fresh mid for this asset, no new
      // listings for it. Existing swaps keep settling; the pair's book
      // thins out until its feed recovers.
      const mid = feed.current(nowS(), asset);
      if (mid === null) continue;

      for (const direction of ["eth->qrl", "qrl->eth"] as const) {
        // Each rung posts a signed listing, so stop the moment this process is
        // no longer the writer for this state file.
        if (isHalted()) return;
        // Refill the lowest under-stocked rung of the pair's price ladder
        // (one per tick, per pair and direction, so a taken level reappears
        // gradually). Each rung carries up to ordersPerLevel identical
        // listings so concurrent takers can run the same trade side by side.
        const openByLevel = new Map<number, number>();
        for (const m of rungHolders(managed, views, asset, direction)) {
          openByLevel.set(m.level, (openByLevel.get(m.level) ?? 0) + 1);
        }
        let myOpenCount = 0;
        for (const count of openByLevel.values()) myOpenCount += count;
        let level = -1;
        for (let l = 0; l < policy.ordersPerDirection; l += 1) {
          if ((openByLevel.get(l) ?? 0) < cfg.ordersPerLevel) {
            level = l;
            break;
          }
        }
        if (level < 0) continue;

        const { quote, refillInput } = rungDecision({
          asset,
          direction,
          level,
          mid,
          myOpenCount,
          inflight,
          funds,
        });
        if (!shouldPost(refillInput)) continue;
        if (state.retainedAdmissionCount(nowS()) >= LOCAL_RETAINED_ORDER_BUDGET)
          return;

        const issuedAt = nowS();
        const pending = signListing({
          asset,
          direction,
          level,
          mid,
          quote,
          issuedAt,
          expiresAt: issuedAt + cfg.orderLifetimeS,
        });
        // Persist the signed listing before publish. Maker identity plus nonce
        // form its stable id, so a timed-out create retries the exact artifact.
        state.upsert(pending);
        // Registry on: while the book does not answer, or defers new listings,
        // the quote goes on chain alone; a later tick lists it on the book.
        const order =
          registry !== undefined &&
          (bookUnavailable || !admissionBackoff.canAttempt(nowS()))
            ? null
            : await publishSignedOrder(pending);
        if (order === null) {
          if (registry === undefined) return;
          log(
            `signed ${direction} ${asset} L${level} order ${short(pending.id)} for the registry; the book takes it once it answers (${quote.fromAmount} -> ${quote.toAmount})`,
          );
          continue;
        }
        log(
          `posted ${direction} ${asset} L${level} order ${short(order.id)} (${quote.fromAmount} -> ${quote.toAmount})`,
        );
      }
    }
  }

  /**
   * MM_REFILL_BATCH: every missing listing of every pair and direction is
   * signed and stored in one pass with no await in between, under one clock
   * reading, so the registry publisher finds them together and posts them in
   * one batch. A rung a taker took comes back at the paced rate, one listing
   * per pair and direction per tick. Each listing passes the same checks as
   * a paced one, and the counts move with every listing signed, so a later
   * rung sees the earlier ones. The book calls follow in the same order once
   * everything is stored: a listing persisted before its publish is what
   * advance() recovers after a crash, as on the paced path.
   */
  async function refillRound(
    managed: readonly ManagedOrder[],
    views: Map<string, OrderView | null>,
    inflight: number,
    funds: RefillFunds,
  ): Promise<void> {
    const minPostLifeS = cfg.registry?.minPostLifeS;
    if (minPostLifeS === undefined) return;
    const roundNow = nowS();
    const signedNow: {
      pending: ManagedOrder;
      quote: ReturnType<typeof levelQuote>;
    }[] = [];
    // A new listing takes its pair's latest idle expiry when that leaves the
    // publisher time to batch its post, so a staggered ladder lines up in
    // one round. One tick on top covers the pump after this tick.
    const adoptAfterS = minPostLifeS + BATCH_MIN_LIFE_S + tickS;
    const marks = state.relistAfterFill();
    const liveIds = new Set(managed.map((m) => m.id));
    const staleMarks: string[] = marks
      .filter((mark) => !cfg.assets.includes(mark.asset))
      .map((mark) => mark.orderId);

    signing: for (const asset of cfg.assets) {
      const policy = cfg.assetPolicies.get(asset);
      if (policy === undefined) continue;
      const mid = feed.current(roundNow, asset);
      if (mid === null) continue;

      for (const direction of ["eth->qrl", "qrl->eth"] as const) {
        if (isHalted()) return;
        const holders = rungHolders(managed, views, asset, direction);
        const openByLevel = new Map<number, number>();
        let latestIdle = 0;
        for (const m of holders) {
          openByLevel.set(m.level, (openByLevel.get(m.level) ?? 0) + 1);
          const p = m.protocol;
          if (
            p !== undefined &&
            m.request === undefined &&
            m.lockSentAt === null &&
            p.selectedIntent === undefined &&
            p.registryIntent === undefined &&
            p.fillProof === undefined &&
            p.cancelProof === undefined &&
            p.orderAuth.expiresAt > roundNow
          ) {
            latestIdle = Math.max(latestIdle, p.orderAuth.expiresAt);
          }
        }
        let myOpenCount = 0;
        for (const count of openByLevel.values()) myOpenCount += count;

        // Marks of this pair by rung. A mark whose rung was filled meanwhile
        // and whose taken order has left the state waits for nothing.
        const marksAt = new Map<number, RelistMark[]>();
        for (const mark of marks) {
          if (mark.asset !== asset || mark.direction !== direction) continue;
          if (mark.level >= policy.ordersPerDirection) {
            staleMarks.push(mark.orderId);
            continue;
          }
          const list = marksAt.get(mark.level) ?? [];
          list.push(mark);
          marksAt.set(mark.level, list);
        }
        for (const [level, list] of marksAt) {
          const deficit = Math.max(
            cfg.ordersPerLevel - (openByLevel.get(level) ?? 0),
            0,
          );
          let excess = list.length - deficit;
          for (const mark of [...list]) {
            if (excess <= 0) break;
            if (liveIds.has(mark.orderId)) continue;
            staleMarks.push(mark.orderId);
            list.splice(list.indexOf(mark), 1);
            excess -= 1;
          }
        }

        // Lowest rung first. Within a rung the listings that refill with the
        // round come first, then at most one taken listing per pair and
        // direction per tick. A listing that cannot be posted ends the
        // pair's round, as it ends the paced refill.
        let pacedUsed = false;
        rungs: for (let level = 0; level < policy.ordersPerDirection; level++) {
          const deficit = Math.max(
            cfg.ordersPerLevel - (openByLevel.get(level) ?? 0),
            0,
          );
          const waiting = marksAt.get(level) ?? [];
          const paced = Math.min(waiting.length, deficit);
          const slots: (RelistMark | null)[] = [];
          for (let k = 0; k < deficit - paced; k += 1) slots.push(null);
          if (!pacedUsed && paced > 0) {
            const mark = waiting[0];
            if (mark !== undefined) slots.push(mark);
          }
          for (const mark of slots) {
            const { quote, refillInput } = rungDecision({
              asset,
              direction,
              level,
              mid,
              myOpenCount,
              inflight,
              funds,
            });
            if (!shouldPost(refillInput)) break rungs;
            if (
              state.retainedAdmissionCount(roundNow) >=
              LOCAL_RETAINED_ORDER_BUDGET
            ) {
              // The budget is shared: the round stops here and the
              // listings signed so far go on to the book.
              break signing;
            }
            const fullExpiry = roundNow + cfg.orderLifetimeS;
            const expiresAt =
              latestIdle - roundNow > adoptAfterS
                ? Math.min(latestIdle, fullExpiry)
                : fullExpiry;
            const pending = signListing({
              asset,
              direction,
              level,
              mid,
              quote,
              issuedAt: roundNow,
              expiresAt,
              createdAt: roundNow,
            });
            // Persisted before any publish, as on the paced path. The
            // listing that replaces a taken one clears that one's mark in
            // the same write.
            if (mark === null) state.upsert(pending);
            else {
              state.upsertRelisted(pending, mark.orderId);
              pacedUsed = true;
            }
            openByLevel.set(level, (openByLevel.get(level) ?? 0) + 1);
            myOpenCount += 1;
            latestIdle = Math.max(latestIdle, expiresAt);
            signedNow.push({ pending, quote });
          }
        }
      }
    }
    if (staleMarks.length > 0) state.dropRelistMarks(staleMarks);

    for (const { pending, quote } of signedNow) {
      if (isHalted()) return;
      const { direction, asset, level } = pending;
      // While the book does not answer, or defers new listings, the quote
      // goes on chain alone; a later tick lists it on the book.
      const order =
        bookUnavailable || !admissionBackoff.canAttempt(nowS())
          ? null
          : await publishSignedOrder(pending);
      if (order === null) {
        log(
          `signed ${direction} ${asset} L${level} order ${short(pending.id)} for the registry; the book takes it once it answers (${quote.fromAmount} -> ${quote.toAmount})`,
        );
        continue;
      }
      log(
        `posted ${direction} ${asset} L${level} order ${short(order.id)} (${quote.fromAmount} -> ${quote.toAmount})`,
      );
    }
  }

  /** How often a parked credit is re-read. No sends: a balance that reached
   *  zero, by an operator's hand or by a token that started cooperating, simply
   *  drops out of the list. */
  const STRANDED_RECHECK_MS = 60 * 60 * 1000;
  let strandedCheckedAt = 0;

  async function recheckStrandedCredits(): Promise<void> {
    const parked = state.strandedCredits();
    if (parked.length === 0) return;
    if (Date.now() - strandedCheckedAt < STRANDED_RECHECK_MS) return;
    strandedCheckedAt = Date.now();
    for (const entry of parked) {
      try {
        const balance = await getCredit(
          legRpc[entry.leg],
          entry.token,
          entry.account,
        );
        if (balance === 0n) {
          state.clearStrandedCredit(entry);
          log(
            `stranded credit from order ${short(entry.orderId)} on the ${entry.leg} leg reads zero and is cleared`,
          );
        }
      } catch {
        // A read that did not complete says nothing; the next hour retries.
      }
    }
  }

  async function tick(): Promise<void> {
    if (control.running || control.stopping || control.leaseLost) return;
    control.running = true;
    bookProbedInTick = false;
    tickClockS = refillBatch ? nowS() : undefined;
    const startingOrderCount = state.all().length;
    health.markTickStarted(startingOrderCount);
    let errorCount = 0;
    try {
      await feed.maybeRefresh(nowS());
      const views = new Map<string, OrderView | null>();
      const orders = state.all();
      // Requests posted on chain are answered before anything that may wait
      // on the book.
      if (registry?.requests !== undefined) {
        const later = (m: ManagedOrder): number =>
          registryRequests(m).length > 0 ? 0 : 1;
        orders.sort((a, b) => later(a) - later(b));
      }
      for (const managed of orders) {
        if (leaseIsLost()) break;
        try {
          views.set(managed.id, await advance(managed));
        } catch (err) {
          // A poisoned state file and a lost lease both mean no further write
          // can land, so they end the whole tick. Counting them per order would
          // keep the loop running against a state file it cannot touch.
          if (
            err instanceof StateFilePoisonedError ||
            err instanceof StateLeaseLostError
          ) {
            throw err;
          }
          errorCount += 1;
          if (err instanceof StateLeaseUnverifiableError) {
            // Ownership could not be proven for this one write, so nothing was
            // persisted and nothing was sent. The lease is still held and the
            // next tick retries this order.
            log(`order ${short(managed.id)} deferred:`, err.message);
            continue;
          }
          log(
            `order ${short(managed.id)} tick error:`,
            err instanceof Error ? err.message : err,
          );
        }
      }
      if (cfg.requestMode === null) await refill(views);
      else {
        try {
          await deps.requestStep?.();
        } catch (err) {
          if (
            err instanceof StateFilePoisonedError ||
            err instanceof StateLeaseLostError
          ) {
            throw err;
          }
          // The request step failing must not skip the credit recheck below.
          errorCount += 1;
          log("request step error:", err instanceof Error ? err.message : err);
        }
      }
      await recheckStrandedCredits();
    } catch (err) {
      errorCount += 1;
      log("tick error:", err instanceof Error ? err.message : err);
      if (err instanceof StateFilePoisonedError) {
        deps.requestStop("state durability failure", 1);
      }
      if (err instanceof StateLeaseLostError) {
        deps.exitOnLostLease(err.message);
      }
    } finally {
      let orderCount = startingOrderCount;
      try {
        orderCount = state.all().length;
        // Credits this maker stopped trying to move. Counted from the persisted
        // list, which outlives the orders that created them, so the number an
        // operator is told to wait for does not fall back to zero one tick after
        // parking. Reported, and the status is left alone: a token that refuses
        // to pay cannot be made to, and holding at degraded forever would bury
        // every other signal.
        // Split by owner: only a collectable credit gates a drain. A courtesy
        // push to an address that can never receive would otherwise block the
        // documented cutover procedure forever, which one hostile take could
        // arrange.
        health.markStrandedCredits(state.ownStrandedCredits().length);
        health.markParkedCounterpartyCredits(
          state.counterpartyStrandedCredits().length,
        );
        health.markQuoteAdmission(
          state.retainedAdmissionCount(nowS()),
          admissionBackoff.nextAttemptAt(),
        );
      } catch {
        // A poisoned state file is already forcing process shutdown.
      }
      // Registry on: a book that does not answer degrades the status, even
      // in a tick whose quotes all went on without it.
      health.markBookUnavailable(bookUnavailable);
      health.markTickCompleted(orderCount, errorCount);
      tickClockS = undefined;
      control.running = false;
    }
  }
  return { advance, refill, tick, publishSignedOrder };
}
