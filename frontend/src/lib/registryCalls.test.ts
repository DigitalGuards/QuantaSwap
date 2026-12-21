import { describe, expect, it } from "vitest";
import { encodeRegistryIntent } from "./registryCalls";
import { decodeRegistryLog } from "./registry-payload";
import fixture from "../../../server/src/registry-rc1-fixture.json";
import recordedTx from "./registry-rc1-intent-tx.json";

describe("encodeRegistryIntent", () => {
  it("rebuilds the recorded RC1 intent transaction from its IntentPosted log", () => {
    const log = fixture.logs.find((entry) => entry.transactionHash === recordedTx.hash);
    expect(log).toBeDefined();
    const event = decodeRegistryLog({ topics: log?.topics ?? [], data: log?.data ?? "0x" });
    if (event.kind !== "IntentPosted") throw new Error("expected the IntentPosted log");
    expect(recordedTx.to.toLowerCase()).toBe(fixture.registry.toLowerCase());
    expect(recordedTx.input.slice(0, 10)).toBe("0x5e634968");
    expect(
      encodeRegistryIntent({
        maker: event.maker,
        orderId: event.orderId,
        intentId: event.intentId,
        expiresAt: Number(event.expiresAt),
        payload: event.payload,
      }),
    ).toBe(recordedTx.input);
  });

  it("refuses malformed words and payloads", () => {
    const base = {
      maker: `Q${"1".repeat(128)}`,
      orderId: `0x${"2".repeat(64)}`,
      intentId: `0x${"3".repeat(64)}`,
      expiresAt: 1_800_000_000,
      payload: new Uint8Array([1, 2, 3]),
    };
    expect(() => encodeRegistryIntent(base)).not.toThrow();
    expect(() => encodeRegistryIntent({ ...base, orderId: "0x12" })).toThrow(/bytes32/);
    expect(() => encodeRegistryIntent({ ...base, payload: new Uint8Array() })).toThrow(/size/);
    expect(() => encodeRegistryIntent({ ...base, payload: new Uint8Array(8193) })).toThrow(/size/);
    expect(() => encodeRegistryIntent({ ...base, expiresAt: 0 })).toThrow(/expiry/);
    expect(() => encodeRegistryIntent({ ...base, maker: "Q12" })).toThrow();
  });
});
