// Exercise the exact QRVM runtime, ABI and reader used in the network smoke.
// No provider, signing credentials or chain access.
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { Web3 } = require("@theqrl/web3");
const { loadArtifact } = require("./artifacts");
const {
  buildOrder, buildIntent, buildFill, fillIssuedAt, loadEncoders, verifyRoundTrip,
} = require("./smoke-registry-qrl");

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
    const input = [runtime, ...calls.map(([at, from, method]) =>
      `${at} ${from.slice(1)} ${method.encodeABI()}`)].join("\n") + "\n";
    const lines = execFileSync(host, [], { input, encoding: "utf8" }).trim().split("\n");
    assert.equal(lines.length, calls.length);
    return lines.map((line, index) => {
      const [data, ...topics] = line.split(" ");
      return { log: { data, topics }, at: calls[index][0] };
    });
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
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
    return runQrvm(deployedBytecode, [
      [start, maker, registry.methods.post(order.orderId, BigInt(order.terms.expiresAt), hex(order))],
      [start + 120, taker, registry.methods.intent(
        maker, order.orderId, intent.intentId, BigInt(intent.terms.expiresAt), hex(intent),
      )],
      [start + 180, maker, registry.methods.fill(
        order.orderId, intent.intentId, taker, fill.terms.hashlock, hex(fill),
      )],
    ]);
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
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
