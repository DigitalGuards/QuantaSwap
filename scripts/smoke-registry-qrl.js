// Live smoke test of the OrderRegistry on the QRL network pinned in
// config/protocol-v2.json. Deploys a fresh instance (no address given) or uses
// the given one, then drives post -> intent -> fill and post -> cancel, checks
// statusOf after each step, and finds every event by its topics with the full
// 64-byte maker and taker accounts.
//
// The payloads are real: unsigned canonical OrderV2, FillIntentV2 and FillV2
// bytes built by the order book's own encoders (server/dist), with the maker
// and taker accounts that send the transactions. The ids follow the reader
// rules in docs/ORDER_REGISTRY.md (orderId from the maker account and order
// nonce, intentId = the intent digest), and every event is checked against its
// payload the way a reader must. Gas used per call is printed with the payload
// size, for docs/DEPLOYMENTS.md.
//
// Usage, after `npm run compile` (QRL_HYPC_BIN names the Hyperion 0.4.0 hypc)
// and `npm ci && npm run build` in server/:
//   QRL_RPC_URL=<url> node scripts/smoke-registry-qrl.js [<registry-address>] \
//     --seed-file <maker seed path> --taker-seed-file <taker seed path>
// or QRL_HEXSEED_FILE / QRL_TAKER_HEXSEED_FILE in place of the flags. The maker
// account deploys, posts, fills, cancels and announces; the taker account, a
// different funded account, sends intent(). Seeds are never printed.
//
// On QRL 2.0 topic 0 is the 64-byte Keccak-512 hash of the event signature, an
// indexed account fills its 64-byte word, and an indexed bytes32 sits in the
// high half of its word.

require("dotenv").config();
const crypto = require("crypto");
const path = require("path");
const { pathToFileURL } = require("url");
const { Web3 } = require("@theqrl/web3");
const { loadArtifact } = require("./artifacts");
const { assertQip55Deployment, assertQip55ToolingAccount } = require("./qip55");
const { readQrlHexseed, withoutSeedFileArgs } = require("./qrl-seed");
const { assertQrlEndpoint, loadQrlProfile } = require("./qrl-profile");

const OPEN = 1n;
const CANCELLED = 2n;
const FILLED = 3n;
const MESSAGE_PREFIX = "QuantaSwap Protocol V2\0";
const SCHEME = "qrl-sign-message-v2";
// The smoke never touches Sepolia; these stand in for the Ethereum accounts at
// their real length, so the payload sizes are the real ones.
const PLACEHOLDER_MAKER_ETH = `eip155:11155111:0x${"1".repeat(40)}`;
const PLACEHOLDER_TAKER_ETH = `eip155:11155111:0x${"2".repeat(40)}`;

const rand32 = () => `0x${crypto.randomBytes(32).toString("hex")}`;
const sha256Hex = (bytes) => `0x${crypto.createHash("sha256").update(bytes).digest("hex")}`;
const toHex = (bytes) => `0x${Buffer.from(bytes).toString("hex")}`;
const fromHex = (hex) => Buffer.from(String(hex).replace(/^0x/, ""), "hex");
/** The lowercase Q spelling portable V2 signs. */
const wireAccount = (account) => `Q${String(account).slice(1).toLowerCase()}`;
const same = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();
const sameAccount = (a, b) => String(a).slice(1).toLowerCase() === String(b).slice(1).toLowerCase();

/** The order book's compiled encoders. They read config/protocol-v2.json when
 *  they load, so payloads carry the pinned deployment domain. */
async function loadEncoders() {
  const dist = path.join(__dirname, "..", "server", "dist");
  try {
    const signing = await import(pathToFileURL(path.join(dist, "order-signing.js")).href);
    const wire = await import(pathToFileURL(path.join(dist, "protocol-v2-wire.js")).href);
    wire.assertV2Deployment();
    return { signing, wire };
  } catch (error) {
    throw new Error(`cannot load the encoders in server/dist: run npm ci && npm run build in server/ first (${error.message})`);
  }
}

