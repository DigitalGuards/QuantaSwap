// The maker in request mode (contract section 5). Each tick it signs and
// publishes a quote per asset. Every few seconds it polls the book for swap
// requests addressed to it, runs each through the pure policy, and for an
// accepted one signs a private order restricted to the requester's two
// accounts. From there the order runs through the same lifecycle as any other
// (maker-engine.ts): fill, lock, claim, sponsor, refund.
//
// Nothing here moves funds. Signing an order makes a promise and pays
// nothing: the funds move only in the engine, after a fill, behind its
// decision core.

import { randomBytes } from "node:crypto";
import { assetInfo, type AssetSymbol } from "./assets.js";
import type { LegSender } from "./chains.js";
import type { Config, RequestModeConfig } from "./config.js";
import type { DeploymentIdentity } from "./deployment.js";
import type { LegKey } from "./htlc.js";
import type { MakerHealth } from "./health.js";
import type { MakerEngine } from "./maker-engine.js";
import {
  OrderBookConflictError,
  OrderBookRouteMissingError,
  OrderBookUnavailableError,
  type OrderBookClient,
} from "./orderbook.js";
import type { ManagedOrder } from "./policy.js";
import type { PriceFeed } from "./price.js";
import {
  MAKER_CAPABILITY_DOMAIN,
  capabilityCommitment,
  computeOrderDigest,
  computeQuoteDigest,
  computeSwapRequestDigest,
  deriveOrderV1Id,
  deriveSwapRequestIds,
  normalizeQuoteBody,
  swapRequestOrder,
  type ProtocolSigner,
  type QuoteV2Body,
  type QuoteV2Envelope,
  type SwapRequestV1,
} from "./protocol-signing.js";
import {
  QUOTE_GRACE_S,
  buildQuoteTerms,
  decideRequest,
  type LiveCounters,
  type MakerFunds,
  type PublishedQuote,
  type RefusalReason,
  type RequestDecision,
  type RequestLimits,
  type RequesterBalances,
} from "./request-policy.js";
import {
  countInFlight,
  countUnanswered,
  daySwapCount,
  hourUsedUnits,
  inFlightAccounts,
  reservations,
  sponsoredLive,
} from "./request-state.js";
import type { StateFile } from "./state.js";

/** A quote lives this long; the maker signs a fresh one each tick. */
export const QUOTE_LIFETIME_S = 90;
/** How often a book that answers 404 on the routes is tried again. */
export const ROUTE_RETRY_S = 600;
const MAX_REFUSALS_KEPT = 8;
const MAX_SEEN_REQUESTS = 512;

/** Balance reads for accounts other than the maker's own. */
export interface BalanceReader {
  /** The native coin of one leg: QRL on "qrl", ETH on "eth". */
  native(leg: LegKey, account: string): Promise<bigint>;
  /** An ERC-20 balance on the Ethereum leg. */
  token(token: string, account: string): Promise<bigint>;
}

export interface RequestMakerDeps {
  cfg: Config;
  request: RequestModeConfig;
  deployment: DeploymentIdentity;
  book: OrderBookClient;
  signer: ProtocolSigner;
  state: StateFile;
  feed: PriceFeed;
  eth: LegSender;
  qrl: LegSender;
  engine: Pick<MakerEngine, "publishSignedOrder">;
  balances: BalanceReader;
  health: MakerHealth;
  nowS: () => number;
  log: (...args: unknown[]) => void;
  /** The maker capability of a new order. Injected so a test can repeat it. */
  newMakerToken?: () => string;
}

interface PublishedEntry {
  terms: PublishedQuote;
  body: QuoteV2Body;
  envelope: QuoteV2Envelope;
}

export class RequestMaker {
  private readonly published = new Map<string, PublishedEntry>();
  private readonly seen = new Map<string, number>();
  private readonly refusals: string[] = [];
  private readonly readFailureReported = new Set<string>();
  private routeMissingUntil = 0;
  private lastQuoteAt: number | null = null;
  private noQuote = new Set<AssetSymbol>();

  constructor(private readonly d: RequestMakerDeps) {}

