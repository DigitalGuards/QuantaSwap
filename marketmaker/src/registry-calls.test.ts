// The LP kit's OrderRegistry calls: calldata pinned to real RC1 transactions
// and to @theqrl/web3's own ABI coder, payloads built from the maker's state
// and round-tripped through the shared reader checks, the boot check of the
// registry runtime, and the settings.

import { strict as assert } from "node:assert";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { after, before, describe, it } from "node:test";
import { Web3 } from "@theqrl/web3";
import {
  TAKER_ETH,
  configWith,
  makerHarness,
  randomBytes32,
  type MakerHarness,
} from "./maker-test-harness.js";
import { isArray, isRecord } from "./guards.js";
import type { ManagedOrder } from "./policy.js";
import { protocolV2Config } from "./protocol-v2-config.js";
import { canonicalQip55QrlAddress } from "./qip55.js";
import {
  checkOwnFill,
  checkOwnPost,
  decodeRegistryStatus,
  encodeRegistryCancel,
  encodeRegistryCancelMany,
  encodeRegistryFill,
  encodeRegistryPost,
  encodeRegistryPostMany,
  registryCancelManyBytes,
  registryPostManyBytes,
  encodeRegistryStatusOf,
  isRegistryPublishable,
  kitRegistryPolicy,
  REGISTRY_MAX_BATCH,
  REGISTRY_MAX_BATCH_BYTES,
  registryFillArgs,
  registryPostArgs,
  runtimeDigest,
  KNOWN_REGISTRY_RUNTIME_SHA256,
  wireAccount,
} from "./registry-calls.js";
import { assertRegistryRuntime } from "./registry-chain.js";
import {
  bytesToHex,
  decodeRegistryLog,
  hexToBytes,
  registryAccountTopic,
  registryBytes32Topic,
  registryEventTopic,
  RegistryCheckError,
  verifyOrderFilled,
  verifyOrderPosted,
} from "./registry-payload.js";

const source = (path: string): URL =>
  new URL(path, import.meta.url.replace("/dist/", "/src/"));
const fixturePath = source("./registry-rc1-calls.json");
/** The batch registry's smoke run on RC1: one postMany and one cancelMany of
 *  20 orders, their events, the size and digest of both inputs, and the
 *  deployed runtime. */
const batchFixturePath = source(
  "../../server/src/registry-rc1-batch-fixture.json",
);
interface Rc1BatchTx {
  hash: string;
  inputBytes: number;
  inputSha256: string;
}
interface Rc1Batch {
  runtime: string;
  postMany: Rc1BatchTx;
  cancelMany: Rc1BatchTx;
  logs: {
    transactionHash: string;
    logIndex: number;
    topics: string[];
    data: string;
  }[];
}
function loadBatchFixture(): Rc1Batch {
  const raw: unknown = JSON.parse(readFileSync(batchFixturePath, "utf8"));
  assert.ok(isRecord(raw) && isRecord(raw.transactions) && isArray(raw.logs));
  const tx = (value: unknown): Rc1BatchTx => {
    assert.ok(isRecord(value));
    assert.equal(typeof value.inputBytes, "number");
    return {
      hash: str(value, "hash"),
      inputBytes: Number(value.inputBytes),
      inputSha256: str(value, "inputSha256"),
    };
  };
  return {
    runtime: str(raw, "runtime"),
    postMany: tx(raw.transactions.postMany),
    cancelMany: tx(raw.transactions.cancelMany),
    logs: raw.logs.map((log) => {
      assert.ok(isRecord(log) && isArray(log.topics));
      return {
        transactionHash: str(log, "transactionHash"),
        logIndex: Number(str(log, "logIndex")),
        topics: log.topics.map(String),
        data: str(log, "data"),
      };
    }),
  };
}
/** The bytes and SHA-256 of hex calldata. */
function inputOf(data: string): { inputBytes: number; inputSha256: string } {
  const bytes = Buffer.from(data.slice(2), "hex");
  return {
    inputBytes: bytes.length,
    inputSha256: createHash("sha256").update(bytes).digest("hex"),
  };
}