/** Canonical bytes of an OrderV2 / FillIntentV2 / FillV2 message. */
function canonicalBytes({ signing }, primaryType, terms) {
  const build = {
    OrderV2: signing.buildOrderV1Payload,
    FillIntentV2: signing.buildFillIntentV1Payload,
    FillV2: signing.buildFillV1Payload,
  }[primaryType];
  return Buffer.from(signing.protocolMessageBytes(build(terms, SCHEME)));
}

/** Decode payload bytes as a reader does: the exact prefix, the expected type,
 *  and a re-encoding that reproduces the bytes (which also pins the domain). */
function decodeCanonical(enc, primaryType, bytes) {
  const text = Buffer.from(bytes).toString("utf8");
  if (!text.startsWith(MESSAGE_PREFIX)) throw new Error(`${primaryType} payload lacks the protocol prefix`);
  const [version, type, , values] = JSON.parse(text.slice(MESSAGE_PREFIX.length));
  if (version !== "2" || type !== primaryType) throw new Error(`payload is not a ${primaryType}`);
  const message = Object.fromEntries(values);
  if (!canonicalBytes(enc, primaryType, message).equals(Buffer.from(bytes))) {
    throw new Error(`${primaryType} payload is not canonical for this deployment`);
  }
  return message;
}

function buildOrder(enc, { makerQrl, nonce, expiresAt, issuedAt }) {
  const { signing, wire } = enc;
  const terms = {
    direction: "eth->qrl",
    asset: "ETH",
    fromAmount: "50000000000000000",
    toAmount: "100000000000000000000",
    makerEthAccount: PLACEHOLDER_MAKER_ETH,
    makerQrlAccount: wireAccount(makerQrl),
    visibility: "public",
    allowedTakerEth: "",
    allowedTakerQrl: "",
    prelocked: false,
    hashlock: `0x${"00".repeat(32)}`,
    initiatorTimeout: "0",
    issuedAt: String(issuedAt),
    expiresAt: String(expiresAt),
    nonce,
    makerTokenCommitment: signing.computeMakerTokenCommitment(rand32().slice(2)),
    shareTokenCommitment: `0x${"00".repeat(32)}`,
    ...wire.ORDER_V2_DEPLOYMENT,
  };
  const bytes = canonicalBytes(enc, "OrderV2", terms);
  return {
    terms,
    bytes,
    orderId: `0x${signing.deriveOrderV2Id(terms.makerQrlAccount, nonce)}`,
    orderDigest: signing.orderDigest(terms),
  };
}

function buildIntent(enc, { order, takerQrl, issuedAt, expiresAt }) {
  const { signing, wire } = enc;
  const requestNonce = rand32();
  const terms = {
    orderDigest: order.orderDigest,
    requestNonce,
    takerEthAccount: PLACEHOLDER_TAKER_ETH,
    takerQrlAccount: wireAccount(takerQrl),
    releaseCommitment: signing.computeReleaseCommitment(order.orderDigest, requestNonce, rand32()),
    issuedAt: String(issuedAt),
    expiresAt: String(expiresAt),
    ...wire.ORDER_V2_DEPLOYMENT,
  };
  const bytes = canonicalBytes(enc, "FillIntentV2", terms);
  const intentId = signing.intentDigest(terms);
  if (intentId !== sha256Hex(bytes)) throw new Error("intent digest is not the SHA-256 of its canonical bytes");
  return { terms, bytes, intentId };
}

function buildFill(enc, { order, intent, issuedAt, respondBy }) {
  const { wire } = enc;
  const terms = {
    orderDigest: order.orderDigest,
    orderNonce: order.terms.nonce,
    intentDigest: intent.intentId,
    fillNonce: rand32(),
    takerEthAccount: intent.terms.takerEthAccount,
    takerQrlAccount: intent.terms.takerQrlAccount,
    releaseCommitment: intent.terms.releaseCommitment,
    hashlock: rand32(),
    initiatorTimeout: String(issuedAt + 7200),
    responderTimeout: String(issuedAt + 3600),
    issuedAt: String(issuedAt),
    respondBy: String(respondBy),
    ...wire.ORDER_V2_DEPLOYMENT,
  };
  return { terms, bytes: canonicalBytes(enc, "FillV2", terms) };
}

