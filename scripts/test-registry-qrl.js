// Exercise the exact QRVM runtime, ABI and reader used in the network smoke.
// No provider, signing credentials or chain access.
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { Web3 } = require("@theqrl/web3");
const { loadArtifact } = require("./artifacts");
const {
  buildOrder, buildIntent, buildFill, fillIssuedAt, loadEncoders, verifyRoundTrip,
} = require("./smoke-registry-qrl");

/** The LP kit's own calldata encoders and QRL selectors (marketmaker/dist). */
async function loadKit() {
  const dist = path.join(__dirname, "..", "marketmaker", "dist");
  try {
    const calls = await import(pathToFileURL(path.join(dist, "registry-calls.js")).href);
    const qrvm = await import(pathToFileURL(path.join(dist, "qrvmHtlc.js")).href);
    return { calls, qrvm };
  } catch (error) {
    throw new Error(`cannot load the kit encoders in marketmaker/dist: run npm ci && npm run build in marketmaker/ first (${error.message})`);
  }
}

function runQrvm(runtime, calls) {
  const workspace = path.join(__dirname, "..", "..");
  const hyperion = process.env.HYPERION_SOURCE_ROOT || path.join(workspace, "hyperion");
  const library = path.resolve(process.env.QRVMONE_LIBRARY ||
    path.join(workspace, "qrvmone", "build", "lib", "libqrvmone.so.0.11.0"));
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "quantaswap-registry-"));
  try {
    const host = path.join(temp, "registry-host");
    execFileSync(process.env.CXX || "c++", [
      "-std=c++20", "-I", path.join(hyperion, "test"),
      path.join(__dirname, "registry-host.cpp"), library,
      `-Wl,-rpath,${path.dirname(library)}`, "-o", host,
    ], { stdio: "inherit" });
    // A call is a web3 method or raw calldata (the kit's own encoding).
    const input = [runtime, ...calls.map(([at, from, method]) =>
      `${at} ${from.slice(1)} ${typeof method === "string" ? method : method.encodeABI()}`)].join("\n") + "\n";
    const lines = execFileSync(host, [], { input, encoding: "utf8" }).trim().split("\n");
    assert.equal(lines.length, calls.length);
    return lines.map((line, index) => {
      const at = calls[index][0];
      if (line.startsWith("REVERT ")) return { reverted: line.slice(7), logs: [], at };
      const logs = line.split(" ; ").map((entry) => {
        const [data, ...topics] = entry.split(" ");
        return { data, topics };
      });
      return { log: logs[0], logs, at };
    });
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

/** post, intent and fill each succeed with exactly one registry log. */
function oneLogEach(results) {
  for (const result of results) {
    assert.equal(result.reverted, undefined, `call at ${result.at} reverted`);
    assert.equal(result.logs.length, 1, `call at ${result.at} emitted ${result.logs.length} logs`);
  }
  return results;
}

async function main() {
  const enc = await loadEncoders();
  const { abi, deployedBytecode } = loadArtifact("qrl", "OrderRegistry");
  const web3 = new Web3();
  const registry = new web3.qrl.Contract(abi);
  const maker = `Q${"11".repeat(64)}`;
  const taker = `Q${"22".repeat(64)}`;
  const start = 1_800_000_000;
  const order = buildOrder(enc, {
    makerQrl: maker, nonce: `0x${"ab".repeat(32)}`, issuedAt: start, expiresAt: start + 1800,
  });
  function exercise(lifetime, fillAt = start + 130) {
    const intent = buildIntent(enc, {
      order, takerQrl: taker, issuedAt: start + 60, expiresAt: start + 60 + lifetime,
    });
    const fill = buildFill(enc, { order, intent, issuedAt: fillAt, respondBy: start + 900 });
    const hex = (message) => `0x${message.bytes.toString("hex")}`;
    return oneLogEach(runQrvm(deployedBytecode, [
      [start, maker, registry.methods.post(order.orderId, BigInt(order.terms.expiresAt), hex(order))],
      [start + 120, taker, registry.methods.intent(
        maker, order.orderId, intent.intentId, BigInt(intent.terms.expiresAt), hex(intent),
      )],
      [start + 180, maker, registry.methods.fill(
        order.orderId, intent.intentId, taker, fill.terms.hashlock, hex(fill),
      )],
    ]));
  }
  const logs = exercise(100);
  console.log("[registry] QRVM emitted the post, intent and fill");
  verifyRoundTrip(enc, logs);
  console.log("[registry] book reader accepted the 100-second intent and checked the fill against both records");
  const tooLong = exercise(600);
  assert.throws(() => verifyRoundTrip(enc, tooLong), /intent lifetime exceeds 120 seconds/);
  console.log("[registry] book reader rejected the legacy 600-second intent");
  // A fill issued once the intent expired fails the reader, so the network
  // smoke takes its fill time as soon as the intent is mined, and stops with
  // a clear message when a slow block already used up the window.
  assert.throws(
    () => verifyRoundTrip(enc, exercise(100, start + 160)),
    /fill issuance falls outside the intent validity window/,
  );
  const window = buildIntent(enc, {
    order, takerQrl: taker, issuedAt: start + 60, expiresAt: start + 180,
  });
  assert.equal(fillIssuedAt(window, start + 120), start + 120);
  assert.equal(fillIssuedAt(window, start + 59), start + 60);
  assert.throws(() => fillIssuedAt(window, start + 180), /intent window passed.*retry/);
  console.log("[registry] the smoke issues its fill inside the intent window or stops early");

  // Batches on the QRL runtime, sent with the kit's own calldata.
  const kit = await loadKit();
  const hexOf = (bytes) => `0x${Buffer.from(bytes).toString("hex")}`;
  const batchOrders = Array.from({ length: 20 }, (_, index) => buildOrder(enc, {
    makerQrl: maker,
    nonce: `0x${(index + 1).toString(16).padStart(64, "0")}`,
    issuedAt: start,
    expiresAt: start + 1800 + index,
  }));
  const items = batchOrders.map((entry) => ({
    orderId: entry.orderId, expiresAt: Number(entry.terms.expiresAt), order: entry.bytes,
  }));
  const ids = items.map((item) => item.orderId);
  const postManyOf = (list) => kit.calls.encodeRegistryPostMany(list);
  assert.equal(
    postManyOf(items),
    registry.methods.postMany(ids, items.map((item) => BigInt(item.expiresAt)), items.map((item) => hexOf(item.order))).encodeABI(),
    "kit postMany calldata equals the ABI coder's",
  );
  assert.equal(
    kit.calls.encodeRegistryCancelMany(ids),
    registry.methods.cancelMany(ids).encodeABI(),
    "kit cancelMany calldata equals the ABI coder's",
  );
  assert.throws(() => postManyOf([]), /1 to 32/);
  assert.throws(() => kit.calls.encodeRegistryCancelMany(Array.from({ length: 33 }, () => ids[0])), /1 to 32/);
  console.log("[registry] kit postMany and cancelMany calldata equal the QRL ABI coder's");
  const digest = kit.calls.runtimeDigest(deployedBytecode);
  assert.ok(
    kit.calls.KNOWN_REGISTRY_RUNTIME_SHA256.includes(digest) &&
      kit.calls.BATCH_REGISTRY_RUNTIME_SHA256.includes(digest),
    `the kit does not know the compiled OrderRegistry runtime ${digest}: add it to marketmaker/src/registry-calls.ts`,
  );
  console.log(`[registry] the kit knows the compiled runtime ${digest} as a batch registry`);

  const errorOf = (name) => kit.qrvm.qrvmSelector(`${name}()`);
  const over = Array.from({ length: 33 }, (_, index) => `0x${(index + 1).toString(16).padStart(64, "0")}`);
  const [single, refused, batch, cancelled, cancelAgain, tooMany, uneven] = runQrvm(deployedBytecode, [
    [start, maker, registry.methods.post(ids[0], BigInt(items[0].expiresAt), hexOf(items[0].order))],
    [start + 60, maker, postManyOf(items)],
    [start + 120, maker, postManyOf(items.slice(1))],
    [start + 180, maker, kit.calls.encodeRegistryCancelMany(ids)],
    [start + 240, maker, kit.calls.encodeRegistryCancelMany([ids[0]])],
    [start + 300, maker, registry.methods.postMany(over, over.map(() => BigInt(start + 1800)), over.map(() => "0x01"))],
    [start + 360, maker, registry.methods.postMany([ids[0], ids[1]], [BigInt(start + 1800)], ["0x01", "0x02"])],
  ]);
  assert.equal(single.logs.length, 1);
  assert.equal(refused.reverted, errorOf("AlreadyExists"), "a batch holding a posted id reverts whole");
  assert.equal(batch.logs.length, 19, "the rest posts after the refused batch: it left nothing behind");
  batch.logs.forEach((log, index) => {
    const event = enc.reader.decodeRegistryLog(log);
    assert.equal(event.kind, "OrderPosted");
    const order = enc.reader.verifyOrderPosted(event, enc.bookRegistryPolicy, batch.at);
    assert.equal(order.orderId, ids[index + 1], `batch order ${index + 1} in order`);
  });
  assert.equal(cancelled.logs.length, 20);
  cancelled.logs.forEach((log, index) => {
    const event = enc.reader.decodeRegistryLog(log);
    assert.equal(event.kind, "OrderCancelled");
    assert.equal(event.orderId, ids[index], `cancel ${index} in order`);
  });
  assert.equal(cancelAgain.reverted, errorOf("AlreadyFinal"));
  assert.equal(tooMany.reverted, errorOf("InvalidParams"), "33 orders exceed MAX_BATCH");
  assert.equal(uneven.reverted, errorOf("InvalidParams"), "unequal array lengths");
  console.log("[registry] QRVM ran postMany and cancelMany from kit calldata; the book reader accepted all 19 orders in order");
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