interface Rc1Calls {
  registry: string;
  runtime: string;
  post: { orderId: string; expiresAt: string; order: string; input: string };
  fill: {
    orderId: string;
    taker: string;
    intentId: string;
    hashlock: string;
    fillData: string;
    input: string;
  };
  cancel: { orderId: string; input: string };
}

function str(record: Record<string, unknown>, key: string): string {
  const value = record[key];
  assert.equal(typeof value, "string", key);
  return String(value);
}

function loadFixture(): Rc1Calls {
  const raw: unknown = JSON.parse(readFileSync(fixturePath, "utf8"));
  assert.ok(isRecord(raw));
  const post = raw.post;
  const fill = raw.fill;
  const cancel = raw.cancel;
  assert.ok(isRecord(post) && isRecord(fill) && isRecord(cancel));
  return {
    registry: str(raw, "registry"),
    runtime: str(raw, "runtime"),
    post: {
      orderId: str(post, "orderId"),
      expiresAt: str(post, "expiresAt"),
      order: str(post, "order"),
      input: str(post, "input"),
    },
    fill: {
      orderId: str(fill, "orderId"),
      taker: str(fill, "taker"),
      intentId: str(fill, "intentId"),
      hashlock: str(fill, "hashlock"),
      fillData: str(fill, "fillData"),
      input: str(fill, "input"),
    },
    cancel: { orderId: str(cancel, "orderId"), input: str(cancel, "input") },
  };
}