// The mandatory reader checks of docs/ORDER_REGISTRY.md, applied to decoded
// events. Each throws on the first mismatch.
function checkOrderPosted(enc, ev) {
  const order = decodeCanonical(enc, "OrderV2", fromHex(ev.order));
  if (!sameAccount(order.makerQrlAccount, ev.maker)) throw new Error("OrderV2 maker is not the poster");
  if (!same(`0x${enc.signing.deriveOrderV2Id(order.makerQrlAccount, order.nonce)}`, ev.orderId)) {
    throw new Error("orderId is not derived from the OrderV2 maker and nonce");
  }
  if (BigInt(order.expiresAt) !== BigInt(ev.expiresAt)) throw new Error("OrderPosted expiresAt differs from the OrderV2 expiry");
  return order;
}

function checkIntentPosted(enc, ev, orderBytes) {
  const intent = decodeCanonical(enc, "FillIntentV2", fromHex(ev.intent));
  if (!sameAccount(intent.takerQrlAccount, ev.taker)) throw new Error("FillIntentV2 taker is not the poster");
  if (!same(sha256Hex(fromHex(ev.intent)), ev.intentId)) throw new Error("intentId is not the intent digest");
  if (BigInt(intent.expiresAt) !== BigInt(ev.expiresAt)) throw new Error("IntentPosted expiresAt differs from the payload");
  if (!same(intent.orderDigest, sha256Hex(orderBytes))) throw new Error("FillIntentV2 names another order");
  return intent;
}

function checkOrderFilled(enc, ev, { orderBytes, order, intentBytes, intent, blockTimestamp }) {
  const fill = decodeCanonical(enc, "FillV2", fromHex(ev.fillData));
  if (!sameAccount(fill.takerQrlAccount, ev.taker)) throw new Error("OrderFilled taker differs from the FillV2 taker");
  if (!same(fill.intentDigest, ev.intentId)) throw new Error("OrderFilled intentId differs from the FillV2 intent digest");
  if (!same(fill.hashlock, ev.hashlock)) throw new Error("OrderFilled hashlock differs from the FillV2 hashlock");
  if (!same(`0x${enc.signing.deriveOrderV2Id(wireAccount(ev.maker), fill.orderNonce)}`, ev.orderId)) {
    throw new Error("orderId is not derived from the filling maker and the FillV2 order nonce");
  }
  if (orderBytes && !same(fill.orderDigest, sha256Hex(orderBytes))) throw new Error("FillV2 names another order");
  if (order && BigInt(fill.respondBy) > BigInt(order.expiresAt)) throw new Error("FillV2 respondBy is after the order's expiry");
  if (intentBytes) {
    if (!same(fill.intentDigest, sha256Hex(intentBytes))) throw new Error("FillV2 names another intent");
    if (!sameAccount(fill.takerQrlAccount, intent.takerQrlAccount)) throw new Error("FillV2 taker differs from the intent's taker");
    if (!same(fill.releaseCommitment, intent.releaseCommitment)) throw new Error("FillV2 release commitment differs from the intent's");
  }
  if (BigInt(blockTimestamp) >= BigInt(fill.respondBy)) throw new Error("OrderFilled landed at or after the FillV2 respondBy");
  return fill;
}

/** `--taker-seed-file <path>` or QRL_TAKER_HEXSEED_FILE, read with the same
 *  rules as the maker seed. */
