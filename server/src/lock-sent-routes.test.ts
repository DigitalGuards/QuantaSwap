// The maker's broadcast-lock report over HTTP, against a real order book
// process.
//
// The table's clock-driven rules (the 6 h life, the drop once an order leaves
// `locking`, the bound) are covered with an injected clock in
// lock-sent.test.ts: a locking order is only swept at T1 + 24 h, so over HTTP
// the two drops cannot be told apart. This file asserts what only a running
// book can show: the routes answer as documented, every refusal has its
// status, private orders are gated like GET /api/orders/:id, and nothing of a
// report reaches the order view, the orders file, the feed or /api/status.

import { strict as assert } from "node:assert";
import { spawn, type ChildProcess } from "node:child_process";
import { createServer } from "node:net";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { after, before, describe, it } from "node:test";
import { isRecord } from "./guards.js";
import { signedFillBodies } from "./signed-fill-test-helper.js";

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

async function startBook(): Promise<Book> {
  const directory = mkdtempSync(join(tmpdir(), "quantaswap-lock-sent-"));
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
  text: string;
  json: Record<string, unknown>;
}

async function call(
  book: Book,
  method: string,
  path: string,
  options: { body?: unknown; headers?: Record<string, string> } = {},
): Promise<Reply> {
  const headers: Record<string, string> = { ...(options.headers ?? {}) };
  if (options.body !== undefined) headers["Content-Type"] = "application/json";
  const res = await fetch(`${book.base}${path}`, {
    method,
    headers,
    ...(options.body !== undefined
      ? { body: JSON.stringify(options.body) }
      : {}),
  });
  const text = await res.text();
  let json: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(text);
    if (isRecord(parsed)) json = parsed;
  } catch {
    // Not JSON.
  }
  return { status: res.status, text, json };
}

/** Never the capability of any order in these tests. */
const OTHER_TOKEN = "ef".repeat(32);
const ETH_HASH = `0x${"1a".repeat(32)}`;
const QRL_HASH_64 = `0x${"2b".repeat(64)}`;
const QRL_HASH_32 = `0x${"3c".repeat(32)}`;

let nextNonce = 10;

/** A 32-byte capability of one byte repeated. The book refuses a capability
 *  that another order already uses, so every order gets its own. */
const capability = (byte: number): string =>
  (byte % 256).toString(16).padStart(2, "0").repeat(32);

interface Locking {
  id: string;
  makerToken: string;
  shareToken?: string;
}

/** A signed order of this direction and visibility, filled by its maker over
 *  HTTP, so it stands at `locking` under a maker-signed FillV2. */
async function lockingOrder(
  book: Book,
  direction: "eth->qrl" | "qrl->eth",
  visibility: "public" | "private" = "public",
): Promise<Locking> {
  nextNonce += 8;
  const makerToken = capability(nextNonce + 5);
  const shareToken =
    visibility === "private" ? capability(nextNonce + 6) : undefined;
  const bodies = signedFillBodies({
    now: Math.floor(Date.now() / 1000),
    nonceByte: nextNonce,
    direction,
    visibility,
    makerToken,
    ...(shareToken === undefined ? {} : { shareToken }),
  });
  const created = await call(book, "POST", "/api/orders/signed", {
    body: bodies.create,
  });
  assert.equal(created.status, 201, created.text);
  const filled = await call(
    book,
    "POST",
    `/api/orders/${bodies.orderId}/fill`,
    {
      body: bodies.fill,
      headers: { "X-Maker-Token": makerToken },
    },
  );
  assert.equal(filled.status, 200, filled.text);
  const order = filled.json.order;
  assert.ok(isRecord(order) && order.status === "locking");
  return {
    id: bodies.orderId,
    makerToken,
    ...(shareToken === undefined ? {} : { shareToken }),
  };
}