  /** True while the book is known to lack the made-to-size routes. */
  get bookMissingRoutes(): boolean {
    return this.routeMissingUntil > this.d.nowS();
  }

  // --- inputs read from the state and the chains ---------------------------

  private limitsFor(asset: AssetSymbol): RequestLimits {
    const al = this.d.request.assetLimits.get(asset);
    if (al === undefined) throw new Error(`no request limits for ${asset}`);
    return {
      maxInflight: this.d.request.maxInflight,
      maxUnanswered: this.d.request.maxUnanswered,
      perOrderMaxAssetUnits: al.perOrderMax,
      perOrderMinAssetUnits: al.perOrderMin,
      hourBudgetAssetUnits: al.hourBudget,
      dayMaxSwaps: this.d.request.dayMaxSwaps,
      maxRetainedRows: this.d.request.maxRetainedRows,
    };
  }

  private countersFor(asset: AssetSymbol, nowS: number): LiveCounters {
    const orders = this.d.state.all();
    const fills = this.d.state.fills();
    const live = sponsoredLive(orders);
    return {
      inflight: countInFlight(orders),
      unanswered: countUnanswered(orders, nowS),
      hourUsedAssetUnits: hourUsedUnits(fills, asset, nowS),
      daySwaps: daySwapCount(fills, nowS),
      retainedRows: this.d.state.retainedAdmissionCount(nowS),
      sponsoredLiveQrl: live.qrl,
      sponsoredLiveEth: live.eth,
    };
  }

  private async fundsFor(
    asset: AssetSymbol,
    nowS: number,
  ): Promise<MakerFunds> {
    const { cfg, request, state, eth, qrl, balances } = this.d;
    const info = assetInfo(asset);
    const al = request.assetLimits.get(asset);
    if (al === undefined) throw new Error(`no request limits for ${asset}`);
    const [qrlBalance, ethBalance] = await Promise.all([
      qrl.balance(),
      eth.balance(),
    ]);
    const assetBalance =
      info.tokenAddress === null
        ? ethBalance
        : await balances.token(info.tokenAddress, eth.address);
    const held = reservations(state.all(), asset, nowS);
    return {
      qrl: {
        balanceWei: qrlBalance,
        feeReserveWei: cfg.qrlReserveWei,
        floorWei: request.qrlFloorWei,
        reservedWei: held.qrlWei,
      },
      asset: {
        balance: assetBalance,
        floor: al.floor,
        reserved: held.assetUnits,
      },
      ethGas: { balanceWei: ethBalance, reserveWei: cfg.ethReserveWei },
    };
  }

  // --- the quote publisher -------------------------------------------------

