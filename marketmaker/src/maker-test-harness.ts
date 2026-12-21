// Offline harness for the maker engine and its request mode. A maker-side
// order book held in memory (a subclass of the real client that answers at the
// JSON level, so every response check of the client still runs), the taker
// harness's in-memory HTLC chains behind real JSON-RPC endpoints, and the real
// engine, state file and signers. Test-only; nothing here ships in the daemon.

import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assetInfo, type AssetSymbol } from "./assets.js";
import { AdmissionBackoff } from "./admission.js";
import type { Config } from "./config.js";
import { loadConfig } from "./config.js";
import { makeDeploymentIdentity } from "./deployment.js";
import {
  encodeApprove,
  encodeLock,
  encodeLockToken,
  type LegKey,
  type LegRpc,
} from "./htlc.js";
import { MakerHealth } from "./health.js";
import {
  createMakerEngine,
  type EngineRegistry,
  type MakerEngine,
} from "./maker-engine.js";
import {
  OrderBookClient,
  OrderBookConflictError,
  OrderBookRouteMissingError,
  OrderBookUnavailableError,
  OrderGoneError,
} from "./orderbook.js";
import type { SelectedFillIntentV1 } from "./policy.js";
import { isRecord } from "./guards.js";
import { PriceFeed } from "./price.js";
import { protocolV2Config } from "./protocol-v2-config.js";
import {
  MAKER_CAPABILITY_DOMAIN,
  ProtocolSigner,
  SHARE_CAPABILITY_DOMAIN,
  EMPTY_CAPABILITY_COMMITMENT,
  buildFillIntentV1Payload,
  buildOrderV1Payload,
  capabilityCommitment,
  computeCancelDigest,
  computeFillDigest,
  computeFillIntentDigest,
  computeOrderDigest,
  computeQuoteDigest,
  computeSwapRequestDigest,
  deriveOrderV1Id,
  deriveSwapRequestIds,
  verifyOfficialV1Proof,
  type SignedCancelV1,
  type SignedFillV1,
  type SignedOrderV1,
  type SwapRequestV1,
  type SignedQuoteV2,
} from "./protocol-signing.js";
import {
  V2_TEST_EXTENDED_SEED,
  signProtocolV2Auth,
} from "./protocol-v2-test-helper.js";
import { RequestMaker, type BalanceReader } from "./request-mode.js";
import { StateFile, type StateMode } from "./state.js";
import {
  FakeHtlcChain,
  FakeLegSender,
  startFakeChainRpc,
  type FakeEndpoint,
} from "./taker-test-harness.js";

export const MAKER_SEED = V2_TEST_EXTENDED_SEED;
export const TAKER_SEED = `0x010000${"09".repeat(48)}`;
export const OTHER_TAKER_SEED = `0x010000${"0b".repeat(48)}`;
export const MAKER_ETH = `0x${"a".repeat(40)}`;
export const TAKER_ETH = `0x${"c".repeat(40)}`;
export const OTHER_TAKER_ETH = `0x${"d".repeat(40)}`;
export const START = 1_800_000_000;
export const DEPLOYMENT = makeDeploymentIdentity(protocolV2Config);

interface BookRow {
  signed: SignedOrderV1;
  id: string;
  digest: string;
  makerToken: string;
  shareToken: string | undefined;
  status: "open" | "locking" | "cancelled";
  intents: SelectedFillIntentV1[];
  fill: SignedFillV1 | null;
  fillDigest: string | null;
  selected: SelectedFillIntentV1 | null;
  released: boolean;
  cancel: SignedCancelV1 | null;
  cancelDigest: string | null;
  createdAt: number;
}

const lower = (value: string): string => value.toLowerCase();

interface CreateBody {
  order: SignedOrderV1["order"];
  auth: SignedOrderV1["auth"];
  makerToken: string;
  shareToken?: string;
}

function isCreateBody(value: unknown): value is CreateBody {
  return (
    isRecord(value) &&
    isRecord(value.order) &&
    isRecord(value.auth) &&
    typeof value.makerToken === "string" &&
    (value.shareToken === undefined || typeof value.shareToken === "string")
  );
}

interface FillBody extends SignedFillV1 {
  intent: SelectedFillIntentV1["intent"];
  intentAuth: SelectedFillIntentV1["auth"];
}

function isFillBody(value: unknown): value is FillBody {
  return (
    isRecord(value) &&
    isRecord(value.fill) &&
    isRecord(value.auth) &&
    isRecord(value.intent) &&
    isRecord(value.intentAuth)
  );
}

function isCancelBody(value: unknown): value is SignedCancelV1 {
  return isRecord(value) && isRecord(value.cancel) && isRecord(value.auth);
}