void describe("registry calldata", () => {
  void it(
    "reproduces the RC1 smoke's post, fill and cancel inputs byte for byte",
    { skip: !existsSync(fixturePath) },
    () => {
      const rc1 = loadFixture();
      assert.equal(
        encodeRegistryPost(
          rc1.post.orderId,
          Number(rc1.post.expiresAt),
          hexToBytes(rc1.post.order),
        ),
        rc1.post.input,
      );
      assert.equal(
        encodeRegistryFill({
          orderId: rc1.fill.orderId,
          intentId: rc1.fill.intentId,
          taker: rc1.fill.taker,
          hashlock: rc1.fill.hashlock,
          fill: hexToBytes(rc1.fill.fillData),
        }),
        rc1.fill.input,
      );
      assert.equal(encodeRegistryCancel(rc1.cancel.orderId), rc1.cancel.input);
    },
  );

  void it(
    "reproduces the RC1 batch smoke's postMany and cancelMany inputs from their 20 events each",
    { skip: !existsSync(batchFixturePath) },
    () => {
      const rc1 = loadBatchFixture();
      const eventsOf = (hash: string) =>
        rc1.logs
          .filter((log) => log.transactionHash === hash)
          .sort((a, b) => a.logIndex - b.logIndex)
          .map(decodeRegistryLog);
      const posted = eventsOf(rc1.postMany.hash).flatMap((event) =>
        event.kind === "OrderPosted"
          ? [
              {
                orderId: event.orderId,
                expiresAt: Number(event.expiresAt),
                order: event.payload,
              },
            ]
          : [],
      );
      assert.equal(posted.length, 20);
      assert.deepEqual(inputOf(encodeRegistryPostMany(posted)), {
        inputBytes: rc1.postMany.inputBytes,
        inputSha256: rc1.postMany.inputSha256,
      });
      assert.equal(
        registryPostManyBytes(posted.map((item) => item.order.length)),
        rc1.postMany.inputBytes,
      );
      const cancelled = eventsOf(rc1.cancelMany.hash).flatMap((event) =>
        event.kind === "OrderCancelled" ? [event.orderId] : [],
      );
      assert.deepEqual(
        cancelled,
        posted.map((item) => item.orderId),
      );
      assert.deepEqual(inputOf(encodeRegistryCancelMany(cancelled)), {
        inputBytes: rc1.cancelMany.inputBytes,
        inputSha256: rc1.cancelMany.inputSha256,
      });
    },
  );

  void it("agrees with @theqrl/web3's ABI coder for random arguments", () => {
    const web3 = new Web3();
    const taker = wireAccount(`Q${randomBytes(64).toString("hex")}`);
    for (const length of [1, 63, 64, 65, 1627, 8192]) {
      const orderId = randomBytes32();
      const payload = new Uint8Array(randomBytes(length));
      const expiresAt = 1_800_000_000 + length;
      assert.equal(
        encodeRegistryPost(orderId, expiresAt, payload),
        web3.qrl.abi.encodeFunctionCall(
          {
            name: "post",
            type: "function",
            inputs: [
              { name: "orderId", type: "bytes32" },
              { name: "expiresAt", type: "uint64" },
              { name: "order", type: "bytes" },
            ],
          },
          [orderId, expiresAt, bytesToHex(payload)],
        ),
        `post with ${length} bytes`,
      );
      const intentId = randomBytes32();
      const hashlock = randomBytes32();
      assert.equal(
        encodeRegistryFill({
          orderId,
          intentId,
          taker,
          hashlock,
          fill: payload,
        }),
        web3.qrl.abi.encodeFunctionCall(
          {
            name: "fill",
            type: "function",
            inputs: [
              { name: "orderId", type: "bytes32" },
              { name: "intentId", type: "bytes32" },
              { name: "taker", type: "address" },
              { name: "hashlock", type: "bytes32" },
              { name: "fillData", type: "bytes" },
            ],
          },
          [orderId, intentId, taker, hashlock, bytesToHex(payload)],
        ),
        `fill with ${length} bytes`,
      );
    }
    const orderId = randomBytes32();
    assert.equal(
      encodeRegistryCancel(orderId),
      web3.qrl.abi.encodeFunctionCall(
        {
          name: "cancel",
          type: "function",
          inputs: [{ name: "orderId", type: "bytes32" }],
        },
        [orderId],
      ),
    );
    assert.equal(
      encodeRegistryStatusOf(taker, orderId),
      web3.qrl.abi.encodeFunctionCall(
        {
          name: "statusOf",
          type: "function",
          inputs: [
            { name: "maker", type: "address" },
            { name: "orderId", type: "bytes32" },
          ],
        },
        [taker, orderId],
      ),
    );
  });

  void it("encodes postMany and cancelMany as @theqrl/web3's ABI coder does", () => {
    const web3 = new Web3();
    const postMany = {
      name: "postMany",
      type: "function",
      inputs: [
        { name: "orderIds", type: "bytes32[]" },
        { name: "expiresAts", type: "uint64[]" },
        { name: "orders", type: "bytes[]" },
      ],
    };
    const cancelMany = {
      name: "cancelMany",
      type: "function",
      inputs: [{ name: "orderIds", type: "bytes32[]" }],
    };
    const lengths = [1, 63, 64, 65, 1627, 8192, 128];
    for (const count of [1, 2, 7, REGISTRY_MAX_BATCH]) {
      const items = Array.from({ length: count }, (_, index) => ({
        orderId: randomBytes32(),
        expiresAt: 1_800_000_000 + index,
        order: new Uint8Array(
          randomBytes(lengths[index % lengths.length] ?? 1),
        ),
      }));
      assert.equal(
        encodeRegistryPostMany(items),
        web3.qrl.abi.encodeFunctionCall(postMany, [
          items.map((item) => item.orderId),
          items.map((item) => item.expiresAt),
          items.map((item) => bytesToHex(item.order)),
        ]),
        `postMany of ${count}`,
      );
      const ids = items.map((item) => item.orderId);
      assert.equal(
        encodeRegistryCancelMany(ids),
        web3.qrl.abi.encodeFunctionCall(cancelMany, [ids]),
        `cancelMany of ${count}`,
      );
    }
  });

  void it("sizes postMany and cancelMany calldata exactly as the encoders build it", () => {
    const lengths = [1, 63, 64, 65, 1627, 8192, 128];
    for (const count of [1, 2, 7, 32]) {
      const items = Array.from({ length: count }, (_, index) => ({
        orderId: `0x${(index + 1).toString(16).padStart(64, "0")}`,
        expiresAt: 1_900_000_000 + index,
        order: new Uint8Array(lengths[index % lengths.length] ?? 1).fill(7),
      }));
      assert.equal(
        registryPostManyBytes(items.map((item) => item.order.length)),
        (encodeRegistryPostMany(items).length - 2) / 2,
        `postMany of ${count}`,
      );
      assert.equal(
        registryCancelManyBytes(count),
        (encodeRegistryCancelMany(items.map((item) => item.orderId)).length -
          2) /
          2,
        `cancelMany of ${count}`,
      );
    }
  });

  void it("refuses batches the contract would refuse", () => {
    const item = {
      orderId: randomBytes32(),
      expiresAt: 1_800_000_000,
      order: new Uint8Array(1),
    };
    assert.throws(() => encodeRegistryPostMany([]), /1 to 32/);
    assert.throws(
      () =>
        encodeRegistryPostMany(
          Array.from({ length: REGISTRY_MAX_BATCH + 1 }, () => item),
        ),
      /1 to 32/,
    );
    assert.throws(() =>
      encodeRegistryPostMany([item, { ...item, order: new Uint8Array(0) }]),
    );
    assert.throws(() =>
      encodeRegistryPostMany([item, { ...item, orderId: "0x1234" }]),
    );
    // 32 orders at the payload cap would be about 270 KB of calldata, past
    // the node's transaction limit: the encoder refuses past
    // REGISTRY_MAX_BATCH_BYTES, and 14 such orders still fit.
    const large = (count: number) =>
      Array.from({ length: count }, () => ({
        ...item,
        orderId: randomBytes32(),
        order: new Uint8Array(8192),
      }));
    const fits = encodeRegistryPostMany(large(14));
    assert.ok((fits.length - 2) / 2 <= REGISTRY_MAX_BATCH_BYTES);
    assert.throws(
      () => encodeRegistryPostMany(large(15)),
      /exceeds 120000 bytes of calldata/,
    );
    assert.throws(
      () => encodeRegistryPostMany(large(REGISTRY_MAX_BATCH)),
      /exceeds 120000 bytes of calldata/,
    );
    assert.throws(() => encodeRegistryCancelMany([]), /1 to 32/);
    assert.throws(
      () =>
        encodeRegistryCancelMany(
          Array.from({ length: REGISTRY_MAX_BATCH + 1 }, randomBytes32),
        ),
      /1 to 32/,
    );
  });

  void it("refuses payloads the contract would refuse", () => {
    assert.throws(() =>
      encodeRegistryPost(randomBytes32(), 1, new Uint8Array(0)),
    );
    assert.throws(() =>
      encodeRegistryPost(randomBytes32(), 1, new Uint8Array(8193)),
    );
    assert.throws(() => encodeRegistryCancel("0x1234"));
    assert.throws(() =>
      encodeRegistryPost(randomBytes32(), -1, new Uint8Array(1)),
    );
  });

  void it("decodes statusOf answers and refuses malformed ones", () => {
    const word = (n: bigint): string => n.toString(16).padStart(128, "0");
    assert.deepEqual(decodeRegistryStatus(`0x${word(1n)}${word(1234n)}`), {
      status: 1,
      expiresAt: 1234n,
    });
    assert.throws(() => decodeRegistryStatus(`0x${word(4n)}${word(1n)}`));
    assert.throws(() => decodeRegistryStatus(`0x${word(1n)}`));
    assert.throws(() => decodeRegistryStatus(null));
  });
});