  /** Sign and post one quote per asset that can be quoted. A failed post
   *  leaves the previous quotes in place until they expire. */
  async publishQuotes(): Promise<void> {
    const { cfg, request, signer, book, feed, eth, log } = this.d;
    if (cfg.drain || this.bookMissingRoutes) return;
    const now = this.d.nowS();
    this.pruneQuotes(now);
    for (const asset of cfg.assets) {
      const mid = feed.currentWithAge(now, asset);
      let terms;
      try {
        terms = buildQuoteTerms({
          asset,
          nowS: now,
          mid,
          maxMidAgeS: request.maxMidAgeS,
          spreadBps: request.spreadBps,
          limits: this.limitsFor(asset),
          counters: this.countersFor(asset, now),
          funds: await this.fundsFor(asset, now),
        });
      } catch (err) {
        log(
          `quote for ${asset} skipped: ${err instanceof Error ? err.message : "inputs unavailable"}`,
        );
        continue;
      }
      if (terms === null) {
        if (!this.noQuote.has(asset)) {
          this.noQuote.add(asset);
          log(`no quote for ${asset}: closed by price, limits or inventory`);
        }
        continue;
      }
      if (this.noQuote.delete(asset)) log(`quoting ${asset} again`);
      const body = normalizeQuoteBody({
        makerEthAccount: eth.address.toLowerCase(),
        makerQrlAccount: signer.address,
        asset,
        buyWeiPerUnit: terms.buyWeiPerUnit.toString(),
        sellWeiPerUnit: terms.sellWeiPerUnit.toString(),
        minAssetUnits: terms.minAssetUnits.toString(),
        maxBuyAssetUnits: terms.maxBuyAssetUnits.toString(),
        maxSellAssetUnits: terms.maxSellAssetUnits.toString(),
        orderLifetimeS: request.orderLifetimeS,
        sponsoredPayout: cfg.sponsorClaims,
      });
      const expiresAt = now + QUOTE_LIFETIME_S;
      let signed;
      try {
        signed = signer.signQuoteV2(body, { issuedAt: now, expiresAt });
        await book.postQuote(signed);
      } catch (err) {
        if (err instanceof OrderBookRouteMissingError) {
          this.noteRoutesMissing(now);
          return;
        }
        if (
          err instanceof OrderBookUnavailableError ||
          err instanceof OrderBookConflictError
        ) {
          log(`quote for ${asset} was not accepted by the book`);
          continue;
        }
        // Any other answer (a refusal of this quote, a malformed response)
        // costs this asset its quote for now and the other assets nothing.
        this.logQuoteError(asset, now, err);
        continue;
      }
      const envelope: QuoteV2Envelope = {
        issuedAt: now,
        expiresAt,
        nonce: signed.auth.nonce,
      };
      const quoteDigest = computeQuoteDigest(signed.quote, envelope);
      this.published.set(quoteDigest, {
        terms: {
          asset,
          buyWeiPerUnit: terms.buyWeiPerUnit,
          sellWeiPerUnit: terms.sellWeiPerUnit,
          minAssetUnits: terms.minAssetUnits,
          maxBuyAssetUnits: terms.maxBuyAssetUnits,
          maxSellAssetUnits: terms.maxSellAssetUnits,
          quoteDigest,
          makerQrlAccount: signer.address,
          orderLifetimeS: request.orderLifetimeS,
          sponsoredPayout: cfg.sponsorClaims,
          expiresAt,
        },
        body: signed.quote,
        envelope,
      });
      this.lastQuoteAt = now;
    }
  }

  private readonly quoteErrorLoggedAt = new Map<AssetSymbol, number>();

  /** One line per asset per ten minutes. */
  private logQuoteError(asset: AssetSymbol, now: number, err: unknown): void {
    const last = this.quoteErrorLoggedAt.get(asset);
    if (last !== undefined && now - last < ROUTE_RETRY_S) return;
    this.quoteErrorLoggedAt.set(asset, now);
    this.d.log(
      `quote for ${asset} failed: ${err instanceof Error ? err.message : "unknown error"}`,
    );
  }

  private pruneQuotes(now: number): void {
    for (const [digest, entry] of this.published) {
      if (now - entry.terms.expiresAt > QUOTE_GRACE_S + 5) {
        this.published.delete(digest);
      }
    }
    for (const [digest, until] of this.seen) {
      if (until < now) this.seen.delete(digest);
    }
  }

  private noteRoutesMissing(now: number): void {
    if (this.routeMissingUntil <= now) {
      this.d.log(
        "the order book does not serve quotes and requests; idling and trying again later",
      );
    }
    this.routeMissingUntil = now + ROUTE_RETRY_S;
  }

  // --- the request handler -------------------------------------------------

  /** Poll the book once and answer each new request. */
  async poll(): Promise<void> {
    const { cfg, book, signer, log } = this.d;
    if (cfg.drain || this.bookMissingRoutes) return;
    let rows;
    try {
      rows = await book.pendingRequests(signer.address);
    } catch (err) {
      if (err instanceof OrderBookRouteMissingError) {
        this.noteRoutesMissing(this.d.nowS());
        return;
      }
      if (err instanceof OrderBookUnavailableError) {
        log("request poll skipped: the order book is unavailable");
        return;
      }
      throw err;
    }
    for (const request of rows.requests) {
      await this.handle(request);
    }
    this.markHealth();
  }

  private recordRefusal(reason: RefusalReason): void {
    this.refusals.push(reason);
    while (this.refusals.length > MAX_REFUSALS_KEPT) this.refusals.shift();
    this.d.log(`request refused: ${reason}`);
  }

