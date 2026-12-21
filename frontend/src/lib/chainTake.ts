// Taking an order through the OrderRegistry on the QRL chain: the taker's
// QRL wallet sends intent() with the unsigned FillIntentV2, and the maker
// answers with fill(), which names the taker and binds the hashlock. The
// swap then runs like a book swap: the taker locks only after the maker's
// lock is confirmed on chain.
//
// Timing, at 60 s slots (the maker side reads intents at the head and
// answers 5 to 25 s after the intent's block reaches its node):
// - A request lives the protocol's full 120 s. Its bytes are built right
//   before the wallet prompt, because the approval counts against them.
// - The order must have enough life left when the request starts for the
//   taker to lock before the fill's deadline (respondBy), which is at most
//   the order's expiry, as on the book path. Up to 60 s for the wallet, a
//   slot for the intent and 25 s for the maker put the fill's issuance at
//   145 s, and the maker fills only while respondBy is more than 120 s away:
//   265 s. When the maker locks on Sepolia (eth->qrl) its lock shows within
//   a slot of the fill, so 300 s (five slots) covers both. When it locks on
//   the QRL side (qrl->eth), the lock lands up to a slot after the fill and
//   needs more depth (QRL_LEG.confirmations, one block since 21 Dec 2026;
//   the margin below was sized for two): 145 + 60 + 120, plus a poll and
//   the taker's own wallet, is about 365 s, so 420 s (seven slots).
// - No answer: once a block dated at least 60 s (one slot) past the
//   request's expiry shows no fill, or the device clock is 300 s past it.

import { QRL_ORDER_REGISTRY, type LegKey } from "@/config";
import { errorMessage, isUserRejection } from "@/utils/errorMessage";
import { initiatorLeg, type ActiveSwap, type ChainTakeRecord } from "./activeSwap";
import type { EthAssetSymbol } from "./assetRegistry";
import {
  QRL_SLOT_S,
  byChainOrder,
  pageRegistryPolicy,
  readHead,
  readHeader,
  readRegistryLogs,
  type ChainOrder,
  type RegistryLogRecord,
  type RegistryRpc,
} from "./chainBook";
import { sendRegistryIntent, type LegSenderHandles } from "./legSender";
import { buildUnsignedFillIntentV1, ORDER_V2_DEPLOYMENT } from "./orderSigning";
import { encodeRegistryIntent } from "./registryCalls";
import {
  REGISTRY_TERM_LIMITS,
  RegistryCheckError,
  bytesToHex,
  decodeCanonicalPayload,
  decodeRegistryLog,
  hexToBytes,
  registryAccountTopic,
  registryBytes32Topic,
  registryEventTopic,
  registryOrderFromBytes,
  sha256Hex,
  verifyIntentPosted,
  verifyOrderFilled,
  type OrderFilledEvent,
} from "./registry-payload";
import { generateSecret } from "./secrets";

/** The request's lifetime: the protocol maximum for a FillIntentV2. */
export const CHAIN_INTENT_LIFETIME_S = REGISTRY_TERM_LIMITS.maxFillIntentLifetimeS;
/** The least order life a chain request may start with, by the chain the
 *  maker locks on. */
export const CHAIN_TAKE_MIN_ORDER_LIFE_S: Readonly<Record<LegKey, number>> = {
  eth: 5 * QRL_SLOT_S,
  qrl: 7 * QRL_SLOT_S,
};

const minOrderLife = (order: ChainOrder): number =>
  CHAIN_TAKE_MIN_ORDER_LIFE_S[initiatorLeg(order.order.terms.direction)];
/** How far past the request's expiry a block must be dated before a missing
 *  answer counts as no answer: one slot, for a fill sent just before. */
export const CHAIN_ANSWER_GRACE_S = QRL_SLOT_S;
/** The device clock gives up this long after the request's expiry, for a
 *  chain that stopped producing blocks. */
export const CHAIN_ANSWER_BACKSTOP_S = 5 * QRL_SLOT_S;

