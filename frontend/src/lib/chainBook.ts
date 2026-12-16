// The page's own reader of the OrderRegistry on the QRL chain
// (docs/ORDER_REGISTRY.md). It reads through the page's QRL server, the route
// every other QRL read of this page uses, and applies the reader checks with
// the payload module the order book and the LP kit carry (registry-payload.ts).
//
// Cost: every visitor reaches the wallet's RPC route from this site's one
// server address, which allows 1000 requests a minute in all. One reader
// serves the whole page and polls only while the tab is visible: the head
// every 15 s, and the logs of the new blocks (with a two-block overlap for
// reorgs) when one arrived. After a new block it waits 45 s, because the next
// block is a slot away. Nothing is read per order: a block header once for
// each block holding a still-live OrderPosted, and the network identity
// every 10 minutes.

import { useSyncExternalStore } from "react";
import { formatUnits } from "ethers";
import { QRL_LEG, QRL_ORDER_REGISTRY } from "@/config";
import { isArray, isRecord, requireHex } from "@/utils/guards";
import { ethAssetSymbolOrNull } from "./assetRegistry";
import { qrlRpcUnchecked } from "./htlc";
import type { OrderView } from "./orderbook";
import { assertQrlNetwork } from "./qrlNetwork";
import {
  REGISTRY_TERM_LIMITS,
  RegistryCheckError,
  decodeRegistryLog,
  registryEventTopic,
  verifyOrderPosted,
  type RegistryEvent,
  type RegistryOrder,
  type RegistryTermPolicy,
} from "./registry-payload";

/** QRL 2.0 slot length: at most one block a minute. */
export const QRL_SLOT_S = 60;
/** Blocks that hold every order that can still be live: the longest order
 *  lifetime plus the allowed clock skew, at one block per slot. Missed slots
 *  only widen the time this covers. */
export const REGISTRY_WINDOW_BLOCKS = Math.ceil(
  (REGISTRY_TERM_LIMITS.maxOrderLifetimeS + REGISTRY_TERM_LIMITS.maxClockSkewS) / QRL_SLOT_S,
);
/** At most one poll per 15 s; 45 s after a poll that saw a new block. */
export const REGISTRY_POLL_MS = 15_000;
export const REGISTRY_AFTER_BLOCK_MS = 45_000;
/** Blocks per qrl_getLogs call; the RPC route allows 5000. */
export const REGISTRY_LOG_CHUNK_BLOCKS = 1_000;
/** Blocks below the last read head that each poll reads again for reorgs. */
export const REGISTRY_REORG_OVERLAP_BLOCKS = 2;
const IDENTITY_RECHECK_MS = 10 * 60_000;

/** The order book's amount bounds (server/src/assets.ts), the table the LP
 *  kit checks registry payloads with (marketmaker/src/registry-calls.ts). */
const BOOK_BOUNDS: Readonly<Record<string, { min: bigint; max: bigint }>> = {
  ETH: { min: 10n ** 15n, max: 10n ** 24n },
  USDC: { min: 10n ** 6n, max: 10n ** 13n },
  tUSDT: { min: 10n ** 6n, max: 10n ** 13n },
};

export const pageRegistryPolicy: RegistryTermPolicy = {
  assetBounds(asset: string) {
    return Object.hasOwn(BOOK_BOUNDS, asset) ? BOOK_BOUNDS[asset] : undefined;
  },
  qrlBounds: { min: 10n ** 15n, max: 10n ** 24n },
};

export type OrderSource = "book" | "chain" | "both";

/** The "Listed on" value of the take box. */
export const SOURCE_LABEL: Record<OrderSource, string> = {
  book: "Order book",
  chain: "QRL chain",
  both: "Order book and QRL chain",
};

// --- JSON-RPC ----------------------------------------------------------------

export type RegistryRpc = (method: string, params: unknown[]) => Promise<unknown>;

/** A registry log as the reader keeps it. */
export interface RegistryLogRecord {
  address: string;
  blockNumber: number;
  blockHash: string;
  logIndex: number;
  transactionHash: string;
  topics: string[];
  data: string;
}

export interface BlockHeader {
  number: number;
  hash: string;
  timestamp: number;
}

