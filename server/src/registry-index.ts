// Index-only reader of the on-chain OrderRegistry (docs/ORDER_REGISTRY.md,
// "Indexing"). It is a cache that anyone can rebuild from the chain: nothing
// it reads enters the signed book, the federation feed or /api/orders.
//
// Each poll asks one RPC endpoint for the head, reads registry logs up to
// `confirmations` blocks behind it, and applies every mandatory reader check.
// Reorgs: the index remembers the hash of each block it stopped at. When the
// last one is no longer on the chain it walks back to the newest one that is,
// drops every record from there on and reads the range again; it also re-reads
// a short overlap below that point on every poll. State is a pure function of
// the retained logs, so dropping and re-applying is a rebuild.
//
// Failures never reach the book: a poll records its error, moves to the next
// endpoint and tries again on the next tick.

import { randomBytes } from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { QRL_BOUNDS, isKnownAsset, requireAsset } from "./assets.js";
import { isArray, isRecord } from "./guards.js";
import {
  RegistryCheckError,
  bytesToHex,
  decodeRegistryLog,
  endpointText,
  registryEventTopic,
  registryOrderFromBytes,
  verifyIntentPosted,
  verifyOrderFilled,
  verifyOrderPosted,
  type OrderFilledEvent,
  type RegistryEvent,
  type RegistryIntent,
  type RegistryOrder,
  type RegistryTermPolicy,
} from "./registry-payload.js";
import {
  RegistryRpcBoundError,
  RegistryRpcError,
  type RegistryRpc,
  type RegistryRpcLog,
} from "./registry-rpc.js";

/** The book's own amount bounds, the ones it applies to signed orders. */
export const bookRegistryPolicy: RegistryTermPolicy = {
  assetBounds(asset: string) {
    if (!isKnownAsset(asset)) return undefined;
    const bounds = requireAsset(asset);
    return { min: bounds.minBaseUnits, max: bounds.maxBaseUnits };
  },
  qrlBounds: { min: QRL_BOUNDS.minBaseUnits, max: QRL_BOUNDS.maxBaseUnits },
};

/** A registry log as the index keeps it: the raw topics and data plus where
 *  it sits on the chain. */
export interface StoredRegistryLog {
  blockNumber: number;
  blockHash: string;
  blockTimestamp: number;
  transactionHash: string;
  logIndex: number;
  topics: string[];
  data: string;
}

/** Where a record came from, for API provenance. */
export interface RegistrySource {
  blockNumber: number;
  blockHash: string;
  blockTimestamp: number;
  transactionHash: string;
  logIndex: number;
}

export interface RegistryIndexLimits {
  /** Independent limits for live quotes and for historical posts. */
  maxOrders: number;
  maxOrdersPerMaker: number;
  /** Verified intents kept per order, newest first. */
  maxIntentsPerOrder: number;
  /** Cancels and fills of orders the index does not hold. */
  maxTerminals: number;
  maxTerminalsPerMaker: number;
  maxMakers: number;
  /** Announcements kept per maker inside the lookback window. */
  maxAnnouncementsPerMaker: number;
  /** Blocks per getLogs request. */
  blockRange: number;
  /** getLogs requests per poll while catching up. */
  maxChunksPerPoll: number;
  /** Blocks below the confirmed common point re-read on every poll. */
  overlapBlocks: number;
  /** Blocks read on first start without a configured start block. */
  autoLookbackBlocks: number;
  /** Past stopping points remembered for walking back after a reorg. */
  maxAncestors: number;
}

export const DEFAULT_REGISTRY_LIMITS: RegistryIndexLimits = {
  maxOrders: 256,
  maxOrdersPerMaker: 32,
  maxIntentsPerOrder: 4,
  maxTerminals: 512,
  maxTerminalsPerMaker: 64,
  maxMakers: 256,
  maxAnnouncementsPerMaker: 4,
  blockRange: 1000,
  maxChunksPerPoll: 10,
  overlapBlocks: 3,
  // About 50 hours at one block a minute: longer than any order lives.
  autoLookbackBlocks: 3000,
  maxAncestors: 16,
};

/** A closed order is kept this long past its expiry. */
const ORDER_GRACE_S = 3600;
/** An intent is kept as long as a fill may still name it. */
const INTENT_RETENTION_S = 15 * 60 + 5 * 60;
/** A cancel or fill outlives every order it could name (48 h lifetime). */
const TERMINAL_RETENTION_S = 49 * 3600;
/** The documented maker discovery window. */
export const MAKER_LOOKBACK_S = 3 * 3600;
const TERMINAL_TOPICS = new Set([
  registryEventTopic("OrderCancelled"),
  registryEventTopic("OrderFilled"),
]);
const MAX_FILE_BYTES = 32 * 1024 * 1024;
const FILE_VERSION = 2;
const HASH_RE = /^0x[0-9a-f]{128}$/;