export const CHAIN_TAKE_TOO_LATE =
  "This order expires too soon to take on the QRL chain. Pick an order with more time left.";
export const CHAIN_NO_ANSWER = "Your request expired before the maker picked it.";
const CANCELLED = "The maker cancelled the order before locking. Nothing was at risk.";
const OTHER_TAKER = "The maker selected a different taker request.";
const INVALID_MATCH = "The maker's match is invalid. Locking is blocked.";
const LATE_MATCH = "The maker did not respond before the deadline. Request a fresh order.";
const INCOMPLETE = "The match is incomplete. Locking is blocked.";

/** Errors the wallet or node raise when the account cannot pay the fee. The
 *  node refuses such a transaction before it enters the pool. */
export const INSUFFICIENT_FUNDS_RE = /insufficient funds/i;

const lowerQ = (account: string): string => `Q${account.slice(1).toLowerCase()}`;

/** A chain request may start: public, no prelock, and enough life left. */
export function chainTakeIssue(order: ChainOrder, now: number): string | null {
  if (order.order.terms.visibility !== "public" || order.order.terms.prelocked) return INCOMPLETE;
  return order.order.terms.expiresAt - now < minOrderLife(order) ? CHAIN_TAKE_TOO_LATE : null;
}

/** The unsigned request for `order`, checked the way the maker's reader will
 *  check its IntentPosted event, and the intent() calldata that carries it. */
export function buildChainIntent({
  order,
  taker,
  releaseSecret,
  now,
}: {
  order: ChainOrder;
  taker: { takerEthAccount: string; takerQrlAccount: string };
  releaseSecret: string;
  now: number;
}) {
  const held = order.order;
  const built = buildUnsignedFillIntentV1({
    body: {
      orderDigest: held.orderDigest,
      takerEthAccount: taker.takerEthAccount,
      takerQrlAccount: taker.takerQrlAccount,
    },
    order: {
      orderDigest: held.orderDigest,
      issuedAt: held.terms.issuedAt,
      expiresAt: held.terms.expiresAt,
    },
    releaseSecret,
    now,
    lifetimeS: CHAIN_INTENT_LIFETIME_S,
  });
  verifyIntentPosted(
    {
      maker: held.terms.makerQrlAccount,
      orderId: held.orderId,
      taker: built.intent.takerQrlAccount,
      intentId: built.intentId,
      expiresAt: BigInt(built.expiresAt),
      payload: built.bytes,
    },
    held,
    now,
  );
  const data = encodeRegistryIntent({
    maker: held.terms.makerQrlAccount,
    orderId: held.orderId,
    intentId: built.intentId,
    expiresAt: built.expiresAt,
    payload: built.bytes,
  });
  return { ...built, data };
}

/** What the request costs is read with this placeholder secret; the real
 *  request uses a fresh one. */
export const FEE_ESTIMATE_SECRET = `0x${"11".repeat(32)}`;

export class ChainTakeRefusedError extends Error {
  override readonly name = "ChainTakeRefusedError";
}

/**
 * Sends the chain request for `order`. The swap record is saved right before
 * the wallet is asked, so a reload keeps waiting for the answer. A decline in
 * the wallet, or a node refusal for want of fee money, discards it again:
 * nothing reached the chain. Any other failure after the wallet was asked
 * keeps the record and returns it, because the request may have gone out.
 */
