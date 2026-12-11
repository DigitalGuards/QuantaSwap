// Live smoke test of the OrderRegistry on the QRL network pinned in
// config/protocol-v2.json. Deploys a fresh instance (no address given) or uses
// the given one, then drives post -> intent -> fill and post -> cancel from the
// funded tooling account, checks statusOf after each step, and finds every
// event by its topics with the full 64-byte maker and taker accounts.
//
// Usage, after `npm run compile` (QRL_HYPC_BIN names the Hyperion 0.4.0 hypc):
//   QRL_RPC_URL=<url> node scripts/smoke-registry-qrl.js [<registry-address>] --seed-file <path>
// or QRL_HEXSEED_FILE=<path> in place of --seed-file. The seed is never printed.
//
// On QRL 2.0 topic 0 is the 64-byte Keccak-512 hash of the event signature, an
// indexed account fills its 64-byte word, and an indexed bytes32 sits in the
// high half of its word.

require("dotenv").config();
const crypto = require("crypto");
const { Web3 } = require("@theqrl/web3");
const { loadArtifact } = require("./artifacts");
const { assertQip55Deployment, assertQip55ToolingAccount } = require("./qip55");
const { readQrlHexseed, withoutSeedFileArgs } = require("./qrl-seed");
const { assertQrlEndpoint, loadQrlProfile } = require("./qrl-profile");

const OPEN = 1n;
const CANCELLED = 2n;
const FILLED = 3n;

const rpc = process.env.QRL_RPC_URL;
const [givenAddress] = withoutSeedFileArgs();
if (!rpc) {
  console.error("usage: QRL_RPC_URL=.. node scripts/smoke-registry-qrl.js [<registry-address>] --seed-file <path>");
  process.exit(1);
}

const { abi, bytecode, deployedBytecode } = loadArtifact("qrl", "OrderRegistry");
const profile = loadQrlProfile();
const web3 = new Web3(new Web3.providers.HttpProvider(rpc));
const seed = readQrlHexseed();
const acc = web3.qrl.accounts.seedToAccount(seed);
assertQip55ToolingAccount(acc.address);
web3.qrl.accounts.wallet.add(seed);
web3.qrl.transactionConfirmationBlocks = 1;

const hex = (n) => `0x${crypto.randomBytes(n).toString("hex")}`;
const eventFragment = (name) => {
  const fragment = abi.find((item) => item.type === "event" && item.name === name);
  if (!fragment) throw new Error(`OrderRegistry has no ${name} event`);
  return fragment;
};
const eventTopic = (name) => web3.qrl.abi.encodeEventSignature(eventFragment(name));
const bytes32Topic = (value) => `${value.toLowerCase()}${"0".repeat(64)}`;
const accountTopic = (account) => `0x${account.slice(1).toLowerCase()}`;
const same = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();
const sameAccount = (a, b) => String(a).slice(1).toLowerCase() === String(b).slice(1).toLowerCase();

async function sendTx(txObj) {
  return new Promise((resolve, reject) => {
    web3.qrl
      .sendTransaction(txObj, undefined, { checkRevertBeforeSending: true })
      .on("receipt", resolve)
      .on("error", reject);
  });
}

