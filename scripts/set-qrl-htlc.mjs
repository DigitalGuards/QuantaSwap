// Point the portable V2 profile at a deployed QRL HTLC and regenerate the
// shared signing vectors that bind it.
//
// Every portable V2 order signs both HTLC addresses, both chain IDs and the
// QRL block 0 hash, so config/protocol-v2.json and
// config/protocol-v2-vectors.json move together. The order book's own digest
// code (server/dist) computes every bound value here; the browser and market
// maker suites then check the result on their own.
//
// Usage (after `npm run build` in server/):
//   node scripts/set-qrl-htlc.mjs <Q address of the deployed HTLCv3>
//   node scripts/set-qrl-htlc.mjs --vectors   regenerate from the profile as it is
//   node scripts/set-qrl-htlc.mjs --check     exit 1 unless the vectors match the
//                                             profile and the escrow is a real one
//
// Until the escrow is deployed on a network, the profile carries
// PENDING_QRL_HTLC: an all-digit placeholder that keeps the suites runnable.
// Nobody holds a key for it and nothing is deployed there, so a build that
// carries it must never be served. `--check` fails while it is in place.

import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

export const PENDING_QRL_HTLC = `Q${"0123456789".repeat(13).slice(0, 128)}`;

const root = new URL("../", import.meta.url);
const configUrl = new URL("config/protocol-v2.json", root);
const vectorsUrl = new URL("config/protocol-v2-vectors.json", root);
const require = createRequire(import.meta.url);
const { isQip55QrlAddress } = require("./qip55.js");

const readJson = (url) => JSON.parse(readFileSync(url, "utf8"));
const writeJson = (url, value) => writeFileSync(url, `${JSON.stringify(value, null, 2)}\n`);
const bytes = (byte) => `0x${byte.repeat(32)}`;

function usage() {
  console.error(
    "usage: node scripts/set-qrl-htlc.mjs <Q address> | --vectors | --check (after npm run build in server/)",
  );
  process.exit(2);
}

/** The order book's compiled digest code. It reads config/protocol-v2.json
 *  when it loads, so the profile is written before this runs. */
async function serverCode() {
  const dist = new URL("server/dist/", root);
  try {
    const signing = await import(new URL("order-signing.js", dist).href);
    const wire = await import(new URL("protocol-v2-wire.js", dist).href);
    const serverRequire = createRequire(fileURLToPath(new URL("server/package.json", root)));
    const connect = await import(pathToFileURL(serverRequire.resolve("@qrlwallet/connect")).href);
    return { signing, wire, connect };
  } catch (error) {
    console.error(`[set-qrl-htlc] cannot load server/dist: run npm run build in server/ first (${error.message})`);
    process.exit(2);
  }
}

/** Every value in the vector file that the deployment profile reaches. The
 *  inputs are the fixed ones the file's description lists; the quote and
 *  swap request bodies are read from the file itself. */
