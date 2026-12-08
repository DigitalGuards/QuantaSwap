// The QRL-leg PayoutCredited filter, pinned against a real log.
//
// Fixture: HTLCv3 compiled with Hyperion 0.4.0 on a local copy of the QRL 2.0
// test network with 512-bit hashes (chain 3151910), transaction
// 0xc90f65b1de2069c76e16585546b5bb946ef56f11fd40c025143d8cd66b4c9db6
//   8c6c6f561a83caa983c991d49aed7a1921410c35c61fb36a4b0e7c4e670ea315,
// a sponsored claim to a recipient contract that refuses the coin. Topic 0 is
// all 64 bytes of the Keccak-512 hash of the event signature, and every other
// topic is a 64-byte word too, which is what makes this worth pinning: a
// 32-byte value sits in the high half with 32 zero bytes after it, while a
// 64-byte address fills the word. A Keccak-256 topic 0, left-padding an
// address the way the Ethereum codec does, or forgetting to lowercase a
// checksummed Q address, silently matches nothing, and a filter that matches
// nothing reads as a delivered payout.

import { describe, expect, it } from "vitest";
import { Interface } from "ethers";
import { encodeEventSignature } from "@theqrl/web3-qrl-abi";
import { HTLC_ABI, QRL_NATIVE_TOKEN, creditFilterTopics, decodeCreditedAmount } from "./htlc";

/** The account credited in that swap, as the chain reports it. */
const ACCOUNT_HEX =
  "af7af7bcfcade98ddc926f5643655cbdd9431b82d11ed4804a5a117395b19b1b" +
  "6199fb1f2db51a2fa0d5eba8902bafb23ca170e6452b8a163e2734b870115c5a";
const HASHLOCK = "0x05d1016f0bf3c169087f7f36d93a27112ea021ac1f346a6438d390a5e7198dab";
const AMOUNT = 700_000_000_000_000n;

/** The four topics and the data word that log actually carries. */
const OBSERVED = {
  topic0:
    "0x4ea20c11f1a9e4245163bd12b10b3ed740889486d1af8b28bb058d294d324521" +
    "9e3af320a10afa0a72a5c34006d82204d1dbe5312eaa985d585729cbdec506b0",
  token: `0x${"0".repeat(128)}`,
  account: `0x${ACCOUNT_HEX}`,
  hashlock: `0x${HASHLOCK.slice(2)}${"0".repeat(64)}`,
  data: `0x${"0".repeat(115)}27ca57357c000`,
};

describe("PayoutCredited filter on the QRL leg", () => {
  it("matches the topics of a real log", () => {
    // The Q address as a wallet shows it, mixed case from the QIP-55
    // checksum. The filter has to lowercase it, because a topic is compared
    // byte for byte.
    const checksummed = `Q${ACCOUNT_HEX.toUpperCase()}`;
    const topics = creditFilterTopics("qrl", QRL_NATIVE_TOKEN, checksummed, HASHLOCK);
    expect(topics).toEqual([OBSERVED.topic0, OBSERVED.token, OBSERVED.account, OBSERVED.hashlock]);
    for (const topic of topics) expect(topic).toHaveLength(2 + 128);
    expect(topics.join("")).toBe(topics.join("").toLowerCase());
  });

  it("pins the event signature the topic is derived from", () => {
    // A change to the event's parameter list moves topic0 and silently
    // matches nothing, so the signature hash is pinned to the deployment.
    // The QRL leg hashes it with Keccak-512, the Sepolia leg with Keccak-256.
    const frag = new Interface(HTLC_ABI).getEvent("PayoutCredited");
    expect(frag?.format("sighash")).toBe("PayoutCredited(address,address,bytes32,uint256)");
    expect(encodeEventSignature("PayoutCredited(address,address,bytes32,uint256)")).toBe(
      OBSERVED.topic0,
    );
    expect(frag?.topicHash).toBe(
      "0xf2697db9906dec024a78bb07c851ec99b2ff405724ae7ed468537578f6030109",
    );
  });

  it("puts a 32-byte value in the high half and fills a word with an address", () => {
    const topics = creditFilterTopics("qrl", QRL_NATIVE_TOKEN, `Q${ACCOUNT_HEX}`, HASHLOCK);
    // The hashlock keeps its 32 trailing zero bytes.
    expect(topics[3]?.slice(-64)).toBe("0".repeat(64));
    expect(topics[3]?.slice(2, 66)).toBe(HASHLOCK.slice(2));
    // The address occupies the whole word, with nothing padded in front.
    expect(topics[2]?.slice(2)).toBe(ACCOUNT_HEX);
    expect(topics[2]?.startsWith(`0x${"0".repeat(24)}`)).toBe(false);
  });

  it("decodes the amount from one 64-byte data word", () => {
    expect(decodeCreditedAmount("qrl", OBSERVED.data)).toBe(AMOUNT);
    const data = `0x${AMOUNT.toString(16).padStart(128, "0")}`;
    expect(data).toBe(OBSERVED.data);
    // An Ethereum-width word on the QRL leg is a malformed answer.
    expect(decodeCreditedAmount("qrl", `0x${AMOUNT.toString(16).padStart(64, "0")}`)).toBeNull();
  });

  it("uses Ethereum widths on the Ethereum leg", () => {
    const ethTopics = creditFilterTopics(
      "eth",
      `0x${"0".repeat(40)}`,
      "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      HASHLOCK,
    );
    for (const topic of ethTopics) expect(topic).toHaveLength(2 + 64);
    expect(ethTopics[3]).toBe(HASHLOCK);
    expect(ethTopics[2]).toBe(`0x${"0".repeat(24)}${"a".repeat(40)}`);
    expect(decodeCreditedAmount("eth", `0x${AMOUNT.toString(16).padStart(64, "0")}`)).toBe(AMOUNT);
  });
});