const HASH_RE = /^0x[0-9a-fA-F]{128}$/;
const TOPIC_RE = /^0x[0-9a-fA-F]{128}$/;
const ADDRESS_RE = /^Q[0-9a-fA-F]{128}$/;

function quantity(value: unknown, what: string): number {
  const number = Number(BigInt(requireHex(value)));
  if (!Number.isSafeInteger(number) || number < 0) throw new Error(`Invalid ${what}`);
  return number;
}

function parseLog(value: unknown): RegistryLogRecord {
  if (!isRecord(value)) throw new Error("Invalid registry log");
  const { address, blockHash, transactionHash, topics, data } = value;
  if (
    typeof address !== "string" ||
    !ADDRESS_RE.test(address) ||
    typeof blockHash !== "string" ||
    !HASH_RE.test(blockHash) ||
    typeof transactionHash !== "string" ||
    !HASH_RE.test(transactionHash) ||
    !isArray(topics) ||
    topics.length > 4 ||
    !topics.every((topic): topic is string => typeof topic === "string" && TOPIC_RE.test(topic)) ||
    typeof data !== "string" ||
    value.removed === true
  ) {
    throw new Error("Invalid registry log");
  }
  return {
    address,
    blockNumber: quantity(value.blockNumber, "log block"),
    blockHash: blockHash.toLowerCase(),
    logIndex: quantity(value.logIndex, "log index"),
    transactionHash: transactionHash.toLowerCase(),
    topics: topics.map((topic) => topic.toLowerCase()),
    data,
  };
}

export async function readHead(rpc: RegistryRpc): Promise<number> {
  return quantity(await rpc("qrl_blockNumber", []), "block number");
}

export async function readHeader(rpc: RegistryRpc, number: number): Promise<BlockHeader> {
  const raw = await rpc("qrl_getBlockByNumber", [`0x${number.toString(16)}`, false]);
  if (!isRecord(raw) || typeof raw.hash !== "string" || !HASH_RE.test(raw.hash)) {
    throw new Error("Invalid block header");
  }
  const header = {
    number: quantity(raw.number, "block number"),
    hash: raw.hash.toLowerCase(),
    timestamp: quantity(raw.timestamp, "block timestamp"),
  };
  if (header.number !== number) throw new Error("Block header for another height");
  return header;
}

/** Registry logs in [from, to], in calls of at most REGISTRY_LOG_CHUNK_BLOCKS
 *  blocks. Only logs of the pinned registry are returned. */
export async function readRegistryLogs(
  rpc: RegistryRpc,
  from: number,
  to: number,
  topics: (string | string[] | null)[],
): Promise<RegistryLogRecord[]> {
  const out: RegistryLogRecord[] = [];
  for (let start = from; start <= to; start += REGISTRY_LOG_CHUNK_BLOCKS) {
    const end = Math.min(to, start + REGISTRY_LOG_CHUNK_BLOCKS - 1);
    const raw = await rpc("qrl_getLogs", [
      {
        fromBlock: `0x${start.toString(16)}`,
        toBlock: `0x${end.toString(16)}`,
        address: QRL_ORDER_REGISTRY,
        topics,
      },
    ]);
    if (!isArray(raw)) throw new Error("Invalid registry log list");
    for (const entry of raw) {
      const log = parseLog(entry);
      if (log.address.toLowerCase() !== QRL_ORDER_REGISTRY.toLowerCase()) {
        throw new Error("A log from another contract");
      }
      if (log.blockNumber < start || log.blockNumber > end) {
        throw new Error("A log outside the requested blocks");
      }
      out.push(log);
    }
  }
  return out;
}

export const byChainOrder = (
  left: Pick<RegistryLogRecord, "blockNumber" | "logIndex">,
  right: Pick<RegistryLogRecord, "blockNumber" | "logIndex">,
): number => left.blockNumber - right.blockNumber || left.logIndex - right.logIndex;

export const orderKey = (maker: string, orderId: string): string =>
  `Q${maker.slice(1).toLowerCase()}:${orderId.toLowerCase()}`;

/** The key of an order book row: its maker and its derived id. */
export const bookOrderKey = (order: Pick<OrderView, "makerQrlAccount" | "id">): string =>
  orderKey(order.makerQrlAccount, `0x${order.id}`);

// --- folding the logs into a list ---------------------------------------------

