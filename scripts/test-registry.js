// Local integration tests for the hypc-compiled OrderRegistry artifact.
//
// Same discipline as scripts/test-htlcv3.js: a throwaway anvil, the exact
// EVM artifact hypc produces, every state transition driven with ethers.
// The registry holds no funds, so the properties under test are the status
// machine, the per-maker namespace, expiry, payload bounds, and the events
// clients index. Gas for each call is printed for the cost estimate.
//
// Usage: npm run test:registry   (requires anvil on PATH)

const { spawn } = require("child_process");
const path = require("path");
const { ethers } = require("ethers");
const { compileDirs } = require("./hypc");

const repoRoot = path.join(__dirname, "..");
const ANVIL_PORT = 8562;
const RPC = `http://127.0.0.1:${ANVIL_PORT}`;

const NONE = 0n;
const OPEN = 1n;
const CANCELLED = 2n;
const FILLED = 3n;
const MAX_PAYLOAD = 8192;
const MAX_ENDPOINT = 512;
const MAX_BATCH = 32;

let passed = 0;
let failed = 0;
const ok = (name) => {
  passed += 1;
  console.log(`  ok   ${name}`);
};
const fail = (name, err) => {
  failed += 1;
  console.error(`  FAIL ${name}`);
  console.error(`       ${err.message || err}`);
};
function assert(cond, msg) {
  if (!cond) throw new Error(`assertion failed: ${msg}`);
}
function assertEq(actual, expected, msg) {
  if (actual !== expected) throw new Error(`${msg}: expected ${expected}, got ${actual}`);
}

const id = () => ethers.hexlify(ethers.randomBytes(32));
const payload = (n) => ethers.hexlify(ethers.randomBytes(n));