function isQuoteBody(value: unknown): value is SignedQuoteV2 {
  return isRecord(value) && isRecord(value.quote) && isRecord(value.auth);
}

/** An order book in memory. It subclasses the real client and answers at the
 *  JSON level, so the client's own response authentication still runs. */
export class FakeMakerBook extends OrderBookClient {
  readonly orders = new Map<string, BookRow>();
  readonly quotes: SignedQuoteV2[] = [];
  readonly requests: { request: SwapRequestV1; requestDigest: string }[] = [];
  readonly calls: { method: string; path: string }[] = [];
  /** Answer 404 on the quote and request routes, as an older book does. */
  missingRoutes = false;
  /** Fail every call as an unreachable book. */
  unavailable = false;
  /** Fail the creation of an order as an unreachable book does, leaving every
   *  other route working. */
  failCreate = false;
  /** Fail the publication of a fill as an unreachable book does. */
  failFill = false;
  /** Fail the publication of a signed cancellation as an unreachable book
   *  does, leaving every other route working. */
  failCancel = false;
  /** Hold the signed cancellation of these orders until the promise
   *  settles, as a book that hangs on that route. */
  readonly cancelGates = new Map<string, Promise<void>>();
  /** Fail the list of an order's proposals as an unreachable book does,
   *  leaving every other route working. */
  failIntents = false;
  /** Refuse a signed cancellation once the order's signed life is over, with
   *  the real book's 400. */
  refuseExpiredCancel = false;
  /** Answer the quote of this asset with a plain error (a 400). */
  rejectQuoteFor: string | null = null;
  /** Reject every quote with 409. */
  conflictOnQuote = false;
  /** Drop requests whose life is over, as the real book does. */
  filterExpired = true;
  /** Count of create calls that carried a body per order id. */
  readonly createBodies = new Map<string, Set<string>>();
  /** Every broadcast-lock report the maker posted, accepted or not, in
   *  order. */
  readonly lockSentPosts: {
    orderId: string;
    body: unknown;
    headerToken: string | undefined;
  }[] = [];
  /** Fail every broadcast-lock report as an unreachable book does. */
  failLockSent = false;
  /** Runs before each call is answered, as a test's view of the moment a
   *  request is in flight (a slow book, a timer firing meanwhile). */
  beforeCall: ((method: string, path: string) => Promise<void>) | undefined;

  constructor(private readonly clock: () => number) {
    super("http://book.invalid/api", 1_000);
  }

  addRequest(request: SwapRequestV1): string {
    const requestDigest = computeSwapRequestDigest(request);
    this.requests.push({ request, requestDigest });
    return requestDigest;
  }

  /** The proposal a taker would have posted. */
  addIntent(
    orderId: string,
    intent: {
      intent: SelectedFillIntentV1["intent"];
      auth: SelectedFillIntentV1["auth"];
    },
  ): void {
    const row = this.orders.get(orderId);
    if (row === undefined) throw new Error("unknown order");
    row.intents.push({
      intentDigest: computeFillIntentDigest(intent.intent, intent.auth),
      intent: intent.intent,
      auth: intent.auth,
      receivedAt: this.clock(),
    });
  }

  /** The taker walked away from the take with an authorized release. */
  release(orderId: string): void {
    const row = this.orders.get(orderId);
    if (row !== undefined) row.released = true;
  }

  cancelInBook(orderId: string): void {
    const row = this.orders.get(orderId);
    if (row !== undefined) row.status = "cancelled";
  }

  dropOrder(orderId: string): void {
    this.orders.delete(orderId);
  }

  private view(row: BookRow): Record<string, unknown> {
    const order = row.signed.order;
    const view: Record<string, unknown> = {
      id: row.id,
      direction: order.direction,
      asset: order.asset,
      fromAmount: order.fromAmount,
      toAmount: order.toAmount,
      makerEthAccount: order.makerEthAccount,
      makerQrlAccount: order.makerQrlAccount,
      status: row.status,
      takerEthAccount: row.fill?.fill.takerEthAccount ?? null,
      takerQrlAccount: row.fill?.fill.takerQrlAccount ?? null,
      hashlock: row.fill?.fill.hashlock ?? null,
      initiatorTimeout: row.fill?.fill.initiatorTimeout ?? null,
      responderTimeout: row.fill?.fill.responderTimeout ?? null,
      released: row.released,
      makerSeen: true,
      visibility: order.visibility,
      prelocked: false,
      makerAuth: row.signed.auth,
      orderDigest: row.digest,
      equivocated: false,
      conflictDigests: [],
      createdAt: row.createdAt,
      updatedAt: this.clock(),
    };
    if (order.allowedTakerEth !== undefined)
      view.allowedTakerEth = order.allowedTakerEth;
    if (order.allowedTakerQrl !== undefined)
      view.allowedTakerQrl = order.allowedTakerQrl;
    if (row.fill !== null && row.selected !== null) {
      view.fill = row.fill.fill;
      view.fillAuth = row.fill.auth;
      view.fillDigest = row.fillDigest;
      view.selectedIntent = row.selected;
    }
    if (row.cancel !== null) {
      view.cancelProof = row.cancel.cancel;
      view.cancelAuth = row.cancel.auth;
      view.cancelDigest = row.cancelDigest;
    }
    return view;
  }