interface Intent {
  intent: RegistryIntent;
  log: StoredRegistryLog;
}

interface Closure {
  kind: "cancelled" | "filled";
  log: StoredRegistryLog;
  /** Fill only: the decoded event and whether it passed every check. */
  fill?: { event: OrderFilledEvent; verified: boolean };
}

interface OrderRecord {
  maker: string;
  orderId: string;
  order: RegistryOrder;
  log: StoredRegistryLog;
  intents: Intent[];
  closed?: Closure;
}

interface Terminal {
  maker: string;
  orderId: string;
  kind: "cancelled" | "filled";
  log: StoredRegistryLog;
  fill?: OrderFilledEvent;
}

interface Announcement {
  maker: string;
  expiresAt: bigint;
  endpoint: Uint8Array;
  log: StoredRegistryLog;
}

interface BlockMark {
  number: number;
  hash: string;
}

/** A confirmed cancel or fill by `maker` for `orderId`, for the optional
 *  withdrawal of the maker's signed book order with the same id. */
export interface RegistryWithdrawal {
  kind: "cancelled" | "filled";
  maker: string;
  /** 0x-prefixed lowercase order id. */
  orderId: string;
  source: RegistrySource;
  /** Fill only: the event, to check against the book's own copy of the order. */
  fill?: OrderFilledEvent;
  /** Fill only: whether it passed the reader checks against the registry's
   *  copy of the order. Informational: only `fillMatchesOrder` against the
   *  book's own signed order authorizes a withdrawal. */
  fillVerified?: boolean;
  /** Fill only: the intent the index holds for it, if any. */
  intent?: RegistryIntent;
}

/** A registry fill withdraws a signed book order only when it passes every
 *  reader check against the book's own copy of that order, which counts as
 *  "the order from another source". */
export function fillMatchesOrder(
  withdrawal: RegistryWithdrawal,
  orderBytes: Uint8Array,
  policy: RegistryTermPolicy = bookRegistryPolicy,
): boolean {
  if (withdrawal.fill === undefined) return false;
  try {
    verifyOrderFilled(withdrawal.fill, withdrawal.source.blockTimestamp, {
      order: registryOrderFromBytes(orderBytes, policy),
      ...(withdrawal.intent === undefined ? {} : { intent: withdrawal.intent }),
    });
    return true;
  } catch (error) {
    if (error instanceof RegistryCheckError) return false;
    throw error;
  }
}

export interface RegistryOrderView {
  orderId: string;
  maker: string;
  orderDigest: string;
  expiresAt: number;
  order: Readonly<Record<string, unknown>>;
  payload: string;
  source: RegistrySource & { confirmations: number };
}

export interface RegistryMakerView {
  maker: string;
  endpoint: string | null;
  endpointHex: string;
  expiresAt: number;
  source: RegistrySource & { confirmations: number };
}

export interface RegistryIndexOptions {
  /** Registry address, `Q` and 128 hex characters. */
  address: string;
  /** One client per configured endpoint, tried in turn after a failure. */
  endpoints: readonly RegistryRpc[];
  expectedChainId: bigint;
  expectedGenesisHash: string;
  confirmations: number;
  startBlock: number | null;
  policy: RegistryTermPolicy;
  /** Unix seconds. */
  now?: () => number;
  /** Snapshot file, or null to keep everything in memory. */
  dataFile?: string | null;
  /** Non-fatal ownership check before each snapshot write. */
  canWrite?: () => boolean;
  limits?: Partial<RegistryIndexLimits>;
  log?: (message: string) => void;
}

function sourceOf(log: StoredRegistryLog): RegistrySource {
  return {
    blockNumber: log.blockNumber,
    blockHash: log.blockHash,
    blockTimestamp: log.blockTimestamp,
    transactionHash: log.transactionHash,
    logIndex: log.logIndex,
  };
}

function logId(log: { blockHash: string; logIndex: number }): string {
  return `${log.blockHash}:${String(log.logIndex)}`;
}

function byChainOrder(
  left: StoredRegistryLog,
  right: StoredRegistryLog,
): number {
  return left.blockNumber - right.blockNumber || left.logIndex - right.logIndex;
}

function safeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isStoredLog(value: unknown): value is StoredRegistryLog {
  if (!isRecord(value)) return false;
  const topics = value.topics;
  const data = value.data;
  const blockHash = value.blockHash;
  const transactionHash = value.transactionHash;
  return (
    safeInteger(value.blockNumber) &&
    safeInteger(value.blockTimestamp) &&
    safeInteger(value.logIndex) &&
    typeof blockHash === "string" &&
    HASH_RE.test(blockHash) &&
    typeof transactionHash === "string" &&
    HASH_RE.test(transactionHash) &&
    isArray(topics) &&
    topics.length <= 4 &&
    topics.every((topic) => typeof topic === "string" && HASH_RE.test(topic)) &&
    typeof data === "string" &&
    /^0x(?:[0-9a-f]{2})*$/.test(data)
  );
}