/** The OrderPosted log a registry would emit for `post`, built from the call
 *  the kit sends: the record must pass the shared reader checks. */
function postedLog(
  maker: string,
  post: { orderId: string; expiresAt: number; order: Uint8Array },
): { topics: string[]; data: string } {
  const calldata = encodeRegistryPost(post.orderId, post.expiresAt, post.order);
  // The event data is the call's head minus the order id (indexed), with the
  // bytes offset moved to the event's two-word head.
  const words = calldata.slice(10);
  const expiry = words.slice(128, 256);
  const tail = words.slice(384);
  const offset = (2n * 64n).toString(16).padStart(128, "0");
  return {
    topics: [
      registryEventTopic("OrderPosted"),
      registryAccountTopic(maker),
      registryBytes32Topic(post.orderId),
    ],
    data: `0x${expiry}${offset}${tail}`,
  };
}

async function ladderOrders(h: MakerHarness): Promise<ManagedOrder[]> {
  await h.engine.tick();
  const orders = h.state.all();
  assert.ok(orders.length >= 2, "the ladder posted one order per direction");
  return orders;
}

void describe("registry payloads from the maker's state", () => {
  let h: MakerHarness;
  before(async () => {
    h = await makerHarness();
  });
  after(async () => {
    await h.close();
  });

  void it("posts each ladder order's canonical bytes, which pass the reader checks", async () => {
    const orders = await ladderOrders(h);
    for (const managed of orders) {
      assert.ok(isRegistryPublishable(managed));
      const post = registryPostArgs(managed);
      assert.equal(post.orderId, `0x${managed.id}`);
      assert.equal(post.expiresAt, managed.protocol?.orderAuth.expiresAt);
      checkOwnPost(h.maker.address, post, h.now + 120);
      // Through the log decoder, as the book's index reads it.
      const decoded = decodeRegistryLog(postedLog(h.maker.address, post));
      assert.equal(decoded.kind, "OrderPosted");
      const read = verifyOrderPosted(decoded, kitRegistryPolicy, h.now + 60);
      assert.equal(read.orderDigest, managed.protocol?.orderDigest);
      // Too close to its expiry a reader refuses it, and so does the kit.
      assert.throws(
        () => checkOwnPost(h.maker.address, post, post.expiresAt - 30),
        RegistryCheckError,
      );
      // Posted by any other account, it is refused.
      assert.throws(
        () => checkOwnPost(h.taker.address, post, h.now + 120),
        RegistryCheckError,
      );
    }
  });

  void it("refuses to post bytes that differ from the signed digest or id", async () => {
    const [managed] = await ladderOrders(h);
    assert.ok(managed?.protocol !== undefined);
    const wrongDigest = structuredClone(managed);
    assert.ok(wrongDigest.protocol !== undefined);
    wrongDigest.protocol.orderDigest = randomBytes32();
    assert.throws(() => registryPostArgs(wrongDigest), /signed digest/);
    const wrongId = structuredClone(managed);
    wrongId.id = randomBytes32().slice(2);
    assert.throws(() => registryPostArgs(wrongId), /order id/);
  });

  void it("records the signed fill's canonical bytes, which pass the reader checks", async () => {
    const orders = await ladderOrders(h);
    const target = orders.find((o) => o.direction === "eth->qrl");
    assert.ok(target !== undefined);
    const row = h.book.orders.get(target.id);
    assert.ok(row !== undefined);
    h.book.addIntent(
      row.id,
      h.taker.signFillIntentV1({
        order: row.signed,
        orderDigest: row.digest,
        takerEthAccount: TAKER_ETH,
        releaseSecret: randomBytes32(),
        issuedAt: h.now,
      }),
    );
    await h.engine.tick();
    const filled = h.state.all().find((o) => o.id === target.id);
    assert.ok(filled?.protocol?.fillProof !== undefined, "the maker filled");
    const fill = registryFillArgs(filled);
    const order = registryPostArgs(filled).order;
    assert.equal(fill.taker, wireAccount(h.taker.address));
    assert.equal(fill.hashlock, filled.hashlock);
    checkOwnFill(h.maker.address, order, fill, h.now + 120);
    verifyOrderFilled(
      {
        maker: wireAccount(h.maker.address),
        orderId: fill.orderId,
        taker: fill.taker,
        intentId: fill.intentId,
        hashlock: fill.hashlock,
        payload: fill.fill,
      },
      h.now + 60,
      {
        order: verifyOrderPosted(
          {
            maker: wireAccount(h.maker.address),
            orderId: fill.orderId,
            expiresAt: BigInt(registryPostArgs(filled).expiresAt),
            payload: order,
          },
          kitRegistryPolicy,
          h.now,
        ),
      },
    );
    // After its response deadline the fill no longer passes.
    assert.throws(() => {
      checkOwnFill(h.maker.address, order, fill, fill.respondBy);
    }, RegistryCheckError);
    // Named for another taker, it is refused.
    assert.throws(() => {
      checkOwnFill(
        h.maker.address,
        order,
        { ...fill, taker: wireAccount(h.otherTaker.address) },
        h.now + 120,
      );
    }, RegistryCheckError);
  });

  void it("mirrors the order book's amount bounds", () => {
    assert.deepEqual(kitRegistryPolicy.assetBounds("ETH"), {
      min: 10n ** 15n,
      max: 10n ** 24n,
    });
    assert.deepEqual(kitRegistryPolicy.assetBounds("USDC"), {
      min: 10n ** 6n,
      max: 10n ** 13n,
    });
    assert.equal(kitRegistryPolicy.assetBounds("toString"), undefined);
    assert.equal(kitRegistryPolicy.assetBounds("DOGE"), undefined);
    assert.deepEqual(kitRegistryPolicy.qrlBounds, {
      min: 10n ** 15n,
      max: 10n ** 24n,
    });
  });

  void it(
    "keeps those bounds equal to the book's asset table",
    { skip: !existsSync(source("../../server/src/assets.ts")) },
    () => {
      const book = readFileSync(source("../../server/src/assets.ts"), "utf8");
      for (const [name, min, max] of [
        ["QRL_BOUNDS", "10n ** 15n", "10n ** 24n"],
        ["ETH", "10n ** 15n", "10n ** 24n"],
        ["USDC", "10n ** 6n", "10n ** 13n"],
        ["TUSDT", "10n ** 6n", "10n ** 13n"],
      ] as const) {
        const block = new RegExp(
          `const ${name}: [A-Za-z]+ = \\{[^}]*minBaseUnits: ${min.replace(/\*/g, "\\*")},[^}]*maxBaseUnits: ${max.replace(/\*/g, "\\*")},`,
        );
        assert.match(book, block, name);
      }
    },
  );
});

