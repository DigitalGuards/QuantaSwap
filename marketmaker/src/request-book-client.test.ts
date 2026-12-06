// The order book client's made-to-size routes against a real HTTP server: the
// 404 of a book that predates the feature, the headers a private row needs, and
// the strict reading of the request list.

import { strict as assert } from "node:assert";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { describe, it } from "node:test";
import { isRecord } from "./guards.js";
import {
  makerHarness,
  requestFor,
  type MakerHarness,
} from "./maker-test-harness.js";
import {
  OrderBookClient,
  OrderBookConflictError,
  OrderBookRouteMissingError,
  OrderGoneError,
} from "./orderbook.js";
import { computeSwapRequestDigest } from "./protocol-signing.js";

interface Seen {
  method: string;
  url: string;
  headers: IncomingMessage["headers"];
  body: unknown;
}

interface Scripted {
  status: number;
  type: string;
  body: string;
}

async function withServer(
  answer: (seen: Seen) => Scripted,
  run: (client: OrderBookClient, seen: Seen[]) => Promise<void>,
): Promise<void> {
  const seen: Seen[] = [];
  const server: Server = createServer(
    (req: IncomingMessage, res: ServerResponse) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        const entry: Seen = {
          method: req.method ?? "",
          url: req.url ?? "",
          headers: req.headers,
          body: text === "" ? undefined : JSON.parse(text),
        };
        seen.push(entry);
        const reply = answer(entry);
        res.writeHead(reply.status, { "Content-Type": reply.type });
        res.end(reply.body);
      });
    },
  );
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  assert.ok(address !== null && typeof address !== "string");
  const client = new OrderBookClient(
    `http://127.0.0.1:${(address satisfies AddressInfo).port}/api`,
    2_000,
  );
  try {
    await run(client, seen);
  } finally {
    await new Promise<void>((resolve) => {
      server.close(() => {
        resolve();
      });
    });
  }
}

const json = (status: number, value: unknown): Scripted => ({
  status,
  type: "application/json",
  body: JSON.stringify(value),
});

async function quote(h: MakerHarness) {
  await h.engine.tick();
  const posted = h.book.quotes[0];
  assert.ok(posted !== undefined);
  return posted;
}

void describe("order book client: quotes", () => {
  void it("posts the quote and reads the result", async () => {
    const h = await makerHarness({ mode: "request" });
    try {
      const signed = await quote(h);
      await withServer(
        () => json(201, { result: "stored" }),
        async (client, seen) => {
          assert.equal(await client.postQuote(signed), "stored");
          const posted = seen[0];
          assert.ok(posted !== undefined);
          assert.equal(posted.method, "POST");
          assert.equal(posted.url, "/api/quotes");
          assert.ok(isRecord(posted.body));
          assert.deepEqual(Object.keys(posted.body).sort(), ["auth", "quote"]);
        },
      );
      await withServer(
        () => json(200, { result: "unchanged" }),
        async (client) => {
          assert.equal(await client.postQuote(signed), "unchanged");
        },
      );
    } finally {
      await h.close();
    }
  });

  void it("tells a book without the route from a missing order", async () => {
    const h = await makerHarness({ mode: "request" });
    try {
      const signed = await quote(h);
      for (const reply of [
        json(404, { error: "not found" }),
        { status: 404, type: "text/html", body: "<html>no</html>" },
      ]) {
        await withServer(
          () => reply,
          async (client) => {
            await assert.rejects(
              () => client.postQuote(signed),
              OrderBookRouteMissingError,
            );
          },
        );
      }
      // A missing order still reads as a missing order.
      await withServer(
        () => json(404, { error: "order not found" }),
        async (client) => {
          await assert.rejects(
            () => client.get("a".repeat(64)),
            OrderGoneError,
          );
        },
      );
    } finally {
      await h.close();
    }
  });

  void it("reports a refused older quote as a conflict", async () => {
    const h = await makerHarness({ mode: "request" });
    try {
      const signed = await quote(h);
      await withServer(
        () => json(409, { error: "older quote" }),
        async (client) => {
          await assert.rejects(
            () => client.postQuote(signed),
            OrderBookConflictError,
          );
        },
      );
    } finally {
      await h.close();
    }
  });
});

void describe("order book client: requests", () => {
  void it("asks for the requests of one maker and keeps only well formed rows", async () => {
    const h = await makerHarness({ mode: "request" });
    try {
      await h.engine.tick();
      const request = requestFor(h, {
        direction: "qrl->eth",
        assetUnits: 10n ** 16n,
      });
      const digest = computeSwapRequestDigest(request);
      const rows = [
        { request, requestDigest: digest },
        { request, requestDigest: `0x${"0".repeat(64)}` },
        { request: { ...request, extra: 1 }, requestDigest: digest },
        { request: { ...request, makerQrlAccount: `Q${"1".repeat(128)}` } },
        "nonsense",
      ];
      await withServer(
        () => json(200, { requests: rows }),
        async (client, seen) => {
          const result = await client.pendingRequests(h.maker.address);
          assert.equal(result.requests.length, 1);
          assert.equal(result.dropped, 4);
          assert.equal(
            seen[0]?.url,
            `/api/requests?maker=${encodeURIComponent(h.maker.address)}`,
          );
        },
      );
      await withServer(
        () => json(404, { error: "unknown route" }),
        async (client) => {
          await assert.rejects(
            () => client.pendingRequests(h.maker.address),
            OrderBookRouteMissingError,
          );
        },
      );
    } finally {
      await h.close();
    }
  });
});

void describe("order book client: private rows", () => {
  void it("sends the share token on a read and the maker token on the proposals", async () => {
    const h = await makerHarness({ mode: "request" });
    try {
      await h.engine.tick();
      await withServer(
        () => json(200, { intents: [] }),
        async (client, seen) => {
          await client.intents("a".repeat(64), "b".repeat(64));
          await client.intents("a".repeat(64));
          assert.equal(seen[0]?.headers["x-maker-token"], "b".repeat(64));
          assert.equal(seen[1]?.headers["x-maker-token"], undefined);
        },
      );
    } finally {
      await h.close();
    }
  });
});