/** An order the chain lists and this browser checked. */
export interface ChainOrder {
  /** The row the order book list shows. */
  view: OrderView;
  /** The checked OrderV2 from its OrderPosted event. */
  order: RegistryOrder;
  blockNumber: number;
}

export interface ChainBookState {
  /** Open, unexpired, public orders without a prelock, in chain order. */
  orders: readonly ChainOrder[];
  /** (maker, order id) keys the chain closed by OrderCancelled or OrderFilled. */
  closed: ReadonlySet<string>;
  /** At least one read of the chain succeeded. */
  ready: boolean;
}

export const EMPTY_CHAIN_BOOK: ChainBookState = { orders: [], closed: new Set(), ready: false };

interface DecodedLog {
  log: RegistryLogRecord;
  event: RegistryEvent | null;
}

function decode(log: RegistryLogRecord): DecodedLog {
  try {
    return { log, event: decodeRegistryLog(log) };
  } catch (error) {
    if (!(error instanceof RegistryCheckError)) throw error;
    return { log, event: null };
  }
}

function chainOrderView(order: RegistryOrder, at: number): OrderView | null {
  const asset = ethAssetSymbolOrNull(order.terms.asset);
  const ethAccount = order.terms.makerEthAccount.split(":")[2];
  if (asset === null || ethAccount === undefined) return null;
  return {
    id: order.orderId.slice(2),
    direction: order.terms.direction,
    asset,
    fromAmount: order.terms.fromAmount,
    toAmount: order.terms.toAmount,
    makerEthAccount: ethAccount,
    makerQrlAccount: order.terms.makerQrlAccount,
    status: "open",
    takerEthAccount: null,
    takerQrlAccount: null,
    hashlock: null,
    initiatorTimeout: null,
    responderTimeout: null,
    visibility: "public",
    createdAt: order.terms.issuedAt,
    updatedAt: at,
    orderDigest: order.orderDigest,
  };
}

/**
 * The open orders the logs hold at `now`, the way the order book's index
 * folds them (server/src/registry-index.ts): logs in chain order, the first
 * post of an id only, every reader check, and a cancel or fill closes
 * (maker, orderId) by its topics alone, even when its payload fails the
 * checks. Posts need their block's timestamp; `missing` lists the blocks
 * whose timestamp a still-live post is waiting for.
 */
export function foldRegistryLogs(
  logs: readonly RegistryLogRecord[],
  timestampOf: (blockNumber: number) => number | undefined,
  now: number,
): { orders: ChainOrder[]; closed: Set<string>; missing: number[] } {
  const decoded = [...logs].sort(byChainOrder).map(decode);
  const closed = new Set<string>();
  for (const { event } of decoded) {
    if (event?.kind === "OrderCancelled" || event?.kind === "OrderFilled") {
      closed.add(orderKey(event.maker, event.orderId));
    }
  }
  const posted = new Set<string>();
  const orders: ChainOrder[] = [];
  const missing = new Set<number>();
  for (const { log, event } of decoded) {
    if (event?.kind !== "OrderPosted") continue;
    const key = orderKey(event.maker, event.orderId);
    if (posted.has(key)) continue;
    posted.add(key);
    if (closed.has(key) || event.expiresAt <= BigInt(now)) continue;
    const at = timestampOf(log.blockNumber);
    if (at === undefined) {
      missing.add(log.blockNumber);
      continue;
    }
    let order: RegistryOrder;
    try {
      order = verifyOrderPosted(event, pageRegistryPolicy, at);
    } catch (error) {
      if (!(error instanceof RegistryCheckError)) throw error;
      continue;
    }
    // Private and prelocked orders need the book's share token or an escrow
    // check, so the chain list leaves them out. The LP kit never posts them.
    if (order.terms.visibility !== "public" || order.terms.prelocked) continue;
    if (order.terms.expiresAt <= now) continue;
    const view = chainOrderView(order, at);
    if (view !== null) orders.push({ view, order, blockNumber: log.blockNumber });
  }
  return { orders, closed, missing: [...missing] };
}

// --- the list beside the order book --------------------------------------------

/**
 * One list from the book's rows and the chain's orders. A row the chain
 * closed leaves the list, even while the book shows it. The same order (same
 * maker and order digest) appears once, as "both". A chain order whose id the
 * book uses for other terms stays out while the book answers. With no book
 * answering, the chain's orders are the whole list.
 */
