// The broadcast-lock table and the report parser, with an injected clock.
// The routes over a running book are covered in lock-sent-routes.test.ts.

import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import { ApiError } from "./errors.js";
import {
  LOCK_SENT_TTL_S,
  LockSentTable,
  MAX_LOCK_SENT_ENTRIES,
  parseLockSentReport,
} from "./lock-sent.js";

const T0 = 1_800_000_000;
const ETH_HASH = `0x${"1a".repeat(32)}`;
const OTHER_ETH_HASH = `0x${"5e".repeat(32)}`;
const QRL_HASH_64 = `0x${"2b".repeat(64)}`;
const QRL_HASH_32 = `0x${"3c".repeat(32)}`;
const ORDER = "a".repeat(64);

class Clock {
  constructor(public seconds: number) {}
  now = (): number => this.seconds;
}

function refusedWith(run: () => unknown, status: number): void {
  assert.throws(run, (error: unknown) => {
    assert.ok(error instanceof ApiError);
    assert.equal(error.status, status);
    return true;
  });
}

const orderId = (index: number): string => index.toString(16).padStart(64, "0");

void describe("lock-sent table", () => {
  void it("serves a recorded report with the book's receive time", () => {
    const clock = new Clock(T0);
    const table = new LockSentTable({ now: clock.now });
    assert.equal(table.read(ORDER), null);
    assert.deepEqual(table.record(ORDER, "eth", ETH_HASH), {
      leg: "eth",
      txHash: ETH_HASH,
      sentAt: T0,
    });
    clock.seconds += 30;
    assert.deepEqual(table.read(ORDER), {
      leg: "eth",
      txHash: ETH_HASH,
      sentAt: T0,
    });
  });

  void it("keeps one entry per order and lets a later report replace it", () => {
    const clock = new Clock(T0);
    const table = new LockSentTable({ now: clock.now });
    table.record(ORDER, "eth", ETH_HASH);
    clock.seconds += 10;
    // The same report again changes nothing, its receive time included.
    assert.equal(table.record(ORDER, "eth", ETH_HASH).sentAt, T0);
    clock.seconds += 10;
    assert.deepEqual(table.record(ORDER, "eth", OTHER_ETH_HASH), {
      leg: "eth",
      txHash: OTHER_ETH_HASH,
      sentAt: T0 + 20,
    });
    assert.equal(table.size, 1);
    assert.equal(table.read(ORDER)?.txHash, OTHER_ETH_HASH);
  });

  void it("drops a report once it is six hours old", () => {
    assert.equal(LOCK_SENT_TTL_S, 6 * 3600);
    const clock = new Clock(T0);
    const table = new LockSentTable({ now: clock.now });
    table.record(ORDER, "qrl", QRL_HASH_64);
    clock.seconds = T0 + LOCK_SENT_TTL_S - 1;
    assert.equal(table.read(ORDER)?.txHash, QRL_HASH_64);
    clock.seconds = T0 + LOCK_SENT_TTL_S;
    assert.equal(table.read(ORDER), null);
    assert.equal(table.size, 0, "the expired entry is deleted");
  });

  void it("drops the expired entries of other orders while it works", () => {
    const clock = new Clock(T0);
    const table = new LockSentTable({ now: clock.now });
    table.record(orderId(1), "eth", ETH_HASH);
    clock.seconds = T0 + LOCK_SENT_TTL_S;
    table.record(orderId(2), "eth", ETH_HASH);
    assert.equal(table.size, 1);
    assert.equal(table.read(orderId(1)), null);
    assert.equal(table.read(orderId(2))?.sentAt, T0 + LOCK_SENT_TTL_S);
  });

  void it("drops a report once its order is no longer locking", () => {
    const clock = new Clock(T0);
    const table = new LockSentTable({ now: clock.now });
    table.record(orderId(1), "eth", ETH_HASH);
    table.record(orderId(2), "qrl", QRL_HASH_32);
    const locking = new Set([orderId(2)]);
    table.retain((id) => locking.has(id));
    assert.equal(table.read(orderId(1)), null);
    assert.equal(table.read(orderId(2))?.txHash, QRL_HASH_32);
    assert.equal(table.size, 1);
    locking.clear();
    table.retain((id) => locking.has(id));
    assert.equal(table.size, 0);
  });

  void it("holds a bounded number of reports and lets the oldest go first", () => {
    assert.equal(MAX_LOCK_SENT_ENTRIES, 512);
    const clock = new Clock(T0);
    const table = new LockSentTable({ now: clock.now, maxEntries: 3 });
    for (let index = 1; index <= 3; index += 1) {
      table.record(orderId(index), "eth", ETH_HASH);
      clock.seconds += 1;
    }
    // A replaced report counts as the newest.
    table.record(orderId(1), "eth", OTHER_ETH_HASH);
    table.record(orderId(4), "eth", ETH_HASH);
    assert.equal(table.size, 3);
    assert.equal(table.read(orderId(2)), null, "the oldest report left");
    for (const index of [1, 3, 4]) {
      assert.notEqual(table.read(orderId(index)), null);
    }
    const full = new LockSentTable({ now: clock.now });
    for (let index = 0; index < MAX_LOCK_SENT_ENTRIES + 5; index += 1) {
      full.record(orderId(index), "eth", ETH_HASH);
    }
    assert.equal(full.size, MAX_LOCK_SENT_ENTRIES);
    assert.equal(full.read(orderId(0)), null);
    assert.notEqual(full.read(orderId(MAX_LOCK_SENT_ENTRIES + 4)), null);
  });
});