export async function takeChainOrder({
  order,
  asset,
  taker,
  handles,
  reader,
  save,
  discard,
  nowS = () => Math.floor(Date.now() / 1000),
}: {
  order: ChainOrder;
  asset: EthAssetSymbol;
  taker: { takerEthAccount: string; takerQrlAccount: string };
  handles: LegSenderHandles;
  /** The page's QRL server, with its network identity check. */
  reader: { rpc: RegistryRpc; ensureIdentity: (force?: boolean) => Promise<void> };
  save: (swap: ActiveSwap) => void;
  discard: () => void;
  nowS?: () => number;
}): Promise<ActiveSwap> {
  const held = order.order;
  if (held.terms.asset !== asset) throw new ChainTakeRefusedError(INCOMPLETE);
  const issue = chainTakeIssue(order, nowS());
  if (issue !== null) throw new ChainTakeRefusedError(issue);
  // The answer cannot sit in a block before this one.
  await reader.ensureIdentity();
  const fromBlock = Math.max(1, (await readHead(reader.rpc)) - 2);
  const releaseSecret = (await generateSecret()).preimage;
  const now = nowS();
  if (held.terms.expiresAt - now < minOrderLife(order)) {
    throw new ChainTakeRefusedError(CHAIN_TAKE_TOO_LATE);
  }
  const intent = buildChainIntent({ order, taker, releaseSecret, now });
  const record: ChainTakeRecord = {
    registry: QRL_ORDER_REGISTRY,
    maker: held.terms.makerQrlAccount,
    orderId: held.orderId,
    orderBytes: bytesToHex(held.bytes),
    intentBytes: bytesToHex(intent.bytes),
    intentId: intent.intentId,
    intentIssuedAt: intent.issuedAt,
    intentExpiresAt: intent.expiresAt,
    releaseSecret,
    fromBlock,
  };
  let swap: ActiveSwap = {
    role: "taker",
    termsBindingVersion: 1,
    orderId: held.orderId.slice(2),
    orderDigest: held.orderDigest,
    intentDigest: intent.intentId,
    takerToken: null,
    shareToken: null,
    acceptedPrelock: null,
    direction: held.terms.direction,
    ethAsset: asset,
    fromAmount: held.terms.fromAmount,
    toAmount: held.terms.toAmount,
    makerEthAccount: order.view.makerEthAccount,
    makerQrlAccount: held.terms.makerQrlAccount,
    takerEthAccount: taker.takerEthAccount,
    takerQrlAccount: taker.takerQrlAccount,
    preimage: null,
    hashlock: null,
    initiatorTimeout: null,
    responderTimeout: null,
    chainTake: record,
    createdAt: now,
  };
  const progress = { atWallet: false };
  try {
    await sendRegistryIntent(handles, intent.data, {
      beforeWallet: () => {
        save(swap);
        progress.atWallet = true;
      },
      onSent: (hash) => {
        swap = { ...swap, chainTake: { ...record, txHash: hash.toLowerCase() } };
        save(swap);
      },
    });
  } catch (err) {
    if (!progress.atWallet) throw err;
    if (isUserRejection(err) || INSUFFICIENT_FUNDS_RE.test(errorMessage(err))) {
      discard();
      throw err;
    }
  }
  return swap;
}

// --- the maker's answer ---------------------------------------------------------

export type ChainAnswer =
  { kind: "waiting" } | { kind: "ready"; swap: ActiveSwap } | { kind: "abort"; reason: string };

/**
 * The chain-proven fill path. It accepts the maker's OrderFilled only when
 * every reader check of docs/ORDER_REGISTRY.md holds against the order and
 * the request this browser saved: the pinned registry, the maker topic is
 * the order's maker, the taker is this swap's account, the intent id is this
 * request's digest, and the FillV2 digest, taker, release commitment and
 * hashlock fields match. Throws the reason it refuses.
 */