  private markSeen(digest: string, expiresAt: number): void {
    this.seen.set(digest, expiresAt + 60);
    while (this.seen.size > MAX_SEEN_REQUESTS) {
      const oldest = this.seen.keys().next().value;
      if (oldest === undefined) break;
      this.seen.delete(oldest);
    }
  }

  /** The requester's balances on the network it pays on. A failed read
   *  leaves null, which the policy refuses. */
  private async readRequester(
    request: SwapRequestV1,
  ): Promise<RequesterBalances> {
    const { balances } = this.d;
    try {
      if (request.direction === "eth->qrl") {
        // The requester pays QRL, which is also the coin that pays the fee.
        const qrl = await balances.native("qrl", request.takerQrlAccount);
        return { payBalance: qrl, payFeeBalance: qrl };
      }
      const info = assetInfo(request.asset);
      const eth = await balances.native("eth", request.takerEthAccount);
      const pay =
        info.tokenAddress === null
          ? eth
          : await balances.token(info.tokenAddress, request.takerEthAccount);
      return { payBalance: pay, payFeeBalance: eth };
    } catch {
      return { payBalance: null, payFeeBalance: null };
    }
  }

  private decide(
    request: SwapRequestV1,
    requester: RequesterBalances,
    funds: MakerFunds,
    nowS: number,
    orderIdSeen: boolean,
  ): RequestDecision {
    const { cfg, request: rm, state } = this.d;
    const asset = request.asset;
    const entry = this.published.get(request.quoteDigest);
    const orders = state.all();
    return decideRequest({
      request: {
        makerQrlAccount: request.makerQrlAccount,
        quoteDigest: request.quoteDigest,
        asset: request.asset,
        direction: request.direction,
        fromAmount: BigInt(request.fromAmount),
        toAmount: BigInt(request.toAmount),
        takerEthAccount: request.takerEthAccount,
        takerQrlAccount: request.takerQrlAccount,
        payout: request.payout,
        issuedAt: request.issuedAt,
        expiresAt: request.expiresAt,
      },
      facts: { digestRecomputes: true, orderIdSeen },
      quote: entry === undefined ? null : entry.terms,
      nowS,
      limits: this.limitsFor(asset),
      counters: this.countersFor(asset, nowS),
      funds,
      requester,
      cooldownAccounts: state.cooldownAccounts(nowS),
      inFlightAccounts: inFlightAccounts(orders),
      sponsor: {
        enabled: cfg.sponsorClaims,
        qrlFeeWei: rm.sponsorFeeQrlWei,
        ethFeeWei: rm.sponsorFeeEthWei,
      },
    });
  }

  private async handle(request: SwapRequestV1): Promise<void> {
    const { state } = this.d;
    const digest = computeSwapRequestDigest(request);
    if (this.seen.has(digest)) return;
    const ids = deriveSwapRequestIds(request);
    const now = this.d.nowS();
    // One body per id: a request whose order is stored or retained is never
    // answered again, whatever the policy would say now.
    if (state.knows(ids.orderId, now)) {
      this.markSeen(digest, request.expiresAt);
      return;
    }
    // An asset this maker does not quote has nothing to price or fund.
    if (!this.d.request.assetLimits.has(request.asset)) {
      this.markSeen(digest, request.expiresAt);
      this.recordRefusal("asset-unknown");
      return;
    }
    let funds: MakerFunds;
    try {
      funds = await this.fundsFor(request.asset, now);
    } catch {
      this.d.log("request skipped: the maker's own balances were unreadable");
      return;
    }
    // The requester's balances are read only for a request that passes
    // everything before them.
    let decision = this.decide(
      request,
      { payBalance: null, payFeeBalance: null },
      funds,
      now,
      false,
    );
    if (
      decision.decision === "refuse" &&
      decision.reason === "requester-read-failed"
    ) {
      const requester = await this.readRequester(request);
      decision = this.decide(request, requester, funds, this.d.nowS(), false);
      if (
        decision.decision === "refuse" &&
        decision.reason === "requester-read-failed"
      ) {
        // A failed read means no order now; the next poll reads again until
        // the request expires. It is reported once per request.
        if (!this.readFailureReported.has(digest)) {
          this.readFailureReported.add(digest);
          while (this.readFailureReported.size > MAX_SEEN_REQUESTS) {
            const oldest = this.readFailureReported.values().next().value;
            if (oldest === undefined) break;
            this.readFailureReported.delete(oldest);
          }
          this.recordRefusal(decision.reason);
        }
        return;
      }
    }
    this.markSeen(digest, request.expiresAt);
    if (decision.decision === "refuse") {
      this.recordRefusal(decision.reason);
      return;
    }
    await this.signAndPublish(request, ids, decision);
  }

