// The optional registry cross-effect on the signed book: a confirmed on-chain
// cancel or fill by the order's own maker closes the open signed order with
// the same derived id, and the row reloads from disk.

import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { isRecord } from "./guards.js";
import {
  ORDER_V1_DEPLOYMENT,
  verifyOrderV1,
  type FillV1Terms,
} from "./order-signing.js";
import { fillMatchesOrder, type RegistryWithdrawal } from "./registry-index.js";
import { sha256Hex } from "./registry-payload.js";
import { testKey } from "./quote-test-helper.js";
import { fillBytes } from "./registry-test-helper.js";
import { signedFillBodies } from "./signed-fill-test-helper.js";
import { OrderStore } from "./store.js";

const directories: string[] = [];
after(() => {
  for (const directory of directories) {
    rmSync(directory, { recursive: true, force: true });
  }
});

const MAKER = testKey(61).account;
const OTHER = `Q${"3c".repeat(64)}`;

function record(value: unknown): Record<string, unknown> {
  assert.ok(isRecord(value));
  return value;
}

function text(value: unknown): string {
  assert.equal(typeof value, "string");
  return String(value);
}

function num(value: unknown): number {
  assert.equal(typeof value, "number");
  return Number(value);
}

function openSignedOrder(nonceByte: number) {
  const directory = mkdtempSync(join(tmpdir(), "registry-withdraw-"));
  directories.push(directory);
  const file = join(directory, "orders.json");
  const store = new OrderStore(file);
  const now = Math.floor(Date.now() / 1000);
  const bodies = signedFillBodies({
    now,
    nonceByte,
    direction: "eth->qrl",
    visibility: "public",
    makerToken: "a1".repeat(32),
  });
  const verified = verifyOrderV1(bodies.create.order, bodies.create.auth, {
    now,
  });
  store.createVerified(verified, { makerToken: "a1".repeat(32) });
  return { store, file, now, bodies, verified };
}

/** The maker's FillV2 of the helper, as the registry would carry it. */
function registryFill(
  opened: ReturnType<typeof openSignedOrder>,
  overrides: Partial<FillV1Terms> = {},
): RegistryWithdrawal {
  const fill = record(opened.bodies.fill.fill);
  const auth = record(opened.bodies.fill.auth);
  const terms: FillV1Terms = {
    orderDigest: text(fill.orderDigest),
    orderNonce: opened.verified.auth.nonce,
    intentDigest: text(fill.intentDigest),
    fillNonce: text(auth.nonce),
    takerEthAccount: `eip155:11155111:${text(fill.takerEthAccount)}`,
    takerQrlAccount: text(fill.takerQrlAccount),
    releaseCommitment: text(fill.releaseCommitment),
    hashlock: text(fill.hashlock),
    initiatorTimeout: String(num(fill.initiatorTimeout)),
    responderTimeout: String(num(fill.responderTimeout)),
    issuedAt: String(num(auth.issuedAt)),
    respondBy: String(num(auth.expiresAt)),
    ...ORDER_V1_DEPLOYMENT,
    ...overrides,
  };
  return {
    kind: "filled",
    maker: MAKER,
    orderId: `0x${opened.verified.orderId}`,
    source: {
      blockNumber: 100,
      blockHash: `0x${"ab".repeat(64)}`,
      blockTimestamp: opened.now + 10,
      transactionHash: `0x${"cd".repeat(64)}`,
      logIndex: 0,
    },
    fill: {
      maker: MAKER,
      orderId: `0x${opened.verified.orderId}`,
      taker: terms.takerQrlAccount,
      intentId: terms.intentDigest,
      hashlock: terms.hashlock,
      payload: fillBytes(terms),
    },
  };
}

void describe("registry withdrawal of a signed book order", () => {
  void it("closes the open order of the same maker on a cancel, and the row reloads", async () => {
    const opened = openSignedOrder(0x10);
    const { store, file, verified } = opened;
    assert.equal(store.withdrawForRegistry(verified.orderId, OTHER), false);
    assert.equal(store.get(verified.orderId).status, "open");
    assert.equal(store.withdrawForRegistry(verified.orderId, MAKER), true);
    await store.flush();
    assert.equal(store.get(verified.orderId).status, "cancelled");
    assert.equal(store.listOpen().length, 0);
    // Applying it again changes nothing.
    assert.equal(store.withdrawForRegistry(verified.orderId, MAKER), false);
    const reloaded = new OrderStore(file);
    const row = reloaded.get(verified.orderId);
    assert.equal(row.status, "cancelled");
    assert.equal(row.cancelProof, undefined);
  });

  void it("closes it on a fill only when the fill checks out against the book's copy", async () => {
    const opened = openSignedOrder(0x20);
    const { store, verified } = opened;
    const foreign = registryFill(opened, {
      orderDigest: sha256Hex(new TextEncoder().encode("another order")),
    });
    assert.equal(
      store.withdrawForRegistry(verified.orderId, MAKER, (bytes) =>
        fillMatchesOrder(foreign, bytes),
      ),
      false,
    );
    assert.equal(store.get(verified.orderId).status, "open");
    const matching = registryFill(opened);
    assert.equal(
      store.withdrawForRegistry(verified.orderId, MAKER, (bytes) =>
        fillMatchesOrder(matching, bytes),
      ),
      true,
    );
    await store.flush();
    assert.equal(store.get(verified.orderId).status, "cancelled");
  });
});
