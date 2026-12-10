import { describe, expect, it, vi } from "vitest";
import type { CreateOrderBody, MakerOrderAuthV1, OrderView } from "./orderbook";
import {
  OrderBookBusyError,
  OrderbookClient,
  OrderGoneError,
  type EventSourcePort,
} from "./orderbookClient";
import type {
  ProtocolAuthV1,
  SignedCancelV1,
  SignedFillIntentV1,
  SignedFillV1,
} from "./orderSigning";
import { capabilityCommitment } from "./orderSigning";

const order: OrderView = {
  id: "order-1",
  direction: "eth->qrl",
  asset: "ETH",
  fromAmount: "1",
  toAmount: "2",
  makerEthAccount: `0x${"11".repeat(20)}`,
  makerQrlAccount: `Q${"22".repeat(64)}`,
  status: "open",
  takerEthAccount: null,
  takerQrlAccount: null,
  hashlock: null,
  initiatorTimeout: null,
  responderTimeout: null,
  visibility: "public",
  createdAt: 1,
  updatedAt: 1,
};

const auth: ProtocolAuthV1 = {
  version: "2",
  scheme: "qrl-sign-message-v2",
  issuedAt: 10,
  expiresAt: 20,
  nonce: `0x${"33".repeat(32)}`,
  signature: "0x01",
  publicKey: "0x02",
  descriptor: "0x010000",
};

const makerAuth: MakerOrderAuthV1 = {
  ...auth,
  makerTokenCommitment: capabilityCommitment("maker", "cc".repeat(32)),
  shareTokenCommitment: capabilityCommitment("share", "dd".repeat(32)),
};

const intent: SignedFillIntentV1 = {
  intent: {
    orderDigest: `0x${"44".repeat(32)}`,
    takerEthAccount: `0x${"55".repeat(20)}`,
    takerQrlAccount: `Q${"66".repeat(64)}`,
    releaseCommitment: `0x${"77".repeat(32)}`,
  },
  auth,
};

const fill: SignedFillV1 = {
  fill: {
    orderDigest: intent.intent.orderDigest,
    intentDigest: `0x${"88".repeat(32)}`,
    takerEthAccount: intent.intent.takerEthAccount,
    takerQrlAccount: intent.intent.takerQrlAccount,
    releaseCommitment: intent.intent.releaseCommitment,
    hashlock: `0x${"99".repeat(32)}`,
    initiatorTimeout: 1_000,
    responderTimeout: 500,
  },
  auth,
};

const cancel: SignedCancelV1 = {
  cancel: { orderDigest: intent.intent.orderDigest, reasonCode: 1 },
  auth,
};

