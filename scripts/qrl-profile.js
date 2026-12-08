// The QRL network an operator script may act on: its chain id and block 0
// hash, from the portable V2 profile in config/protocol-v2.json. On QRL 2.0 a
// block hash is 64 bytes (Keccak-512).
//
// QRL_PROFILE_FILE names another profile with the same fields, for a local
// copy of the network. The endpoint check itself always runs: a script stops
// before it signs anything when the node is another network.

const fs = require("node:fs");
const path = require("node:path");

const DEFAULT_PROFILE = path.join(__dirname, "..", "config", "protocol-v2.json");

function loadQrlProfile(env = process.env) {
  const file = env.QRL_PROFILE_FILE ? path.resolve(env.QRL_PROFILE_FILE) : DEFAULT_PROFILE;
  const profile = JSON.parse(fs.readFileSync(file, "utf8"));
  if (typeof profile.qrlChainId !== "string" || !/^[1-9][0-9]*$/.test(profile.qrlChainId)) {
    throw new Error(`${file}: qrlChainId must be a decimal chain id`);
  }
  if (typeof profile.qrlGenesisHash !== "string" || !/^0x[0-9a-f]{128}$/.test(profile.qrlGenesisHash)) {
    throw new Error(`${file}: qrlGenesisHash must be a lowercase 64-byte block hash`);
  }
  return { file, qrlChainId: profile.qrlChainId, qrlGenesisHash: profile.qrlGenesisHash };
}

/** Refuses an endpoint whose chain id or block 0 differs from the profile and
 *  returns the chain id as the node reports it. */
async function assertQrlEndpoint(web3, profile) {
  const chainId = await web3.qrl.getChainId();
  const block0 = await web3.qrl.getBlock(0);
  if (
    BigInt(chainId) !== BigInt(profile.qrlChainId) ||
    String(block0.hash).toLowerCase() !== profile.qrlGenesisHash
  ) {
    throw new Error(`the QRL endpoint is not the network named in ${profile.file}`);
  }
  return chainId;
}

module.exports = { DEFAULT_PROFILE, assertQrlEndpoint, loadQrlProfile };