  private async signAndPublish(
    request: SwapRequestV1,
    ids: ReturnType<typeof deriveSwapRequestIds>,
    decision: Extract<RequestDecision, { decision: "sign" }>,
  ): Promise<void> {
    const { signer, state, deployment, engine, book, log } = this.d;
    const entry = this.published.get(request.quoteDigest);
    if (entry === undefined) throw new Error("quote vanished before signing");
    const makerToken = (
      this.d.newMakerToken ?? (() => randomBytes(32).toString("hex"))
    )();
    const { order, auth } = swapRequestOrder(
      request,
      entry.body,
      entry.envelope,
      capabilityCommitment(MAKER_CAPABILITY_DOMAIN, makerToken),
    );
    const wanted = decision.order;
    if (
      order.fromAmount !== wanted.fromAmount.toString() ||
      order.toAmount !== wanted.toAmount.toString() ||
      order.direction !== wanted.direction ||
      order.allowedTakerEth !== wanted.allowedTakerEth ||
      order.allowedTakerQrl !== wanted.allowedTakerQrl ||
      auth.expiresAt !== wanted.expiresAt ||
      auth.issuedAt !== wanted.issuedAt
    ) {
      throw new Error("the order built for a request differs from the policy");
    }
    const signed = signer.signMadeToSizeOrder(order, auth);
    const orderDigest = computeOrderDigest(signed.order, signed.auth);
    const id = deriveOrderV1Id(signed.order.makerQrlAccount, signed.auth.nonce);
    if (id !== ids.orderId) throw new Error("the derived order id differs");
    const units =
      signed.order.direction === "qrl->eth"
        ? signed.order.toAmount
        : signed.order.fromAmount;
    const pending: ManagedOrder = {
      id,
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
      request: {
        version: 1,
        requestDigest: ids.requestDigest,
        shareToken: ids.shareToken,
        quoteDigest: request.quoteDigest,
        sponsored: wanted.sponsored,
        assetUnits: units,
      },
      direction: signed.order.direction,
      asset: signed.order.asset,
      level: 0,
      quotedMidMilli: null,
      fromAmount: signed.order.fromAmount,
      toAmount: signed.order.toAmount,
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
      createdAt: this.d.nowS(),
    };
    // The signed order and both tokens reach disk before the book sees any of
    // them. A restart after this line republishes the same bytes under the
    // same id, and a request with a stored id is never signed again.
    state.upsert(pending);
    const created = await engine.publishSignedOrder(pending);
    if (created === null) {
      log("made-to-size order stored; publication deferred");
      return;
    }
    log(`signed a ${wanted.direction} ${wanted.asset} order for a request`);
    await book.heartbeat(id, makerToken).catch(() => undefined);
  }

  // --- per tick ------------------------------------------------------------

  /** The request mode's share of one engine tick. */
  async step(): Promise<void> {
    try {
      await this.publishQuotes();
    } finally {
      this.markHealth();
    }
  }

  markHealth(): void {
    const { health, state } = this.d;
    const now = this.d.nowS();
    const orders = state.all();
    health.markRequestMode({
      lastQuoteAgeS: this.lastQuoteAt === null ? null : now - this.lastQuoteAt,
      publishedQuotes: [...this.published.values()].filter(
        (e) => e.terms.expiresAt > now,
      ).length,
      inFlight: countInFlight(orders),
      unanswered: countUnanswered(orders, now),
      fillsLastDay: daySwapCount(state.fills(), now),
      bookSupportsRequests: !this.bookMissingRoutes,
      lastRefusals: [...this.refusals],
    });
  }
}
