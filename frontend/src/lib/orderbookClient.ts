import { isArray, isRecord, isString, InvalidInputError } from "@/utils/guards";
import {
  optionalField,
  isMakerAuth,
  isProtocolAuth,
  isFillBody,
  isCancelBody,
  isFillIntentView,
  isBoolean,
  isStringArray,
} from "./wireGuards";
// Endpoint-bound transport for one order book origin. Authentication and
// mirror reconciliation live above this layer so private capabilities and
// mutations always stay attached to the origin selected by the browser.

import type { OrderbookMirror } from "../config";
import type { Direction } from "./activeSwap";
import type { EthAssetSymbol } from "./assetRegistry";
import type { CreateOrderBody, MakerOrderAuthV1, OrderView } from "./orderbook";
import type {
  SignedCancelV1,
  SignedFillIntentV1,
  SignedFillV1,
  SwapRequestV1,
} from "./orderSigning";
import { verifyOrderCapabilities } from "./orderSigning";

export class OrderGoneError extends Error {}

/**
 * The mirror refused this request for capacity before it did any work, and said
 * when to come back. Its own class so a caller can retry or tell the visitor to
 * wait, where a plain Error reads like a failure the request caused.
 */
export class OrderBookBusyError extends Error {
  constructor(
    message: string,
    /** Seconds the mirror asked the caller to wait, when it named one. */
    readonly retryAfterS?: number,
  ) {
    super(message);
    this.name = "OrderBookBusyError";
  }
}

/** A refusal with its HTTP status, for callers that tell a 400 from a 409. */
export class OrderBookHttpError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = "OrderBookHttpError";
  }
}

/** `Retry-After` in delta-seconds form, which is what the mirror sends. */
function retryAfterSeconds(header: string | null): number | undefined {
  if (header === null || !/^[0-9]{1,6}$/.test(header.trim())) return undefined;
  const seconds = Number(header.trim());
  return Number.isSafeInteger(seconds) && seconds >= 0 ? seconds : undefined;
}

export interface FillIntentView extends SignedFillIntentV1 {
  intentDigest: string;
  receivedAt: number;
}

export interface SignedOrderCreateRequest {
  order: CreateOrderBody;
  auth: MakerOrderAuthV1;
  makerToken: string;
  shareToken?: string;
}

export type PortableReleaseRequest =
  | {
      releaseSecret: string;
      fillDigest: string;
      intentDigest?: never;
      shareToken?: string;
    }
  | {
      releaseSecret: string;
      intentDigest: string;
      fillDigest?: never;
      shareToken?: string;
    };

export interface OrderbookEventStream {
  isLive: () => boolean;
  close: () => void;
}

export interface OrderbookStreamObserver {
  onOpen?: () => void;
  onClose?: () => void;
  onInvalid?: () => void;
}

export interface EventSourcePort {
  readonly readyState: number;
  addEventListener(type: string, listener: (event: { data?: unknown }) => void): void;
  close(): void;
}

