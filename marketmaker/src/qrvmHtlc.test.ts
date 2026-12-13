import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import { Web3 } from "@theqrl/web3";
import {
  encodeQrvmHtlc,
  decodeQrvmSwap,
  qrvmEventTopic,
  qrvmSelector,
} from "./qrvmHtlc.js";
import { assertQrlRuntime } from "./htlc.js";
import { protocolV2Config } from "./protocol-v2-config.js";

const web3 = new Web3();
const h = `0x${"ab".repeat(32)}`;
const a = `Q${"11".repeat(32)}${"c3".repeat(32)}`;
describe("market-maker QRVM codec", () => {
  it("matches the official 64-byte ABI for each native HTLC method", () => {
    const vectors = [
      ["lockNative", ["bytes32", "address", "uint256"], [h, a, "123"]],
      ["lockNativeOpen", ["bytes32", "uint256"], [h, "123"]],
      ["assign", ["bytes32", "address"], [h, a]],
      ["release", ["bytes32"], [h]],
      ["claim", ["bytes32", "bytes32"], [h, h]],
      ["refund", ["bytes32"], [h]],
      ["getSwap", ["bytes32"], [h]],
    ] as const;
    for (const [name, types, values] of vectors) {
      const official = web3.qrl.abi.encodeFunctionCall(
        {
          name,
          type: "function",
          inputs: types.map((type, i) => ({ type, name: `v${i}` })),
        },
        [...values],
      );
      assert.equal(encodeQrvmHtlc(name, values), official);
    }
  });
  it("keeps both address halves and rejects legacy identities", () => {
    const first = encodeQrvmHtlc("assign", [h, a]);
    const second = encodeQrvmHtlc("assign", [
      h,
      `Q${"22".repeat(32)}${"c3".repeat(32)}`,
    ]);
    assert.notEqual(first, second);
    assert.throws(() => encodeQrvmHtlc("assign", [h, `Q${"11".repeat(20)}`]));
    assert.throws(() => encodeQrvmHtlc("lockNativeOpen", [h, -1]));
    assert.throws(() => encodeQrvmHtlc("lockNativeOpen", [h, 1n << 256n]));
  });
  it("decodes the seven-word struct and refuses truncated or noncanonical data", () => {
    const raw = web3.qrl.abi.encodeParameters(
      [
        "address",
        "address",
        "address",
        "uint256",
        "uint256",
        "uint8",
        "bytes32",
      ],
      [a, a, `Q${"0".repeat(128)}`, "9", "123", "1", h],
    );
    const result = decodeQrvmSwap(raw);
    assert.equal(result.recipient, `0x${a.slice(1)}`);
    assert.equal(result.amount, 9n);
    assert.equal(result.timeout, 123);
    assert.equal(result.status, 1);
    assert.equal(result.preimage, h);
    assert.throws(() => decodeQrvmSwap(raw.slice(0, -2)));
    assert.throws(() => decodeQrvmSwap(raw + "00"));
    assert.throws(() => decodeQrvmSwap(raw.slice(0, -1) + "1"));
  });
});

void describe("market-maker QRVM selectors", () => {
  void it("uses the selectors Hyperion 0.4.0 compiled into HTLCv3", () => {
    // methodIdentifiers of the qualified QRL artifact: the first 4 bytes of
    // the Keccak-512 hash of each signature.
    const compiled = [
      ["lockNative", [h, a, "123"], "52b5fbe3"],
      ["lockNativeOpen", [h, "123"], "4b008293"],
      ["assign", [h, a], "4bd306d6"],
      ["claim", [h, h], "c5816094"],
      ["refund", [h], "308c2952"],
      ["release", [h], "b0219f37"],
      ["getSwap", [h], "48b27f81"],
      ["creditOf", [a, a], "65e0cfbe"],
      ["outstandingCredit", [a], "946ad67c"],
      ["deliveryGasPolicy", [], "f150fe40"],
    ] as const;
    for (const [method, values, selector] of compiled) {
      assert.equal(
        encodeQrvmHtlc(method, values).slice(0, 10),
        `0x${selector}`,
        method,
      );
    }
    assert.equal(qrvmSelector("claim(bytes32,bytes32)"), "0xc5816094");
    assert.equal(
      qrvmEventTopic("PayoutCredited(address,address,bytes32,uint256)"),
      web3.qrl.abi.encodeEventSignature(
        "PayoutCredited(address,address,bytes32,uint256)",
      ),
    );
  });
});

describe("market-maker v3 network identity", () => {
  const leg = { ns: "qrl" as const, url: "https://rpc.example", htlc: a };
  it("checks chain and genesis before v3 reads and refuses a changed endpoint", async () => {
    const original = globalThis.fetch;
    let chainId = "0x7e7e";
    let genesis = protocolV2Config.qrlGenesisHash;
    try {
      globalThis.fetch = async (_url, init) => {
        const request = JSON.parse(String(init?.body)) as { method: string };
        return new Response(
          JSON.stringify({
            result:
              request.method === "qrl_chainId" ? chainId : { hash: genesis },
          }),
        );
      };
      await assertQrlRuntime(leg);
      // The previous network (chain 3151910) runs the same HTLC address, so
      // only its chain id and block 0 tell it apart: each one alone refuses.
      const previousGenesis =
        "0xf0866f8b77f56b0cc5e179300fd361a97e066df706f131a57dbb062f6f8a05ad3ccb7c4b3373565e75a8e5efff0d7d3fe06c6f3484058945d885e18b71089d10";
      genesis = previousGenesis;
      await assert.rejects(assertQrlRuntime(leg), /chain or genesis mismatch/);
      chainId = "0x301826";
      await assert.rejects(assertQrlRuntime(leg), /chain or genesis mismatch/);
      genesis = protocolV2Config.qrlGenesisHash;
      await assert.rejects(assertQrlRuntime(leg), /chain or genesis mismatch/);
      chainId = "0x7e7e";
      await assertQrlRuntime(leg);
      // Block 0 of the private v3 network, a 32-byte hash.
      genesis =
        "0xd15407991193e6c23b733dc6bf9c628deaff8f9b6e252aa0d60030952b3e3ea4";
      await assert.rejects(assertQrlRuntime(leg), /chain or genesis mismatch/);
      genesis = `0x${"0".repeat(128)}`;
      await assert.rejects(assertQrlRuntime(leg), /chain or genesis mismatch/);
    } finally {
      globalThis.fetch = original;
    }
  });
});