function response(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("endpoint-bound order book client", () => {
  it.each([
    null,
    [],
    {},
    { order: null },
    { order: { ...order, makerAuth: {} } },
    { order: { ...order, fill: { ...fill.fill, responderTimeout: "500" } } },
    { order: { ...order, selectedIntent: { ...intent, receivedAt: 10 } } },
    { order: { ...order, conflictDigests: [null] } },
  ])("rejects malformed direct-order responses: %j", async (value) => {
    const client = new OrderbookClient(
      { id: "primary", apiBase: "/api" },
      {
        fetch: () => Promise.resolve(response(value)),
      },
    );
    await expect(client.get(order.id)).rejects.toThrow(/invalid response/);
  });

  it("reads the maker's broadcast lock with the share token, and takes only a well-formed one", async () => {
    const qrlHash = `0x${"5a".repeat(64)}`;
    const ethHash = `0x${"6b".repeat(32)}`;
    const answers: unknown[] = [
      { lockSent: { leg: "qrl", txHash: qrlHash, sentAt: 1_800_000_000 } },
      { lockSent: { leg: "eth", txHash: ethHash, sentAt: 1 } },
      { lockSent: null },
    ];
    const request = vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>(() =>
      Promise.resolve(response(answers.shift())),
    );
    const client = new OrderbookClient(
      { id: "community", apiBase: "https://mirror.test/api" },
      { fetch: request },
    );
    await expect(client.lockSent(order.id, "dd".repeat(32))).resolves.toEqual({
      leg: "qrl",
      txHash: qrlHash,
      sentAt: 1_800_000_000,
    });
    expect(request.mock.calls[0]?.[0]).toBe("https://mirror.test/api/orders/order-1/lock-sent");
    expect(request.mock.calls[0]?.[1]?.method).toBe("GET");
    expect(request.mock.calls[0]?.[1]?.headers).toEqual({ "X-Share-Token": "dd".repeat(32) });
    await expect(client.lockSent(order.id)).resolves.toEqual({
      leg: "eth",
      txHash: ethHash,
      sentAt: 1,
    });
    expect(request.mock.calls[1]?.[1]?.headers).toEqual({});
    await expect(client.lockSent(order.id)).resolves.toBeNull();
  });

  it.each([
    null,
    {},
    { lockSent: undefined },
    { lockSent: null, extra: 1 },
    { lockSent: { leg: "eth", txHash: `0x${"6b".repeat(32)}` } },
    { lockSent: { leg: "eth", txHash: `0x${"6b".repeat(32)}`, sentAt: 1, note: "x" } },
    { lockSent: { leg: "sol", txHash: `0x${"6b".repeat(32)}`, sentAt: 1 } },
    { lockSent: { leg: "eth", txHash: `0x${"5a".repeat(64)}`, sentAt: 1 } },
    { lockSent: { leg: "eth", txHash: `0x${"6B".repeat(32)}`, sentAt: 1 } },
    { lockSent: { leg: "qrl", txHash: `0x${"5a".repeat(48)}`, sentAt: 1 } },
    { lockSent: { leg: "qrl", txHash: "javascript:alert(1)", sentAt: 1 } },
    { lockSent: { leg: "eth", txHash: `0x${"6b".repeat(32)}`, sentAt: -1 } },
    { lockSent: { leg: "eth", txHash: `0x${"6b".repeat(32)}`, sentAt: 1.5 } },
    { lockSent: { leg: "eth", txHash: `0x${"6b".repeat(32)}`, sentAt: "1" } },
  ])("rejects a malformed broadcast-lock answer: %j", async (value) => {
    const client = new OrderbookClient(
      { id: "primary", apiBase: "/api" },
      { fetch: () => Promise.resolve(response(value)) },
    );
    await expect(client.lockSent(order.id)).rejects.toThrow(/invalid response/);
  });

  it("requires a taker capability on a successful accept response", async () => {
    const client = new OrderbookClient(
      { id: "primary", apiBase: "/api" },
      {
        fetch: () => Promise.resolve(response({ order, takerToken: [] })),
      },
    );
    await expect(
      client.accept(order.id, {
        takerEthAccount: intent.intent.takerEthAccount,
        takerQrlAccount: intent.intent.takerQrlAccount,
      }),
    ).rejects.toThrow(/invalid response/);
  });

  it("requires every intent in a response to carry its complete proof shape", async () => {
    const client = new OrderbookClient(
      { id: "primary", apiBase: "/api" },
      {
        fetch: () =>
          Promise.resolve(
            response({
              intents: [
                {
                  ...intent,
                  auth: { ...auth, signature: [] },
                  intentDigest: "digest",
                  receivedAt: 10,
                },
              ],
            }),
          ),
      },
    );
    await expect(client.intents(order.id)).rejects.toThrow(/invalid response/);
  });
  it("preserves the browser receiver when using the native fetch", async () => {
    const originalFetch = globalThis.fetch;
    let receiver: unknown;
    globalThis.fetch = function (
      this: unknown,
      _input: RequestInfo | URL,
      _init?: RequestInit,
    ): Promise<Response> {
      receiver = this;
      return Promise.resolve(response({ orders: [order] }));
    };
    try {
      const client = new OrderbookClient({
        id: "community",
        apiBase: "https://mirror.test/api",
      });

      await expect(client.list()).resolves.toEqual([order]);
      expect(receiver).toBe(globalThis);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("sends client-committed capabilities in the signed create envelope", async () => {
    const request = vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>(
      async () => response({ order }),
    );
    const client = new OrderbookClient(
      { id: "community", apiBase: "https://mirror.test/api" },
      { fetch: request },
    );
    const body: CreateOrderBody = {
      direction: "eth->qrl",
      asset: "ETH",
      fromAmount: "1",
      toAmount: "2",
      makerEthAccount: order.makerEthAccount,
      makerQrlAccount: order.makerQrlAccount,
      visibility: "private",
    };
    const envelope = {
      order: body,
      auth: makerAuth,
      makerToken: "cc".repeat(32),
      shareToken: "dd".repeat(32),
    };

    await expect(client.createSigned(envelope)).resolves.toEqual({ order });
    expect(request.mock.calls[0]?.[0]).toBe("https://mirror.test/api/orders/signed");
    expect(JSON.parse(String(request.mock.calls[0]?.[1]?.body))).toEqual(envelope);
  });

  it("rejects a wrong raw capability before contacting the origin", async () => {
    const request = vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>(
      async () => response({ order }),
    );
    const client = new OrderbookClient(
      { id: "community", apiBase: "https://mirror.test/api" },
      { fetch: request },
    );
    await expect(
      client.createSigned({
        order: {
          direction: "eth->qrl",
          asset: "ETH",
          fromAmount: "1",
          toAmount: "2",
          makerEthAccount: order.makerEthAccount,
          makerQrlAccount: order.makerQrlAccount,
          visibility: "private",
        },
        auth: makerAuth,
        makerToken: "ee".repeat(32),
        shareToken: "dd".repeat(32),
      }),
    ).rejects.toThrow(/do not match/);
    expect(request).not.toHaveBeenCalled();
  });

  it("keeps private reads on the selected origin without a preflight content type", async () => {
    const request = vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>(
      async () => response({ order }),
    );
    const client = new OrderbookClient(
      { id: "community", apiBase: "https://mirror.test/api" },
      { fetch: request },
    );

    await expect(client.get("id/with slash", "share-secret")).resolves.toEqual(order);
    expect(request).toHaveBeenCalledOnce();
    const [url, init] = request.mock.calls[0] ?? [];
    expect(url).toBe("https://mirror.test/api/orders/id%2Fwith%20slash");
    expect(init?.method).toBe("GET");
    expect(init?.redirect).toBe("error");
    expect(init?.headers).toEqual({ "X-Share-Token": "share-secret" });
  });

  it("routes signed intent, fill, cancel and release operations to one origin", async () => {
    const request = vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>(
      async (input) => {
        const url = String(input);
        if (url.endsWith("/intents")) {
          return response({
            intent: { ...intent, intentDigest: fill.fill.intentDigest, receivedAt: 11 },
          });
        }
        return response({ order });
      },
    );
    const client = new OrderbookClient(
      { id: "community", apiBase: "https://mirror.test/api" },
      { fetch: request },
    );

    await client.submitIntent("order-1", intent, "private-share");
    await client.fill("order-1", fill, intent, "maker-token");
    await client.cancelSigned("order-1", cancel, "maker-token");
    await client.releasePortable("order-1", {
      releaseSecret: `0x${"aa".repeat(32)}`,
      fillDigest: fill.fill.intentDigest,
    });

    expect(request.mock.calls.map(([url]) => String(url))).toEqual([
      "https://mirror.test/api/orders/order-1/intents",
      "https://mirror.test/api/orders/order-1/fill",
      "https://mirror.test/api/orders/order-1/cancel/signed",
      "https://mirror.test/api/orders/order-1/release",
    ]);
    const intentInit = request.mock.calls[0]?.[1];
    expect(intentInit?.headers).toEqual({
      "Content-Type": "application/json",
      "X-Share-Token": "private-share",
    });
    expect(JSON.parse(String(request.mock.calls[1]?.[1]?.body))).toEqual({
      ...fill,
      intent: intent.intent,
      intentAuth: intent.auth,
      token: "maker-token",
    });
    expect(JSON.parse(String(request.mock.calls[3]?.[1]?.body))).toEqual({
      releaseSecret: `0x${"aa".repeat(32)}`,
      fillDigest: fill.fill.intentDigest,
    });
  });

  it("presents the maker capability in a header on every maker write", async () => {
    const request = vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>(
      async () => response({ order }),
    );
    const client = new OrderbookClient(
      { id: "community", apiBase: "https://mirror.test/api" },
      { fetch: request },
    );

    await client.cancel("order-1", "maker-token");
    await client.cancelSigned("order-1", cancel, "maker-token");
    await client.fill("order-1", fill, intent, "maker-token");
    await client.announceHashlock("order-1", {
      token: "maker-token",
      hashlock: `0x${"bb".repeat(32)}`,
      initiatorTimeout: 200,
      responderTimeout: 100,
    });

    // The mirror decides whether a write may use the headroom it reserves for
    // maker traffic from this header, before it reads the body, so a maker
    // client that carries its token only in the body never reaches that lane.
    expect(request.mock.calls.map(([url]) => String(url))).toEqual([
      "https://mirror.test/api/orders/order-1/cancel",
      "https://mirror.test/api/orders/order-1/cancel/signed",
      "https://mirror.test/api/orders/order-1/fill",
      "https://mirror.test/api/orders/order-1/hashlock",
    ]);
    for (const call of request.mock.calls) {
      expect(call[1]?.headers).toEqual({
        "Content-Type": "application/json",
        "X-Maker-Token": "maker-token",
      });
      // The body keeps the token too, which is what a mirror from before the
      // reservation authenticates against.
      expect(JSON.parse(String(call[1]?.body))["token"]).toBe("maker-token");
    }
  });

  it("keeps private maker intent reads on their origin and token header", async () => {
    const request = vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>(
      async () => response({ intents: [] }),
    );
    const client = new OrderbookClient(
      { id: "community", apiBase: "https://mirror.test/api" },
      { fetch: request },
    );

    await expect(client.intents("order-1", "maker-token")).resolves.toEqual([]);
    expect(request.mock.calls[0]?.[0]).toBe("https://mirror.test/api/orders/order-1/intents");
    expect(request.mock.calls[0]?.[1]?.headers).toEqual({
      "X-Maker-Token": "maker-token",
    });
  });

  it("maps a 404 to OrderGoneError", async () => {
    const client = new OrderbookClient(
      { id: "community", apiBase: "https://mirror.test/api" },
      { fetch: async () => response({ error: "gone" }, 404) },
    );
    await expect(client.get("missing")).rejects.toEqual(new OrderGoneError("gone"));
  });

  it("maps a shed 503 to OrderBookBusyError with its delay", async () => {
    const client = new OrderbookClient(
      { id: "community", apiBase: "https://mirror.test/api" },
      {
        fetch: async () =>
          new Response(
            JSON.stringify({
              error: "order book has too many requests in flight, retry shortly",
            }),
            {
              status: 503,
              headers: {
                "Content-Type": "application/json",
                "Retry-After": "1",
                "X-Refusal-Stage": "pre-verification",
              },
            },
          ),
      },
    );
    const failure = await client.get("order-1").catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(OrderBookBusyError);
    expect((failure as OrderBookBusyError).retryAfterS).toBe(1);
    expect((failure as Error).message).toContain("too many requests in flight");
  });

  it("maps a rate-limit 429 to OrderBookBusyError without a delay", async () => {
    const client = new OrderbookClient(
      { id: "community", apiBase: "https://mirror.test/api" },
      { fetch: async () => response({ error: "rate limited, slow down" }, 429) },
    );
    const failure = await client.get("order-1").catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(OrderBookBusyError);
    expect((failure as OrderBookBusyError).retryAfterS).toBeUndefined();
  });

  it("keeps a service-problem 503 out of the busy class", async () => {
    const client = new OrderbookClient(
      { id: "community", apiBase: "https://mirror.test/api" },
      {
        fetch: async () => response({ error: "order book storage is unavailable" }, 503),
      },
    );
    // No pre-verification stage, so the mirror is reporting a fault of its own
    // and a retry on the named delay would only hammer it.
    const failure = await client.get("order-1").catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(Error);
    expect(failure).not.toBeInstanceOf(OrderBookBusyError);
    expect((failure as Error).message).toContain("storage is unavailable");
  });

  it("bounds list snapshots and rejects malformed rows", async () => {
    const client = new OrderbookClient(
      { id: "community", apiBase: "https://mirror.test/api" },
      {
        fetch: async () =>
          response({
            orders: [
              null,
              { ...order, id: "bad-direction", direction: "sideways" },
              order,
              { ...order, id: "bad-asset", asset: "DOGE" },
            ],
          }),
      },
    );
    await expect(client.list()).rejects.toThrow(/invalid order row/);

    const oversized = new OrderbookClient(
      { id: "community", apiBase: "https://mirror.test/api" },
      {
        fetch: async () =>
          new Response("{}", {
            status: 200,
            headers: {
              "Content-Type": "application/json",
              "Content-Length": String(4 * 1024 * 1024 + 1),
            },
          }),
      },
    );
    await expect(oversized.list()).rejects.toThrow(/size limit/);

    const tooMany = new OrderbookClient(
      { id: "community", apiBase: "https://mirror.test/api" },
      { fetch: async () => response({ orders: Array.from({ length: 201 }, () => order) }) },
    );
    await expect(tooMany.list()).rejects.toThrow(/too many orders/);

    const duplicate = new OrderbookClient(
      { id: "community", apiBase: "https://mirror.test/api" },
      { fetch: async () => response({ orders: [order, { ...order }] }) },
    );
    await expect(duplicate.list()).rejects.toThrow(/duplicate order ids/);
  });

  it("rejects a successful response with a non-JSON media type", async () => {
    const client = new OrderbookClient(
      { id: "community", apiBase: "https://mirror.test/api" },
      {
        fetch: async () =>
          new Response("<html>not an order book</html>", {
            status: 200,
            headers: { "Content-Type": "text/html" },
          }),
      },
    );
    await expect(client.list()).rejects.toThrow(/must use application\/json/);
  });

  it("parses full-book SSE frames and exposes connection state", () => {
    const listeners = new Map<string, (event: MessageEvent<string>) => void>();
    let closed = false;
    const port: EventSourcePort = {
      readyState: 1,
      addEventListener: (type, listener) => {
        listeners.set(type, listener);
      },
      close: () => {
        closed = true;
      },
    };
    const client = new OrderbookClient(
      { id: "community", apiBase: "https://mirror.test/api" },
      { eventSource: () => port },
    );
    const onBook = vi.fn();
    const stream = client.openBookStream(onBook);

    listeners.get("book")?.({
      data: JSON.stringify({ orders: [order] }),
    } as MessageEvent<string>);
    listeners.get("book")?.({
      data: JSON.stringify({ orders: [null, { direction: "sideways" }] }),
    } as MessageEvent<string>);
    listeners.get("book")?.({
      data: JSON.stringify({ orders: [order, order] }),
    } as MessageEvent<string>);
    listeners.get("book")?.({ data: "{" } as MessageEvent<string>);
    expect(onBook).toHaveBeenCalledTimes(1);
    expect(onBook).toHaveBeenNthCalledWith(1, [order]);
    expect(stream.isLive()).toBe(true);
    stream.close();
    expect(closed).toBe(true);
  });

  it("reports open, invalid-frame, disconnect and reopen transitions", () => {
    const listeners = new Map<string, (event: MessageEvent<string>) => void>();
    let readyState = 0;
    const port: EventSourcePort = {
      get readyState() {
        return readyState;
      },
      addEventListener: (type, listener) => {
        listeners.set(type, listener);
      },
      close: () => {
        readyState = 2;
      },
    };
    const client = new OrderbookClient(
      { id: "community", apiBase: "https://mirror.test/api" },
      { eventSource: () => port },
    );
    const observer = {
      onOpen: vi.fn(),
      onClose: vi.fn(),
      onInvalid: vi.fn(),
    };
    const stream = client.openBookStream(vi.fn(), observer);

    readyState = 1;
    listeners.get("open")?.({} as MessageEvent<string>);
    listeners.get("book")?.({ data: "{" } as MessageEvent<string>);
    readyState = 0;
    listeners.get("error")?.({} as MessageEvent<string>);
    readyState = 1;
    listeners.get("open")?.({} as MessageEvent<string>);
    stream.close();

    expect(observer.onOpen).toHaveBeenCalledTimes(2);
    expect(observer.onInvalid).toHaveBeenCalledOnce();
    expect(observer.onClose).toHaveBeenCalledTimes(2);
  });
});