export interface OrderbookClientOptions {
  fetch?: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
  eventSource?: (url: string) => EventSourcePort;
  timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 10_000;
const MAX_API_RESPONSE_BYTES = 4 * 1024 * 1024;
const MAX_LIST_ORDERS = 200;
const ID_RE = /^[0-9a-z-]{1,128}$/;
const ETH_ADDR_RE = /^0x[0-9a-f]{40}$/;
// Parse the immutable OrderV1 response shape for recovery and verification.
const QRL_ADDR_RE = /^Q[0-9a-f]{128}$/;
const AMOUNT_RE = /^(?:0|[1-9][0-9]{0,29})$/;
const BYTES32_RE = /^0x[0-9a-f]{64}$/;
const ORDER_ID_HEX_RE = /^[0-9a-f]{64}$/;

const defaultEventSource = (url: string): EventSourcePort => {
  const source = new EventSource(url);
  return {
    get readyState() {
      return source.readyState;
    },
    addEventListener(type, listener) {
      source.addEventListener(type, (event) => {
        const data: unknown = event instanceof MessageEvent ? event.data : undefined;
        listener({ data });
      });
    },
    close() {
      source.close();
    },
  };
};

const defaultFetch = (input: RequestInfo | URL, init?: RequestInit): Promise<Response> =>
  globalThis.fetch(input, init);

function privateHeader(shareToken: string | undefined): Record<string, string> | undefined {
  return shareToken === undefined ? undefined : { "X-Share-Token": shareToken };
}

async function boundedJson(response: Response): Promise<unknown> {
  const advertisedLength = Number(response.headers.get("Content-Length"));
  if (Number.isFinite(advertisedLength) && advertisedLength > MAX_API_RESPONSE_BYTES) {
    throw new Error("order book response exceeds the size limit");
  }
  if (response.body === null) return {};

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_API_RESPONSE_BYTES) {
        await reader.cancel();
        throw new Error("order book response exceeds the size limit");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  const parsed: unknown = JSON.parse(new TextDecoder().decode(bytes));
  return parsed;
}

function optionalCanonicalAddress(value: unknown, pattern: RegExp): boolean {
  return value === undefined || (typeof value === "string" && pattern.test(value));
}

function nullableCanonicalAddress(value: unknown, pattern: RegExp): boolean {
  return value === null || (typeof value === "string" && pattern.test(value));
}

function nullableSafeUint(value: unknown): boolean {
  return value === null || (typeof value === "number" && Number.isSafeInteger(value) && value >= 0);
}

function isOrderView(value: unknown): value is OrderView {
  if (!isRecord(value)) return false;
  const order = value;
  return (
    typeof order["id"] === "string" &&
    ID_RE.test(order["id"]) &&
    (order["direction"] === "eth->qrl" || order["direction"] === "qrl->eth") &&
    (order["asset"] === undefined ||
      order["asset"] === "ETH" ||
      order["asset"] === "USDC" ||
      order["asset"] === "tUSDT") &&
    typeof order["fromAmount"] === "string" &&
    AMOUNT_RE.test(order["fromAmount"]) &&
    typeof order["toAmount"] === "string" &&
    AMOUNT_RE.test(order["toAmount"]) &&
    typeof order["makerEthAccount"] === "string" &&
    ETH_ADDR_RE.test(order["makerEthAccount"]) &&
    typeof order["makerQrlAccount"] === "string" &&
    QRL_ADDR_RE.test(order["makerQrlAccount"]) &&
    (order["status"] === "open" ||
      order["status"] === "accepted" ||
      order["status"] === "locking" ||
      order["status"] === "cancelled") &&
    nullableCanonicalAddress(order["takerEthAccount"], ETH_ADDR_RE) &&
    nullableCanonicalAddress(order["takerQrlAccount"], QRL_ADDR_RE) &&
    (order["hashlock"] === null ||
      (typeof order["hashlock"] === "string" && BYTES32_RE.test(order["hashlock"]))) &&
    nullableSafeUint(order["initiatorTimeout"]) &&
    nullableSafeUint(order["responderTimeout"]) &&
    (order["visibility"] === undefined ||
      order["visibility"] === "public" ||
      order["visibility"] === "private") &&
    optionalCanonicalAddress(order["allowedTakerEth"], ETH_ADDR_RE) &&
    optionalCanonicalAddress(order["allowedTakerQrl"], QRL_ADDR_RE) &&
    typeof order["createdAt"] === "number" &&
    Number.isSafeInteger(order["createdAt"]) &&
    order["createdAt"] >= 0 &&
    typeof order["updatedAt"] === "number" &&
    Number.isSafeInteger(order["updatedAt"]) &&
    order["updatedAt"] >= 0 &&
    (order["released"] === undefined || typeof order["released"] === "boolean") &&
    (order["makerSeen"] === undefined || typeof order["makerSeen"] === "boolean") &&
    (order["prelocked"] === undefined || typeof order["prelocked"] === "boolean") &&
    optionalField(order, "makerAuth", isMakerAuth) &&
    optionalField(order, "orderDigest", isString) &&
    optionalField(order, "bookId", isString) &&
    optionalField(order, "sources", isStringArray) &&
    optionalField(order, "fill", isFillBody) &&
    optionalField(order, "fillAuth", isProtocolAuth) &&
    optionalField(order, "fillDigest", isString) &&
    optionalField(order, "selectedIntent", isFillIntentView) &&
    optionalField(order, "cancelProof", isCancelBody) &&
    optionalField(order, "cancelAuth", isProtocolAuth) &&
    optionalField(order, "cancelDigest", isString) &&
    optionalField(order, "equivocated", isBoolean) &&
    optionalField(order, "conflictDigests", isStringArray)
  );
}

function isOrderEnvelope(value: unknown): value is { order: OrderView } {
  return isRecord(value) && isOrderView(value.order);
}

function isCreatedEnvelope(
  value: unknown,
): value is { order: OrderView; makerToken: string; shareToken?: string } {
  return (
    isRecord(value) &&
    isString(value.makerToken) &&
    optionalField(value, "shareToken", isString) &&
    isOrderEnvelope(value)
  );
}

function isTakenEnvelope(value: unknown): value is { order: OrderView; takerToken: string } {
  return isRecord(value) && isString(value.takerToken) && isOrderEnvelope(value);
}

function isRequestAccepted(value: unknown): value is { requestDigest: string; orderId: string } {
  return (
    isRecord(value) &&
    typeof value.requestDigest === "string" &&
    BYTES32_RE.test(value.requestDigest) &&
    typeof value.orderId === "string" &&
    ORDER_ID_HEX_RE.test(value.orderId)
  );
}

function isIntentEnvelope(value: unknown): value is { intent: FillIntentView } {
  return isRecord(value) && isFillIntentView(value.intent);
}

function isIntentsEnvelope(value: unknown): value is { intents: FillIntentView[] } {
  return isRecord(value) && isArray(value.intents) && value.intents.every(isFillIntentView);
}

/** The maker's broadcast initiator lock as its book reports it. Display only:
 *  the chain decides when the lock counts. */
export interface LockSentView {
  leg: "eth" | "qrl";
  txHash: string;
  /** When the book took the report, in seconds since the epoch. */
  sentAt: number;
}

/** Lowercase hex only. QRL: 64 bytes on a network with Keccak-512
 *  transaction hashes, 32 bytes on one from before them. */
const LOCK_TX_HASH_RE: Readonly<Record<LockSentView["leg"], RegExp>> = {
  eth: /^0x[0-9a-f]{64}$/,
  qrl: /^0x(?:[0-9a-f]{64}|[0-9a-f]{128})$/,
};

function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  return actual.length === expected.length && actual.every((key, i) => key === expected[i]);
}