async function main() {
  const chainId = await assertQrlEndpoint(web3, profile);
  console.log(`[smoke-registry] network: chain ${chainId}; tooling account ${acc.address.slice(0, 12)}...`);

  let address = givenAddress;
  if (!address) {
    const deploy = new web3.qrl.Contract(abi).deploy({ data: bytecode });
    const gas = (BigInt(await deploy.estimateGas({ from: acc.address })) * 12n) / 10n;
    const receipt = await sendTx({ from: acc.address, gas, data: deploy.encodeABI(), chainId });
    address = receipt.contractAddress;
    console.log(`[smoke-registry] deployed at ${address} in block ${receipt.blockNumber} (gas ${receipt.gasUsed})`);
  }
  assertQip55Deployment(address);
  const code = await web3.qrl.getCode(address);
  if (code.toLowerCase() !== deployedBytecode.toLowerCase()) {
    throw new Error("deployed runtime differs from the compiled OrderRegistry artifact");
  }
  console.log(`[smoke-registry] getCode equals the artifact (${(code.length - 2) / 2} bytes)`);

  const registry = new web3.qrl.Contract(abi, address);
  const gasUsed = {};
  const send = async (label, method) => {
    const estimated = BigInt(await method.estimateGas({ from: acc.address }));
    const receipt = await sendTx({
      from: acc.address,
      to: address,
      gas: (estimated * 12n) / 10n,
      data: method.encodeABI(),
    });
    gasUsed[label] = receipt.gasUsed;
    return receipt;
  };
  const statusOf = async (maker, orderId) => {
    const r = await registry.methods.statusOf(maker, orderId).call();
    return { status: BigInt(r.status ?? r[0]), expiresAt: BigInt(r.expiresAt ?? r[1]) };
  };
  const findOne = async (name, topics, receipt) => {
    const logs = await web3.qrl.getPastLogs({
      address,
      topics: [eventTopic(name), ...topics],
      fromBlock: BigInt(receipt.blockNumber),
      toBlock: BigInt(receipt.blockNumber),
    });
    if (logs.length !== 1) throw new Error(`expected one ${name} log by its topics, found ${logs.length}`);
    const fragment = eventFragment(name);
    const decoded = web3.qrl.abi.decodeLog(fragment.inputs, logs[0].data, logs[0].topics.slice(1));
    console.log(`[smoke-registry] ${name} found by its topics in block ${receipt.blockNumber}`);
    return decoded;
  };

  const now = Math.floor(Date.now() / 1000);
  const orderId = hex(32);
  const order = hex(800);
  const expiresAt = BigInt(now + 1800);

  // 1. post
  const posted = await send("post(800 B)", registry.methods.post(orderId, expiresAt, order));
  let st = await statusOf(acc.address, orderId);
  if (st.status !== OPEN || st.expiresAt !== expiresAt) throw new Error("statusOf after post is not Open with the expiry");
  if (!(await registry.methods.isLive(acc.address, orderId).call())) throw new Error("isLive is false after post");
  const p = await findOne("OrderPosted", [accountTopic(acc.address), bytes32Topic(orderId)], posted);
  if (!sameAccount(p.maker, acc.address)) throw new Error(`OrderPosted maker ${p.maker} lost bytes of the account`);
  if (!same(p.order, order)) throw new Error("OrderPosted payload differs");
  if (BigInt(p.expiresAt) !== expiresAt) throw new Error("OrderPosted expiry differs");
  // Namespace keys are full 64-byte accounts. Accounts that share the poster's
  // low 20 or 32 bytes, or only its high 32 bytes, must see an empty record:
  // a key truncated by QRVM-512 codegen would show the poster's order to them.
  const body = acc.address.slice(1).toLowerCase();
  const flip = (h) => h.replace(/./g, (c) => ((parseInt(c, 16) ^ 0xf).toString(16)));
  const probes = {
    "low 20 bytes shared": `Q${flip(body.slice(0, 88))}${body.slice(88)}`,
    "low 32 bytes shared": `Q${flip(body.slice(0, 64))}${body.slice(64)}`,
    "high 32 bytes shared": `Q${body.slice(0, 64)}${flip(body.slice(64))}`,
    "no byte shared": `Q${flip(body)}`,
  };
  for (const [label, probe] of Object.entries(probes)) {
    if (probe.length !== 129 || probe.slice(1).toLowerCase() === body) throw new Error(`bad probe ${label}`);
    const other = await statusOf(probe, orderId);
    if (other.status !== 0n || other.expiresAt !== 0n) throw new Error(`namespace leak: ${label} sees the poster's record`);
    if (await registry.methods.isLive(probe, orderId).call()) throw new Error(`namespace leak: ${label} isLive`);
  }
  console.log(`[smoke-registry] full 64-byte namespace keys: ${Object.keys(probes).length} near-miss accounts see nothing`);

  // 2. intent (the tooling account plays the taker)
  const intentId = hex(32);
  const intentData = hex(600);
  const proposed = await send(
    "intent(600 B)",
    registry.methods.intent(acc.address, orderId, intentId, BigInt(now + 600), intentData)
  );
  const i = await findOne("IntentPosted", [accountTopic(acc.address), bytes32Topic(orderId), accountTopic(acc.address)], proposed);
  if (!sameAccount(i.taker, acc.address) || !same(i.intentId, intentId) || !same(i.intent, intentData)) {
    throw new Error("IntentPosted fields differ");
  }
  st = await statusOf(acc.address, orderId);
  if (st.status !== OPEN) throw new Error("an intent changed the order status");

  // 3. fill
  const hashlock = hex(32);
  const fillData = hex(700);
  const filled = await send("fill(700 B)", registry.methods.fill(orderId, intentId, acc.address, hashlock, fillData));
  const f = await findOne("OrderFilled", [accountTopic(acc.address), bytes32Topic(orderId), accountTopic(acc.address)], filled);
  if (!sameAccount(f.taker, acc.address) || !same(f.intentId, intentId) || !same(f.hashlock, hashlock) || !same(f.fill, fillData)) {
    throw new Error("OrderFilled fields differ");
  }
  st = await statusOf(acc.address, orderId);
  if (st.status !== FILLED) throw new Error("statusOf after fill is not Filled");

  // 4. post + cancel
  const second = hex(32);
  await send("post(32 B)", registry.methods.post(second, expiresAt, hex(32)));
  const cancelled = await send("cancel", registry.methods.cancel(second));
  await findOne("OrderCancelled", [accountTopic(acc.address), bytes32Topic(second)], cancelled);
  st = await statusOf(acc.address, second);
  if (st.status !== CANCELLED) throw new Error("statusOf after cancel is not Cancelled");

  // 5. announce
  const endpoint = `0x${Buffer.from("https://maker.example/api/quotes").toString("hex")}`;
  const announced = await send("announce", registry.methods.announce(BigInt(now + 3600), endpoint));
  const a = await findOne("MakerEndpoint", [accountTopic(acc.address)], announced);
  if (!same(a.endpoint, endpoint)) throw new Error("MakerEndpoint payload differs");

  console.log(
    `[smoke-registry] gas: ${Object.entries(gasUsed)
      .map(([k, v]) => `${k} ${v}`)
      .join(", ")}`
  );
  console.log(`[smoke-registry] PASS: post, intent, fill, cancel and announce verified on ${address}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