  private find(
    id: string,
    headers: Record<string, string>,
    needMaker: boolean,
  ): BookRow {
    const row = this.orders.get(id);
    if (row === undefined) throw new OrderGoneError("order not found");
    if (row.signed.order.visibility === "private") {
      const share = headers["X-Share-Token"];
      const maker = headers["X-Maker-Token"];
      if (needMaker) {
        if (maker !== row.makerToken) throw new Error("invalid maker token");
      } else if (share !== row.shareToken && maker !== row.makerToken) {
        // Without the share token a private row is as good as absent.
        throw new OrderGoneError("order not found");
      }
    }
    return row;
  }

  protected override async api(
    method: string,
    path: string,
    body?: unknown,
    headers: Record<string, string> = {},
    options: { routeMissingOn404?: boolean } = {},
  ): Promise<Record<string, unknown>> {
    // Yield once, as a real transport does, then answer from memory.
    await Promise.resolve();
    if (this.beforeCall !== undefined) await this.beforeCall(method, path);
    const held = /^\/orders\/([0-9a-f]{64})\/cancel\/signed$/.exec(path);
    const gate =
      held === null ? undefined : this.cancelGates.get(held[1] ?? "");
    if (gate !== undefined) await gate;
    return this.route(method, path, body, headers, options);
  }

  private route(
    method: string,
    path: string,
    body: unknown,
    headers: Record<string, string>,
    options: { routeMissingOn404?: boolean },
  ): Record<string, unknown> {
    this.calls.push({ method, path });
    if (this.unavailable) {
      throw new OrderBookUnavailableError("order book is down");
    }
    const url = new URL(path, "http://book.invalid");
    const route = url.pathname;
    if (route === "/quotes" || route === "/requests") {
      if (this.missingRoutes) {
        if (options.routeMissingOn404 === true) {
          throw new OrderBookRouteMissingError("no such route");
        }
        throw new OrderGoneError("not found");
      }
      if (route === "/quotes") {
        if (this.conflictOnQuote) {
          throw new OrderBookConflictError("older quote");
        }
        if (!isQuoteBody(body)) throw new Error("malformed quote body");
        if (body.quote.asset === this.rejectQuoteFor) {
          throw new Error("order book request failed (HTTP 400)");
        }
        this.quotes.push(body);
        return { result: "stored" };
      }
      const maker = url.searchParams.get("maker");
      const now = this.clock();
      return {
        requests: this.requests
          .filter(
            (r) =>
              r.request.makerQrlAccount === maker &&
              (!this.filterExpired || r.request.expiresAt >= now),
          )
          .map((r) => ({
            request: r.request,
            requestDigest: r.requestDigest,
          })),
      };
    }
    const orderRoute = /^\/orders\/([0-9a-f]{64})(?:\/(.+))?$/.exec(route);
    if (method === "POST" && route === "/orders/signed") {
      if (this.failCreate) {
        throw new OrderBookUnavailableError("order book is down");
      }
      if (!isCreateBody(body)) throw new Error("malformed create body");
      return this.createRow(body);
    }
    if (orderRoute === null) throw new Error(`unsupported route ${route}`);
    const id = orderRoute[1] ?? "";
    const action = orderRoute[2];
    if (method === "GET" && action === undefined) {
      return { order: this.view(this.find(id, headers, false)) };
    }
    if (method === "GET" && action === "intents") {
      if (this.failIntents) {
        throw new OrderBookUnavailableError("order book is down");
      }
      const row = this.find(id, headers, true);
      return { intents: row.intents };
    }
    if (method === "POST" && action === "heartbeat") {
      const row = this.orders.get(id);
      if (row === undefined) throw new OrderGoneError("order not found");
      return { order: this.view(row) };
    }
    if (method === "POST" && action === "lock-sent") {
      const headerToken = headers["X-Maker-Token"];
      this.lockSentPosts.push({ orderId: id, body, headerToken });
      if (this.failLockSent) {
        throw new OrderBookUnavailableError("order book is down");
      }
      // The real book's checks: the maker capability, then a signed fill
      // that put the order in `locking`.
      const row = this.orders.get(id);
      if (row === undefined) throw new OrderGoneError("order not found");
      if (headerToken !== row.makerToken) {
        throw new Error("invalid maker token");
      }
      if (row.status !== "locking" || row.fill === null) {
        throw new OrderBookConflictError(
          "order has no maker-signed fill awaiting its lock",
        );
      }
      if (
        !isRecord(body) ||
        typeof body.leg !== "string" ||
        typeof body.txHash !== "string"
      ) {
        throw new Error("malformed lock report");
      }
      return {
        lockSent: { leg: body.leg, txHash: body.txHash, sentAt: this.clock() },
      };
    }
    if (method === "POST" && action === "fill") {
      if (this.failFill) {
        throw new OrderBookUnavailableError("order book is down");
      }
      const row = this.find(id, headers, true);
      if (!isFillBody(body)) throw new Error("malformed fill body");
      const fill = body;
      if (row.status !== "open") throw new Error("order is not open");
      const selected: SelectedFillIntentV1 = {
        intentDigest: computeFillIntentDigest(fill.intent, fill.intentAuth),
        intent: fill.intent,
        auth: fill.intentAuth,
        receivedAt: this.clock(),
      };
      row.fill = { fill: fill.fill, auth: fill.auth };
      row.fillDigest = computeFillDigest(fill.fill, row.signed.auth, fill.auth);
      row.selected = selected;
      row.status = "locking";
      return { order: this.view(row) };
    }
    if (method === "POST" && action === "cancel/signed") {
      if (this.failCancel) {
        throw new OrderBookUnavailableError("order book is down");
      }
      const row = this.find(id, headers, true);
      if (
        this.refuseExpiredCancel &&
        this.clock() >= row.signed.auth.expiresAt
      ) {
        throw new Error("referenced order is expired");
      }
      if (!isCancelBody(body)) throw new Error("malformed cancel body");
      const cancel = body;
      row.cancel = { cancel: cancel.cancel, auth: cancel.auth };
      row.cancelDigest = computeCancelDigest(
        cancel.cancel,
        row.signed.auth,
        cancel.auth,
      );
      row.status = "cancelled";
      return { order: this.view(row) };
    }
    throw new Error(`unsupported route ${method} ${route}`);
  }