function isLockSentView(value: unknown): value is LockSentView {
  if (!isRecord(value) || !hasExactKeys(value, ["leg", "txHash", "sentAt"])) return false;
  const { leg, txHash, sentAt } = value;
  return (
    (leg === "eth" || leg === "qrl") &&
    typeof txHash === "string" &&
    LOCK_TX_HASH_RE[leg].test(txHash) &&
    typeof sentAt === "number" &&
    Number.isSafeInteger(sentAt) &&
    sentAt >= 0
  );
}

function isLockSentEnvelope(value: unknown): value is { lockSent: LockSentView | null } {
  return (
    isRecord(value) &&
    hasExactKeys(value, ["lockSent"]) &&
    (value.lockSent === null || isLockSentView(value.lockSent))
  );
}

function parseOrderList(raw: unknown): OrderView[] {
  if (!isArray(raw)) throw new Error("order book returned an invalid order list");
  if (raw.length > MAX_LIST_ORDERS) {
    throw new Error("order book returned too many orders");
  }
  if (!raw.every(isOrderView)) {
    throw new Error("order book returned an invalid order row");
  }
  const ids = new Set<string>();
  for (const order of raw) {
    if (ids.has(order.id)) {
      throw new Error("order book returned duplicate order ids");
    }
    ids.add(order.id);
  }
  return raw;
}

/**
 * The maker capability as a request header. The mirror reads it to decide,
 * before it reads the body, whether a write may use the headroom it reserves
 * for maker traffic, so a cancel or a fill still gets through while takers rush
 * the book. The same token stays in the body, which is what a mirror from
 * before that reservation authenticates against.
 */
function makerTokenHeader(token: string | undefined): Record<string, string> | undefined {
  return token === undefined ? undefined : { "X-Maker-Token": token };
}

export class OrderbookClient {
  readonly bookId: string;
  readonly apiBase: string;

  private readonly requestFetch: (
    input: RequestInfo | URL,
    init?: RequestInit,
  ) => Promise<Response>;
  private readonly makeEventSource: (url: string) => EventSourcePort;
  private readonly timeoutMs: number;

