import { strict as assert } from "node:assert";
import { afterEach, describe, it } from "node:test";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { createHealthServer, MakerHealth } from "./health.js";

let server: Server | null = null;

afterEach(async () => {
  if (server === null) return;
  await new Promise<void>((resolve, reject) =>
    server?.close((err) => {
      if (err === undefined) resolve();
      else reject(err);
    }),
  );
  server = null;
});

describe("market maker health", () => {
  it("reports retention waits and upstream backoff without hiding settlement progress", () => {
    let now = 1_800_000_000_000;
    const health = new MakerHealth({
      deploymentFingerprint: "sha256:test",
      assets: ["ETH"],
      draining: false,
      staleAfterMs: 60_000,
      now: () => now,
    });
    health.markRuntimeVerified();
    health.markTickStarted(2);
    health.markTickCompleted(2, 0);
    health.markQuoteAdmission(60, 0);
    assert.equal(health.snapshot().status, "ok");
    assert.equal(health.snapshot().quoteAdmission.state, "waiting-retention");
    health.markQuoteAdmission(20, now / 1000 + 30);
    assert.equal(health.snapshot().status, "degraded");
    assert.equal(health.snapshot().quoteAdmission.state, "backoff");
    assert.equal(health.snapshot().lastTickErrorCount, 0);
    now += 30_000;
    assert.equal(health.snapshot().status, "ok");
    assert.equal(health.snapshot().quoteAdmission.state, "active");
  });
  it("moves from starting to healthy after verification and a clean tick", () => {
    let now = 1_800_000_000_000;
    const health = new MakerHealth({
      deploymentFingerprint: "sha256:test",
      assets: ["ETH"],
      draining: false,
      staleAfterMs: 60_000,
      now: () => now,
    });
    assert.equal(health.snapshot().status, "starting");
    health.markRuntimeVerified();
    health.markTickStarted(1);
    now += 1_000;
    health.markTickCompleted(2, 0);
    assert.deepEqual(
      { status: health.snapshot().status, ready: health.snapshot().ready },
      { status: "ok", ready: true },
    );
    assert.equal(health.snapshot().managedOrders, 2);
  });

  it("degrades on tick errors and recovers after a clean tick", () => {
    let now = 1_800_000_000_000;
    const health = new MakerHealth({
      deploymentFingerprint: "sha256:test",
      assets: ["ETH"],
      draining: false,
      staleAfterMs: 60_000,
      now: () => now,
    });
    health.markRuntimeVerified();
    health.markTickStarted(0);
    health.markTickCompleted(0, 2);
    assert.equal(health.snapshot().status, "degraded");
    assert.equal(health.snapshot().consecutiveFailedTicks, 1);
    now += 1_000;
    health.markTickStarted(0);
    health.markTickCompleted(0, 0);
    assert.equal(health.snapshot().status, "ok");
    assert.equal(health.snapshot().consecutiveFailedTicks, 0);
  });

  void it("degrades while the order book does not answer, leaving the tick error counts alone", () => {
    const health = new MakerHealth({
      deploymentFingerprint: "sha256:test",
      assets: ["ETH"],
      draining: false,
      staleAfterMs: 60_000,
    });
    health.markRuntimeVerified();
    health.markTickStarted(4);
    health.markBookUnavailable(true);
    health.markTickCompleted(4, 0);
    const down = health.snapshot();
    assert.equal(down.status, "degraded");
    assert.equal(down.bookUnavailable, true);
    assert.equal(down.lastTickErrorCount, 0);
    assert.equal(down.consecutiveFailedTicks, 0);
    health.markTickStarted(4);
    health.markBookUnavailable(false);
    health.markTickCompleted(4, 0);
    assert.equal(health.snapshot().status, "ok");
    assert.equal(health.snapshot().bookUnavailable, false);
  });

  it("degrades when a running tick stops making progress", () => {
    let now = 1_800_000_000_000;
    const health = new MakerHealth({
      deploymentFingerprint: "sha256:test",
      assets: ["ETH"],
      draining: false,
      staleAfterMs: 60_000,
      now: () => now,
    });
    health.markRuntimeVerified();
    health.markTickStarted(0);
    now += 60_001;
    assert.equal(health.snapshot().status, "degraded");
  });

  it("serves only sanitized health data and uses readiness status codes", async () => {
    const health = new MakerHealth({
      deploymentFingerprint: "sha256:test",
      assets: ["ETH", "USDC"],
      draining: true,
      staleAfterMs: 60_000,
    });
    server = createHealthServer(health);
    await new Promise<void>((resolve) =>
      server?.listen(0, "127.0.0.1", resolve),
    );
    const address = server.address() as AddressInfo;
    const starting = await fetch(`http://127.0.0.1:${address.port}/health`);
    assert.equal(starting.status, 503);
    health.markRuntimeVerified();
    health.markTickStarted(0);
    health.markTickCompleted(0, 0);
    const ready = await fetch(`http://127.0.0.1:${address.port}/health`);
    assert.equal(ready.status, 200);
    const raw = await ready.text();
    assert.doesNotMatch(raw, /private|hexseed|rpc|address|balance|orderId/i);
    assert.match(raw, /"deploymentFingerprint":"sha256:test"/);
    assert.match(raw, /"draining":true/);
    const missing = await fetch(`http://127.0.0.1:${address.port}/other`);
    assert.equal(missing.status, 404);
  });

  it("reports the two kinds of parked credit apart, and neither changes the status", () => {
    // A drain waits for the maker's own credits to reach zero. A courtesy push
    // to an address that can never receive is unclearable, so counting it with
    // them would block the documented cutover forever, which one hostile take
    // could arrange. Neither flips the status: an operator resolves them, and
    // holding at degraded would bury every other signal.
    const health = new MakerHealth({
      deploymentFingerprint: "sha256:test",
      assets: ["ETH"],
      draining: false,
      staleAfterMs: 60_000,
    });
    health.markRuntimeVerified();
    health.markTickStarted(0);
    health.markTickCompleted(0, 0);
    assert.equal(health.snapshot().strandedCredits, 0);
    assert.equal(health.snapshot().parkedCounterpartyCredits, 0);
    health.markStrandedCredits(2);
    health.markParkedCounterpartyCredits(3);
    const snapshot = health.snapshot();
    assert.equal(snapshot.strandedCredits, 2);
    assert.equal(snapshot.parkedCounterpartyCredits, 3);
    assert.equal(snapshot.status, "ok");
  });
});