  private createRow(body: CreateBody): Record<string, unknown> {
    const signed: SignedOrderV1 = { order: body.order, auth: body.auth };
    const makerToken = body.makerToken;
    const shareToken = body.shareToken;
    const order = signed.order;
    if (
      !verifyOfficialV1Proof(
        order.makerQrlAccount,
        signed.auth,
        buildOrderV1Payload(order, signed.auth),
      )
    ) {
      throw new Error("order proof is not authentic");
    }
    if (
      capabilityCommitment(MAKER_CAPABILITY_DOMAIN, makerToken) !==
      signed.auth.makerTokenCommitment
    ) {
      throw new Error("maker token does not match its commitment");
    }
    if (order.visibility === "private") {
      if (
        shareToken === undefined ||
        capabilityCommitment(SHARE_CAPABILITY_DOMAIN, shareToken) !==
          signed.auth.shareTokenCommitment
      ) {
        throw new Error("share token does not match its commitment");
      }
    } else if (
      shareToken !== undefined ||
      signed.auth.shareTokenCommitment !== EMPTY_CAPABILITY_COMMITMENT
    ) {
      throw new Error("a public order carries no share capability");
    }
    const id = deriveOrderV1Id(order.makerQrlAccount, signed.auth.nonce);
    const digest = computeOrderDigest(order, signed.auth);
    const bodies = this.createBodies.get(id) ?? new Set<string>();
    bodies.add(digest);
    this.createBodies.set(id, bodies);
    const existing = this.orders.get(id);
    if (existing !== undefined && existing.digest !== digest) {
      throw new Error("an order with this id carries another body");
    }
    const row: BookRow = existing ?? {
      signed,
      id,
      digest,
      makerToken,
      shareToken,
      status: "open",
      intents: [],
      fill: null,
      fillDigest: null,
      selected: null,
      released: false,
      cancel: null,
      cancelDigest: null,
      createdAt: this.clock(),
    };
    this.orders.set(id, row);
    return {
      order: this.view(row),
      makerToken,
      ...(shareToken === undefined ? {} : { shareToken }),
    };
  }
}