async function main() {
  console.log("[registry] compiling with hypc");
  const artifacts = compileDirs([path.join(repoRoot, "contracts", "hyperion")], "evm");
  const artifact = artifacts.OrderRegistry;
  if (!artifact) throw new Error("missing artifact OrderRegistry");
  const iface = new ethers.Interface(artifact.abi);

  // The registry must stay ownerless, fund-free and getter-free.
  const fns = artifact.abi.filter((e) => e.type === "function");
  for (const e of fns) {
    assert(e.stateMutability !== "payable", `${e.name} is not payable`);
  }
  assert(!artifact.abi.some((e) => e.type === "receive" || e.type === "fallback"), "no receive/fallback");
  assert(
    !fns.some((e) => /owner|admin|pause|upgrade/i.test(e.name)),
    "no owner, admin, pause or upgrade surface"
  );

  console.log("[registry] starting anvil");
  const anvil = spawn("anvil", ["--port", String(ANVIL_PORT), "--silent", "--gas-limit", "30000000"], {
    stdio: "ignore",
  });
  process.on("exit", () => {
    try {
      anvil.kill();
    } catch {}
  });
  const provider = new ethers.JsonRpcProvider(RPC, undefined, {
    polling: true,
    pollingInterval: 50,
    cacheTimeout: -1,
  });
  for (let i = 0; ; i++) {
    try {
      await provider.getBlockNumber();
      break;
    } catch {
      if (i > 100) throw new Error("anvil did not come up");
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  const [alice, bob, carol] = Array.from({ length: 3 }, (_, i) =>
    ethers.HDNodeWallet.fromPhrase(
      "test test test test test test test test test test test junk",
      undefined,
      `m/44'/60'/0'/0/${i}`
    ).connect(provider)
  );

  const now = async () => (await provider.getBlock("latest")).timestamp;
  const warpTo = async (t) => {
    await provider.send("evm_setNextBlockTimestamp", [t]);
    await provider.send("evm_mine", []);
  };
  const deploy = async () => {
    const f = new ethers.ContractFactory(artifact.abi, artifact.bytecode, alice);
    const c = await f.deploy();
    await c.waitForDeployment();
    return c;
  };
  const as = (c, signer) => c.connect(signer);

  // Expect a custom-error revert by name.
  const reverts = async (promise, errorName, label) => {
    try {
      const tx = await promise;
      if (tx && tx.wait) await tx.wait();
    } catch (err) {
      const data = err?.data ?? err?.info?.error?.data ?? err?.error?.data;
      let parsed = null;
      try {
        parsed = data ? iface.parseError(data) : null;
      } catch {}
      if (parsed?.name === errorName) return;
      throw new Error(`${label}: expected ${errorName}, got ${parsed?.name ?? err.shortMessage ?? err.message}`);
    }
    throw new Error(`${label}: expected ${errorName}, but the call succeeded`);
  };
  const eventsOf = (receipt, name) =>
    receipt.logs
      .map((l) => {
        try {
          return iface.parseLog(l);
        } catch {
          return null;
        }
      })
      .filter((p) => p && p.name === name);
  const status = async (c, maker, orderId) => {
    const [s, e] = await c.statusOf(maker, orderId);
    return { s, e };
  };
  const gas = {};

  const test = async (name, fn) => {
    try {
      await fn();
      ok(name);
    } catch (err) {
      fail(name, err);
    }
  };

  const reg = await deploy();

  await test("post: Open record, event carries the exact payload, gas recorded", async () => {
    const orderId = id();
    const order = payload(800);
    const exp = BigInt((await now()) + 600);
    const r = await (await as(reg, alice).post(orderId, exp, order)).wait();
    gas.post800 = r.gasUsed;
    const [ev] = eventsOf(r, "OrderPosted");
    assert(ev, "OrderPosted emitted");
    assertEq(ev.args.maker, alice.address, "maker = caller");
    assertEq(ev.args.orderId, orderId, "orderId");
    assertEq(ev.args.expiresAt, exp, "expiresAt");
    assertEq(ev.args.order, order, "payload bytes");
    const st = await status(reg, alice.address, orderId);
    assertEq(st.s, OPEN, "status Open");
    assertEq(st.e, exp, "stored expiry");
    assert(await reg.isLive(alice.address, orderId), "isLive");
  });

  await test("post: rejects zero id, empty or oversized payload, past expiry, duplicate", async () => {
    const t = (await now()) + 600;
    await reverts(as(reg, alice).post(ethers.ZeroHash, t, "0x01"), "InvalidParams", "zero id");
    await reverts(as(reg, alice).post(id(), t, "0x"), "InvalidParams", "empty payload");
    await reverts(as(reg, alice).post(id(), t, payload(MAX_PAYLOAD + 1)), "PayloadTooLarge", "oversized");
    await reverts(as(reg, alice).post(id(), (await now()) - 1, "0x01"), "Expired", "past expiry");
    const orderId = id();
    await (await as(reg, alice).post(orderId, t, "0x01")).wait();
    await reverts(as(reg, alice).post(orderId, t + 60, "0x02"), "AlreadyExists", "duplicate");
    const big = id();
    await (await as(reg, alice).post(big, t, payload(MAX_PAYLOAD))).wait();
    assertEq((await status(reg, alice.address, big)).s, OPEN, "max-size payload accepted");
  });

  await test("namespace: the same id is independent per maker; nobody touches another maker's record", async () => {
    const orderId = id();
    const t = (await now()) + 600;
    await (await as(reg, alice).post(orderId, t, "0xaa")).wait();
    await (await as(reg, bob).post(orderId, t, "0xbb")).wait();
    // Bob's cancel and fill act only on Bob's record.
    await (await as(reg, bob).cancel(orderId)).wait();
    assertEq((await status(reg, alice.address, orderId)).s, OPEN, "alice still Open after bob's cancel");
    assertEq((await status(reg, bob.address, orderId)).s, CANCELLED, "bob's own record cancelled");
    const other = id();
    await (await as(reg, alice).post(other, t, "0xcc")).wait();
    await (await as(reg, bob).fill(other, id(), carol.address, id(), "0x01")).wait();
    assertEq((await status(reg, alice.address, other)).s, OPEN, "alice still Open after bob's fill");
    assertEq((await status(reg, bob.address, other)).s, FILLED, "bob filled only his namespace");
  });

  await test("cancel: Open -> Cancelled, never posted -> Cancelled, final after that", async () => {
    const orderId = id();
    await (await as(reg, alice).post(orderId, (await now()) + 600, "0x01")).wait();
    const r = await (await as(reg, alice).cancel(orderId)).wait();
    gas.cancel = r.gasUsed;
    assertEq(eventsOf(r, "OrderCancelled").length, 1, "OrderCancelled emitted");
    assertEq((await status(reg, alice.address, orderId)).s, CANCELLED, "Cancelled");
    assert(!(await reg.isLive(alice.address, orderId)), "not live");
    await reverts(as(reg, alice).cancel(orderId), "AlreadyFinal", "cancel twice");
    await reverts(as(reg, alice).post(orderId, (await now()) + 600, "0x01"), "AlreadyExists", "repost after cancel");

    const offChain = id();
    await (await as(reg, alice).cancel(offChain)).wait();
    assertEq((await status(reg, alice.address, offChain)).s, CANCELLED, "pre-emptive cancel");
    await reverts(
      as(reg, alice).post(offChain, (await now()) + 600, "0x01"),
      "AlreadyExists",
      "post after pre-emptive cancel"
    );
    await reverts(as(reg, alice).fill(offChain, id(), carol.address, id(), "0x01"), "AlreadyFinal", "fill after pre-emptive cancel");
    await reverts(as(reg, alice).cancel(ethers.ZeroHash), "InvalidParams", "zero id");
  });

  await test("intent: needs an Open, unexpired order and a future intent expiry; changes no state", async () => {
    const orderId = id();
    const t = (await now()) + 600;
    await (await as(reg, alice).post(orderId, t, "0x01")).wait();
    const intentId = id();
    const data = payload(600);
    const r = await (await as(reg, carol).intent(alice.address, orderId, intentId, t, data)).wait();
    gas.intent600 = r.gasUsed;
    const [ev] = eventsOf(r, "IntentPosted");
    assertEq(ev.args.maker, alice.address, "maker");
    assertEq(ev.args.taker, carol.address, "taker = caller");
    assertEq(ev.args.intentId, intentId, "intentId");
    assertEq(ev.args.intent, data, "payload");
    assertEq((await status(reg, alice.address, orderId)).s, OPEN, "intent reserves nothing");
    await reverts(
      as(reg, carol).intent(alice.address, orderId, id(), (await now()) - 1, "0x01"),
      "Expired",
      "expired intent"
    );
    await reverts(as(reg, carol).intent(ethers.ZeroAddress, orderId, id(), t, "0x01"), "InvalidParams", "zero maker");
    await reverts(as(reg, carol).intent(alice.address, orderId, ethers.ZeroHash, t, "0x01"), "InvalidParams", "zero id");
    // A zero order id can never be Open; the call names the bad parameter
    // before it reads any record.
    await reverts(
      as(reg, carol).intent(alice.address, ethers.ZeroHash, id(), t, "0x01"),
      "InvalidParams",
      "zero order id"
    );
    await reverts(as(reg, carol).intent(alice.address, orderId, id(), t, "0x"), "InvalidParams", "empty");
    await reverts(
      as(reg, carol).intent(alice.address, orderId, id(), t, payload(MAX_PAYLOAD + 1)),
      "PayloadTooLarge",
      "oversized"
    );
    await reverts(as(reg, carol).intent(alice.address, id(), id(), t, "0x01"), "NotOpen", "never posted");
    await reverts(as(reg, carol).intent(bob.address, orderId, id(), t, "0x01"), "NotOpen", "wrong maker namespace");
  });

  await test("fill: one per order, binds the hashlock, then intent/cancel/fill all refuse", async () => {
    const orderId = id();
    const t = (await now()) + 600;
    await (await as(reg, alice).post(orderId, t, "0x01")).wait();
    const intentId = id();
    const hashlock = id();
    const fillData = payload(700);
    const r = await (await as(reg, alice).fill(orderId, intentId, carol.address, hashlock, fillData)).wait();
    gas.fill700 = r.gasUsed;
    const [ev] = eventsOf(r, "OrderFilled");
    assertEq(ev.args.maker, alice.address, "maker");
    assertEq(ev.args.taker, carol.address, "the fill names its taker");
    assertEq(ev.args.intentId, intentId, "intentId");
    assertEq(ev.args.hashlock, hashlock, "hashlock");
    // Named fillData: a field called `fill` would hit ethers Result.fill().
    assertEq(ev.args.fillData, fillData, "payload by name");
    assertEq(typeof ev.args.fill, "function", "Result.fill stays the array method");
    assertEq((await status(reg, alice.address, orderId)).s, FILLED, "Filled");
    await reverts(as(reg, alice).fill(orderId, id(), carol.address, id(), "0x01"), "AlreadyFinal", "second fill");
    await reverts(as(reg, alice).cancel(orderId), "AlreadyFinal", "cancel after fill");
    await reverts(as(reg, carol).intent(alice.address, orderId, id(), t, "0x01"), "NotOpen", "intent after fill");
    for (const [o, i, h, d, label] of [
      [ethers.ZeroHash, id(), id(), "0x01", "zero order"],
      [id(), ethers.ZeroHash, id(), "0x01", "zero intent"],
      [id(), id(), ethers.ZeroHash, "0x01", "zero hashlock"],
      [id(), id(), id(), "0x", "empty fill"],
    ]) {
      await reverts(as(reg, alice).fill(o, i, carol.address, h, d), "InvalidParams", label);
    }
    await reverts(as(reg, alice).fill(id(), id(), ethers.ZeroAddress, id(), "0x01"), "InvalidParams", "zero taker");
    await reverts(as(reg, alice).fill(id(), id(), carol.address, id(), payload(MAX_PAYLOAD + 1)), "PayloadTooLarge", "oversized");
    const offChain = id();
    await (await as(reg, alice).fill(offChain, id(), carol.address, id(), "0x01")).wait();
    assertEq((await status(reg, alice.address, offChain)).s, FILLED, "fill of an order published elsewhere");
  });

  await test("expiry: an Open order past expiresAt is not live, takes no intent and no fill, can be cancelled", async () => {
    const orderId = id();
    const exp = (await now()) + 120;
    await (await as(reg, alice).post(orderId, exp, "0x01")).wait();
    await warpTo(exp);
    assert(!(await reg.isLive(alice.address, orderId)), "not live at expiresAt");
    assertEq((await status(reg, alice.address, orderId)).s, OPEN, "raw status stays Open");
    await reverts(
      as(reg, carol).intent(alice.address, orderId, id(), exp + 600, "0x01"),
      "Expired",
      "intent on expired order"
    );
    await reverts(as(reg, alice).fill(orderId, id(), carol.address, id(), "0x01"), "Expired", "fill on expired order");
    await (await as(reg, alice).cancel(orderId)).wait();
    assertEq((await status(reg, alice.address, orderId)).s, CANCELLED, "expired order can still be cancelled");
  });

  await test("postMany: one Open record and one OrderPosted per order, in order, gas recorded", async () => {
    assertEq(await reg.MAX_BATCH(), BigInt(MAX_BATCH), "MAX_BATCH");
    const t = (await now()) + 600;
    const ids = Array.from({ length: 20 }, id);
    const exps = ids.map((_, i) => BigInt(t + i));
    const orders = ids.map(() => payload(800));
    const r = await (await as(reg, alice).postMany(ids, exps, orders)).wait();
    gas.postMany20 = r.gasUsed;
    const evs = eventsOf(r, "OrderPosted");
    assertEq(evs.length, 20, "one event per order");
    for (let i = 0; i < 20; i++) {
      assertEq(evs[i].args.maker, alice.address, `maker ${i}`);
      assertEq(evs[i].args.orderId, ids[i], `orderId ${i}`);
      assertEq(evs[i].args.expiresAt, exps[i], `expiresAt ${i}`);
      assertEq(evs[i].args.order, orders[i], `payload ${i}`);
      const st = await status(reg, alice.address, ids[i]);
      assertEq(st.s, OPEN, `status ${i}`);
      assertEq(st.e, exps[i], `stored expiry ${i}`);
    }
    const one = await (await as(reg, alice).postMany([id()], [BigInt(t)], [payload(800)])).wait();
    gas.postMany1 = one.gasUsed;
  });

  await test("postMany: rejects empty, over MAX_BATCH and unequal lengths", async () => {
    const t = BigInt((await now()) + 600);
    await reverts(as(reg, alice).postMany([], [], []), "InvalidParams", "empty");
    const over = Array.from({ length: MAX_BATCH + 1 }, id);
    await reverts(
      as(reg, alice).postMany(over, over.map(() => t), over.map(() => "0x01")),
      "InvalidParams",
      "over MAX_BATCH"
    );
    await reverts(as(reg, alice).postMany([id(), id()], [t], ["0x01", "0x02"]), "InvalidParams", "short expiries");
    await reverts(as(reg, alice).postMany([id(), id()], [t, t], ["0x01"]), "InvalidParams", "short payloads");
    const full = Array.from({ length: MAX_BATCH }, id);
    const r = await (await as(reg, alice).postMany(full, full.map(() => t), full.map(() => "0x01"))).wait();
    assertEq(eventsOf(r, "OrderPosted").length, MAX_BATCH, "a full batch of MAX_BATCH is accepted");
  });

  await test("postMany: all or nothing, with the single call's errors per order", async () => {
    const t = (await now()) + 600;
    const taken = id();
    await (await as(reg, alice).post(taken, t, "0x01")).wait();
    const fresh = [id(), id()];
    const exp = BigInt(t);
    const cases = [
      [[fresh[0], taken], [exp, exp], ["0x01", "0x02"], "AlreadyExists", "duplicate of a posted id"],
      [[fresh[0], fresh[0]], [exp, exp], ["0x01", "0x02"], "AlreadyExists", "same id twice in one batch"],
      [[fresh[0], ethers.ZeroHash], [exp, exp], ["0x01", "0x02"], "InvalidParams", "zero id"],
      [[fresh[0], fresh[1]], [exp, exp], ["0x01", "0x"], "InvalidParams", "empty payload"],
      [[fresh[0], fresh[1]], [exp, exp], ["0x01", payload(MAX_PAYLOAD + 1)], "PayloadTooLarge", "oversized payload"],
      [[fresh[0], fresh[1]], [exp, BigInt((await now()) - 1)], ["0x01", "0x02"], "Expired", "past expiry"],
    ];
    for (const [ids, exps, orders, error, label] of cases) {
      await reverts(as(reg, alice).postMany(ids, exps, orders), error, label);
      for (const orderId of fresh) {
        assertEq((await status(reg, alice.address, orderId)).s, NONE, `${label}: nothing recorded`);
      }
    }
  });

  await test("postMany: namespaced per caller like post", async () => {
    const t = BigInt((await now()) + 600);
    const shared = id();
    await (await as(reg, alice).postMany([shared], [t], ["0xaa"])).wait();
    await (await as(reg, bob).postMany([shared], [t], ["0xbb"])).wait();
    assertEq((await status(reg, alice.address, shared)).s, OPEN, "alice Open");
    assertEq((await status(reg, bob.address, shared)).s, OPEN, "bob Open, independent");
  });

  await test("cancelMany: one Cancelled record and one OrderCancelled per id, gas recorded", async () => {
    const t = BigInt((await now()) + 600);
    const ids = Array.from({ length: 20 }, id);
    await (await as(reg, alice).postMany(ids, ids.map(() => t), ids.map(() => "0x01"))).wait();
    const r = await (await as(reg, alice).cancelMany(ids)).wait();
    gas.cancelMany20 = r.gasUsed;
    const evs = eventsOf(r, "OrderCancelled");
    assertEq(evs.length, 20, "one event per id");
    for (let i = 0; i < 20; i++) {
      assertEq(evs[i].args.maker, alice.address, `maker ${i}`);
      assertEq(evs[i].args.orderId, ids[i], `orderId ${i}`);
      assertEq((await status(reg, alice.address, ids[i])).s, CANCELLED, `status ${i}`);
    }
    const unposted = id();
    await (await as(reg, alice).cancelMany([unposted])).wait();
    assertEq((await status(reg, alice.address, unposted)).s, CANCELLED, "pre-emptive cancel of an unposted id");
  });

  await test("cancelMany: rejects empty and over MAX_BATCH; all or nothing", async () => {
    await reverts(as(reg, alice).cancelMany([]), "InvalidParams", "empty");
    await reverts(
      as(reg, alice).cancelMany(Array.from({ length: MAX_BATCH + 1 }, id)),
      "InvalidParams",
      "over MAX_BATCH"
    );
    const t = (await now()) + 600;
    const open = id();
    const done = id();
    await (await as(reg, alice).post(open, t, "0x01")).wait();
    await (await as(reg, alice).cancel(done)).wait();
    await reverts(as(reg, alice).cancelMany([open, done]), "AlreadyFinal", "already cancelled id");
    await reverts(as(reg, alice).cancelMany([open, ethers.ZeroHash]), "InvalidParams", "zero id");
    await reverts(as(reg, alice).cancelMany([open, open]), "AlreadyFinal", "same id twice in one batch");
    assertEq((await status(reg, alice.address, open)).s, OPEN, "the open order stays Open after each revert");
  });

  await test("announce: event per call, bounded size, empty allowed (withdraw)", async () => {
    const endpoint = ethers.hexlify(ethers.toUtf8Bytes("https://maker.example/api/quotes"));
    const t = (await now()) + 86400;
    const r = await (await as(reg, bob).announce(t, endpoint)).wait();
    gas.announce = r.gasUsed;
    const [ev] = eventsOf(r, "MakerEndpoint");
    assertEq(ev.args.maker, bob.address, "maker");
    assertEq(ev.args.endpoint, endpoint, "endpoint");
    await (await as(reg, bob).announce(0, "0x")).wait();
    await reverts(as(reg, bob).announce(t, payload(MAX_ENDPOINT + 1)), "PayloadTooLarge", "oversized endpoint");
  });

  await test("no value: a plain transfer to the registry reverts", async () => {
    let threw = false;
    try {
      await (await alice.sendTransaction({ to: await reg.getAddress(), value: 1n })).wait();
    } catch {
      threw = true;
    }
    assert(threw, "transfer reverted");
    assertEq(await provider.getBalance(await reg.getAddress()), 0n, "balance stays 0");
  });

  console.log(
    `[registry] gas: post(800 B) ${gas.post800}, intent(600 B) ${gas.intent600}, fill(700 B) ${gas.fill700}, ` +
      `cancel ${gas.cancel}, announce ${gas.announce}`
  );
  console.log(
    `[registry] gas: postMany(20 x 800 B) ${gas.postMany20} (${gas.postMany20 / 20n} per order), ` +
      `postMany(1 x 800 B) ${gas.postMany1}, cancelMany(20) ${gas.cancelMany20} (${gas.cancelMany20 / 20n} per id)`
  );
  console.log(`[registry] ${passed} passed, ${failed} failed`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
