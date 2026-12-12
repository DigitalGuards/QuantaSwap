import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import {
  assertPortableDeployment,
  assertRuntimeChainIds,
  makeDeploymentIdentity,
  parseDeploymentIdentity,
  sameDeployment,
} from "./deployment.js";
import { protocolV2Config } from "./protocol-v2-config.js";

const CONFIG = {
  ethChainId: "11155111",
  qrlChainId: "1337",
  ethHtlc: "0x910D5d4a7f2037c01F3B4C835167357e89909281",
  qrlHtlc: `Q${"23".repeat(64)}`,
};

// Block 0 of the QRL 2.0 test network with 512-bit hashes (chain 3151910),
// the network before RC1. Its HTLCv3 sits at the same address as on RC1.
const PREVIOUS_GENESIS =
  "0xf0866f8b77f56b0cc5e179300fd361a97e066df706f131a57dbb062f6f8a05ad3ccb7c4b3373565e75a8e5efff0d7d3fe06c6f3484058945d885e18b71089d10";

describe("deployment identity", () => {
  it("accepts the real checksummed v3 contract and rejects other deployment identities", () => {
    assert.doesNotThrow(() => {
      assertPortableDeployment(makeDeploymentIdentity(protocolV2Config));
    });
    assert.doesNotThrow(() => {
      assertPortableDeployment(
        makeDeploymentIdentity({
          ...protocolV2Config,
          qrlHtlc: `Q${protocolV2Config.qrlHtlc.slice(1).toLowerCase()}`,
        }),
      );
    });
    for (const override of [
      { qrlHtlc: `Q${"11".repeat(64)}` },
      { ethHtlc: `0x${"11".repeat(20)}` },
      { qrlChainId: "1337" },
      { qrlGenesisHash: `0x${"11".repeat(32)}` },
      // The previous network: same HTLC addresses, its own chain id and block 0.
      { qrlChainId: "3151910", qrlGenesisHash: PREVIOUS_GENESIS },
      { qrlChainId: "3151910" },
      { qrlGenesisHash: PREVIOUS_GENESIS },
    ]) {
      assert.throws(() => {
        assertPortableDeployment(
          makeDeploymentIdentity({ ...protocolV2Config, ...override }),
        );
      }, /signing domain/);
    }
  });
  void it("tells a maker state file of the previous network apart from RC1", () => {
    const current = makeDeploymentIdentity(protocolV2Config);
    const previous = makeDeploymentIdentity({
      ...protocolV2Config,
      qrlChainId: "3151910",
      qrlGenesisHash: PREVIOUS_GENESIS,
    });
    assert.equal(previous.qrlHtlc, current.qrlHtlc);
    assert.notEqual(previous.configFingerprint, current.configFingerprint);
    assert.equal(sameDeployment(previous, current), false);
  });
  it("binds the genesis and preserves the legacy identity boundary", () => {
    const identity = makeDeploymentIdentity(CONFIG);
    assert.equal(identity.schemaVersion, 2);
    assert.throws(
      () =>
        parseDeploymentIdentity({ ...identity, schemaVersion: 1 }, "legacy"),
      /malformed/,
    );
    assert.throws(
      () =>
        parseDeploymentIdentity(
          { ...identity, qrlGenesisHash: `0x${"1".repeat(64)}` },
          "changed genesis",
        ),
      /fingerprint is invalid/,
    );
    assert.equal(
      sameDeployment(
        identity,
        makeDeploymentIdentity({
          ...CONFIG,
          qrlGenesisHash: `0x${"1".repeat(64)}`,
        }),
      ),
      false,
    );
  });
  it("canonicalizes addresses and chain IDs into a stable fingerprint", () => {
    const a = makeDeploymentIdentity(CONFIG);
    const b = makeDeploymentIdentity({
      ...CONFIG,
      ethChainId: "0xaa36a7",
      qrlChainId: "0x539",
      ethHtlc: CONFIG.ethHtlc.toLowerCase(),
      qrlHtlc: `Q${CONFIG.qrlHtlc.slice(1).toUpperCase()}`,
    });
    assert.ok(sameDeployment(a, b));
    assert.match(a.configFingerprint, /^sha256:[0-9a-f]{64}$/);
  });

  it("rejects a fingerprint that does not cover the stored fields", () => {
    const identity = makeDeploymentIdentity(CONFIG);
    assert.throws(
      () =>
        parseDeploymentIdentity(
          { ...identity, ethChainId: "1" },
          "test identity",
        ),
      /fingerprint is invalid/,
    );
  });

  it("accepts the expected runtime chain IDs in RPC hexadecimal form", () => {
    assert.doesNotThrow(() => {
      assertRuntimeChainIds(
        makeDeploymentIdentity(CONFIG),
        "0xaa36a7",
        "0x539",
      );
    });
  });

  it("fails closed when either RPC is connected to another chain", () => {
    const identity = makeDeploymentIdentity(CONFIG);
    assert.throws(() => {
      assertRuntimeChainIds(identity, "0x1", "0x539");
    }, /RPC chain mismatch/);
    assert.throws(() => {
      assertRuntimeChainIds(identity, "0xaa36a7", "0x1");
    }, /RPC chain mismatch/);
  });
});