export function mergeOrderSources(
  bookOrders: readonly OrderView[] | null,
  bookAnswers: boolean,
  chain: ChainBookState,
): { orders: OrderView[] | null; sources: Map<string, OrderSource> } {
  const sources = new Map<string, OrderSource>();
  const chainByKey = new Map(chain.orders.map((entry) => [bookOrderKey(entry.view), entry]));
  const used = new Set<string>();
  const fromBook: OrderView[] = [];
  if (bookAnswers) {
    for (const order of bookOrders ?? []) {
      const key = bookOrderKey(order);
      if (chain.closed.has(key)) continue;
      const onChain = chainByKey.get(key);
      if (onChain !== undefined) used.add(key);
      sources.set(
        order.id,
        onChain !== undefined && onChain.view.orderDigest === order.orderDigest ? "both" : "book",
      );
      fromBook.push(order);
    }
  }
  const chainOnly: OrderView[] = [];
  for (const entry of chain.orders) {
    const key = bookOrderKey(entry.view);
    if (used.has(key) || sources.has(entry.view.id)) continue;
    sources.set(entry.view.id, "chain");
    chainOnly.push(entry.view);
  }
  const orders = bookOrders === null && chainOnly.length === 0 ? null : [...fromBook, ...chainOnly];
  return { orders, sources };
}

// --- the reader -----------------------------------------------------------------

const LIST_TOPICS = [
  [
    registryEventTopic("OrderPosted"),
    registryEventTopic("OrderCancelled"),
    registryEventTopic("OrderFilled"),
  ],
];

/** Network identity checked at most every 10 minutes; the reader's own
 *  reads skip the two identity requests qrlRpc adds to each call. */
export function identityCheckedRpc(rpc: RegistryRpc = qrlRpcUnchecked): {
  rpc: RegistryRpc;
  ensureIdentity: (force?: boolean) => Promise<void>;
} {
  let checkedAt = Number.NEGATIVE_INFINITY;
  return {
    rpc,
    ensureIdentity: async (force = false) => {
      const now = Date.now();
      if (!force && now - checkedAt < IDENTITY_RECHECK_MS) return;
      await assertQrlNetwork(rpc);
      checkedAt = now;
    },
  };
}

const pageRpc = identityCheckedRpc();

export class RegistryReader {
  private logs: RegistryLogRecord[] = [];
  private readonly headers = new Map<number, BlockHeader>();
  private cursor: number | null = null;
  private state: ChainBookState = EMPTY_CHAIN_BOOK;
  private readonly listeners = new Set<() => void>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private running = false;

  constructor(
    private readonly rpc: RegistryRpc,
    private readonly ensureIdentity: (force?: boolean) => Promise<void>,
    private readonly nowS: () => number = () => Math.floor(Date.now() / 1000),
  ) {}

