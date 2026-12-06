// Made-to-size routes over HTTP, against a real order book process.
//
// The tables and their clock-driven bounds are covered with an injected clock
// in quotes.test.ts. This file asserts what only a running book can show: the
// routes exist and answer as documented, the body caps and content types hold,
// CORS follows GET /api/orders, an unknown proof is a 401, and nothing about a
// quote or a request reaches the orders file, the feed or /api/status.

import { strict as assert } from "node:assert";
import { spawn, type ChildProcess } from "node:child_process";
import { createServer } from "node:net";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { after, describe, it } from "node:test";
import { isArray, isRecord } from "./guards.js";
import { baseQuoteBody, signQuote, testKey } from "./quote-test-helper.js";

const serverEntry = fileURLToPath(new URL("./server.js", import.meta.url));
const tempDirectories: string[] = [];
const children: ChildProcess[] = [];

after(() => {
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
    }
  }
  for (const directory of tempDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

async function freePort(): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      if (address === null || typeof address === "string") {
        probe.close();
        reject(new Error("could not reserve a loopback port"));
        return;
      }
      const { port } = address;
      probe.close(() => {
        resolve(port);
      });
    });
  });
}

interface Book {
  base: string;
  dataFile: string;
  federationDataFile: string;
}

async function startBook(env: Record<string, string> = {}): Promise<Book> {
  const directory = mkdtempSync(join(tmpdir(), "quantaswap-mts-"));
  tempDirectories.push(directory);
  const port = await freePort();
  const dataFile = join(directory, "orders.json");
  const federationDataFile = join(directory, "orders.json.federation");
  const child = spawn(process.execPath, [serverEntry], {
    env: {
      ...process.env,
      PORT: String(port),
      ORDERBOOK_HOST: "127.0.0.1",
      ORDERBOOK_DATA: dataFile,
      ORDERBOOK_FEDERATION_DATA: federationDataFile,
      ORDERBOOK_FEDERATION_PEERS: "",
      ORDERBOOK_FEDERATION_PEER_IDS: "",
      ORDERBOOK_FEDERATION_PEER_TOKENS: "",
      ORDERBOOK_FEDERATION_ONION_ONLY: "false",
      ORDERBOOK_FEDERATION_ONION_PROXY: "",
      ORDERBOOK_FEDERATION_READ_TOKEN: "",
      ORDERBOOK_TRUST_PROXY: "loopback",
      ORDERBOOK_CORS_ORIGINS: "https://page.example",
      PRESENCE_TTL_S: "90",
      ...env,
    },
    stdio: ["ignore", "ignore", "pipe"],
  });
  children.push(child);
  const base = `http://127.0.0.1:${String(port)}`;
  const deadline = Date.now() + 20_000;
  for (;;) {
    try {
      const res = await fetch(`${base}/api/health`);
      await res.text();
      if (res.ok) break;
    } catch {
      // Not listening yet.
    }
    if (Date.now() > deadline) throw new Error("the order book never started");
    await delay(100);
  }
  return { base, dataFile, federationDataFile };
}

interface Reply {
  status: number;
  headers: Headers;
  text: string;
  json: Record<string, unknown>;
}

async function call(
  book: Book,
  method: string,
  path: string,
  options: {
    body?: unknown;
    raw?: string;
    source?: string;
    type?: string;
  } = {},
): Promise<Reply> {
  const headers: Record<string, string> = {};
  if (options.source !== undefined) headers["X-Forwarded-For"] = options.source;
  const hasBody = options.body !== undefined || options.raw !== undefined;
  if (hasBody) headers["Content-Type"] = options.type ?? "application/json";
  const res = await fetch(`${book.base}${path}`, {
    method,
    headers,
    ...(hasBody ? { body: options.raw ?? JSON.stringify(options.body) } : {}),
  });
  const text = await res.text();
  let json: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(text);
    if (isRecord(parsed)) json = parsed;
  } catch {
    // Not JSON.
  }
  return { status: res.status, headers: res.headers, text, json };
}

/** The object rows under one key of a reply, each checked to be an object. */
function rowsOf(reply: Reply, field: string): Record<string, unknown>[] {
  const value = reply.json[field];
  if (!isArray(value)) throw new Error(`${field} is not an array`);
  return value.map((row) => {
    if (!isRecord(row)) throw new Error(`${field} holds a non-object`);
    return row;
  });
}

const key = testKey(7);
const now = (): number => Math.floor(Date.now() / 1000);

function freshQuote(
  issuedAt: number,
  overrides: Record<string, unknown> = {},
): { quote: Record<string, unknown>; auth: Record<string, unknown> } {
  const signed = signQuote(
    { ...baseQuoteBody(key), ...overrides },
    {
      issuedAt,
      expiresAt: issuedAt + 90,
      nonce: `0x${issuedAt.toString(16).padStart(64, "0")}`,
    },
    key,
  );
  return { quote: signed.quote, auth: { ...signed.auth } };
}

