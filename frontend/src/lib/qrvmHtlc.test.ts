import { describe, expect, it } from "vitest";
import { encodeEventSignature, encodeFunctionCall, encodeParameters } from "@theqrl/web3-qrl-abi";
import {
  decodeQrvmSwap,
  decodeQrvmUints,
  encodeQrvmHtlc,
  qrvmEventTopic,
  qrvmSelector,
  type QrvmHtlcMethod,
} from "./qrvmHtlc";
import { QRVM_ZERO_ADDRESS } from "./qip55";

const hash = `0x${"12".repeat(32)}`;
const secret = `0x${"34".repeat(32)}`;
const account = `Q${"ab".repeat(64)}`;
const timeout = 1_800_007_200;
const token = `Q${"cd".repeat(64)}`;
const cases: [QrvmHtlcMethod, string[], (string | number | bigint)[]][] = [
  ["lockNative", ["bytes32", "address", "uint256"], [hash, account, timeout]],
  ["lockNativeOpen", ["bytes32", "uint256"], [hash, timeout]],
  ["assign", ["bytes32", "address"], [hash, account]],
  ["claim", ["bytes32", "bytes32"], [hash, secret]],
  ["refund", ["bytes32"], [hash]],
  ["release", ["bytes32"], [hash]],
  ["getSwap", ["bytes32"], [hash]],
  ["withdraw", ["address", "address", "uint256"], [token, account, 7n]],
  ["withdrawAll", ["address", "address"], [token, account]],
  ["pushCredit", ["address", "address"], [token, account]],
  ["creditOf", ["address", "address"], [token, account]],
  ["outstandingCredit", ["address"], [token]],
  ["deliveryGasPolicy", [], []],
];

describe("bounded QRVM HTLC codec", () => {
  it.each(cases)("matches official web3 ABI for %s", (method, types, values) => {
    const reference = encodeFunctionCall(
      {
        type: "function",
        name: method,
        inputs: types.map((type, index) => ({ name: `arg${index}`, type })),
      },
      values.map(String),
    );
    expect(encodeQrvmHtlc(method, values).toLowerCase()).toBe(reference.toLowerCase());
  });

  it("uses the selectors Hyperion 0.4.0 compiled into HTLCv3", () => {
    // methodIdentifiers of the qualified QRL artifact: the first 4 bytes of the
    // Keccak-512 hash of each signature. A codec on Keccak-256 calls none of them.
    const compiled: Record<QrvmHtlcMethod, string> = {
      lockNative: "52b5fbe3",
      lockNativeOpen: "4b008293",
      assign: "4bd306d6",
      claim: "c5816094",
      refund: "308c2952",
      release: "b0219f37",
      getSwap: "48b27f81",
      withdraw: "bdb7cb75",
      withdrawAll: "a886def7",
      pushCredit: "0a267e1c",
      creditOf: "65e0cfbe",
      outstandingCredit: "946ad67c",
      deliveryGasPolicy: "f150fe40",
    };
    for (const [method, , values] of cases) {
      expect(encodeQrvmHtlc(method, values).slice(0, 10)).toBe(`0x${compiled[method]}`);
    }
    expect(qrvmSelector("claim(bytes32,bytes32)")).toBe("0xc5816094");
  });

  it("derives QRL event topics as the whole Keccak-512 hash of the signature", () => {
    const signature = "PayoutCredited(address,address,bytes32,uint256)";
    expect(qrvmEventTopic(signature)).toBe(encodeEventSignature(signature));
    expect(qrvmEventTopic(signature)).toMatch(/^0x[0-9a-f]{128}$/);
  });

  it("keeps all 64 address bytes significant", () => {
    const other = `Q${"ab".repeat(63)}cd`;
    expect(encodeQrvmHtlc("assign", [hash, account])).not.toBe(
      encodeQrvmHtlc("assign", [hash, other]),
    );
    expect(encodeQrvmHtlc("assign", [hash, account]).slice(-128)).toBe(account.slice(1));
  });

  it("rejects legacy addresses, malformed bytes, and invalid integer bounds", () => {
    expect(() => encodeQrvmHtlc("assign", [hash, `Q${"ab".repeat(20)}`])).toThrow();
    expect(() => encodeQrvmHtlc("claim", [hash, "0x12"])).toThrow();
    for (const value of [-1, 1.1, Number.MAX_SAFE_INTEGER + 1, 1n << 256n, "-1", "1e3"]) {
      expect(() => encodeQrvmHtlc("lockNativeOpen", [hash, value])).toThrow();
    }
    expect(() => encodeQrvmHtlc("getSwap", [hash, hash])).toThrow();
  });

  const encodedSwap = () =>
    encodeParameters(
      ["address", "address", "address", "uint256", "uint256", "uint8", "bytes32"],
      [
        account,
        `Q${"cd".repeat(64)}`,
        `Q${"0".repeat(128)}`,
        "1000000000000000000",
        String(timeout),
        "1",
        secret,
      ],
    );

  it("decodes the official ABI getSwap result without address truncation", () => {
    expect(decodeQrvmSwap(encodedSwap())).toEqual({
      initiator: `0x${"ab".repeat(64)}`,
      recipient: `0x${"cd".repeat(64)}`,
      token: `0x${"0".repeat(128)}`,
      amount: 10n ** 18n,
      timeout,
      status: 1,
      preimage: secret,
    });
  });

  it("encodes the native-coin credit key as the all-zero address word", () => {
    // HTLCv3 keys native-coin escrow and credits on address(0), which
    // carries no checksum to verify, so the codec accepts exactly that word
    // and nothing else in raw hexadecimal form.
    const encoded = encodeQrvmHtlc("creditOf", [QRVM_ZERO_ADDRESS, account]);
    expect(encoded.slice(10, 10 + 128)).toBe("0".repeat(128));
    expect(() => encodeQrvmHtlc("creditOf", [`0x${"ab".repeat(64)}`, account])).toThrow();
  });

  it("decodes one and two uint256 return words with strict padding", () => {
    expect(decodeQrvmUints(encodeParameters(["uint256"], ["42"]), 1)).toEqual([42n]);
    expect(
      decodeQrvmUints(encodeParameters(["uint256", "uint256"], ["100000", "150000"]), 2),
    ).toEqual([100_000n, 150_000n]);
    expect(() => decodeQrvmUints(`0x${"0".repeat(127)}1`, 2)).toThrow(/64-byte word/);
    expect(() => decodeQrvmUints(`0x1${"0".repeat(127)}`, 1)).toThrow(/padding/);
  });

  it("rejects wrong word width, padded overflow, invalid status, and bytes32 tails", () => {
    const raw = encodedSwap();
    expect(() => decodeQrvmSwap(raw.slice(0, -2))).toThrow();
    expect(() => decodeQrvmSwap(raw + "00")).toThrow();
    expect(() => decodeQrvmSwap(raw.slice(0, 2 + 3 * 128) + "1" + raw.slice(3 + 3 * 128))).toThrow(
      /padding/,
    );
    expect(() =>
      decodeQrvmSwap(raw.slice(0, 2 + 5 * 128) + "4".padStart(128, "0") + raw.slice(2 + 6 * 128)),
    ).toThrow(/status/);
    expect(() => decodeQrvmSwap(raw.slice(0, -1) + "1")).toThrow(/padding/);
  });
});