void describe("registry boot check", () => {
  let server: Server;
  let url: string;
  let code = "0x";
  let genesis = protocolV2Config.qrlGenesisHash;
  before(async () => {
    server = createServer((req, res) => {
      let body = "";
      req.on("data", (chunk: Buffer) => (body += chunk.toString("utf8")));
      req.on("end", () => {
        const parsed: unknown = JSON.parse(body);
        assert.ok(isRecord(parsed));
        const method = parsed.method;
        const result =
          method === "qrl_chainId"
            ? `0x${BigInt(protocolV2Config.qrlChainId).toString(16)}`
            : method === "qrl_getBlockByNumber"
              ? { hash: genesis }
              : method === "qrl_getCode"
                ? code
                : null;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: parsed.id, result }));
      });
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    const address = server.address();
    assert.ok(address !== null && typeof address === "object");
    url = `http://127.0.0.1:${address.port}`;
  });
  after(
    () =>
      new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      }),
  );

  const leg = (): Parameters<typeof assertRegistryRuntime>[0] => ({
    url,
    ns: "qrl",
    htlc: protocolV2Config.qrlHtlc,
    timeoutMs: 2_000,
  });
  const registry = protocolV2Config.qrlHtlc;

  void it(
    "accepts the RC1 OrderRegistry runtime and refuses any other code",
    { skip: !existsSync(fixturePath) },
    async () => {
      const rc1 = loadFixture();
      assert.ok(
        KNOWN_REGISTRY_RUNTIME_SHA256.includes(runtimeDigest(rc1.runtime)),
      );
      genesis = protocolV2Config.qrlGenesisHash;
      code = rc1.runtime;
      // The first RC1 runtime has no postMany or cancelMany.
      assert.deepEqual(await assertRegistryRuntime(leg(), registry), {
        batch: false,
      });
      code = `${rc1.runtime.slice(0, -2)}00`;
      await assert.rejects(
        assertRegistryRuntime(leg(), registry),
        /not an OrderRegistry/,
      );
    },
  );

  void it(
    "reports batch calls for the RC1 batch registry runtime",
    { skip: !existsSync(batchFixturePath) },
    async () => {
      genesis = protocolV2Config.qrlGenesisHash;
      code = loadBatchFixture().runtime;
      assert.deepEqual(await assertRegistryRuntime(leg(), registry), {
        batch: true,
      });
    },
  );

  void it("refuses an address without code and a foreign chain", async () => {
    genesis = protocolV2Config.qrlGenesisHash;
    code = "0x";
    await assert.rejects(assertRegistryRuntime(leg(), registry), /no contract/);
    genesis = `0x${"11".repeat(64)}`;
    code = "0x6000";
    await assert.rejects(
      assertRegistryRuntime(leg(), registry),
      /genesis mismatch/,
    );
  });
});