function requestFor(
  quoteDigest: string,
  issuedAt: number,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    v: 1,
    makerQrlAccount: key.account,
    quoteDigest,
    direction: "eth->qrl",
    asset: "ETH",
    fromAmount: "10000000000000000",
    toAmount: "20200000000000000000",
    takerEthAccount: `0x${"2".repeat(40)}`,
    takerQrlAccount: `Q${"3".repeat(128)}`,
    payout: "sponsored",
    issuedAt,
    expiresAt: issuedAt + 30,
    nonce: `0x${issuedAt.toString(16).padStart(64, "0")}`,
    ...overrides,
  };
}

void describe("made-to-size routes", () => {
  void it("serves quotes and requests as documented and keeps them out of every other surface", async () => {
    const book = await startBook();
    const t = now();

    // An empty table answers an empty list with the public CORS of the orders list.
    const empty = await call(book, "GET", "/api/quotes");
    assert.equal(empty.status, 200);
    assert.deepEqual(empty.json, { quotes: [] });
    assert.equal(empty.headers.get("access-control-allow-origin"), "*");
    const ordersCors = await call(book, "GET", "/api/orders");
    assert.equal(
      ordersCors.headers.get("access-control-allow-origin"),
      empty.headers.get("access-control-allow-origin"),
    );

    // A quote is stored, listed with its digest, and replaced by a newer one.
    const first = freshQuote(t);
    const stored = await call(book, "POST", "/api/quotes", {
      body: first,
      source: "198.51.100.1",
    });
    assert.equal(stored.status, 201);
    const listed = await call(book, "GET", "/api/quotes");
    const quotes = rowsOf(listed, "quotes");
    assert.equal(quotes.length, 1);
    const digest = quotes[0]?.quoteDigest;
    assert.match(String(digest), /^0x[0-9a-f]{64}$/);
    assert.deepEqual(quotes[0]?.quote, first.quote);

    const newer = freshQuote(t + 1, {
      buyWeiPerUnit: "1900000000000000000000",
    });
    assert.equal(
      (
        await call(book, "POST", "/api/quotes", {
          body: newer,
          source: "198.51.100.1",
        })
      ).status,
      201,
    );
    const older = await call(book, "POST", "/api/quotes", {
      body: first,
      source: "198.51.100.1",
    });
    assert.equal(older.status, 409);
    const afterNewer = rowsOf(await call(book, "GET", "/api/quotes"), "quotes");
    assert.equal(afterNewer.length, 1);
    assert.equal(
      isRecord(afterNewer[0]?.quote)
        ? afterNewer[0].quote.buyWeiPerUnit
        : undefined,
      "1900000000000000000000",
    );
    const liveDigest = String(afterNewer[0]?.quoteDigest);

    // A bad proof is a 401; an unknown wrapper field is a 400.
    const forged = freshQuote(t + 2);
    const badProof = await call(book, "POST", "/api/quotes", {
      body: { ...forged, quote: { ...forged.quote, buyWeiPerUnit: "1" } },
      source: "198.51.100.1",
    });
    assert.equal(badProof.status, 401);
    const extra = await call(book, "POST", "/api/quotes", {
      body: { ...forged, extra: true },
      source: "198.51.100.1",
    });
    assert.equal(extra.status, 400);

    // Content type and body caps.
    const wrongType = await call(book, "POST", "/api/quotes", {
      raw: JSON.stringify(forged),
      type: "text/plain",
      source: "198.51.100.1",
    });
    assert.equal(wrongType.status, 415);
    const tooBigQuote = await call(book, "POST", "/api/quotes", {
      raw: JSON.stringify({ pad: "x".repeat(33 * 1024) }),
      source: "198.51.100.1",
    });
    assert.equal(tooBigQuote.status, 413);
    const tooBigRequest = await call(book, "POST", "/api/requests", {
      raw: JSON.stringify({ pad: "x".repeat(5000) }),
      source: "198.51.100.2",
    });
    assert.equal(tooBigRequest.status, 413);

    // A request is refused without a live quote and outside the fit check.
    const noQuote = await call(book, "POST", "/api/requests", {
      body: { request: requestFor(`0x${"00".repeat(32)}`, t) },
      source: "198.51.100.3",
    });
    assert.equal(noQuote.status, 409);
    const misfit = await call(book, "POST", "/api/requests", {
      body: { request: requestFor(liveDigest, t, { toAmount: "1" }) },
      source: "198.51.100.3",
    });
    assert.equal(misfit.status, 400);

    // A fitting request is stored, answered with its identifiers and listed.
    const request = requestFor(liveDigest, t);
    const accepted = await call(book, "POST", "/api/requests", {
      body: { request },
      source: "198.51.100.4",
    });
    assert.equal(accepted.status, 201);
    assert.match(String(accepted.json.requestDigest), /^0x[0-9a-f]{64}$/);
    assert.match(String(accepted.json.orderId), /^[0-9a-f]{64}$/);
    const duplicate = await call(book, "POST", "/api/requests", {
      body: { request },
      source: "198.51.100.4",
    });
    assert.equal(duplicate.status, 200);
    assert.equal(duplicate.json.requestDigest, accepted.json.requestDigest);
    const second = await call(book, "POST", "/api/requests", {
      body: { request: requestFor(liveDigest, t + 1) },
      source: "198.51.100.4",
    });
    assert.equal(second.status, 429);

    const pending = await call(
      book,
      "GET",
      `/api/requests?maker=${key.account}`,
    );
    assert.equal(pending.status, 200);
    const rows = rowsOf(pending, "requests");
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.requestDigest, accepted.json.requestDigest);
    assert.deepEqual(
      (await call(book, "GET", `/api/requests?maker=Q${"9".repeat(128)}`)).json,
      { requests: [] },
    );
    assert.equal((await call(book, "GET", "/api/requests")).status, 400);
    assert.equal(
      (await call(book, "GET", "/api/requests?maker=nope")).status,
      400,
    );

    // One real order makes the book write its data files, so the file checks
    // below read data. The order is listed and the quote is not.
    const order = await call(book, "POST", "/api/orders", {
      body: {
        direction: "eth->qrl",
        fromAmount: "1000000000000000000",
        toAmount: "1000000000000000000",
        makerEthAccount: `0x${"1".repeat(40)}`,
        makerQrlAccount: `Q${"2".repeat(128)}`,
      },
      source: "198.51.100.5",
    });
    assert.equal(order.status, 201);

    // Nothing leaks into the orders list, the status, the feed or the files.
    const secrets = [
      liveDigest,
      String(accepted.json.requestDigest),
      key.account,
    ];
    assert.equal(
      rowsOf(await call(book, "GET", "/api/orders"), "orders").length,
      1,
    );
    const status = await call(book, "GET", "/api/status");
    const feed = await call(book, "GET", "/api/federation/v2/events");
    assert.equal(status.status, 200);
    assert.equal(feed.status, 200);
    for (const surface of [status.text, feed.text]) {
      for (const secret of secrets)
        assert.equal(surface.includes(secret), false);
    }
    for (const file of [book.dataFile, book.federationDataFile]) {
      // Both files exist after startup, so the check below reads real data.
      assert.equal(existsSync(file), true, file);
      const text = readFileSync(file, "utf8");
      for (const secret of secrets) assert.equal(text.includes(secret), false);
    }
  });

  void it("keeps quotes in memory only: a restarted book starts without them", async () => {
    const book = await startBook();
    const stored = await call(book, "POST", "/api/quotes", {
      body: freshQuote(now()),
      source: "198.51.100.9",
    });
    assert.equal(stored.status, 201);
    const other = await startBook();
    assert.deepEqual((await call(other, "GET", "/api/quotes")).json, {
      quotes: [],
    });
  });

  void it("applies the table bound to signers and lets reserved accounts bypass it", async () => {
    const reserved = testKey(90);
    const book = await startBook({
      ORDERBOOK_QUOTE_RESERVED: reserved.account,
    });
    const t = now();
    for (let index = 0; index < 16; index += 1) {
      const signer = testKey(100 + index);
      const signed = signQuote(
        baseQuoteBody(signer),
        { issuedAt: t, expiresAt: t + 90, nonce: `0x${"aa".repeat(32)}` },
        signer,
      );
      const result = await call(book, "POST", "/api/quotes", {
        body: signed,
        source: `203.0.113.${String(index + 1)}`,
      });
      assert.equal(result.status, 201, `signer ${String(index)}`);
    }
    const extraSigner = testKey(130);
    const refused = await call(book, "POST", "/api/quotes", {
      body: signQuote(
        baseQuoteBody(extraSigner),
        { issuedAt: t, expiresAt: t + 90, nonce: `0x${"bb".repeat(32)}` },
        extraSigner,
      ),
      source: "203.0.113.200",
    });
    assert.equal(refused.status, 503);
    const bypass = await call(book, "POST", "/api/quotes", {
      body: signQuote(
        baseQuoteBody(reserved),
        { issuedAt: t, expiresAt: t + 90, nonce: `0x${"cc".repeat(32)}` },
        reserved,
      ),
      source: "203.0.113.201",
    });
    assert.equal(bypass.status, 201);
    const listed = rowsOf(await call(book, "GET", "/api/quotes"), "quotes");
    assert.equal(listed.length, 17);
  });

  void it("leaves the routes of an old client unchanged", async () => {
    const book = await startBook();
    assert.equal((await call(book, "GET", "/api/health")).status, 200);
    assert.equal(
      rowsOf(await call(book, "GET", "/api/orders"), "orders").length,
      0,
    );
    assert.equal((await call(book, "GET", "/api/quotes/extra")).status, 404);
    assert.equal((await call(book, "DELETE", "/api/quotes")).status, 404);
  });
});
