// Live smoke test for the HTLCv2 open-recipient (prelock) surface on a
// deployed leg: lockNativeOpen -> assign(self) -> claim (round trip), then
// lockNativeOpen -> release (on-demand reclaim). Dust amounts to self.
// Usage:
//   node scripts/smoke-prelock.js eth <htlc-address>   (env: ETH_RPC_URL, ETH_PRIVATE_KEY)
//   node scripts/smoke-prelock.js qrl <htlc-address> --seed-file <path>
//     (env: QRL_RPC_URL; QRL_HEXSEED_FILE=<path> in place of --seed-file;
//     QRL_PROFILE_FILE for a local copy of the network, see scripts/qrl-profile.js)
// HTLC_CONTRACT names the artifact the address was deployed from: HTLC (the
// default) or HTLCv3.

require("dotenv").config();
const crypto = require("crypto");
const { loadArtifact } = require("./artifacts");
const {
  QRVM_ZERO_ADDRESS,
  assertQip55Deployment,
  assertQip55ToolingAccount,
} = require("./qip55");
const { withoutSeedFileArgs } = require("./qrl-seed");

const [leg, htlcAddress] = withoutSeedFileArgs();
if ((leg !== "eth" && leg !== "qrl") || !htlcAddress) {
  console.error("usage: node scripts/smoke-prelock.js <eth|qrl> <htlc-address> [--seed-file <path>]");
  process.exit(1);
}
const contractName = process.env.HTLC_CONTRACT ?? "HTLC";
if (contractName !== "HTLC" && contractName !== "HTLCv3") {
  console.error("HTLC_CONTRACT must be HTLC or HTLCv3");
  process.exit(1);
}

const { abi } = loadArtifact(leg === "eth" ? "evm" : "qrl", contractName);

const newSecret = () => {
  const preimage = `0x${crypto.randomBytes(32).toString("hex")}`;
  const hashlock = `0x${crypto
    .createHash("sha256")
    .update(Buffer.from(preimage.slice(2), "hex"))
    .digest("hex")}`;
  return { preimage, hashlock };
};

/** Uniform driver over the two legs' signing stacks. */
async function makeDriver() {
  if (leg === "eth") {
    const { ethers } = require("ethers");
    const rpc = process.env.ETH_RPC_URL;
    const key = process.env.ETH_PRIVATE_KEY;
    if (!rpc || !key) throw new Error("missing ETH_RPC_URL / ETH_PRIVATE_KEY");
    // cacheTimeout -1: ethers' 250ms result cache serves stale nonces on
    // instant-mining nodes (anvil); harmless against live RPCs.
    const provider = new ethers.JsonRpcProvider(rpc, undefined, { cacheTimeout: -1 });
    const wallet = new ethers.Wallet(key, provider);
    const htlc = new ethers.Contract(htlcAddress, abi, wallet);
    return {
      address: wallet.address,
      send: async (name, args, value = 0n) => {
        const tx = await htlc[name](...args, ...(value > 0n ? [{ value }] : []));
        console.log(`[smoke-prelock] ${name} tx ${tx.hash}`);
        await tx.wait();
      },
      getSwap: async (hashlock) => {
        const s = await htlc.getSwap(hashlock);
        return { status: BigInt(s.status), recipient: s.recipient };
      },
    };
  }
  const { Web3 } = require("@theqrl/web3");
  const { readQrlHexseed } = require("./qrl-seed");
  const { assertQrlEndpoint, loadQrlProfile } = require("./qrl-profile");
  const rpc = process.env.QRL_RPC_URL;
  if (!rpc) throw new Error("missing QRL_RPC_URL");
  const web3 = new Web3(new Web3.providers.HttpProvider(rpc));
  const seed = readQrlHexseed();
  const acc = web3.qrl.accounts.seedToAccount(seed);
  assertQip55ToolingAccount(acc.address);
  assertQip55Deployment(htlcAddress);
  await assertQrlEndpoint(web3, loadQrlProfile());
  web3.qrl.accounts.wallet.add(seed);
  web3.qrl.transactionConfirmationBlocks = 1;
  const contract = new web3.qrl.Contract(abi, htlcAddress);
  // See smoke-qrl.js: sign locally via web3.qrl.sendTransaction, never
  // node-side sends.
  const send = async (name, args, value = 0n) => {
    const method = contract.methods[name](...args);
    const from = acc.address;
    const opts = value > 0n ? { value } : {};
    const estimated = await method.estimateGas({ from, ...opts });
    const gas = (BigInt(estimated) * 12n) / 10n;
    const txObj = { from, to: htlcAddress, gas, data: method.encodeABI(), ...opts };
    await new Promise((resolve, reject) => {
      web3.qrl
        .sendTransaction(txObj, undefined, { checkRevertBeforeSending: true })
        .on("receipt", (r) => {
          console.log(`[smoke-prelock] ${name} tx ${r.transactionHash}`);
          resolve(r);
        })
        .on("error", reject);
    });
  };
  return {
    address: acc.address,
    send,
    getSwap: async (hashlock) => {
      const s = await contract.methods.getSwap(hashlock).call();
      return { status: BigInt(s.status), recipient: s.recipient };
    },
  };
}

async function main() {
  const drv = await makeDriver();
  const dust = 1000n;
  // The two legs' web3 stacks return an `address` field with different
  // prefixes (ethers 0x-hex, @theqrl/web3 Q-prefixed), so compare only
  // the prefix-free hexadecimal bodies.
  const bare = (a) => a.replace(/^(0x|Q)/, "").toLowerCase();
  const ZERO = (leg === "qrl" ? QRVM_ZERO_ADDRESS : `0x${"0".repeat(40)}`).slice(2);
  console.log(`[smoke-prelock] leg ${leg}, account ${drv.address}, htlc ${htlcAddress}`);

  // Round trip: open lock -> assign(self) -> claim.
  const a = newSecret();
  const timeout = Math.floor(Date.now() / 1000) + 3600;
  console.log("[smoke-prelock] lockNativeOpen dust, recipient unset, timeout +1h");
  await drv.send("lockNativeOpen", [a.hashlock, timeout], dust);
  let swap = await drv.getSwap(a.hashlock);
  if (swap.status !== 1n) throw new Error(`expected Open(1), got ${swap.status}`);
  if (bare(swap.recipient) !== ZERO) throw new Error(`recipient not unset: ${swap.recipient}`);

  console.log("[smoke-prelock] assign self");
  // Pass the wallet's native address form: @theqrl/web3 validates `address`
  // params as Q/Z-prefixed and rejects 0x-hex; ethers wants 0x. drv.address
  // is already the right form for each leg.
  await drv.send("assign", [a.hashlock, drv.address]);
  swap = await drv.getSwap(a.hashlock);
  if (bare(swap.recipient) !== bare(drv.address)) throw new Error("assign did not set recipient");

  console.log("[smoke-prelock] claim with preimage");
  await drv.send("claim", [a.hashlock, a.preimage]);
  swap = await drv.getSwap(a.hashlock);
  if (swap.status !== 2n) throw new Error(`expected Claimed(2), got ${swap.status}`);

  // On-demand release while unassigned.
  const b = newSecret();
  console.log("[smoke-prelock] lockNativeOpen dust, then release on demand");
  await drv.send("lockNativeOpen", [b.hashlock, timeout], dust);
  await drv.send("release", [b.hashlock]);
  swap = await drv.getSwap(b.hashlock);
  if (swap.status !== 3n) throw new Error(`expected Refunded(3), got ${swap.status}`);

  console.log("[smoke-prelock] PASS: open-lock -> assign -> claim, and open-lock -> release");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
