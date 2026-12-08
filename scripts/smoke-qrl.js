// Live smoke test against a deployed HTLC on the QRL network pinned in
// config/protocol-v2.json: lockNative a dust amount to self, claim it, verify
// status and preimage, and find both events by their topics.
//
// Usage:
//   HTLC_CONTRACT=HTLCv3 QRL_RPC_URL=<url> node scripts/smoke-qrl.js <htlc-address> --seed-file <path>
// or QRL_HEXSEED_FILE=<path> in place of --seed-file. HTLC_CONTRACT names the
// artifact the address was deployed from (HTLC by default). QRL_PROFILE_FILE
// names another profile for a local copy of the network.
//
// Topic 0 of an event on QRL 2.0 is the whole 64-byte Keccak-512 hash of its
// signature, and an indexed bytes32 sits in the high half of a 64-byte word.
// On HTLCv3 the claim carries the clients' settlement gas rule, and a payout
// to a plain account must arrive in full: a PayoutCredited log here means the
// delivery bounds do not hold on this network.

require("dotenv").config();
const crypto = require("crypto");
const { Web3 } = require("@theqrl/web3");
const { loadArtifact } = require("./artifacts");
const { assertQip55Deployment, assertQip55ToolingAccount } = require("./qip55");
const { readQrlHexseed, withoutSeedFileArgs } = require("./qrl-seed");
const { assertQrlEndpoint, loadQrlProfile } = require("./qrl-profile");

// estimateGas + DELIVERY_GAS_LIMIT + DELIVERY_GAS_RESERVE, as the clients send.
const SETTLEMENT_GAS_BUFFER = 250000n;

const rpc = process.env.QRL_RPC_URL;
const [htlcAddress] = withoutSeedFileArgs();
if (!rpc || !htlcAddress) {
  console.error("usage: QRL_RPC_URL=.. node scripts/smoke-qrl.js <htlc-address> --seed-file <path>");
  process.exit(1);
}
const contractName = process.env.HTLC_CONTRACT ?? "HTLC";
if (contractName !== "HTLC" && contractName !== "HTLCv3") {
  console.error("HTLC_CONTRACT must be HTLC or HTLCv3");
  process.exit(1);
}

const { abi } = loadArtifact("qrl", contractName);
const profile = loadQrlProfile();

const web3 = new Web3(new Web3.providers.HttpProvider(rpc));
const seed = readQrlHexseed();
const acc = web3.qrl.accounts.seedToAccount(seed);
assertQip55ToolingAccount(acc.address);
assertQip55Deployment(htlcAddress);
web3.qrl.accounts.wallet.add(seed);
web3.qrl.transactionConfirmationBlocks = 1;

const eventTopic = (name) => {
  const fragment = abi.find((item) => item.type === "event" && item.name === name);
  if (!fragment) throw new Error(`${contractName} has no ${name} event`);
  return web3.qrl.abi.encodeEventSignature(fragment);
};
const bytes32Topic = (value) => `${value.toLowerCase()}${"0".repeat(64)}`;

// contract.methods.*.send() routes to node-side qrl_sendTransaction and
// fails with "unknown account"; web3.qrl.sendTransaction signs locally
// with the added wallet, so build the tx explicitly.
async function send(method, opts = {}, settlement = false) {
  const from = acc.address;
  const estimated = BigInt(await method.estimateGas({ from, ...opts }));
  const gas = settlement ? estimated + SETTLEMENT_GAS_BUFFER : (estimated * 12n) / 10n;
  const txObj = { from, to: htlcAddress, gas, data: method.encodeABI(), ...opts };
  return new Promise((resolve, reject) => {
    web3.qrl
      .sendTransaction(txObj, undefined, { checkRevertBeforeSending: true })
      .on("receipt", resolve)
      .on("error", reject);
  });
}

async function main() {
  await assertQrlEndpoint(web3, profile);
  const contract = new web3.qrl.Contract(abi, htlcAddress);

  const preimage = `0x${crypto.randomBytes(32).toString("hex")}`;
  const hashlock = `0x${crypto.createHash("sha256").update(Buffer.from(preimage.slice(2), "hex")).digest("hex")}`;
  const timeout = Math.floor(Date.now() / 1000) + 3600;
  const amount = web3.utils.toPlanck("0.001", "quanta");

  console.log(`[smoke-qrl] ${contractName} at ${htlcAddress}, account ${acc.address}`);
  console.log(`[smoke-qrl] hashlock ${hashlock}`);

  console.log("[smoke-qrl] lockNative 0.001 Quanta, recipient self, timeout +1h");
  const lockReceipt = await send(contract.methods.lockNative(hashlock, acc.address, timeout), { value: amount });
  console.log(`[smoke-qrl] lock tx ${lockReceipt.transactionHash}`);

  let swap = await contract.methods.getSwap(hashlock).call();
  if (BigInt(swap.status) !== 1n) throw new Error(`expected Open(1), got ${swap.status}`);

  console.log("[smoke-qrl] claim with preimage");
  const claimReceipt = await send(contract.methods.claim(hashlock, preimage), {}, contractName === "HTLCv3");
  console.log(`[smoke-qrl] claim tx ${claimReceipt.transactionHash}`);

  swap = await contract.methods.getSwap(hashlock).call();
  if (BigInt(swap.status) !== 2n) throw new Error(`expected Claimed(2), got ${swap.status}`);
  if (swap.preimage.toLowerCase() !== preimage.toLowerCase()) throw new Error("preimage mismatch");

  const fromBlock = BigInt(lockReceipt.blockNumber);
  const toBlock = BigInt(claimReceipt.blockNumber);
  for (const name of ["Locked", "Claimed"]) {
    const logs = await web3.qrl.getPastLogs({
      address: htlcAddress,
      topics: [eventTopic(name), bytes32Topic(hashlock)],
      fromBlock,
      toBlock,
    });
    if (logs.length !== 1) throw new Error(`expected one ${name} log by topic, found ${logs.length}`);
    console.log(`[smoke-qrl] ${name} found by its topic in tx ${logs[0].transactionHash}`);
  }
  if (contractName === "HTLCv3") {
    const credited = await web3.qrl.getPastLogs({
      address: htlcAddress,
      topics: [eventTopic("PayoutCredited")],
      fromBlock: toBlock,
      toBlock,
    });
    if (credited.length !== 0) {
      throw new Error("the claim to a plain account left a PayoutCredited credit");
    }
    console.log("[smoke-qrl] the claim delivered in full: no PayoutCredited");
  }

  console.log("[smoke-qrl] PASS: lock -> claim round trip verified on-chain");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