  constructor(mirror: OrderbookMirror, options: OrderbookClientOptions = {}) {
    this.bookId = mirror.id;
    this.apiBase = mirror.apiBase;
    this.requestFetch = options.fetch ?? defaultFetch;
    this.makeEventSource = options.eventSource ?? defaultEventSource;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  private async api<T>(
    guard: (value: unknown) => value is T,
    method: string,
    path: string,
    body?: unknown,
    headers?: Record<string, string>,
  ): Promise<T> {
    const response = await this.requestFetch(`${this.apiBase}${path}`, {
      method,
      redirect: "error",
      headers: {
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        ...headers,
      },
      signal: AbortSignal.timeout(this.timeoutMs),
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    let payload: unknown;
    const contentType = response.headers
      .get("Content-Type")
      ?.split(";", 1)[0]
      ?.trim()
      .toLowerCase();
    if (contentType !== "application/json") {
      if (response.ok) {
        throw new Error("order book response must use application/json");
      }
      payload = {};
    } else {
      try {
        payload = await boundedJson(response);
      } catch (error) {
        if (response.ok) throw error;
        payload = {};
      }
    }
    const errorPayload = isRecord(payload) ? payload : {};
    const error = typeof errorPayload.error === "string" ? errorPayload.error : undefined;
    if (response.status === 404) {
      throw new OrderGoneError(error ?? "order not found");
    }
    // A refusal the mirror produced before it verified anything is a capacity
    // answer: nothing was applied and the same request is safe to send again
    // after the delay it named. It says so itself in X-Refusal-Stage, and a
    // rate limit is the same kind of answer. Any other 503 is the mirror
    // reporting a problem of its own, such as storage it cannot write or data
    // it no longer owns, and retrying that on a timer helps nobody.
    const shed =
      response.headers.get("X-Refusal-Stage") === "pre-verification" || response.status === 429;
    if (shed && (response.status === 503 || response.status === 429)) {
      throw new OrderBookBusyError(
        error ?? "order book is busy, retry shortly",
        retryAfterSeconds(response.headers.get("Retry-After")),
      );
    }
    if (!response.ok) {
      throw new OrderBookHttpError(
        error ?? `order book request failed (HTTP ${response.status})`,
        response.status,
      );
    }
    if (!guard(payload)) throw new InvalidInputError("order book returned an invalid response");
    return payload;
  }

  async list(): Promise<OrderView[]> {
    const payload = await this.api(isRecord, "GET", "/orders");
    return parseOrderList(payload.orders);
  }

  /** The raw list of `GET /quotes`. A book without the route answers 404, which
   *  surfaces as OrderGoneError. Each entry is verified by the caller. */
  async quotes(): Promise<unknown[]> {
    const payload = await this.api(isRecord, "GET", "/quotes");
    if (!isArray(payload.quotes)) throw new InvalidInputError("order book returned no quote list");
    return payload.quotes;
  }

  /** `POST /requests`: the unsigned request of a made-to-size swap. */
  async submitRequest(request: SwapRequestV1): Promise<{ requestDigest: string; orderId: string }> {
    return this.api(isRequestAccepted, "POST", "/requests", { request });
  }

  async get(id: string, shareToken?: string): Promise<OrderView> {
    return (
      await this.api(
        isOrderEnvelope,
        "GET",
        `/orders/${encodeURIComponent(id)}`,
        undefined,
        privateHeader(shareToken),
      )
    ).order;
  }

  /** The maker's broadcast initiator lock of one order, or null while the
   *  book holds none. A private order needs its share token, as for `get`.
   *  A book from before the route answers 404, which throws OrderGoneError. */
  async lockSent(id: string, shareToken?: string): Promise<LockSentView | null> {
    return (
      await this.api(
        isLockSentEnvelope,
        "GET",
        `/orders/${encodeURIComponent(id)}/lock-sent`,
        undefined,
        privateHeader(shareToken),
      )
    ).lockSent;
  }

  async create(
    body: CreateOrderBody,
  ): Promise<{ order: OrderView; makerToken: string; shareToken?: string }> {
    return this.api(isCreatedEnvelope, "POST", "/orders", body);
  }

  async createSigned(request: SignedOrderCreateRequest): Promise<{ order: OrderView }> {
    if (
      !verifyOrderCapabilities(request.order, request.auth, request.makerToken, request.shareToken)
    ) {
      throw new Error("signed order capabilities do not match their commitments");
    }
    return this.api(isOrderEnvelope, "POST", "/orders/signed", request);
  }

  async accept(
    id: string,
    body: { takerEthAccount: string; takerQrlAccount: string; shareToken?: string },
  ): Promise<{ order: OrderView; takerToken: string }> {
    return this.api(isTakenEnvelope, "POST", `/orders/${encodeURIComponent(id)}/accept`, body);
  }

  async take(body: {
    direction: Direction;
    asset: EthAssetSymbol;
    maxPay: string;
    minReceive: string;
    takerEthAccount: string;
    takerQrlAccount: string;
  }): Promise<{ order: OrderView; takerToken: string }> {
    return this.api(isTakenEnvelope, "POST", "/orders/take", body);
  }

  async heartbeat(id: string, token: string): Promise<OrderView> {
    return (
      await this.api(isOrderEnvelope, "POST", `/orders/${encodeURIComponent(id)}/heartbeat`, {
        token,
      })
    ).order;
  }

  async submitIntent(
    id: string,
    signed: SignedFillIntentV1,
    shareToken?: string,
  ): Promise<FillIntentView> {
    return (
      await this.api(
        isIntentEnvelope,
        "POST",
        `/orders/${encodeURIComponent(id)}/intents`,
        signed,
        privateHeader(shareToken),
      )
    ).intent;
  }

  async intents(id: string, makerToken?: string): Promise<FillIntentView[]> {
    const headers = makerTokenHeader(makerToken);
    return (
      await this.api(
        isIntentsEnvelope,
        "GET",
        `/orders/${encodeURIComponent(id)}/intents`,
        undefined,
        headers,
      )
    ).intents;
  }

  async fill(
    id: string,
    signed: SignedFillV1,
    selected: SignedFillIntentV1,
    makerToken?: string,
  ): Promise<OrderView> {
    return (
      await this.api(
        isOrderEnvelope,
        "POST",
        `/orders/${encodeURIComponent(id)}/fill`,
        {
          ...signed,
          intent: selected.intent,
          intentAuth: selected.auth,
          ...(makerToken === undefined ? {} : { token: makerToken }),
        },
        makerTokenHeader(makerToken),
      )
    ).order;
  }

  async cancelSigned(id: string, signed: SignedCancelV1, makerToken?: string): Promise<OrderView> {
    return (
      await this.api(
        isOrderEnvelope,
        "POST",
        `/orders/${encodeURIComponent(id)}/cancel/signed`,
        {
          ...signed,
          ...(makerToken === undefined ? {} : { token: makerToken }),
        },
        makerTokenHeader(makerToken),
      )
    ).order;
  }

  async release(id: string, token: string): Promise<OrderView> {
    return (
      await this.api(isOrderEnvelope, "POST", `/orders/${encodeURIComponent(id)}/release`, {
        token,
      })
    ).order;
  }

  async releasePortable(id: string, request: PortableReleaseRequest): Promise<OrderView> {
    return (
      await this.api(isOrderEnvelope, "POST", `/orders/${encodeURIComponent(id)}/release`, request)
    ).order;
  }

  async announceHashlock(
    id: string,
    body: { token: string; hashlock: string; initiatorTimeout: number; responderTimeout: number },
  ): Promise<OrderView> {
    return (
      await this.api(
        isOrderEnvelope,
        "POST",
        `/orders/${encodeURIComponent(id)}/hashlock`,
        body,
        makerTokenHeader(body.token),
      )
    ).order;
  }

  async cancel(id: string, token: string): Promise<OrderView> {
    return (
      await this.api(
        isOrderEnvelope,
        "POST",
        `/orders/${encodeURIComponent(id)}/cancel`,
        { token },
        makerTokenHeader(token),
      )
    ).order;
  }

  openBookStream(
    onBook: (orders: OrderView[]) => void,
    observer: OrderbookStreamObserver = {},
  ): OrderbookEventStream {
    const eventSource = this.makeEventSource(`${this.apiBase}/orders/stream`);
    let state: "connecting" | "open" | "closed" = "connecting";
    const markOpen = () => {
      if (state === "open") return;
      state = "open";
      observer.onOpen?.();
    };
    const markClosed = () => {
      if (state === "closed") return;
      state = "closed";
      observer.onClose?.();
    };
    eventSource.addEventListener("open", markOpen);
    eventSource.addEventListener("error", markClosed);
    eventSource.addEventListener("book", (event) => {
      try {
        if (typeof event.data !== "string" || event.data.length > MAX_API_RESPONSE_BYTES) {
          eventSource.close();
          markClosed();
          observer.onInvalid?.();
          return;
        }
        const payload: unknown = JSON.parse(event.data);
        if (!isRecord(payload)) throw new InvalidInputError("Invalid order book event");
        onBook(parseOrderList(payload.orders));
      } catch {
        // Close on malformed input. The caller keeps a bounded poll fallback
        // and can recover the source without accepting more stream frames.
        eventSource.close();
        markClosed();
        observer.onInvalid?.();
      }
    });
    if (eventSource.readyState === 1) markOpen();
    return {
      isLive: () => eventSource.readyState === 1,
      close: () => {
        eventSource.close();
        markClosed();
      },
    };
  }
}