function isBlockMark(value: unknown): value is BlockMark {
  if (!isRecord(value)) return false;
  const hash = value.hash;
  return (
    safeInteger(value.number) && typeof hash === "string" && HASH_RE.test(hash)
  );
}

function millis(seconds: number | null): number | null {
  return seconds === null ? null : seconds * 1000;
}

function describe(error: unknown): string {
  if (error instanceof RegistryRpcError || error instanceof RegistryCheckError)
    return error.message;
  return "unexpected error";
}

export class RegistryIndex {
  readonly address: string;
  private readonly endpoints: readonly RegistryRpc[];
  private readonly limits: RegistryIndexLimits;
  private readonly now: () => number;
  private readonly dataFile: string | null;
  private readonly canWrite: () => boolean;
  private readonly log: (message: string) => void;

  // Chain position.
  private origin: number | null = null;
  private cursor: BlockMark | null = null;
  /** Past stopping points, newest last. */
  private ancestors: BlockMark[] = [];
  private head: number | null = null;
  private safeHead: number | null = null;
  /** Log ids of the last read window, to tell whether a re-read changed. */
  private lastWindow = new Map<string, number>();

  // Accepted logs, in chain order, and the state folded from them.
  private retained: StoredRegistryLog[] = [];
  private keepUntil = new Map<StoredRegistryLog, number>();
  private orders = new Map<string, OrderRecord>();
  private terminals = new Map<string, Terminal>();
  private announcements = new Map<string, Announcement[]>();
  private refused = 0;
  private capped = 0;
  private liveCapped = 0;
  private historyCapped = 0;
  private lastLiveCapAt: number | null = null;
  private unverifiedFills = 0;

  // Diagnostics.
  private endpointIndex = 0;
  private readonly verifiedEndpoints = new Set<number>();
  private polling = false;
  private lastPollAt: number | null = null;
  private lastSuccessAt: number | null = null;
  private lastError: { at: number; message: string } | null = null;
  private lastSaveError: string | null = null;
  private reorgs = 0;
  private resyncs = 0;
  private timer: NodeJS.Timeout | undefined;
  private stopped = false;

  constructor(private readonly options: RegistryIndexOptions) {
    if (!/^Q[0-9a-fA-F]{128}$/.test(options.address)) {
      throw new Error("registry address must be Q and 128 hex characters");
    }
    if (options.endpoints.length === 0) {
      throw new Error("registry index needs at least one RPC endpoint");
    }
    this.address = `Q${options.address.slice(1).toLowerCase()}`;
    this.endpoints = options.endpoints;
    this.limits = { ...DEFAULT_REGISTRY_LIMITS, ...options.limits };
    this.now = options.now ?? ((): number => Math.floor(Date.now() / 1000));
    this.dataFile = options.dataFile ?? null;
    this.canWrite = options.canWrite ?? ((): boolean => true);
    this.log =
      options.log ??
      ((): void => {
        // Silent unless the owner passes a logger.
      });
    this.load();
  }

  // --- polling --------------------------------------------------------------

