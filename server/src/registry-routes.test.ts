// End to end: the built order book indexes a registry served by a local
// JSON-RPC over an in-memory chain, serves /api/registry/*, reports the index
// in /api/status, keeps registry orders out of /api/orders, and, with the
// cross-effect enabled, closes a signed order its maker cancelled on chain.

import { strict as assert } from "node:assert";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import {
  createServer as createHttpServer,
  type Server as HttpServer,
} from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { after, describe, it } from "node:test";
import { isArray, isRecord } from "./guards.js";
import { testKey } from "./quote-test-helper.js";
import { deriveRegistryOrderId } from "./registry-payload.js";
import {
  FakeChain,
  REGISTRY,
  bytes32,
  makerEndpointLog,
  orderBytes,
  orderCancelledLog,
  orderIdOf,
  orderPostedLog,
  orderTerms,
} from "./registry-test-helper.js";
import { signedFillBodies } from "./signed-fill-test-helper.js";

const serverEntry = fileURLToPath(new URL("./server.js", import.meta.url));
const directories: string[] = [];
const children: ChildProcess[] = [];
const servers: HttpServer[] = [];

after(() => {
  for (const child of children) {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
    }
  }
  for (const server of servers) server.close();
  for (const directory of directories) {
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

const quantity = (value: number | bigint): string => `0x${value.toString(16)}`;

/** A qrl_* JSON-RPC endpoint over the in-memory chain. */
async function serveChain(chain: FakeChain): Promise<string> {
  const server = createHttpServer((req, res) => {
    let body = "";
    req.on("data", (chunk: Buffer) => {
      body += chunk.toString("utf8");
    });
    req.on("end", () => {
      void (async () => {
        const request: unknown = JSON.parse(body);
        assert.ok(isRecord(request));
        const params = request.params;
        assert.ok(isArray(params));
        let result: unknown;
        switch (request.method) {
          case "qrl_chainId":
            result = quantity(await chain.chainId());
            break;
          case "qrl_blockNumber":
            result = quantity(await chain.blockNumber());
            break;
          case "qrl_getBlockByNumber": {
            const block = await chain.getBlock(Number(params[0]));
            result =
              block === null
                ? null
                : {
                    number: quantity(block.number),
                    hash: block.hash,
                    timestamp: quantity(block.timestamp),
                  };
            break;
          }
          case "qrl_getLogs": {
            const filter = params[0];
            assert.ok(isRecord(filter));
            const logs = await chain.getLogs({
              address: String(filter.address),
              fromBlock: Number(filter.fromBlock),
              toBlock: Number(filter.toBlock),
            });
            result = logs.map((log) => ({
              ...log,
              blockNumber: quantity(log.blockNumber),
              logIndex: quantity(log.logIndex),
            }));
            break;
          }
          default:
            result = null;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: request.id, result }));
      })();
    });
  });
  servers.push(server);
  const port = await freePort();
  await new Promise<void>((resolve) => {
    server.listen(port, "127.0.0.1", resolve);
  });
  return `http://127.0.0.1:${String(port)}`;
}

async function startBook(env: Record<string, string>): Promise<string> {
  const directory = mkdtempSync(join(tmpdir(), "quantaswap-registry-"));
  directories.push(directory);
  const port = await freePort();
  const dataFile = join(directory, "orders.json");
  const child = spawn(process.execPath, [serverEntry], {
    env: {
      ...process.env,
      PORT: String(port),
      ORDERBOOK_HOST: "127.0.0.1",
      ORDERBOOK_DATA: dataFile,
      ORDERBOOK_FEDERATION_DATA: `${dataFile}.federation`,
      ORDERBOOK_FEDERATION_PEERS: "",
      ORDERBOOK_FEDERATION_PEER_IDS: "",
      ORDERBOOK_FEDERATION_PEER_TOKENS: "",
      ORDERBOOK_FEDERATION_ONION_ONLY: "false",
      ORDERBOOK_FEDERATION_ONION_PROXY: "",
      ORDERBOOK_FEDERATION_READ_TOKEN: "",
      ORDERBOOK_TRUST_PROXY: "loopback",
      ORDERBOOK_CORS_ORIGINS: "https://page.example",
      ORDERBOOK_REGISTRY_ADDRESS: "",
      ORDERBOOK_REGISTRY_RPC_URLS: "",
      ORDERBOOK_REGISTRY_WITHDRAW_SIGNED_ORDERS: "false",
      ...env,
    },
    stdio: ["ignore", "ignore", "pipe"],
  });
  children.push(child);
  const base = `http://127.0.0.1:${String(port)}/api`;
  const deadline = Date.now() + 20_000;
  for (;;) {
    try {
      const res = await fetch(`${base}/health`);
      await res.text();
      if (res.ok) return base;
    } catch {
      // Not listening yet.
    }
    if (Date.now() > deadline) throw new Error("the order book never started");
    await delay(100);
  }
}