void describe("registry settings", () => {
  const address = canonicalQip55QrlAddress(protocolV2Config.qrlHtlc);

  void it("is off by default", () => {
    assert.equal(configWith({}).registry, null);
    assert.equal(configWith({}).orderLifetimeS, 300);
  });

  void it("reads every switch, with a guard and three confirmations by default", () => {
    const cfg = configWith({
      MM_REGISTRY_ADDRESS: address,
      MM_REGISTRY_POST: "true",
      MM_REGISTRY_FILL: "true",
    });
    assert.deepEqual(cfg.registry, {
      address,
      post: true,
      fill: true,
      intents: false,
      maxGasPerHour: 20_000_000n,
      confirmations: 3,
      minPostLifeS: 480,
      batchMax: 1,
      batchMaxBytes: 16_384,
    });
    assert.equal(cfg.orderLifetimeS, 600);
    const answering = configWith({
      MM_REGISTRY_ADDRESS: address,
      MM_REGISTRY_POST: "true",
      MM_REGISTRY_FILL: "true",
      MM_REGISTRY_INTENTS: "true",
    });
    assert.equal(answering.registry?.intents, true);
    const tuned = configWith({
      MM_REGISTRY_ADDRESS: address.toLowerCase().replace(/^q/, "Q"),
      MM_REGISTRY_POST: "true",
      MM_REGISTRY_MAX_GAS_PER_HOUR: "1000000",
      MM_REGISTRY_CONFIRMATIONS: "5",
      MM_REGISTRY_BATCH_MAX: "32",
      MM_REGISTRY_BATCH_MAX_BYTES: "100000",
    });
    const registry = tuned.registry;
    assert.ok(registry !== null);
    assert.equal(registry.address, address);
    assert.equal(registry.fill, false);
    assert.equal(registry.maxGasPerHour, 1_000_000n);
    assert.equal(registry.confirmations, 5);
    assert.equal(registry.minPostLifeS, 600);
    assert.equal(registry.batchMax, 32);
    assert.equal(registry.batchMaxBytes, 100_000);
    assert.equal(tuned.orderLifetimeS, 660);
  });

  void it("reserves time for confirmation, polling, response and the configured refresh window", () => {
    const settings = { MM_REGISTRY_ADDRESS: address, MM_REGISTRY_POST: "true" };
    for (const lifetime of [300, 480]) {
      assert.throws(
        () =>
          configWith({ ...settings, MM_ORDER_LIFETIME_S: String(lifetime) }),
        /must exceed 480/,
      );
    }
    assert.throws(
      () =>
        configWith({
          ...settings,
          MM_ORDER_REFRESH_LEAD_S: "110",
          MM_TICK_MS: "20000",
          MM_ORDER_LIFETIME_S: "505",
        }),
      /must exceed 505/,
    );
  });

  void it("refuses every misconfiguration", () => {
    const batch = { MM_REGISTRY_ADDRESS: address, MM_REGISTRY_POST: "true" };
    const cases: [Record<string, string>, RegExp][] = [
      ...["0", "33", "1.5", "-1", "two"].map(
        (value): [Record<string, string>, RegExp] => [
          { ...batch, MM_REGISTRY_BATCH_MAX: value },
          /MM_REGISTRY_BATCH_MAX must be a whole number from 1 to 32/,
        ],
      ),
      ...["4095", "120001", "16384.5", "1e5"].map(
        (value): [Record<string, string>, RegExp] => [
          { ...batch, MM_REGISTRY_BATCH_MAX_BYTES: value },
          /MM_REGISTRY_BATCH_MAX_BYTES must be a whole number from 4096 to 120000/,
        ],
      ),
      [{ MM_REGISTRY_POST: "true" }, /need MM_REGISTRY_ADDRESS/],
      [{ MM_REGISTRY_FILL: "true" }, /need MM_REGISTRY_ADDRESS/],
      [{ MM_REGISTRY_INTENTS: "true" }, /need MM_REGISTRY_ADDRESS/],
      [
        {
          MM_REGISTRY_ADDRESS: address,
          MM_REGISTRY_POST: "true",
          MM_REGISTRY_INTENTS: "true",
        },
        /needs MM_REGISTRY_POST=true and MM_REGISTRY_FILL=true/,
      ],
      [
        {
          MM_REGISTRY_ADDRESS: address,
          MM_REGISTRY_FILL: "true",
          MM_REGISTRY_INTENTS: "true",
        },
        /needs MM_REGISTRY_POST=true/,
      ],
      [
        {
          MM_REGISTRY_ADDRESS: address,
          MM_REGISTRY_POST: "true",
          MM_REGISTRY_FILL: "true",
          MM_REGISTRY_INTENTS: "1",
        },
        /true or false/,
      ],
      [{ MM_REGISTRY_ADDRESS: address }, /both false/],
      [
        { MM_REGISTRY_ADDRESS: address, MM_REGISTRY_FILL: "true" },
        /needs MM_REGISTRY_POST=true/,
      ],
      [
        { MM_REGISTRY_ADDRESS: "Q1234", MM_REGISTRY_POST: "true" },
        /64-byte QRL address/,
      ],
      [
        {
          MM_REGISTRY_ADDRESS: `Q${"0".repeat(40)}`,
          MM_REGISTRY_POST: "true",
        },
        /64-byte QRL address/,
      ],
      [
        { MM_REGISTRY_ADDRESS: address, MM_REGISTRY_POST: "yes" },
        /true or false/,
      ],
      [
        {
          MM_REGISTRY_ADDRESS: address,
          MM_REGISTRY_POST: "true",
          MM_REGISTRY_MAX_GAS_PER_HOUR: "1000",
        },
        /at least 250000/,
      ],
      [
        {
          MM_REGISTRY_ADDRESS: address,
          MM_REGISTRY_POST: "true",
          MM_REGISTRY_MAX_GAS_PER_HOUR: "1e6",
        },
        /whole gas amount/,
      ],
      [
        {
          MM_REGISTRY_ADDRESS: address,
          MM_REGISTRY_POST: "true",
          MM_REGISTRY_CONFIRMATIONS: "0",
        },
        /from 1 to 64/,
      ],
      [
        {
          MM_REGISTRY_ADDRESS: address,
          MM_REGISTRY_POST: "true",
          MM_REQUEST_MODE: "true",
          MM_STATE_FILE: "/tmp/quantaswap-registry-request-state.json",
        },
        /applies to the ladder maker/,
      ],
    ];
    for (const [env, error] of cases) {
      assert.throws(() => configWith(env), error, JSON.stringify(env));
    }
  });
});