function computeVectors(code, current) {
  const { signing, wire, connect } = code;
  wire.assertV2Deployment();
  const D = wire.ORDER_V2_DEPLOYMENT;
  const order = {
    direction: "eth->qrl",
    asset: "ETH",
    fromAmount: "1000000000000000",
    toAmount: "2000000000000000",
    makerEthAccount: `eip155:11155111:0x${"1".repeat(40)}`,
    makerQrlAccount: `Q${"2".repeat(128)}`,
    visibility: "public",
    allowedTakerEth: "",
    allowedTakerQrl: "",
    prelocked: false,
    hashlock: bytes("00"),
    initiatorTimeout: "0",
    issuedAt: "1800000000",
    expiresAt: "1800003600",
    nonce: bytes("42"),
    makerTokenCommitment: signing.computeMakerTokenCommitment("ab".repeat(32)),
    shareTokenCommitment: bytes("00"),
    ...D,
  };
  const orderDigest = signing.orderDigest(order);
  const releaseCommitment = signing.computeReleaseCommitment(orderDigest, bytes("43"), bytes("55"));
  const intent = {
    orderDigest,
    requestNonce: bytes("43"),
    takerEthAccount: `eip155:11155111:0x${"2".repeat(40)}`,
    takerQrlAccount: `Q${"3".repeat(128)}`,
    releaseCommitment,
    issuedAt: "1800000010",
    expiresAt: "1800000130",
    ...D,
  };
  const intentDigest = signing.intentDigest(intent);
  const fillDigest = signing.fillDigest({
    orderDigest,
    orderNonce: bytes("42"),
    intentDigest,
    fillNonce: bytes("44"),
    takerEthAccount: intent.takerEthAccount,
    takerQrlAccount: intent.takerQrlAccount,
    releaseCommitment,
    hashlock: bytes("66"),
    initiatorTimeout: "1800003600",
    responderTimeout: "1800001800",
    issuedAt: "1800000020",
    respondBy: "1800000080",
    ...D,
  });
  const cancelDigest = signing.cancelDigest({
    orderDigest,
    orderNonce: bytes("42"),
    cancelNonce: bytes("45"),
    issuedAt: "1800000030",
    reasonCode: 1,
    ...D,
  });
  const orderPayload = {
    primaryType: "OrderV2",
    types: { OrderV2: [...wire.PROTOCOL_V2_FIELDS.OrderV2] },
    domain: { ...wire.ORDER_V2_DOMAIN },
    message: order,
  };
  const messageDigest = `0x${Buffer.from(
    connect.computeMessageDigest(wire.protocolMessageBytes(orderPayload)),
  ).toString("hex")}`;

  const quoteDigest = signing.quoteDigest(signing.quoteV2Terms(current.quote.body, current.quote.auth));
  const request = { ...current.swapRequest.request, quoteDigest };
  const parsed = signing.parseSwapRequestV1(request);
  const ids = signing.deriveSwapRequestIds(parsed);

  return {
    ...current,
    domain: { ...wire.ORDER_V2_DOMAIN },
    expected: {
      ...current.expected,
      makerCapabilityZero: signing.computeMakerTokenCommitment("00".repeat(32)),
      shareCapabilityOne: signing.computeShareTokenCommitment("11".repeat(32)),
      orderId: signing.deriveOrderV1Id(`Q${"2".repeat(128)}`, bytes("42")),
      orderDigest,
      messageDigest,
      releaseCommitment,
      intentDigest,
      fillDigest,
      cancelDigest,
    },
    quote: { ...current.quote, expected: { ...current.quote.expected, quoteDigest } },
    swapRequest: {
      request,
      expected: {
        canonical: signing.swapRequestCanonical(parsed),
        requestDigest: ids.requestDigest,
        orderNonce: ids.orderNonce,
        shareToken: ids.shareToken,
        shareTokenCommitment: signing.computeShareTokenCommitment(ids.shareToken),
        orderId: ids.orderId,
      },
    },
  };
}

async function main() {
  const [arg, ...rest] = process.argv.slice(2);
  if (arg === undefined || rest.length > 0) usage();
  const check = arg === "--check";
  if (!check && arg !== "--vectors") {
    if (!isQip55QrlAddress(arg) || /^Q0{128}$/.test(arg)) {
      console.error("[set-qrl-htlc] the address must be Q and 128 hex digits with a valid QIP-55 checksum");
      process.exit(2);
    }
    const profile = readJson(configUrl);
    writeJson(configUrl, { ...profile, qrlHtlc: arg });
    console.log(`[set-qrl-htlc] config/protocol-v2.json now names ${arg}`);
  }

  const code = await serverCode();
  const current = readJson(vectorsUrl);
  const next = computeVectors(code, current);
  if (!check) {
    writeJson(vectorsUrl, next);
    console.log("[set-qrl-htlc] config/protocol-v2-vectors.json regenerated from the profile");
    if (readJson(configUrl).qrlHtlc === PENDING_QRL_HTLC) {
      console.log("[set-qrl-htlc] the escrow is still the placeholder: no build of this profile may be served");
    }
    return;
  }
  let ok = true;
  if (JSON.stringify(next) !== JSON.stringify(current)) {
    console.error("[set-qrl-htlc] config/protocol-v2-vectors.json does not match the profile; run --vectors");
    ok = false;
  }
  if (readJson(configUrl).qrlHtlc === PENDING_QRL_HTLC) {
    console.error("[set-qrl-htlc] the QRL escrow is the placeholder; deploy HTLCv3 and run this script with its address");
    ok = false;
  }
  if (!ok) process.exit(1);
  console.log("[set-qrl-htlc] profile and vectors agree, and the escrow is a deployed address");
}

await main();