function readTakerHexseed(argv = process.argv.slice(2), env = process.env) {
  const flag = argv.indexOf("--taker-seed-file");
  const fromArg = flag === -1 ? undefined : argv[flag + 1];
  if (flag !== -1 && (!fromArg || fromArg.startsWith("--"))) throw new Error("--taker-seed-file needs a path");
  const fromEnv = env.QRL_TAKER_HEXSEED_FILE || undefined;
  if (fromArg && fromEnv) throw new Error("name the taker seed file once, with --taker-seed-file or with QRL_TAKER_HEXSEED_FILE");
  const file = fromArg ?? fromEnv;
  if (!file) throw new Error("a taker seed file is required: --taker-seed-file <path> or QRL_TAKER_HEXSEED_FILE=<path>");
  return readQrlHexseed(["--seed-file", file], {});
}

function withoutTakerSeedFileArgs(argv) {
  const flag = argv.indexOf("--taker-seed-file");
  return flag === -1 ? argv : [...argv.slice(0, flag), ...argv.slice(flag + 2)];
}

async function main() {
  const rpc = process.env.QRL_RPC_URL;
  const argv = process.argv.slice(2);
  const [givenAddress] = withoutSeedFileArgs(withoutTakerSeedFileArgs(argv));
  if (!rpc) {
    console.error(
      "usage: QRL_RPC_URL=.. node scripts/smoke-registry-qrl.js [<registry-address>] " +
        "--seed-file <path> --taker-seed-file <path>"
    );
    process.exit(1);
  }

  const enc = await loadEncoders();
  const { abi, bytecode, deployedBytecode } = loadArtifact("qrl", "OrderRegistry");
  const profile = loadQrlProfile();
  const web3 = new Web3(new Web3.providers.HttpProvider(rpc));
  const makerSeed = readQrlHexseed(withoutTakerSeedFileArgs(argv));
  const takerSeed = readTakerHexseed(argv);
  const maker = web3.qrl.accounts.seedToAccount(makerSeed);
  const taker = web3.qrl.accounts.seedToAccount(takerSeed);
  assertQip55ToolingAccount(maker.address);
  assertQip55ToolingAccount(taker.address);
  if (sameAccount(maker.address, taker.address)) throw new Error("the taker seed must belong to a different account");
  web3.qrl.accounts.wallet.add(makerSeed);
  web3.qrl.accounts.wallet.add(takerSeed);
  web3.qrl.transactionConfirmationBlocks = 1;

  const eventFragment = (name) => {
    const fragment = abi.find((item) => item.type === "event" && item.name === name);
    if (!fragment) throw new Error(`OrderRegistry has no ${name} event`);
    return fragment;
  };
  const eventTopic = (name) => web3.qrl.abi.encodeEventSignature(eventFragment(name));
  const bytes32Topic = (value) => `${value.toLowerCase()}${"0".repeat(64)}`;
  const accountTopic = (account) => `0x${account.slice(1).toLowerCase()}`;
  const sendTx = (txObj) =>
    new Promise((resolve, reject) => {
      web3.qrl
        .sendTransaction(txObj, undefined, { checkRevertBeforeSending: true })
        .on("receipt", resolve)
        .on("error", reject);
    });

  const chainId = await assertQrlEndpoint(web3, profile);
  console.log(
    `[smoke-registry] network: chain ${chainId}; maker ${maker.address.slice(0, 12)}..., ` +
      `taker ${taker.address.slice(0, 12)}...`
  );
  for (const [role, account] of [
    ["maker", maker],
    ["taker", taker],
  ]) {
    if (BigInt(await web3.qrl.getBalance(account.address)) === 0n) throw new Error(`the ${role} account holds no funds for gas`);
  }

  const gasUsed = {};
  let address = givenAddress;
  if (!address) {
    const deploy = new web3.qrl.Contract(abi).deploy({ data: bytecode });
    const gas = (BigInt(await deploy.estimateGas({ from: maker.address })) * 12n) / 10n;
    const receipt = await sendTx({ from: maker.address, gas, data: deploy.encodeABI(), chainId });
    address = receipt.contractAddress;
    gasUsed.deploy = receipt.gasUsed;
    console.log(`[smoke-registry] deployed at ${address} in block ${receipt.blockNumber} (gas ${receipt.gasUsed})`);
  }
  assertQip55Deployment(address);
  const code = await web3.qrl.getCode(address);
  if (code.toLowerCase() !== deployedBytecode.toLowerCase()) {
    throw new Error("deployed runtime differs from the compiled OrderRegistry artifact");
  }
  console.log(`[smoke-registry] getCode equals the artifact (${(code.length - 2) / 2} bytes)`);

  const registry = new web3.qrl.Contract(abi, address);
  const send = async (label, method, from) => {
    const estimated = BigInt(await method.estimateGas({ from: from.address }));
    const receipt = await sendTx({
      from: from.address,
      to: address,
      gas: (estimated * 12n) / 10n,
      data: method.encodeABI(),
    });
    gasUsed[label] = receipt.gasUsed;
    return receipt;
  };
  const statusOf = async (owner, orderId) => {
    const r = await registry.methods.statusOf(owner, orderId).call();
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
  const nowS = () => Math.floor(Date.now() / 1000);

  // 1. post (maker)
  const start = nowS();
  const orderExpiresAt = start + 1800;
  const order = buildOrder(enc, { makerQrl: maker.address, nonce: rand32(), issuedAt: start, expiresAt: orderExpiresAt });
  const posted = await send(
    `post(${order.bytes.length} B)`,
    registry.methods.post(order.orderId, BigInt(orderExpiresAt), toHex(order.bytes)),
    maker
  );
  let st = await statusOf(maker.address, order.orderId);
  if (st.status !== OPEN || st.expiresAt !== BigInt(orderExpiresAt)) {
    throw new Error("statusOf after post is not Open with the expiry");
  }
  if (!(await registry.methods.isLive(maker.address, order.orderId).call())) throw new Error("isLive is false after post");
  const p = await findOne("OrderPosted", [accountTopic(maker.address), bytes32Topic(order.orderId)], posted);
  if (!sameAccount(p.maker, maker.address)) throw new Error(`OrderPosted maker ${p.maker} lost bytes of the account`);
  if (!same(p.order, toHex(order.bytes))) throw new Error("OrderPosted payload differs");
  checkOrderPosted(enc, p);
  // Namespace keys are full 64-byte accounts. Accounts that share the poster's
  // low 20 or 32 bytes, or only its high 32 bytes, must see an empty record:
  // a key truncated by QRVM-512 codegen would show the poster's order to them.
  const body = maker.address.slice(1).toLowerCase();
  const flip = (h) => h.replace(/./g, (c) => (parseInt(c, 16) ^ 0xf).toString(16));
  const probes = {
    "low 20 bytes shared": `Q${flip(body.slice(0, 88))}${body.slice(88)}`,
    "low 32 bytes shared": `Q${flip(body.slice(0, 64))}${body.slice(64)}`,
    "high 32 bytes shared": `Q${body.slice(0, 64)}${flip(body.slice(64))}`,
    "no byte shared": `Q${flip(body)}`,
  };
  for (const [label, probe] of Object.entries(probes)) {
    if (probe.length !== 129 || probe.slice(1).toLowerCase() === body) throw new Error(`bad probe ${label}`);
    const other = await statusOf(probe, order.orderId);
    if (other.status !== 0n || other.expiresAt !== 0n) throw new Error(`namespace leak: ${label} sees the poster's record`);
    if (await registry.methods.isLive(probe, order.orderId).call()) throw new Error(`namespace leak: ${label} isLive`);
  }
  console.log(`[smoke-registry] full 64-byte namespace keys: ${Object.keys(probes).length} near-miss accounts see nothing`);

  // 2. intent (taker, a separate account). The protocol caps an intent at 120
  // seconds; the smoke gives it 600 so a slow block cannot expire it. The
  // payload length does not depend on the window.
  const intentAt = nowS();
  const intent = buildIntent(enc, { order, takerQrl: taker.address, issuedAt: intentAt, expiresAt: intentAt + 600 });
  const proposed = await send(
    `intent(${intent.bytes.length} B)`,
    registry.methods.intent(maker.address, order.orderId, intent.intentId, BigInt(intentAt + 600), toHex(intent.bytes)),
    taker
  );
  const i = await findOne(
    "IntentPosted",
    [accountTopic(maker.address), bytes32Topic(order.orderId), accountTopic(taker.address)],
    proposed
  );
  if (!sameAccount(i.taker, taker.address) || !same(i.intentId, intent.intentId) || !same(i.intent, toHex(intent.bytes))) {
    throw new Error("IntentPosted fields differ");
  }
  checkIntentPosted(enc, i, order.bytes);
  st = await statusOf(maker.address, order.orderId);
  if (st.status !== OPEN) throw new Error("an intent changed the order status");

  // 3. fill (maker, naming the taker). respondBy stays within the order's
  // validity, as the protocol requires.
  const fillAt = nowS();
  const fill = buildFill(enc, { order, intent, issuedAt: fillAt, respondBy: Math.min(fillAt + 900, orderExpiresAt) });
  const filled = await send(
    `fill(${fill.bytes.length} B)`,
    registry.methods.fill(order.orderId, intent.intentId, taker.address, fill.terms.hashlock, toHex(fill.bytes)),
    maker
  );
  const f = await findOne(
    "OrderFilled",
    [accountTopic(maker.address), bytes32Topic(order.orderId), accountTopic(taker.address)],
    filled
  );
  if (
    !sameAccount(f.taker, taker.address) ||
    !same(f.intentId, intent.intentId) ||
    !same(f.hashlock, fill.terms.hashlock) ||
    !same(f.fillData, toHex(fill.bytes))
  ) {
    throw new Error("OrderFilled fields differ");
  }
  const fillBlock = await web3.qrl.getBlock(filled.blockNumber);
  checkOrderFilled(enc, f, {
    orderBytes: order.bytes,
    order: decodeCanonical(enc, "OrderV2", order.bytes),
    intentBytes: intent.bytes,
    intent: decodeCanonical(enc, "FillIntentV2", intent.bytes),
    blockTimestamp: fillBlock.timestamp,
  });
  st = await statusOf(maker.address, order.orderId);
  if (st.status !== FILLED) throw new Error("statusOf after fill is not Filled");

  // 4. post + cancel (maker)
  const secondAt = nowS();
  const second = buildOrder(enc, { makerQrl: maker.address, nonce: rand32(), issuedAt: secondAt, expiresAt: secondAt + 1800 });
  await send(
    `post(${second.bytes.length} B, second)`,
    registry.methods.post(second.orderId, BigInt(secondAt + 1800), toHex(second.bytes)),
    maker
  );
  const cancelled = await send("cancel", registry.methods.cancel(second.orderId), maker);
  await findOne("OrderCancelled", [accountTopic(maker.address), bytes32Topic(second.orderId)], cancelled);
  st = await statusOf(maker.address, second.orderId);
  if (st.status !== CANCELLED) throw new Error("statusOf after cancel is not Cancelled");

  // 5. announce (maker)
  const endpoint = `0x${Buffer.from("https://maker.example/api/quotes").toString("hex")}`;
  const announced = await send(
    `announce(${(endpoint.length - 2) / 2} B)`,
    registry.methods.announce(BigInt(nowS() + 3600), endpoint),
    maker
  );
  const a = await findOne("MakerEndpoint", [accountTopic(maker.address)], announced);
  if (!same(a.endpoint, endpoint)) throw new Error("MakerEndpoint payload differs");

  console.log("[smoke-registry] gas used:");
  for (const [label, gas] of Object.entries(gasUsed)) console.log(`  ${label} ${gas}`);
  console.log(`[smoke-registry] PASS: post, intent, fill, cancel and announce verified on ${address}`);
}

module.exports = {
  buildFill,
  buildIntent,
  buildOrder,
  checkIntentPosted,
  checkOrderFilled,
  checkOrderPosted,
  decodeCanonical,
  loadEncoders,
  readTakerHexseed,
};

if (require.main === module) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