/** The market behind the harness's USD feed: the ETH price in USD (QRL
 *  stays at 1 USD), whether the source is down, and how often it was asked.
 *  `hangS` moves the clock on at every fetch, as a source that hangs. */
export interface UsdFeedControl {
  ethUsd: number;
  down: boolean;
  fetches: number;
  hangS?: number;
}

export interface MakerHarnessOptions {
  /** "request" builds a request maker; the default is the ladder maker. */
  mode?: "ladder" | "request";
  assets?: AssetSymbol[];
  /** Config fields to override after the environment is read. */
  env?: Record<string, string>;
  overrides?: Partial<Config>;
  stateFile?: string;
  /** A price feed that prices every asset (ETH at 2000 USD, USDC at 1 USD,
   *  QRL at 1 USD) where the default feed pins the ETH mid. */
  usdFeed?: boolean;
  /** Age of the upstream prices of that feed, in seconds. */
  usdFeedAgeS?: number;
  /** That feed's market, which a test changes between ticks. */
  usdFeedControl?: UsdFeedControl;
  /** That feed's refresh interval (MM_PRICE_REFRESH_S); 1 s by default. */
  usdFeedRefreshS?: number;
  /** A client the engine and the request maker use where the tests use the
   *  in-memory book, for a run against a real order book process. */
  engineBook?: OrderBookClient;
  /** Start of the harness clock; the wall clock for a run against a real
   *  order book, which judges time by its own. */
  startS?: number;
  /** The OrderRegistry hooks the engine gets when the publisher is on. */
  engineRegistry?: EngineRegistry;
}

const KEEP_ENV = [
  "MM_ETH_PRIVATE_KEY",
  "MM_ETH_PRIVATE_KEY_FILE",
  "MM_QRL_HEXSEED",
  "MM_QRL_HEXSEED_FILE",
  "MM_REQUEST_MODE",
  "MM_STATE_FILE",
  "MM_ASSETS",
  "MM_REGISTRY_ADDRESS",
  "MM_REGISTRY_POST",
  "MM_REGISTRY_FILL",
  "MM_REGISTRY_INTENTS",
  "MM_REGISTRY_MAX_GAS_PER_HOUR",
  "MM_REGISTRY_CONFIRMATIONS",
  "MM_REGISTRY_BATCH_MAX",
  "MM_REGISTRY_BATCH_MAX_BYTES",
  "MM_REFILL_BATCH",
];

/** A config read with the given environment, restored afterwards. */
export function configWith(env: Record<string, string>): Config {
  const keys = new Set([...KEEP_ENV, ...Object.keys(env)]);
  const before = new Map([...keys].map((k) => [k, process.env[k]]));
  try {
    for (const key of keys) Reflect.deleteProperty(process.env, key);
    process.env.MM_ETH_PRIVATE_KEY = "test-only-unused-key";
    process.env.MM_QRL_HEXSEED = "test-only-unused-seed";
    for (const [key, value] of Object.entries(env)) process.env[key] = value;
    return loadConfig();
  } finally {
    for (const [key, value] of before) {
      if (value === undefined) Reflect.deleteProperty(process.env, key);
      else process.env[key] = value;
    }
  }
}

export interface Balances {
  native: Map<string, bigint>;
  token: Map<string, bigint>;
  failNext: boolean;
  /** Every balance read of the requester fails while this is set. */
  failAll: boolean;
}

export interface MakerHarness {
  clock: () => number;
  readonly now: number;
  advance(seconds: number): void;
  cfg: Config;
  book: FakeMakerBook;
  chains: Record<LegKey, FakeHtlcChain>;
  rpc: Record<LegKey, FakeEndpoint>;
  legRpc: Record<LegKey, LegRpc>;
  maker: ProtocolSigner;
  taker: ProtocolSigner;
  otherTaker: ProtocolSigner;
  makerSenders: Record<LegKey, FakeLegSender>;
  takerSenders: Record<LegKey, FakeLegSender>;
  readonly state: StateFile;
  stateFile: string;
  health: MakerHealth;
  readonly engine: MakerEngine;
  readonly requestMaker: RequestMaker | undefined;
  balances: Balances;
  logs: string[];
  /** A restart: a new state object, engine and request maker over the same
   *  file, the way a process restart builds them. */
  restart(): void;
  mine(count?: number): void;
  close(): Promise<void>;
}