/** A signed order that is still open: no fill selected yet. */
async function openSignedOrder(book: Book): Promise<Locking> {
  nextNonce += 8;
  const makerToken = capability(nextNonce + 5);
  const bodies = signedFillBodies({
    now: Math.floor(Date.now() / 1000),
    nonceByte: nextNonce,
    direction: "eth->qrl",
    visibility: "public",
    makerToken,
  });
  const created = await call(book, "POST", "/api/orders/signed", {
    body: bodies.create,
  });
  assert.equal(created.status, 201, created.text);
  return { id: bodies.orderId, makerToken };
}

/** The maker's report. The order's own capability rides in the header
 *  unless the test names another one, or null for none. */
function report(
  book: Book,
  order: { id: string; makerToken?: string },
  body: Record<string, unknown>,
  headerToken: string | null = order.makerToken ?? null,
): Promise<Reply> {
  return call(book, "POST", `/api/orders/${order.id}/lock-sent`, {
    body,
    headers: headerToken === null ? {} : { "X-Maker-Token": headerToken },
  });
}

function readReport(
  book: Book,
  id: string,
  shareToken?: string,
): Promise<Reply> {
  return call(book, "GET", `/api/orders/${id}/lock-sent`, {
    headers: shareToken === undefined ? {} : { "X-Share-Token": shareToken },
  });
}

function entryOf(reply: Reply): Record<string, unknown> {
  const entry = reply.json.lockSent;
  assert.ok(isRecord(entry), `expected an entry in ${reply.text}`);
  return entry;
}