export function acceptChainFill({
  swap,
  log,
  event,
  at,
  now,
}: {
  swap: ActiveSwap;
  log: Pick<RegistryLogRecord, "address" | "blockNumber" | "blockHash" | "transactionHash">;
  event: OrderFilledEvent;
  /** Timestamp of the block holding the fill. */
  at: number;
  now: number;
}): ActiveSwap {
  const record = swap.chainTake;
  if (record === undefined) throw new Error(INCOMPLETE);
  const taker = lowerQ(swap.takerQrlAccount);
  try {
    if (
      log.address.toLowerCase() !== QRL_ORDER_REGISTRY.toLowerCase() ||
      record.registry.toLowerCase() !== QRL_ORDER_REGISTRY.toLowerCase()
    ) {
      throw new RegistryCheckError("the fill is not from the pinned registry");
    }
    const order = registryOrderFromBytes(hexToBytes(record.orderBytes), pageRegistryPolicy);
    if (
      order.orderId !== record.orderId ||
      order.terms.makerQrlAccount !== record.maker ||
      order.orderDigest !== swap.orderDigest ||
      order.terms.prelocked ||
      order.terms.direction !== swap.direction ||
      order.terms.asset !== swap.ethAsset ||
      order.terms.fromAmount !== swap.fromAmount ||
      order.terms.toAmount !== swap.toAmount
    ) {
      throw new RegistryCheckError("the saved order does not match this swap");
    }
    if (event.maker !== record.maker || event.orderId !== record.orderId) {
      throw new RegistryCheckError("the fill names another order");
    }
    if (event.taker !== taker || event.intentId !== record.intentId) {
      throw new Error(OTHER_TAKER);
    }
    const intentBytes = hexToBytes(record.intentBytes);
    if (sha256Hex(intentBytes) !== record.intentId || record.intentId !== swap.intentDigest) {
      throw new RegistryCheckError("the saved request does not match its digest");
    }
    const intent = verifyIntentPosted(
      {
        maker: record.maker,
        orderId: record.orderId,
        taker,
        intentId: record.intentId,
        expiresAt: BigInt(record.intentExpiresAt),
        payload: intentBytes,
      },
      order,
      record.intentIssuedAt,
    );
    const fill = verifyOrderFilled(event, at, { order, intent });
    const ethAccount = `eip155:${ORDER_V2_DEPLOYMENT.ethChainId}:${swap.takerEthAccount.toLowerCase()}`;
    if (
      !fill.orderChecked ||
      !fill.intentChecked ||
      fill.terms.orderDigest !== order.orderDigest ||
      fill.terms.intentDigest !== record.intentId ||
      fill.terms.takerQrlAccount !== taker ||
      fill.terms.takerEthAccount !== ethAccount ||
      intent.terms.takerEthAccount !== ethAccount ||
      fill.terms.releaseCommitment !== intent.terms.releaseCommitment ||
      fill.terms.hashlock !== event.hashlock
    ) {
      throw new RegistryCheckError("the fill does not match this request");
    }
    if (now >= fill.terms.respondBy) throw new Error(LATE_MATCH);
    return {
      ...swap,
      fillDigest: sha256Hex(fill.bytes),
      hashlock: fill.terms.hashlock,
      initiatorTimeout: fill.terms.initiatorTimeout,
      responderTimeout: fill.terms.responderTimeout,
      chainTake: {
        ...record,
        fill: {
          bytes: bytesToHex(fill.bytes),
          blockNumber: log.blockNumber,
          blockHash: log.blockHash,
          transactionHash: log.transactionHash,
        },
      },
    };
  } catch (error) {
    if (error instanceof RegistryCheckError) throw new Error(INVALID_MATCH, { cause: error });
    throw error;
  }
}

/**
 * The lock gate of a chain-proven fill, as the book path re-checks a signed
 * fill before the taker locks: the saved fill still binds this swap's
 * hashlock, timeouts, order and request, and its `respondBy` deadline has not
 * passed. Null when the taker may lock; null for a swap of the book path.
 */
export function chainFillIssue(swap: ActiveSwap, now: number): string | null {
  const record = swap.chainTake;
  if (record === undefined) return null;
  const fill = record.fill;
  if (fill === undefined || swap.hashlock === null || swap.fillDigest === undefined) {
    return INCOMPLETE;
  }
  let respondBy: number;
  try {
    const bytes = hexToBytes(fill.bytes);
    const message = decodeCanonicalPayload("FillV2", bytes);
    respondBy = Number(message.respondBy);
    if (
      sha256Hex(bytes) !== swap.fillDigest ||
      message.hashlock !== swap.hashlock ||
      message.orderDigest !== swap.orderDigest ||
      message.intentDigest !== record.intentId ||
      message.intentDigest !== swap.intentDigest ||
      message.takerQrlAccount !== lowerQ(swap.takerQrlAccount) ||
      message.initiatorTimeout !== String(swap.initiatorTimeout) ||
      message.responderTimeout !== String(swap.responderTimeout) ||
      !Number.isSafeInteger(respondBy)
    ) {
      return INVALID_MATCH;
    }
  } catch {
    return INVALID_MATCH;
  }
  return now >= respondBy ? LATE_MATCH : null;
}