async function getJson(
  url: string,
  init: RequestInit = {},
): Promise<{ status: number; body: Record<string, unknown>; res: Response }> {
  const res = await fetch(url, init);
  const parsed: unknown = await res.json();
  assert.ok(isRecord(parsed));
  return { status: res.status, body: parsed, res };
}

async function until<T>(
  what: string,
  probe: () => Promise<T | undefined>,
): Promise<T> {
  const deadline = Date.now() + 20_000;
  for (;;) {
    const value = await probe();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await delay(200);
  }
}

void describe("order book with the registry index", () => {
  void it("answers 404 on the registry routes and reports it disabled by default", async () => {
    const base = await startBook({});
    assert.equal((await getJson(`${base}/registry/orders`)).status, 404);
    const status = await getJson(`${base}/status`);
    assert.deepEqual(status.body.registry, { enabled: false });
  });

  void it("serves registry records apart from the signed book and withdraws a cancelled signed order", async () => {
    const now = Math.floor(Date.now() / 1000);
    const chain = new FakeChain(10, REGISTRY, now - 600);
    const listed = orderTerms({
      issuedAt: String(now - 10),
      expiresAt: String(now + 1800),
      nonce: bytes32(0x71),
    });
    // The helper's signed order: maker testKey(61), nonce byte 0x30.
    const signedMaker = testKey(61).account;
    const signedId = deriveRegistryOrderId(signedMaker, bytes32(0x30));
    chain.append([
      orderPostedLog(
        listed.makerQrlAccount,
        orderIdOf(listed),
        BigInt(listed.expiresAt),
        orderBytes(listed),
      ),
      makerEndpointLog(
        listed.makerQrlAccount,
        now + 3600,
        "https://m.example/q",
      ),
      orderCancelledLog(signedMaker, signedId),
    ]);
    for (let i = 0; i < 3; i += 1) chain.append([]);
    const rpc = await serveChain(chain);
    const base = await startBook({
      ORDERBOOK_REGISTRY_ADDRESS: REGISTRY,
      ORDERBOOK_REGISTRY_RPC_URLS: rpc,
      ORDERBOOK_REGISTRY_START_BLOCK: "0",
      ORDERBOOK_REGISTRY_POLL_MS: "5000",
      ORDERBOOK_REGISTRY_WITHDRAW_SIGNED_ORDERS: "true",
    });

    const orders = await until("the registry order", async () => {
      const reply = await getJson(`${base}/registry/orders`);
      const list = reply.body.orders;
      return isArray(list) && list.length === 1 ? list : undefined;
    });
    const [order] = orders;
    assert.ok(isRecord(order));
    assert.equal(order.orderId, orderIdOf(listed));
    const source = order.source;
    assert.ok(isRecord(source));
    assert.equal(source.blockNumber, 10);
    assert.equal(source.confirmations, 3);

    const makers = await getJson(`${base}/registry/makers`, {
      headers: { Origin: "https://elsewhere.example" },
    });
    assert.equal(makers.res.headers.get("access-control-allow-origin"), "*");
    assert.equal(makers.res.headers.get("cache-control"), "no-store");
    const makerList = makers.body.makers;
    assert.ok(isArray(makerList) && isRecord(makerList[0]));
    assert.equal(makerList[0].endpoint, "https://m.example/q");

    // Registry records never enter the signed book.
    const book = await getJson(`${base}/orders`);
    assert.deepEqual(book.body.orders, []);

    // A signed order whose id the maker already cancelled on chain.
    const bodies = signedFillBodies({
      now,
      nonceByte: 0x30,
      direction: "eth->qrl",
      visibility: "public",
      makerToken: "b2".repeat(32),
    });
    assert.equal(bodies.orderId, signedId.slice(2));
    const created = await fetch(`${base}/orders/signed`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(bodies.create),
    });
    assert.equal(created.status, 201, await created.text());
    await until("the registry withdrawal", async () => {
      const reply = await getJson(`${base}/orders/${bodies.orderId}`);
      const row = reply.body.order;
      return isRecord(row) && row.status === "cancelled" ? true : undefined;
    });

    const status = await getJson(`${base}/status`);
    const registry = status.body.registry;
    assert.ok(isRecord(registry));
    assert.equal(registry.enabled, true);
    assert.equal(registry.lastError, null);
    assert.equal(registry.lag, 0);
    assert.equal(registry.withdrawSignedOrders, true);
    assert.equal(registry.withdrawnSignedOrders, 1);
    assert.deepEqual(registry.cursor, {
      number: 10,
      hash: chain.blocks[10]?.hash,
    });
  });
});