void describe("lock-sent report parser", () => {
  void it("takes the order's initiator leg with a hash that fits it", () => {
    assert.deepEqual(
      parseLockSentReport({ leg: "eth", txHash: ETH_HASH }, "eth"),
      { leg: "eth", txHash: ETH_HASH },
    );
    // The maker capability may ride in the body; the store checks it.
    assert.deepEqual(
      parseLockSentReport(
        { leg: "eth", txHash: ETH_HASH, token: "ab".repeat(32) },
        "eth",
      ),
      { leg: "eth", txHash: ETH_HASH },
    );
    for (const txHash of [QRL_HASH_64, QRL_HASH_32]) {
      assert.deepEqual(parseLockSentReport({ leg: "qrl", txHash }, "qrl"), {
        leg: "qrl",
        txHash,
      });
    }
  });

  void it("refuses the leg the maker does not lock first", () => {
    refusedWith(
      () => parseLockSentReport({ leg: "qrl", txHash: QRL_HASH_64 }, "eth"),
      400,
    );
    refusedWith(
      () => parseLockSentReport({ leg: "eth", txHash: ETH_HASH }, "qrl"),
      400,
    );
  });

  void it("refuses a hash that does not fit its leg", () => {
    for (const txHash of [
      QRL_HASH_64,
      `0x${"1A".repeat(32)}`,
      ETH_HASH.slice(2),
      `${ETH_HASH}0`,
      `0x${"zz".repeat(32)}`,
      1,
      null,
      undefined,
    ]) {
      refusedWith(
        () => parseLockSentReport({ leg: "eth", txHash }, "eth"),
        400,
      );
    }
    for (const txHash of [
      `0x${"2b".repeat(48)}`,
      `0x${"2B".repeat(64)}`,
      QRL_HASH_64.slice(2),
      `${QRL_HASH_64}00`,
    ]) {
      refusedWith(
        () => parseLockSentReport({ leg: "qrl", txHash }, "qrl"),
        400,
      );
    }
  });

  void it("refuses missing, unknown and malformed fields", () => {
    for (const body of [
      {},
      { leg: "eth" },
      { txHash: ETH_HASH },
      { leg: "eth", txHash: ETH_HASH, sentAt: T0 },
      { leg: "ETH", txHash: ETH_HASH },
      { leg: 1, txHash: ETH_HASH },
    ]) {
      refusedWith(() => parseLockSentReport(body, "eth"), 400);
    }
  });
});