export async function makerHarness(
  options: MakerHarnessOptions = {},
): Promise<MakerHarness> {
  const time = { now: options.startS ?? START };
  const clock = (): number => time.now;
  const mode = options.mode ?? "ladder";
  const stateFile =
    options.stateFile ??
    join(mkdtempSync(join(tmpdir(), "quantaswap-maker-")), "state.json");
  const env: Record<string, string> = {
    MM_ASSETS: (options.assets ?? ["ETH"]).join(","),
    MM_PRICE_FEED: options.usdFeed === true ? "coingecko" : "off",
    MM_CONFIRMATIONS: "1",
    MM_LOCK_GRACE_S: "1",
    MM_STATE_FILE: stateFile,
    ...(mode === "request" ? { MM_REQUEST_MODE: "true" } : {}),
    ...(options.env ?? {}),
  };
  const cfg: Config = { ...configWith(env), ...(options.overrides ?? {}) };
  const book = new FakeMakerBook(clock);
  const chains: Record<LegKey, FakeHtlcChain> = {
    eth: new FakeHtlcChain("eth", protocolV2Config.ethHtlc, clock),
    qrl: new FakeHtlcChain("qrl", protocolV2Config.qrlHtlc, clock),
  };
  const rpc: Record<LegKey, FakeEndpoint> = {
    eth: await startFakeChainRpc(chains.eth),
    qrl: await startFakeChainRpc(chains.qrl),
  };
  const legRpc: Record<LegKey, LegRpc> = {
    eth: {
      url: rpc.eth.url,
      ns: "eth",
      htlc: protocolV2Config.ethHtlc,
      timeoutMs: 5_000,
    },
    qrl: {
      url: rpc.qrl.url,
      ns: "qrl",
      htlc: protocolV2Config.qrlHtlc,
      timeoutMs: 5_000,
    },
  };
  const maker = new ProtocolSigner(MAKER_SEED);
  const taker = new ProtocolSigner(TAKER_SEED);
  const otherTaker = new ProtocolSigner(OTHER_TAKER_SEED);
  const makerSenders: Record<LegKey, FakeLegSender> = {
    eth: new FakeLegSender(MAKER_ETH, chains.eth, 10n ** 22n),
    qrl: new FakeLegSender(maker.address, chains.qrl, 10n ** 24n),
  };
  const takerSenders: Record<LegKey, FakeLegSender> = {
    eth: new FakeLegSender(TAKER_ETH, chains.eth),
    qrl: new FakeLegSender(taker.address, chains.qrl),
  };
  const balances: Balances = {
    native: new Map(),
    token: new Map(),
    failNext: false,
    failAll: false,
  };
  const reader: BalanceReader = {
    native: (leg, account) => {
      if (balances.failAll) return Promise.reject(new Error("rpc down"));
      if (balances.failNext) {
        balances.failNext = false;
        return Promise.reject(new Error("rpc down"));
      }
      return Promise.resolve(
        balances.native.get(`${leg}:${lower(account)}`) ?? 10n ** 22n,
      );
    },
    token: (_token, account) =>
      Promise.resolve(balances.token.get(lower(account)) ?? 10n ** 13n),
  };
  const logs: string[] = [];
  const log = (...args: unknown[]): void => {
    logs.push(args.map(String).join(" "));
  };
  const feed =
    options.usdFeed === true
      ? new PriceFeed({
          sources: [
            {
              name: "test",
              minIntervalS: 0,
              fetch: () => {
                const market = options.usdFeedControl;
                if (market !== undefined) {
                  market.fetches += 1;
                  time.now += market.hangS ?? 0;
                  if (market.down) return Promise.reject(new Error("down"));
                }
                const atS = clock() - (options.usdFeedAgeS ?? 0);
                return Promise.resolve({
                  qrl: { usd: 1, atS },
                  assets: {
                    ETH: { usd: market?.ethUsd ?? 2_000, atS },
                    USDC: { usd: 1, atS },
                  },
                });
              },
            },
          ],
          refreshS: options.usdFeedRefreshS ?? 1,
          maxAgeS: 1_800,
          staticMilli: null,
          timeoutMs: 1_000,
          log,
        })
      : new PriceFeed({
          sources: [],
          refreshS: 300,
          maxAgeS: 1_800,
          staticMilli: 1_700_000n,
          timeoutMs: 1_000,
          log,
        });
  const health = new MakerHealth({
    deploymentFingerprint: DEPLOYMENT.configFingerprint,
    assets: cfg.assets,
    draining: cfg.drain,
    staleAfterMs: 600_000,
    now: () => time.now * 1000,
  });
  const control = { leaseLost: false, stopping: false, running: false };
  const stateMode: StateMode = mode === "request" ? "request" : "ladder";
  interface Parts {
    state: StateFile;
    engine: MakerEngine;
    requestMaker: RequestMaker | undefined;
  }
  const build = (): Parts => {
    const state = new StateFile(
      stateFile,
      DEPLOYMENT,
      undefined,
      undefined,
      stateMode,
      clock,
    );
    let requestMaker: RequestMaker | undefined;
    const engine = createMakerEngine({
      cfg,
      deployment: DEPLOYMENT,
      book: options.engineBook ?? book,
      eth: makerSenders.eth,
      qrl: makerSenders.qrl,
      protocolSigner: maker,
      state,
      health,
      feed,
      legRpc,
      admissionBackoff: new AdmissionBackoff(),
      control,
      nowS: clock,
      log,
      requestStop: () => undefined,
      exitOnLostLease: () => undefined,
      requestStep: async () => {
        await requestMaker?.step();
      },
      ...(options.engineRegistry === undefined
        ? {}
        : { registry: options.engineRegistry }),
    });
    if (cfg.requestMode !== null) {
      requestMaker = new RequestMaker({
        cfg,
        request: cfg.requestMode,
        deployment: DEPLOYMENT,
        book: options.engineBook ?? book,
        signer: maker,
        state,
        feed,
        eth: makerSenders.eth,
        qrl: makerSenders.qrl,
        engine,
        balances: reader,
        health,
        nowS: clock,
        log,
      });
    }
    return { state, engine, requestMaker };
  };
  let parts = build();
  return {
    clock,
    get now() {
      return time.now;
    },
    advance: (seconds: number) => {
      time.now += seconds;
    },
    cfg,
    book,
    chains,
    rpc,
    legRpc,
    maker,
    taker,
    otherTaker,
    makerSenders,
    takerSenders,
    get state() {
      return parts.state;
    },
    stateFile,
    health,
    get engine() {
      return parts.engine;
    },
    get requestMaker() {
      return parts.requestMaker;
    },
    balances,
    logs,
    restart: () => {
      parts = build();
    },
    mine: (count = 2) => {
      for (let i = 0; i < count; i += 1) {
        chains.eth.snapshot();
        chains.qrl.snapshot();
      }
    },
    close: async () => {
      maker.close();
      taker.close();
      otherTaker.close();
      await rpc.eth.close();
      await rpc.qrl.close();
    },
  };
}