  readonly getSnapshot = (): ChainBookState => this.state;

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    if (this.listeners.size === 1) this.start();
    return () => {
      this.listeners.delete(listener);
      if (this.listeners.size === 0) this.stop();
    };
  };

  private start(): void {
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", this.onVisible);
    }
    this.schedule(0);
  }

  private stop(): void {
    if (typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", this.onVisible);
    }
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
  }

  private readonly onVisible = (): void => {
    if (typeof document !== "undefined" && document.visibilityState === "visible") {
      this.schedule(0);
    }
  };

  private schedule(ms: number): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.tick();
    }, ms);
  }

  private async tick(): Promise<void> {
    if (this.listeners.size === 0) return;
    const hidden = typeof document !== "undefined" && document.visibilityState === "hidden";
    let advanced = false;
    if (!hidden) advanced = await this.poll();
    if (this.listeners.size > 0) {
      this.schedule(advanced ? REGISTRY_AFTER_BLOCK_MS : REGISTRY_POLL_MS);
    }
  }

  /** One poll. True when it read a new block. */
  async poll(): Promise<boolean> {
    if (this.running) return false;
    this.running = true;
    let advanced = false;
    try {
      await this.ensureIdentity();
      const head = await readHead(this.rpc);
      if (this.cursor === null || head > this.cursor) {
        const windowStart = Math.max(1, head - REGISTRY_WINDOW_BLOCKS);
        const from =
          this.cursor === null
            ? windowStart
            : Math.max(windowStart, this.cursor - REGISTRY_REORG_OVERLAP_BLOCKS + 1);
        const fresh = await readRegistryLogs(this.rpc, from, head, LIST_TOPICS);
        this.logs = [
          ...this.logs.filter((log) => log.blockNumber >= windowStart && log.blockNumber < from),
          ...fresh,
        ];
        for (const number of [...this.headers.keys()]) {
          if (number >= from || number < windowStart) this.headers.delete(number);
        }
        this.cursor = head;
        advanced = true;
      }
      await this.readMissingHeaders();
      this.publish(true);
    } catch {
      // A failed read keeps what the last good read showed, folded again at
      // the current time so expired orders still leave the list.
      this.publish(this.state.ready);
    } finally {
      this.running = false;
    }
    return advanced;
  }

  private async readMissingHeaders(): Promise<void> {
    const { missing } = this.fold();
    for (const number of missing) {
      const header = await readHeader(this.rpc, number);
      const stale = this.logs.some(
        (log) => log.blockNumber === number && log.blockHash !== header.hash,
      );
      if (stale) {
        // The block was replaced since its logs were read: read it again.
        this.logs = this.logs.filter((log) => log.blockNumber < number);
        for (const known of [...this.headers.keys()]) {
          if (known >= number) this.headers.delete(known);
        }
        this.cursor = Math.min(this.cursor ?? number - 1, number - 1);
        return;
      }
      this.headers.set(number, header);
    }
  }

  private fold() {
    return foldRegistryLogs(
      this.logs,
      (number) => this.headers.get(number)?.timestamp,
      this.nowS(),
    );
  }

  private publish(ready: boolean): void {
    const { orders, closed } = this.fold();
    const next = { orders, closed, ready };
    // An unchanged list keeps its snapshot, so the page does not draw again
    // on every poll.
    if (sameChainBook(this.state, next)) return;
    this.state = next;
    for (const listener of this.listeners) listener();
  }
}

function sameChainBook(a: ChainBookState, b: ChainBookState): boolean {
  if (a.ready !== b.ready || a.orders.length !== b.orders.length) return false;
  if (a.closed.size !== b.closed.size) return false;
  for (const key of b.closed) if (!a.closed.has(key)) return false;
  return a.orders.every((entry, index) => {
    const other = b.orders[index];
    return (
      entry.view.id === other?.view.id &&
      entry.view.makerQrlAccount === other.view.makerQrlAccount &&
      entry.view.orderDigest === other.view.orderDigest &&
      entry.blockNumber === other.blockNumber
    );
  });
}

const pageReader = new RegistryReader(pageRpc.rpc, pageRpc.ensureIdentity);

/** The chain's view of the registry, shared by every component of the page. */
export function useChainBook(): ChainBookState {
  return useSyncExternalStore(pageReader.subscribe, pageReader.getSnapshot, () => EMPTY_CHAIN_BOOK);
}

// --- the network fee of a chain request ----------------------------------------

/** What an intent() call from `from` costs at the current gas price: the
 *  node's gas estimate times qrl_gasPrice, in base units (18 decimals). The
 *  estimate also fails when the order is no longer open on the chain. */
export async function estimateRegistryCallFee(from: string, data: string): Promise<bigint> {
  await pageRpc.ensureIdentity();
  const tx = { from, to: QRL_ORDER_REGISTRY, chainId: QRL_LEG.chainIdHex, data };
  const gas = BigInt(requireHex(await pageRpc.rpc("qrl_estimateGas", [tx])));
  const price = BigInt(requireHex(await pageRpc.rpc("qrl_gasPrice", [])));
  if (gas <= 0n || price <= 0n) throw new Error("Invalid fee estimate");
  return gas * price;
}

/** A fee in Quanta with two significant digits, for "about 0.00016". */
export function formatFeeQuanta(units: bigint): string {
  return new Intl.NumberFormat("en-US", { maximumSignificantDigits: 2 }).format(
    Number(formatUnits(units, 18)),
  );
}

/** The page's registry RPC with its identity check, for the chain take. */
export const registryRpc = pageRpc;