void describe("lock-sent routes on a running order book", () => {
  let book: Book;

  before(async () => {
    book = await startBook();
  });

  void it("stores the maker's report and serves it to readers", async () => {
    const order = await lockingOrder(book, "eth->qrl");
    const { id } = order;
    const empty = await readReport(book, id);
    assert.equal(empty.status, 200, empty.text);
    assert.deepEqual(empty.json, { lockSent: null });

    const before = Math.floor(Date.now() / 1000);
    const posted = await report(book, order, { leg: "eth", txHash: ETH_HASH });
    assert.equal(posted.status, 200, posted.text);
    const stored = entryOf(posted);
    assert.deepEqual(Object.keys(stored).sort(), ["leg", "sentAt", "txHash"]);
    assert.equal(stored.leg, "eth");
    assert.equal(stored.txHash, ETH_HASH);
    const sentAt = stored.sentAt;
    assert.ok(typeof sentAt === "number" && Number.isSafeInteger(sentAt));
    assert.ok(sentAt >= before && sentAt <= Math.floor(Date.now() / 1000));

    const read = await readReport(book, id);
    assert.equal(read.status, 200, read.text);
    assert.deepEqual(Object.keys(read.json), ["lockSent"]);
    assert.deepEqual(entryOf(read), stored);
  });

  void it("authorises with the token in the body when no header is sent", async () => {
    const order = await lockingOrder(book, "eth->qrl");
    const posted = await report(
      book,
      order,
      { leg: "eth", txHash: ETH_HASH, token: order.makerToken },
      null,
    );
    assert.equal(posted.status, 200, posted.text);
    assert.equal(entryOf(await readReport(book, order.id)).txHash, ETH_HASH);
  });

  void it("refuses a caller without the order's maker token", async () => {
    const order = await lockingOrder(book, "eth->qrl");
    // Another order's capability is no capability for this one.
    const neighbour = await lockingOrder(book, "eth->qrl");
    const body = { leg: "eth", txHash: ETH_HASH };
    const missing = await report(book, order, body, null);
    assert.equal(missing.status, 403, missing.text);
    assert.equal(missing.json.error, "invalid maker token");
    for (const token of [OTHER_TOKEN, neighbour.makerToken]) {
      const wrong = await report(book, order, body, token);
      assert.equal(wrong.status, 403, wrong.text);
      const wrongInBody = await report(book, order, { ...body, token }, null);
      assert.equal(wrongInBody.status, 403, wrongInBody.text);
    }
    // The header wins over the body, as on the sibling maker routes.
    const headerWins = await report(
      book,
      order,
      { ...body, token: order.makerToken },
      OTHER_TOKEN,
    );
    assert.equal(headerWins.status, 403, headerWins.text);
    assert.deepEqual((await readReport(book, order.id)).json, {
      lockSent: null,
    });
  });

  void it("answers 404 for an unknown or malformed order id", async () => {
    const unknown = await report(
      book,
      { id: "9".repeat(64) },
      { leg: "eth", txHash: ETH_HASH },
      OTHER_TOKEN,
    );
    assert.equal(unknown.status, 404, unknown.text);
    assert.equal(unknown.json.error, "order not found");
    const malformed = await report(
      book,
      { id: "not-an-id" },
      { leg: "eth", txHash: ETH_HASH },
      OTHER_TOKEN,
    );
    assert.equal(malformed.status, 404, malformed.text);
    assert.equal((await readReport(book, "9".repeat(64))).status, 404);
  });

  void it("refuses an order without a maker-signed fill", async () => {
    const open = await openSignedOrder(book);
    const refused = await report(book, open, {
      leg: "eth",
      txHash: ETH_HASH,
    });
    assert.equal(refused.status, 409, refused.text);

    // A legacy row reaches `locking` through an unsigned announcement and
    // carries no FillV2, so the book refuses it the same way.
    const created = await call(book, "POST", "/api/orders", {
      body: {
        direction: "eth->qrl",
        fromAmount: "1000000000000000000",
        toAmount: "2000000000000000000",
        makerEthAccount: `0x${"a".repeat(40)}`,
        makerQrlAccount: `Q${"c".repeat(128)}`,
      },
    });
    assert.equal(created.status, 201, created.text);
    const order = created.json.order;
    assert.ok(isRecord(order) && typeof order.id === "string");
    const legacyId = order.id;
    const legacyToken = created.json.makerToken;
    assert.ok(typeof legacyToken === "string");
    const accepted = await call(
      book,
      "POST",
      `/api/orders/${legacyId}/accept`,
      {
        body: {
          takerEthAccount: `0x${"b".repeat(40)}`,
          takerQrlAccount: `Q${"d".repeat(128)}`,
        },
      },
    );
    assert.equal(accepted.status, 200, accepted.text);
    const now = Math.floor(Date.now() / 1000);
    const announced = await call(
      book,
      "POST",
      `/api/orders/${legacyId}/hashlock`,
      {
        body: {
          token: legacyToken,
          hashlock: `0x${"1".repeat(64)}`,
          initiatorTimeout: now + 7200,
          responderTimeout: now + 3600,
        },
      },
    );
    assert.equal(announced.status, 200, announced.text);
    const legacy = await report(
      book,
      { id: legacyId, makerToken: legacyToken },
      { leg: "eth", txHash: ETH_HASH },
    );
    assert.equal(legacy.status, 409, legacy.text);
  });

  void it("refuses a report for the leg the maker does not lock first", async () => {
    const ethFirst = await lockingOrder(book, "eth->qrl");
    const wrong = await report(book, ethFirst, {
      leg: "qrl",
      txHash: QRL_HASH_64,
    });
    assert.equal(wrong.status, 400, wrong.text);
    const qrlFirst = await lockingOrder(book, "qrl->eth");
    const wrongToo = await report(book, qrlFirst, {
      leg: "eth",
      txHash: ETH_HASH,
    });
    assert.equal(wrongToo.status, 400, wrongToo.text);
    assert.deepEqual((await readReport(book, ethFirst.id)).json, {
      lockSent: null,
    });
    assert.deepEqual((await readReport(book, qrlFirst.id)).json, {
      lockSent: null,
    });
  });

  void it("takes a 32-byte hash on the eth leg and a 32- or 64-byte one on the qrl leg", async () => {
    const eth = await lockingOrder(book, "eth->qrl");
    for (const txHash of [
      QRL_HASH_64,
      ETH_HASH.toUpperCase().replace("0X", "0x"),
      ETH_HASH.slice(2),
      `${ETH_HASH}00`,
      `0x${"g".repeat(64)}`,
      42,
      null,
    ]) {
      const refused = await report(book, eth, { leg: "eth", txHash });
      assert.equal(refused.status, 400, `${String(txHash)}: ${refused.text}`);
    }
    const qrl = await lockingOrder(book, "qrl->eth");
    for (const txHash of [
      `0x${"4d".repeat(48)}`,
      QRL_HASH_64.toUpperCase().replace("0X", "0x"),
      QRL_HASH_64.slice(2),
    ]) {
      const refused = await report(book, qrl, { leg: "qrl", txHash });
      assert.equal(refused.status, 400, `${txHash}: ${refused.text}`);
    }
    for (const txHash of [QRL_HASH_64, QRL_HASH_32]) {
      const stored = await report(book, qrl, { leg: "qrl", txHash });
      assert.equal(stored.status, 200, stored.text);
      assert.equal(entryOf(await readReport(book, qrl.id)).txHash, txHash);
    }
  });

  void it("refuses a body with missing, unknown or malformed fields", async () => {
    const order = await lockingOrder(book, "eth->qrl");
    for (const body of [
      {},
      { leg: "eth" },
      { txHash: ETH_HASH },
      { leg: "eth", txHash: ETH_HASH, sentAt: 1 },
      { leg: "ETH", txHash: ETH_HASH },
      { leg: "sol", txHash: ETH_HASH },
    ]) {
      const refused = await report(book, order, body);
      assert.equal(
        refused.status,
        400,
        `${JSON.stringify(body)}: ${refused.text}`,
      );
    }
    assert.deepEqual((await readReport(book, order.id)).json, {
      lockSent: null,
    });
  });

  void it("replaces an earlier report with a later one", async () => {
    const order = await lockingOrder(book, "eth->qrl");
    const first = await report(book, order, { leg: "eth", txHash: ETH_HASH });
    assert.equal(first.status, 200, first.text);
    const later = `0x${"5e".repeat(32)}`;
    const second = await report(book, order, { leg: "eth", txHash: later });
    assert.equal(second.status, 200, second.text);
    assert.equal(entryOf(await readReport(book, order.id)).txHash, later);
  });

  void it("gates a private order's report on its share token like the order view", async () => {
    const order = await lockingOrder(book, "eth->qrl", "private");
    const { id } = order;
    const posted = await report(book, order, { leg: "eth", txHash: ETH_HASH });
    assert.equal(posted.status, 200, posted.text);

    const anonymous = await readReport(book, id);
    const wrongShare = await readReport(book, id, "9f".repeat(32));
    const unknownOrder = await readReport(book, "8".repeat(64));
    for (const reply of [anonymous, wrongShare]) {
      assert.equal(reply.status, 404, reply.text);
      // The same answer as an id that does not exist.
      assert.equal(reply.text, unknownOrder.text);
    }
    const orderView = await call(book, "GET", `/api/orders/${id}`);
    assert.equal(orderView.status, 404, "the order view is gated the same way");

    const shared = await readReport(book, id, order.shareToken);
    assert.equal(shared.status, 200, shared.text);
    assert.equal(entryOf(shared).txHash, ETH_HASH);
  });

  void it("leaves the order view, the orders file, the feed and /api/status untouched", async () => {
    const order = await lockingOrder(book, "eth->qrl");
    const { id } = order;
    const viewBefore = await call(book, "GET", `/api/orders/${id}`);
    assert.equal(viewBefore.status, 200, viewBefore.text);
    const ordersBefore = readFileSync(book.dataFile);
    const feedBefore = readFileSync(book.federationDataFile);

    const txHash = `0x${"6f".repeat(32)}`;
    const posted = await report(book, order, { leg: "eth", txHash });
    assert.equal(posted.status, 200, posted.text);
    assert.equal(entryOf(await readReport(book, id)).txHash, txHash);

    const viewAfter = await call(book, "GET", `/api/orders/${id}`);
    assert.equal(
      viewAfter.text,
      viewBefore.text,
      "the order view is the same bytes",
    );
    assert.ok(readFileSync(book.dataFile).equals(ordersBefore));
    assert.ok(readFileSync(book.federationDataFile).equals(feedBefore));
    const status = await call(book, "GET", "/api/status");
    assert.ok(!status.text.includes(txHash.slice(2)));
    const list = await call(book, "GET", "/api/orders");
    assert.ok(!list.text.includes(txHash.slice(2)));
  });
});