export const randomBytes32 = (): string =>
  `0x${randomBytes(32).toString("hex")}`;
export const sha256Hex32 = (hex: string): string =>
  `0x${createHash("sha256")
    .update(Buffer.from(hex.slice(2), "hex"))
    .digest("hex")}`;

/** A request for the quote the book holds, at exactly the amounts the quote
 *  prices: the page's arithmetic, reduced to the cases the tests use. */
export function requestFor(
  h: MakerHarness,
  args: {
    asset?: AssetSymbol;
    /** "qrl->eth": the user gives the asset and receives QRL. */
    direction: "qrl->eth" | "eth->qrl";
    assetUnits: bigint;
    payout?: "sponsored" | "self";
    taker?: "taker" | "otherTaker";
    issuedAt?: number;
  },
): SwapRequestV1 {
  const asset = args.asset ?? "ETH";
  const quote = [...h.book.quotes]
    .reverse()
    .find((q) => q.quote.asset === asset);
  if (quote === undefined) throw new Error("no quote published");
  const decimals = BigInt(assetInfo(asset).decimals);
  const scale = 10n ** decimals;
  const buy = BigInt(quote.quote.buyWeiPerUnit);
  const sell = BigInt(quote.quote.sellWeiPerUnit);
  let fromAmount: bigint;
  let toAmount: bigint;
  if (args.direction === "qrl->eth") {
    toAmount = args.assetUnits;
    fromAmount = (args.assetUnits * buy) / scale;
  } else {
    fromAmount = args.assetUnits;
    toAmount = (args.assetUnits * sell + scale - 1n) / scale;
  }
  const takerSigner = args.taker === "otherTaker" ? h.otherTaker : h.taker;
  const issuedAt = args.issuedAt ?? h.now;
  const digest = computeQuoteDigest(quote.quote, {
    issuedAt: quote.auth.issuedAt,
    expiresAt: quote.auth.expiresAt,
    nonce: quote.auth.nonce,
  });
  return {
    v: 1,
    makerQrlAccount: h.maker.address,
    quoteDigest: digest,
    direction: args.direction,
    asset,
    fromAmount: fromAmount.toString(),
    toAmount: toAmount.toString(),
    takerEthAccount: args.taker === "otherTaker" ? OTHER_TAKER_ETH : TAKER_ETH,
    takerQrlAccount: takerSigner.address,
    payout: args.payout ?? "self",
    issuedAt,
    expiresAt: issuedAt + 30,
    nonce: randomBytes32(),
  };
}