/** Reads the maker's answer to a chain request from the registry's logs: the
 *  cancel or fill of (maker, orderId), read at the head. Keeps a cursor, so
 *  each poll asks only for new blocks and a short overlap. */
export class ChainAnswerReader {
  private cursor: number;
  private terminals: RegistryLogRecord[] = [];

  constructor(
    private readonly swap: ActiveSwap,
    private readonly rpc: RegistryRpc,
    private readonly ensureIdentity: (force?: boolean) => Promise<void>,
    private readonly nowS: () => number = () => Math.floor(Date.now() / 1000),
  ) {
    this.cursor = (swap.chainTake?.fromBlock ?? 1) - 1;
  }

  async poll(): Promise<ChainAnswer> {
    const record = this.swap.chainTake;
    if (record?.registry.toLowerCase() !== QRL_ORDER_REGISTRY.toLowerCase()) {
      return { kind: "abort", reason: INCOMPLETE };
    }
    await this.ensureIdentity();
    const head = await readHead(this.rpc);
    if (head > this.cursor) {
      const from = Math.max(record.fromBlock, this.cursor - 1);
      const fresh = await readRegistryLogs(this.rpc, from, head, [
        [registryEventTopic("OrderFilled"), registryEventTopic("OrderCancelled")],
        registryAccountTopic(record.maker),
        registryBytes32Topic(record.orderId),
      ]);
      this.terminals = [...this.terminals.filter((log) => log.blockNumber < from), ...fresh];
      this.cursor = head;
    }
    // The registry keeps one terminal record per order: the first decides.
    const first = [...this.terminals].sort(byChainOrder)[0];
    if (first !== undefined) return this.answer(first);
    const now = this.nowS();
    if (now >= record.intentExpiresAt + CHAIN_ANSWER_BACKSTOP_S) {
      return { kind: "abort", reason: CHAIN_NO_ANSWER };
    }
    if (now >= record.intentExpiresAt + CHAIN_ANSWER_GRACE_S) {
      const header = await readHeader(this.rpc, head);
      if (header.timestamp >= record.intentExpiresAt + CHAIN_ANSWER_GRACE_S) {
        return { kind: "abort", reason: CHAIN_NO_ANSWER };
      }
    }
    return { kind: "waiting" };
  }

  private async answer(log: RegistryLogRecord): Promise<ChainAnswer> {
    let event;
    try {
      event = decodeRegistryLog(log);
    } catch {
      return { kind: "abort", reason: INVALID_MATCH };
    }
    if (event.kind === "OrderCancelled") return { kind: "abort", reason: CANCELLED };
    if (event.kind !== "OrderFilled") return { kind: "waiting" };
    if (
      event.taker !== lowerQ(this.swap.takerQrlAccount) ||
      event.intentId !== this.swap.chainTake?.intentId
    ) {
      return { kind: "abort", reason: OTHER_TAKER };
    }
    const header = await readHeader(this.rpc, log.blockNumber);
    // A replaced block: the next poll reads it again.
    if (header.hash !== log.blockHash) {
      this.cursor = Math.min(this.cursor, log.blockNumber - 1);
      this.terminals = this.terminals.filter((entry) => entry.blockNumber < log.blockNumber);
      return { kind: "waiting" };
    }
    await this.ensureIdentity(true);
    try {
      return {
        kind: "ready",
        swap: acceptChainFill({
          swap: this.swap,
          log,
          event,
          at: header.timestamp,
          now: this.nowS(),
        }),
      };
    } catch (error) {
      return { kind: "abort", reason: error instanceof Error ? error.message : INVALID_MATCH };
    }
  }
}
