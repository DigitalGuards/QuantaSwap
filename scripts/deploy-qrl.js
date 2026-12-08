// Deploy an HTLC to the QRL network pinned in config/protocol-v2.json.
//
// Usage, after `npm run compile` (QRL_HYPC_BIN names the Hyperion 0.4.0 hypc):
//   HTLC_CONTRACT=HTLCv3 QRL_RPC_URL=<url> node scripts/deploy-qrl.js --seed-file <path>
// or QRL_HEXSEED_FILE=<path> in place of --seed-file. The seed file holds the
// funded deployer's extended seed and is never printed.
//
// HTLC_CONTRACT selects the qualified contract: HTLC (the v2 interface, the
// default) or HTLCv3 (payout credits, issue #47), which the clients settle
// against. QRL_PROFILE_FILE names another profile for a local copy of the
// network (scripts/qrl-profile.js); the chain id and block 0 check runs either
// way.

require("dotenv").config();
const { Web3 } = require("@theqrl/web3");
const { loadArtifact } = require("./artifacts");
const { assertQip55Deployment, assertQip55ToolingAccount } = require("./qip55");
const { readQrlHexseed } = require("./qrl-seed");
const { assertQrlEndpoint, loadQrlProfile } = require("./qrl-profile");

// The HTLCv3 delivery bounds the clients are built for (frontend/src/lib/htlc.ts).
const DELIVERY_GAS_LIMIT = 100000n;
const DELIVERY_GAS_RESERVE = 150000n;

function fail(message) {
  console.error(message);
  process.exit(1);
}

const rpc = process.env.QRL_RPC_URL;
if (!rpc) fail("QRL_RPC_URL is required (see .env.example)");
let seed;
try {
  seed = readQrlHexseed();
} catch (error) {
  fail(error.message);
}

const contractName = process.env.HTLC_CONTRACT ?? "HTLC";
if (contractName !== "HTLC" && contractName !== "HTLCv3") {
  fail("HTLC_CONTRACT must be HTLC or HTLCv3");
}
const { abi, bytecode, deployedBytecode } = loadArtifact("qrl", contractName);
const profile = loadQrlProfile();

const web3 = new Web3(new Web3.providers.HttpProvider(rpc));
const acc = web3.qrl.accounts.seedToAccount(seed);
assertQip55ToolingAccount(acc.address);
web3.qrl.accounts.wallet.add(seed);
web3.qrl.transactionConfirmationBlocks = 1;

async function main() {
  const chainId = await assertQrlEndpoint(web3, profile);
  console.log(`[deploy-qrl] network: chain ${chainId}, block 0 as in ${profile.file}`);
  console.log(`[deploy-qrl] deployer ${acc.address}`);
  const balance = await web3.qrl.getBalance(acc.address);
  console.log(`[deploy-qrl] balance ${web3.utils.fromPlanck(balance, "quanta")} Quanta`);

  const contract = new web3.qrl.Contract(abi);
  const deploy = contract.deploy({ data: bytecode });
  const estimatedGas = await deploy.estimateGas({ from: acc.address });
  const gas = (BigInt(estimatedGas) * 12n) / 10n;

  const receipt = await new Promise((resolve, reject) => {
    web3.qrl
      .sendTransaction(
        { from: acc.address, gas, data: deploy.encodeABI(), chainId },
        undefined,
        { checkRevertBeforeSending: true }
      )
      .on("transactionHash", (h) => {
        const hash = typeof h === "string" ? h : `0x${Buffer.from(h).toString("hex")}`;
        console.log(`[deploy-qrl] tx ${hash}`);
      })
      .on("receipt", resolve)
      .on("error", reject);
  });
  const address = receipt.contractAddress;

  assertQip55Deployment(address);
  console.log(`[deploy-qrl] ${contractName} deployed at ${address} in block ${receipt.blockNumber}`);
  const code = await web3.qrl.getCode(address);
  if (code.toLowerCase() !== deployedBytecode.toLowerCase()) {
    throw new Error("deployed QRL runtime differs from the qualified artifact");
  }
  console.log(`[deploy-qrl] getCode ok (${(code.length - 2) / 2} bytes)`);
  if (contractName === "HTLCv3") {
    const deployed = new web3.qrl.Contract(abi, address);
    const policy = await deployed.methods.deliveryGasPolicy().call();
    if (BigInt(policy.gasLimit_) !== DELIVERY_GAS_LIMIT || BigInt(policy.gasReserve_) !== DELIVERY_GAS_RESERVE) {
      throw new Error("the deployed HTLCv3 reports delivery bounds the clients were not built for");
    }
    console.log("[deploy-qrl] deliveryGasPolicy ok (100000, 150000)");
    console.log(`[deploy-qrl] next: node scripts/set-qrl-htlc.mjs ${address}`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