// --- scripted counterpart and shared steps ---------------------------------

export type Who = "taker" | "otherTaker";

/** The orderId a request derives, for the tests to look the order up. */
export function orderIdOf(request: SwapRequestV1): string {
  return deriveSwapRequestIds(request).orderId;
}

/** Post a request to the book and let the maker poll it once. */
export async function answer(
  h: MakerHarness,
  request: SwapRequestV1,
): Promise<string> {
  h.book.addRequest(request);
  if (h.requestMaker === undefined) throw new Error("not a request maker");
  await h.requestMaker.poll();
  return orderIdOf(request);
}

/** The taker's proposal for a made-to-size order, posted to the book. */
export function propose(
  h: MakerHarness,
  orderId: string,
  who: Who = "taker",
  options: { issuedAt?: number } = {},
): void {
  const row = h.book.orders.get(orderId);
  if (row === undefined) throw new Error("order is not on the book");
  const signer = who === "taker" ? h.taker : h.otherTaker;
  const proposal = signer.signFillIntentV1({
    order: row.signed,
    orderDigest: row.digest,
    takerEthAccount: who === "taker" ? TAKER_ETH : OTHER_TAKER_ETH,
    releaseSecret: randomBytes32(),
    restricted: row.signed.order.visibility === "private",
    issuedAt: options.issuedAt ?? h.now,
  });
  h.book.addIntent(orderId, proposal);
}

/** The taker escrows the leg the order asks for, inside the responder
 *  window, on the order's responder chain. */
export async function takerLocks(
  h: MakerHarness,
  orderId: string,
  who: Who = "taker",
): Promise<void> {
  const row = h.book.orders.get(orderId);
  const fill = row?.fill;
  if (row === undefined || fill === null || fill === undefined)
    throw new Error("order has no fill");
  const order = row.signed.order;
  const sender = who === "taker" ? h.takerSenders : otherTakerSenders(h);
  const amount = BigInt(order.toAmount);
  if (order.direction === "eth->qrl") {
    await sender.qrl.send(
      encodeLock(
        "qrl",
        fill.fill.hashlock,
        h.maker.address,
        fill.fill.responderTimeout,
      ),
      amount,
    );
  } else {
    const token = assetInfo(order.asset).tokenAddress;
    if (token === null) {
      await sender.eth.send(
        encodeLock(
          "eth",
          fill.fill.hashlock,
          MAKER_ETH,
          fill.fill.responderTimeout,
        ),
        amount,
      );
    } else {
      h.chains.eth.balances.set(lower(sender.eth.address), amount * 2n);
      await sender.eth.send(
        encodeApprove(protocolV2Config.ethHtlc, amount),
        0n,
        token,
      );
      await sender.eth.send(
        encodeLockToken(
          fill.fill.hashlock,
          MAKER_ETH,
          token,
          amount,
          fill.fill.responderTimeout,
        ),
        0n,
      );
    }
  }
  h.mine();
}

function otherTakerSenders(h: MakerHarness): Record<LegKey, FakeLegSender> {
  return {
    eth: new FakeLegSender(OTHER_TAKER_ETH, h.chains.eth),
    qrl: new FakeLegSender(h.otherTaker.address, h.chains.qrl),
  };
}

/** Run a request through signing, a proposal and the fill, up to the point
 *  where the maker's lock is due. Returns the order id. */
export async function toFill(
  h: MakerHarness,
  request: SwapRequestV1,
  who: Who = "taker",
): Promise<string> {
  const orderId = await answer(h, request);
  propose(h, orderId, who);
  await h.engine.tick();
  return orderId;
}

/** A proposal from accounts the order does not name, signed with a valid
 *  proof: what a hostile taker's own tooling would post. `qrlSeed` signs it,
 *  `qrl` is the account it claims, `eth` the Ethereum account it claims. */
export function forgeIntent(
  h: MakerHarness,
  orderId: string,
  claim: { qrlSeed: string; qrl: string; eth: string },
): void {
  const row = h.book.orders.get(orderId);
  if (row === undefined) throw new Error("order is not on the book");
  const unsigned = {
    issuedAt: h.now,
    expiresAt: h.now + 100,
    nonce: randomBytes32(),
  };
  const intent = {
    orderDigest: row.digest,
    takerEthAccount: claim.eth,
    takerQrlAccount: claim.qrl,
    releaseCommitment: randomBytes32(),
  };
  const auth = signProtocolV2Auth(
    buildFillIntentV1Payload(intent, unsigned),
    "qrl-sign-message-v2",
    unsigned,
    claim.qrlSeed,
  );
  h.book.addIntent(orderId, { intent, auth });
}