  /** Reconcile before each callback. A failed poll leaves the cache read-only. */
  start(pollMs: number, afterPoll?: () => Promise<void>): void {
    const loop = async (): Promise<void> => {
      const reconciled = await this.poll();
      if (reconciled && !this.stopped && afterPoll !== undefined) {
        try {
          await afterPoll();
        } catch (error) {
          this.log(
            `registry follow-up failed: ${
              error instanceof Error ? error.message : "unknown error"
            }`,
          );
        }
      }
      if (this.stopped) return;
      this.timer = setTimeout(() => void loop(), pollMs);
      this.timer.unref();
    };
    this.stopped = false;
    this.timer = setTimeout(() => void loop(), 0);
    this.timer.unref();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer !== undefined) clearTimeout(this.timer);
  }

  /** One poll. Never throws: a failure is recorded and the next endpoint is
   *  used on the next poll. */
  async poll(): Promise<boolean> {
    if (this.polling) return false;
    this.polling = true;
    const index = this.endpointIndex;
    try {
      const rpc = this.endpoints[index];
      if (rpc === undefined) throw new RegistryRpcError("no endpoint");
      await this.pollWith(rpc, index);
      this.lastSuccessAt = this.now();
      this.lastError = null;
      return true;
    } catch (error) {
      const message = `endpoint ${String(index + 1)}: ${describe(error)}`;
      if (this.lastError?.message !== message) {
        this.log(`registry poll failed (${message})`);
      }
      this.lastError = { at: this.now(), message };
      this.verifiedEndpoints.delete(index);
      this.endpointIndex = (index + 1) % this.endpoints.length;
      return false;
    } finally {
      this.lastPollAt = this.now();
      this.polling = false;
    }
  }

  private async verifyEndpoint(rpc: RegistryRpc, index: number): Promise<void> {
    if (this.verifiedEndpoints.has(index)) return;
    if ((await rpc.chainId()) !== this.options.expectedChainId) {
      throw new RegistryRpcError("chain id differs from the pinned profile");
    }
    const genesis = await rpc.getBlock(0);
    if (genesis?.hash !== this.options.expectedGenesisHash.toLowerCase()) {
      throw new RegistryRpcError("block 0 differs from the pinned profile");
    }
    this.verifiedEndpoints.add(index);
  }

  /** The newest remembered stopping point still on the chain, or null. */
  private async commonPoint(rpc: RegistryRpc): Promise<number | null> {
    const marks = [...this.ancestors].reverse();
    for (const mark of marks) {
      const block = await rpc.getBlock(mark.number);
      // A missing block is a lagging or broken node. Only another hash at the
      // same height means the remembered block left the chain.
      if (block === null) {
        throw new RegistryRpcError("remembered block is missing");
      }
      if (block.hash === mark.hash) return mark.number;
    }
    return null;
  }

  private initialFrom(safe: number): number {
    return (
      this.options.startBlock ??
      Math.max(0, safe - this.limits.autoLookbackBlocks + 1)
    );
  }

  private async pollWith(rpc: RegistryRpc, index: number): Promise<void> {
    await this.verifyEndpoint(rpc, index);
    const head = await rpc.blockNumber();
    const safe = head - this.options.confirmations;
    if (this.cursor !== null && safe < this.cursor.number) {
      // A failover node that is behind: try the next endpoint, change nothing.
      throw new RegistryRpcError("endpoint is behind the index");
    }
    this.head = head;
    this.safeHead = safe;
    if (safe < 0) return;

    // Nothing below changes state until every read of this poll succeeded.
    let from: number;
    let rewind: "none" | "reorg" | "resync" = "none";
    let common: number | null = null;
    if (this.cursor === null) {
      from = this.initialFrom(safe);
    } else {
      common = await this.commonPoint(rpc);
      if (common === null) {
        // Deeper than every remembered point: start over.
        rewind = "resync";
        from = this.origin ?? this.initialFrom(safe);
      } else {
        if (common < this.cursor.number) rewind = "reorg";
        from = Math.max(
          this.origin ?? 0,
          common - this.limits.overlapBlocks + 1,
        );
      }
    }
    const rewound = rewind !== "none";
    const applyRewind = (): void => {
      this.origin ??= from;
      if (rewind === "resync") {
        this.resyncs += 1;
        this.log("registry reorg below every remembered block; resyncing");
        this.retained = [];
        this.ancestors = [];
        this.cursor = null;
        this.lastWindow.clear();
      } else if (rewind === "reorg" && common !== null) {
        const point = common;
        this.reorgs += 1;
        this.log(
          `registry reorg: block ${String(this.cursor?.number)} left the chain; re-reading from ${String(point)}`,
        );
        this.ancestors = this.ancestors.filter((mark) => mark.number <= point);
      }
    };
    if (from > safe) {
      applyRewind();
      if (rewound) {
        this.refold(true);
        this.save();
      }
      return;
    }
    const last = Math.min(
      safe,
      from + this.limits.blockRange * this.limits.maxChunksPerPoll - 1,
    );
    const top = await rpc.getBlock(last);
    if (top === null) throw new RegistryRpcError("confirmed block is missing");

    // At most maxChunksPerPoll accepted answers per poll, plus what it takes
    // to get past the remembered common block (the overlap), so the cursor
    // never moves below it. An answer over the byte or log bound halves the
    // range, down to one block.
    const read: RegistryRpcLog[] = [];
    const floor = common === null ? from : Math.min(last, common);
    let to = from - 1;
    let span = this.limits.blockRange;
    let reads = 0;
    while (to < last && (reads < this.limits.maxChunksPerPoll || to < floor)) {
      const start = to + 1;
      const end = Math.min(last, start + span - 1);
      let logs: RegistryRpcLog[];
      try {
        logs = await rpc.getLogs({
          address: this.address,
          fromBlock: start,
          toBlock: end,
        });
      } catch (error) {
        if (error instanceof RegistryRpcBoundError && end > start) {
          span = Math.ceil((end - start + 1) / 2);
          continue;
        }
        throw error;
      }
      reads += 1;
      to = end;
      for (const log of logs) {
        if (log.address !== this.address) {
          throw new RegistryRpcError("getLogs answered another address");
        }
        if (log.blockNumber < start || log.blockNumber > end) {
          throw new RegistryRpcError("getLogs answered outside the range");
        }
        if (log.removed) {
          throw new RegistryRpcError("getLogs answered a removed log");
        }
        read.push(log);
      }
    }
    const stamps = new Map<number, { hash: string; timestamp: number }>();
    for (const log of read) {
      let stamp = stamps.get(log.blockNumber);
      if (stamp === undefined) {
        const block = await rpc.getBlock(log.blockNumber);
        if (block === null) throw new RegistryRpcError("log block is missing");
        stamp = { hash: block.hash, timestamp: block.timestamp };
        stamps.set(log.blockNumber, stamp);
      }
      if (stamp.hash !== log.blockHash) {
        throw new RegistryRpcError("a log's block changed while reading");
      }
    }
    const again = await rpc.getBlock(last);
    if (again?.hash !== top.hash) {
      throw new RegistryRpcError("the chain moved while reading; retrying");
    }
    const reached = to === last ? top : await rpc.getBlock(to);
    if (reached === null) {
      throw new RegistryRpcError("confirmed block is missing");
    }

    const stored: StoredRegistryLog[] = read
      .map((log) => ({
        blockNumber: log.blockNumber,
        blockHash: log.blockHash,
        blockTimestamp: stamps.get(log.blockNumber)?.timestamp ?? 0,
        transactionHash: log.transactionHash,
        logIndex: log.logIndex,
        topics: log.topics,
        data: log.data,
      }))
      .sort(byChainOrder);
    const positions = new Set(
      stored.map((log) => `${String(log.blockNumber)}:${String(log.logIndex)}`),
    );
    if (positions.size !== stored.length) {
      throw new RegistryRpcError("getLogs answered a log twice");
    }

    applyRewind();
    const window = new Map(stored.map((log) => [logId(log), log.blockNumber]));
    const previousWindow = [...this.lastWindow].filter(
      ([, block]) => block >= from,
    );
    const changed =
      rewound ||
      previousWindow.length !== window.size ||
      previousWindow.some(([id]) => !window.has(id));
    if (changed) {
      this.retained = this.retained
        .filter((log) => log.blockNumber < from)
        .concat(stored);
    }
    this.lastWindow = window;
    const moved = this.cursor?.hash !== reached.hash;
    this.cursor = { number: to, hash: reached.hash };
    if (this.ancestors.at(-1)?.number !== to) {
      this.ancestors.push({ number: to, hash: reached.hash });
      while (this.ancestors.length > this.limits.maxAncestors) {
        this.ancestors.shift();
      }
    }
    const folded = this.refold(changed);
    if (changed || moved || folded) this.save();
  }

  // --- state ------------------------------------------------------------------

  /** Rebuilds state when the logs changed or a retained log aged out. */
  private refold(force: boolean): boolean {
    const now = this.now();
    if (!force && ![...this.keepUntil.values()].some((until) => until <= now)) {
      return false;
    }
    this.fold(now);
    return true;
  }

  private retention(event: RegistryEvent, log: StoredRegistryLog): number {
    switch (event.kind) {
      case "OrderPosted":
        return Number(event.expiresAt) + ORDER_GRACE_S;
      case "IntentPosted":
        return Number(event.expiresAt) + INTENT_RETENTION_S;
      case "OrderCancelled":
      case "OrderFilled":
        return log.blockTimestamp + TERMINAL_RETENTION_S;
      case "MakerEndpoint":
        return log.blockTimestamp + MAKER_LOOKBACK_S;
    }
  }

  private fold(now: number): void {
    const limits = this.limits;
    const orders = new Map<string, OrderRecord>();
    const terminals = new Map<string, Terminal>();
    const announcements = new Map<string, Announcement[]>();
    const live = { count: 0, makers: new Map<string, number>() };
    const history = { count: 0, makers: new Map<string, number>() };
    // Closed posts still unexpired, kept past a full history budget: a
    // reorg that removes the closure makes them live again. Same caps as
    // the live budget, counted on their own.
    const standby = { count: 0, makers: new Map<string, number>() };
    const standbyLogs = new Set<StoredRegistryLog>();
    const terminalsPerMaker = new Map<string, number>();
    let refused = 0;
    let capped = 0;
    let liveCapped = 0;
    let historyCapped = 0;
    let unverifiedFills = 0;
    const keepUntil = new Map<StoredRegistryLog, number>();

    // Resolve terminal keys before charging admission. A historical post
    // must not consume a live slot, even during a cold replay or a reorg.
    const logs = [...this.retained].sort(byChainOrder);
    const closed = new Map<string, { until: number; intentId?: string }>();
    for (const log of logs) {
      if (!TERMINAL_TOPICS.has(log.topics[0]?.toLowerCase() ?? "")) continue;
      try {
        const event = decodeRegistryLog(log);
        if (event.kind !== "OrderCancelled" && event.kind !== "OrderFilled")
          continue;
        const until = this.retention(event, log);
        if (until <= now) continue;
        const key = `${event.maker}:${event.orderId}`;
        if (!closed.has(key)) {
          closed.set(
            key,
            event.kind === "OrderFilled"
              ? { until, intentId: event.intentId }
              : { until },
          );
        }
      } catch {
        // Count malformed events once in the ordered pass below.
      }
    }

    for (const log of logs) {
      let event: RegistryEvent;
      try {
        event = decodeRegistryLog(log);
      } catch {
        refused += 1;
        continue;
      }
      let until = Math.min(Number.MAX_SAFE_INTEGER, this.retention(event, log));
      // Retain the matched evidence for the entire life of a terminal
      // record so a later fold cannot silently weaken its reader checks.
      if (event.kind === "OrderPosted" || event.kind === "IntentPosted") {
        const terminal = closed.get(`${event.maker}:${event.orderId}`);
        if (
          terminal !== undefined &&
          (event.kind === "OrderPosted" || event.intentId === terminal.intentId)
        ) {
          until = terminal.until;
        }
      }
      if (until <= now) continue;
      keepUntil.set(log, until);
      const at = log.blockTimestamp;
      try {
        switch (event.kind) {
          case "OrderPosted": {
            const key = `${event.maker}:${event.orderId}`;
            if (orders.has(key) || terminals.has(key)) {
              throw new RegistryCheckError("order id was already used");
            }
            const order = verifyOrderPosted(event, this.options.policy, at);
            const budget =
              closed.has(key) || order.terms.expiresAt <= now ? history : live;
            const makerCount = budget.makers.get(event.maker) ?? 0;
            if (
              budget.count >= limits.maxOrders ||
              makerCount >= limits.maxOrdersPerMaker
            ) {
              const standbyCount = standby.makers.get(event.maker) ?? 0;
              if (
                budget === history &&
                closed.has(key) &&
                order.terms.expiresAt > now &&
                standby.count < limits.maxOrders &&
                standbyCount < limits.maxOrdersPerMaker
              ) {
                standby.count += 1;
                standby.makers.set(event.maker, standbyCount + 1);
                standbyLogs.add(log);
                // Held until the post's own retention, not its closure's.
                keepUntil.set(
                  log,
                  Math.min(Number.MAX_SAFE_INTEGER, this.retention(event, log)),
                );
                break;
              }
              capped += 1;
              if (budget === live) liveCapped += 1;
              else historyCapped += 1;
              break;
            }
            budget.count += 1;
            budget.makers.set(event.maker, makerCount + 1);
            orders.set(key, {
              maker: event.maker,
              orderId: event.orderId,
              order,
              log,
              intents: [],
            });
            break;
          }
          case "IntentPosted": {
            const record = orders.get(`${event.maker}:${event.orderId}`);
            // An intent for an order the reader does not hold is ignored.
            if (record === undefined || record.closed !== undefined) {
              throw new RegistryCheckError("intent names no open held order");
            }
            const intent = verifyIntentPosted(event, record.order, at);
            record.intents.push({ intent, log });
            if (record.intents.length > limits.maxIntentsPerOrder) {
              record.intents.shift();
              capped += 1;
            }
            break;
          }
          case "OrderCancelled":
          case "OrderFilled": {
            const key = `${event.maker}:${event.orderId}`;
            const kind =
              event.kind === "OrderCancelled" ? "cancelled" : "filled";
            const record = orders.get(key);
            if (record !== undefined) {
              if (record.closed !== undefined) {
                throw new RegistryCheckError("order is already final");
              }
              // The chain closed (maker, orderId) whatever the payload holds:
              // the topics alone decide that. The checks decide only whether
              // the fill is shown as verified.
              if (event.kind === "OrderFilled") {
                let verified = true;
                try {
                  verifyOrderFilled(event, at, {
                    order: record.order,
                    ...this.heldIntent(record, event.intentId),
                  });
                } catch (error) {
                  if (!(error instanceof RegistryCheckError)) throw error;
                  verified = false;
                  unverifiedFills += 1;
                }
                record.closed = { kind, log, fill: { event, verified } };
              } else {
                record.closed = { kind, log };
              }
              break;
            }
            if (terminals.has(key)) {
              throw new RegistryCheckError("order is already final");
            }
            if (event.kind === "OrderFilled") verifyOrderFilled(event, at);
            const makerCount = terminalsPerMaker.get(event.maker) ?? 0;
            if (
              terminals.size >= limits.maxTerminals ||
              makerCount >= limits.maxTerminalsPerMaker
            ) {
              capped += 1;
              break;
            }
            terminalsPerMaker.set(event.maker, makerCount + 1);
            terminals.set(key, {
              maker: event.maker,
              orderId: event.orderId,
              kind,
              log,
              ...(event.kind === "OrderFilled" ? { fill: event } : {}),
            });
            break;
          }
          case "MakerEndpoint": {
            let list = announcements.get(event.maker);
            if (list === undefined) {
              if (announcements.size >= limits.maxMakers) {
                capped += 1;
                break;
              }
              list = [];
              announcements.set(event.maker, list);
            }
            list.push({
              maker: event.maker,
              expiresAt: event.expiresAt,
              endpoint: event.endpoint,
              log,
            });
            if (list.length > limits.maxAnnouncementsPerMaker) list.shift();
            break;
          }
        }
      } catch (error) {
        if (!(error instanceof RegistryCheckError)) throw error;
        refused += 1;
      }
    }

    const accepted = new Set<StoredRegistryLog>(standbyLogs);
    for (const record of orders.values()) {
      accepted.add(record.log);
      for (const intent of record.intents) accepted.add(intent.log);
      if (record.closed !== undefined) accepted.add(record.closed.log);
    }
    for (const terminal of terminals.values()) accepted.add(terminal.log);
    for (const list of announcements.values()) {
      for (const item of list) accepted.add(item.log);
    }
    this.retained = [...accepted].sort(byChainOrder);
    this.keepUntil = new Map(
      this.retained.map((log) => [log, keepUntil.get(log) ?? 0]),
    );
    this.orders = orders;
    this.terminals = terminals;
    this.announcements = announcements;
    this.refused = refused;
    this.capped = capped;
    this.liveCapped = liveCapped;
    this.historyCapped = historyCapped;
    if (liveCapped > 0) this.lastLiveCapAt = now;
    this.unverifiedFills = unverifiedFills;
  }

  private heldIntent(
    record: OrderRecord,
    intentId: string,
  ): { intent?: RegistryIntent } {
    const held = record.intents.find(
      (candidate) => candidate.intent.intentId === intentId,
    );
    return held === undefined ? {} : { intent: held.intent };
  }

  // --- views ------------------------------------------------------------------

  private withConfirmations(
    log: StoredRegistryLog,
  ): RegistrySource & { confirmations: number } {
    return {
      ...sourceOf(log),
      confirmations: Math.max(
        0,
        (this.head ?? log.blockNumber) - log.blockNumber,
      ),
    };
  }

  /** Open, unexpired, verified orders, newest first. */
  listOrders(): RegistryOrderView[] {
    const now = this.now();
    return [...this.orders.values()]
      .filter(
        (record) =>
          record.closed === undefined && record.order.terms.expiresAt > now,
      )
      .sort((left, right) => byChainOrder(right.log, left.log))
      .map((record) => ({
        orderId: record.orderId,
        maker: record.maker,
        orderDigest: record.order.orderDigest,
        expiresAt: record.order.terms.expiresAt,
        order: record.order.message,
        payload: bytesToHex(record.order.bytes),
        source: this.withConfirmations(record.log),
      }));
  }

  /** Each maker's newest announcement inside the lookback window, while its
   *  expiry is in the future. A newer announcement with a past expiry
   *  withdraws the endpoint. */
  listMakers(): RegistryMakerView[] {
    const now = this.now();
    const views: RegistryMakerView[] = [];
    for (const list of this.announcements.values()) {
      const newest = list
        .filter((item) => item.log.blockTimestamp + MAKER_LOOKBACK_S > now)
        .at(-1);
      if (newest === undefined || newest.expiresAt <= BigInt(now)) continue;
      views.push({
        maker: newest.maker,
        endpoint: endpointText(newest.endpoint),
        endpointHex: bytesToHex(newest.endpoint),
        expiresAt: Number(newest.expiresAt),
        source: this.withConfirmations(newest.log),
      });
    }
    return views.sort(
      (left, right) =>
        right.source.blockNumber - left.source.blockNumber ||
        right.source.logIndex - left.source.logIndex,
    );
  }

  /** Only a successful read under the current policy authorizes mutations.
   *  Cached views stay available during startup and RPC failures. */
  withdrawals(): RegistryWithdrawal[] {
    if (
      this.polling ||
      this.lastSuccessAt === null ||
      this.lastError !== null ||
      this.cursor === null ||
      this.safeHead === null
    )
      return [];
    const through = Math.min(this.safeHead, this.cursor.number);
    const out: RegistryWithdrawal[] = [];
    for (const record of this.orders.values()) {
      const closed = record.closed;
      if (closed === undefined || closed.log.blockNumber > through) continue;
      const fill = closed.fill?.event;
      const intent =
        fill === undefined
          ? undefined
          : this.heldIntent(record, fill.intentId).intent;
      out.push({
        kind: closed.kind,
        maker: record.maker,
        orderId: record.orderId,
        source: sourceOf(closed.log),
        ...(fill === undefined
          ? {}
          : { fill, fillVerified: closed.fill?.verified === true }),
        ...(intent === undefined ? {} : { intent }),
      });
    }
    for (const terminal of this.terminals.values()) {
      if (terminal.log.blockNumber > through) continue;
      out.push({
        kind: terminal.kind,
        maker: terminal.maker,
        orderId: terminal.orderId,
        source: sourceOf(terminal.log),
        ...(terminal.fill === undefined
          ? {}
          : { fill: terminal.fill, fillVerified: false }),
      });
    }
    return out;
  }

  /** Chain position for API answers. */
  position(): {
    chainId: string;
    head: number | null;
    confirmedHead: number | null;
    cursor: { number: number; hash: string } | null;
  } {
    return {
      chainId: String(this.options.expectedChainId),
      head: this.head,
      confirmedHead: this.safeHead,
      cursor: this.cursor,
    };
  }

  status(): Record<string, unknown> {
    const now = this.now();
    let intents = 0;
    let open = 0;
    for (const record of this.orders.values()) {
      intents += record.intents.length;
      if (record.closed === undefined && record.order.terms.expiresAt > now)
        open += 1;
    }
    return {
      enabled: true,
      address: this.address,
      confirmations: this.options.confirmations,
      endpoint: this.endpointIndex + 1,
      endpoints: this.endpoints.length,
      head: this.head,
      confirmedHead: this.safeHead,
      cursor: this.cursor,
      lag:
        this.cursor === null || this.safeHead === null
          ? null
          : Math.max(0, this.safeHead - this.cursor.number),
      // Milliseconds, like every other `*At` field of /api/status.
      lastPollAt: millis(this.lastPollAt),
      lastSuccessAt: millis(this.lastSuccessAt),
      lastError:
        this.lastError === null
          ? null
          : { at: this.lastError.at * 1000, message: this.lastError.message },
      lastSaveError: this.lastSaveError,
      reorgs: this.reorgs,
      resyncs: this.resyncs,
      records: {
        orders: this.orders.size,
        openOrders: open,
        intents,
        terminals: this.terminals.size,
        makers: this.announcements.size,
      },
      refused: this.refused,
      capped: this.capped,
      liveCapped: this.liveCapped,
      historyCapped: this.historyCapped,
      lastLiveCapAt: millis(this.lastLiveCapAt),
      unverifiedFills: this.unverifiedFills,
    };
  }

  // --- persistence --------------------------------------------------------------

  private load(): void {
    const file = this.dataFile;
    if (file === null || !existsSync(file)) return;
    let parsed: unknown;
    try {
      if (statSync(file).size > MAX_FILE_BYTES) throw new Error("too large");
      parsed = JSON.parse(readFileSync(file, "utf8"));
    } catch {
      this.log("registry snapshot is unreadable; rebuilding from the chain");
      return;
    }
    if (
      !isRecord(parsed) ||
      parsed.version !== FILE_VERSION ||
      parsed.confirmations !== this.options.confirmations ||
      parsed.startBlock !== this.options.startBlock ||
      parsed.address !== this.address ||
      parsed.chainId !== String(this.options.expectedChainId) ||
      parsed.genesisHash !== this.options.expectedGenesisHash.toLowerCase()
    ) {
      this.log("registry snapshot identity or read policy changed, rebuilding");
      return;
    }
    const origin = parsed.origin;
    const cursor = parsed.cursor;
    const ancestors = parsed.ancestors;
    const logs = parsed.logs;
    if (
      !(origin === null || safeInteger(origin)) ||
      !(cursor === null || isBlockMark(cursor)) ||
      !isArray(ancestors) ||
      !ancestors.every(isBlockMark) ||
      !isArray(logs) ||
      !logs.every(isStoredLog)
    ) {
      this.log("registry snapshot is malformed; rebuilding from the chain");
      return;
    }
    this.origin = origin;
    this.cursor = cursor;
    this.ancestors = ancestors.slice(-this.limits.maxAncestors);
    this.retained = [...logs].sort(byChainOrder);
    // Every retained log is decoded and checked again.
    this.fold(this.now());
  }

  private save(): void {
    const file = this.dataFile;
    if (file === null) return;
    if (!this.canWrite()) {
      this.lastSaveError = "ownership of the data directory is not verifiable";
      return;
    }
    const body = JSON.stringify({
      version: FILE_VERSION,
      confirmations: this.options.confirmations,
      startBlock: this.options.startBlock,
      address: this.address,
      chainId: String(this.options.expectedChainId),
      genesisHash: this.options.expectedGenesisHash.toLowerCase(),
      origin: this.origin,
      cursor: this.cursor,
      ancestors: this.ancestors,
      logs: this.retained,
    });
    const directory = dirname(file);
    const tmp = join(
      directory,
      `.registry.${String(process.pid)}.${randomBytes(8).toString("hex")}.tmp`,
    );
    let descriptor: number | undefined;
    try {
      descriptor = openSync(tmp, "wx", 0o600);
      writeFileSync(descriptor, body, "utf8");
      fsyncSync(descriptor);
      closeSync(descriptor);
      descriptor = undefined;
      renameSync(tmp, file);
      this.lastSaveError = null;
    } catch {
      if (descriptor !== undefined) {
        try {
          closeSync(descriptor);
        } catch {
          // Keep the original failure.
        }
      }
      try {
        unlinkSync(tmp);
      } catch {
        // The rename may already have consumed it.
      }
      this.lastSaveError = "registry snapshot could not be written";
      this.log(this.lastSaveError);
    }
  }
}
