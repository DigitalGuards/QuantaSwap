import { isRecord } from "./guards.js";
// QuantaSwap order book service. Plain node:http with a small, lockfile-pinned
// cryptographic verification boundary.
// Served same-origin behind nginx (/api -> 127.0.0.1:PORT) in production
// and behind the Vite dev proxy locally.

import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { resolveClientIp } from "./client-ip.js";
import { readConfig } from "./config.js";
import { corsHeaders, corsMode, preflightHeaders } from "./cors.js";
import {
  FederationFeed,
  FederationResponseTooLargeError,
  MAX_FEDERATION_RESPONSE_BYTES,
  serializeFederationPage,
  shouldRecordFederationCheckpoint,
  type FederationPage,
} from "./federation.js";
import {
  FederationConcurrencyLimiter,
  FederationResetLimiter,
  FederationResponseCache,
  federationBearerAuthorized,
  federationResponseCacheKey,
} from "./federation-reset.js";
import { FederationPeerSync } from "./peer-sync.js";
import { FederationPeerTransport } from "./peer-transport.js";
import {
  BookLease,
  ProcessLeaseLostError,
  ProcessLeaseUnverifiableError,
} from "./process-lease.js";
import {
  admissionLane,
  InflightWriteBound,
  laneCeiling,
  type AdmissionLane,
} from "./admission.js";
import { ApiError, OrderStore, OrderStorePersistenceError } from "./store.js";
import { verifyOrderV1 } from "./order-signing.js";
import { protocolV2Config } from "./protocol-v2-config.js";
import {
  RegistryIndex,
  bookRegistryPolicy,
  fillMatchesOrder,
} from "./registry-index.js";
import { HttpRegistryRpc } from "./registry-rpc.js";
import { SpotPriceCache } from "./prices.js";
import { LockSentTable, parseLockSentReport } from "./lock-sent.js";
import { QuoteTable, RequestTable } from "./quotes.js";
import { BoundedSseWriter } from "./stream.js";

const config = readConfig();
const MAX_BODY_BYTES = 4096;
const MAX_SIGNED_BODY_BYTES = 32 * 1024;
const QRL_ACCOUNT_RE = /^Q[0-9a-f]{128}$/;
let shuttingDown = false;

// Naive per-IP rate limit, resets every minute. Enough to blunt scripted
// spam on a testnet demo; Cloudflare fronts the real thing. Both ceilings
// leave room for the local market maker (un-proxied, so keyed to
// 127.0.0.1): at a 5s tick it issues one view GET plus one heartbeat per
// open listing PLUS one view GET per in-flight take. At multi-pair prod
// depth (28 listings) that is ~672 read-class calls/min before a single
// take is in flight, so the read ceiling is sized at roughly 2x that
// baseline; starving heartbeats flaps the maker "offline" mid-swap. A
// price-drift reprice cancels and reposts the whole book inside one
// mutation window.
const WINDOW_MS = 60_000;
const MAX_MUTATIONS_PER_WINDOW = 120;
const MAX_READS_PER_WINDOW = 1440;
const hits = new Map<
  string,
  { windowStart: number; reads: number; mutations: number }
>();
const publicFederationResetLimiter = new FederationResetLimiter();
const publicFederationRequestLimiter = new FederationResetLimiter({
  perSourceLimit: 240,
  globalLimit: 3840,
});
const publicFederationConcurrencyLimiter = new FederationConcurrencyLimiter({
  perSourceLimit: 1,
  globalLimit: 4,
});
const authenticatedFederationResetLimiter = new FederationResetLimiter({
  perSourceLimit: 4,
  globalLimit: 64,
});
const authenticatedFederationRequestLimiter = new FederationResetLimiter({
  perSourceLimit: 240,
  globalLimit: 3840,
});
const authenticatedFederationConcurrencyLimiter =
  new FederationConcurrencyLimiter({
    perSourceLimit: 1,
    globalLimit: 16,
  });
const federationResponseCache = new FederationResponseCache({
  maxEntries: 128,
  maxBytes: MAX_FEDERATION_RESPONSE_BYTES * 2,
  ttlMs: 5_000,
});
const serializedFederationPages = new WeakMap<FederationPage, string>();
const spotPriceCache = new SpotPriceCache();

function windowFor(ip: string): {
  windowStart: number;
  reads: number;
  mutations: number;
} {
  const now = Date.now();
  let entry = hits.get(ip);
  if (!entry || now - entry.windowStart > WINDOW_MS) {
    entry = { windowStart: now, reads: 0, mutations: 0 };
    hits.set(ip, entry);
    if (hits.size > 10_000) hits.clear();
  }
  return entry;
}

/**
 * Whether this source has already used its class budget. Class-scoped: a burst
 * of mutations (a full-book reprice) must not starve reads (heartbeats, view
 * polls), or the maker goes "offline" and stalls in-flight swaps for the rest
 * of the window. Counting is a separate step, so a request the book never
 * admitted does not spend the source's budget.
 */
function rateLimitExceeded(ip: string, mutation: boolean): boolean {
  const entry = windowFor(ip);
  return mutation
    ? entry.mutations >= MAX_MUTATIONS_PER_WINDOW
    : entry.reads >= MAX_READS_PER_WINDOW;
}

function recordRequest(ip: string, mutation: boolean): void {
  const entry = windowFor(ip);
  if (mutation) entry.mutations += 1;
  else entry.reads += 1;
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  sendSerializedJson(res, status, body);
}

function sendSerializedJson(
  res: ServerResponse,
  status: number,
  body: string,
): void {
  // A client that aborted mid-body leaves nothing to answer, and writing to a
  // destroyed response throws where the caller has no way to recover.
  if (res.destroyed || res.writableEnded) return;
  res.writeHead(status, {
    "Content-Type": "application/json",
    "X-Content-Type-Options": "nosniff",
    "Cache-Control": "no-store",
  });
  res.end(body);
}

/**
 * A refusal the book produced before verifying anything. `Retry-After` names
 * the delay the client should wait, and `X-Refusal-Stage` says the reply cost
 * the book almost nothing, which a client or a load harness can read without
 * parsing the message.
 */
function sendShedJson(
  res: ServerResponse,
  status: number,
  message: string,
  retryAfterS?: number,
): void {
  if (!res.destroyed && !res.headersSent) {
    if (retryAfterS !== undefined) {
      res.setHeader("Retry-After", String(retryAfterS));
    }
    res.setHeader("X-Refusal-Stage", "pre-verification");
  }
  sendJson(res, status, { error: message });
}

function waitForResponse(
  res: ServerResponse,
  event: "drain" | "finish",
  timeoutMs: number,
): Promise<boolean> {
  if (timeoutMs <= 0 || res.destroyed) return Promise.resolve(false);
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      res.off(event, onSuccess);
      res.off("close", onFailure);
      res.off("error", onFailure);
      resolve(result);
    };
    const onSuccess = () => {
      finish(true);
    };
    const onFailure = () => {
      finish(false);
    };
    const timer = setTimeout(() => {
      res.destroy();
      finish(false);
    }, timeoutMs);
    timer.unref();
    res.once(event, onSuccess);
    res.once("close", onFailure);
    res.once("error", onFailure);
  });
}

async function sendFederationJson(
  res: ServerResponse,
  body: Buffer,
): Promise<void> {
  const deadline = Date.now() + config.streamBackpressureMs;
  res.writeHead(200, {
    "Content-Type": "application/json",
    "Content-Length": String(body.byteLength),
    "X-Content-Type-Options": "nosniff",
    "Cache-Control": "no-store",
  });
  for (let offset = 0; offset < body.byteLength; offset += 64 * 1024) {
    if (res.destroyed) return;
    const accepted = res.write(body.subarray(offset, offset + 64 * 1024));
    if (
      !accepted &&
      !(await waitForResponse(res, "drain", deadline - Date.now()))
    ) {
      return;
    }
  }
  if (res.destroyed) return;
  const finished = waitForResponse(res, "finish", deadline - Date.now());
  res.end();
  await finished;
}

function federationPageBody(page: FederationPage): string {
  const cached = serializedFederationPages.get(page);
  if (cached !== undefined) return cached;
  try {
    const serialized = serializeFederationPage(page);
    serializedFederationPages.set(page, serialized);
    return serialized;
  } catch (error) {
    if (error instanceof FederationResponseTooLargeError) {
      throw new ApiError(503, "federation snapshot exceeds the response limit");
    }
    throw error;
  }
}

type BodyOutcome = Buffer | "too-large" | "too-slow" | "aborted";

/**
 * Collects a request body under its own deadline. A client that promises a
 * body and sends none, or sends it a byte at a time, is answered and let go
 * early: the body slot and the loop are freed at the deadline, and the
 * remaining bytes are discarded without being buffered. The service request
 * timeout still closes the socket itself.
 */
function readRequestBody(
  req: IncomingMessage,
  maxBytes: number,
  timeoutMs: number,
): Promise<BodyOutcome> {
  return new Promise<BodyOutcome>((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    const finish = (outcome: BodyOutcome): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      req.off("data", onData);
      req.off("end", onEnd);
      req.off("error", onFailure);
      req.off("aborted", onFailure);
      // Anything still arriving is read and dropped, so a refused body never
      // grows in memory and never stalls the parser.
      if (outcome !== "aborted" && !req.readableEnded) req.resume();
      resolve(outcome);
    };
    const onData = (chunk: Buffer): void => {
      size += chunk.length;
      if (size > maxBytes) {
        finish("too-large");
        return;
      }
      chunks.push(chunk);
    };
    const onEnd = (): void => {
      finish(Buffer.concat(chunks));
    };
    const onFailure = (): void => {
      finish("aborted");
    };
    const timer = setTimeout(() => {
      finish("too-slow");
    }, timeoutMs);
    timer.unref();
    req.on("data", onData);
    req.once("end", onEnd);
    req.once("error", onFailure);
    req.once("aborted", onFailure);
  });
}

/**
 * Reads and parses a JSON request body before any mutation slot is taken. The
 * body read has its own per-source and global bound, because a half-open
 * request that holds a mutation slot would refuse every other writer for the
 * whole request timeout.
 */
async function readJsonBody(
  req: IncomingMessage,
  res: ServerResponse,
  ip: string,
  lane: AdmissionLane,
  maxBytes = MAX_BODY_BYTES,
): Promise<Record<string, unknown>> {
  const contentType = req.headers["content-type"];
  if (
    typeof contentType !== "string" ||
    contentType.split(";", 1)[0]?.trim().toLowerCase() !== "application/json"
  ) {
    throw new ApiError(415, "content type must be application/json").shed();
  }
  const release = bodyReadLimiter.acquire(ip, {
    perSource:
      lane === "maker"
        ? MAX_MAKER_BODY_READS_PER_SOURCE
        : MAX_BODY_READS_PER_SOURCE,
    global: laneCeiling(
      lane,
      config.maxInflightBodyReads,
      config.reservedMakerBodyReads,
    ),
  });
  if (release === null) {
    throw new ApiError(
      503,
      "order book has too many request bodies in flight, retry shortly",
    ).shed();
  }
  let outcome: BodyOutcome;
  try {
    outcome = await readRequestBody(req, maxBytes, config.bodyReadTimeoutMs);
  } finally {
    release();
  }
  if (outcome === "too-large") {
    res.setHeader("Connection", "close");
    throw new ApiError(413, "body too large").shed();
  }
  if (outcome === "too-slow") {
    res.setHeader("Connection", "close");
    throw new ApiError(408, "request body was too slow").shed();
  }
  if (outcome === "aborted") {
    throw new ApiError(400, "request body was not received").shed();
  }
  if (outcome.byteLength === 0) return {};
  try {
    const parsed: unknown = JSON.parse(outcome.toString("utf8"));
    if (!isRecord(parsed)) {
      throw new Error("not an object");
    }
    return parsed;
  } catch {
    throw new ApiError(400, "body must be a JSON object");
  }
}

// One writer per data set. Both files are taken before either is opened, so a
// second book pointed at the same data refuses to start. Two writers would
// interleave an orders rewrite with this process's feed appends.
const bookLease = ((): BookLease => {
  try {
    return BookLease.acquire([config.dataFile, config.federationDataFile]);
  } catch (error) {
    console.error(
      `[orderbook] FATAL: cannot take the single-writer lease: ${
        error instanceof Error ? error.message : "unknown lease failure"
      }`,
    );
    process.exit(1);
  }
})();

/**
 * How many times the in-write ownership check re-reads the lease before it
 * treats an unreadable one as terminal. A commit is refused only when every
 * attempt fails, because memory is then ahead of the file and the safe
 * resolution is a restart that reloads it.
 */
const LEASE_WRITE_READ_ATTEMPTS = 3;

/** Set once ownership is provably gone. Every write path is refused after it. */
let leaseLost = false;
/** Unix ms of the first refusal caused by ownership that cannot be proven. */
let leaseUnverifiableSince: number | null = null;
/** Set once the HTTP server object exists, so shutdown may be used. */
let serverConstructed = false;
/** Set while the exit handler runs, where starting a shutdown is pointless. */
let exiting = false;

/** Stop non-zero, however far startup got, and let the supervisor restart us. */
function stopForLeaseFailure(reason: string, detail: string): void {
  console.error(`[orderbook] FATAL: ${detail}`);
  // The exit handler is the last code to run, so there is nothing left to stop
  // and the caller's own error handling covers the refused write.
  if (exiting) return;
  if (!serverConstructed) process.exit(1);
  initiateShutdown(reason, 1);
  // Safety net for a connection that outlives the graceful deadline. Unref'd,
  // so it never keeps an otherwise finished process alive.
  setTimeout(() => {
    process.exit(1);
  }, config.shutdownTimeoutMs + 1000).unref();
}

/**
 * Another process owns the data now, so this one was displaced and every
 * further write is already refused. The restart either re-acquires the lease
 * or fails closed against the live holder.
 */
function onLeaseLost(reason: string): void {
  if (leaseLost) return;
  leaseLost = true;
  stopForLeaseFailure(
    "single-writer lease lost",
    `this process no longer holds the single-writer lease (${reason}). ` +
      "It stopped writing and exits so its supervisor can restart it",
  );
}

/**
 * Ownership check for an entry point that is about to change state. A proven
 * loss stops the process. An unverifiable lease surfaces in /api/status and
 * lets the caller defer. Both rethrow, so nothing is mutated either way.
 */
function assertBookOwned(): void {
  try {
    bookLease.assertOwned();
  } catch (error) {
    if (error instanceof ProcessLeaseLostError) {
      onLeaseLost(error.message);
      throw error;
    }
    if (error instanceof ProcessLeaseUnverifiableError) {
      if (leaseUnverifiableSince === null) {
        leaseUnverifiableSince = Date.now();
        console.error(`[orderbook] ${error.message}`);
      }
      throw error;
    }
    throw error;
  }
  if (leaseUnverifiableSince !== null) {
    leaseUnverifiableSince = null;
    console.log(
      "[orderbook] single-writer lease is verifiable again after an earlier read failure",
    );
  }
}

/**
 * The fence inside the store and the feed, checked once more immediately
 * before each file is touched. An entry point already proved ownership, so
 * reaching either failure here means ownership changed after the in-memory
 * state did. The files are untouched, memory is ahead of them, and the safe
 * resolution is the same in both cases: stop, and let the restart reload from
 * disk.
 */
function assertBookOwnedForWrite(): void {
  for (let attempt = 1; ; attempt += 1) {
    try {
      bookLease.assertOwned();
      return;
    } catch (error) {
      if (error instanceof ProcessLeaseLostError) {
        onLeaseLost(error.message);
        throw error;
      }
      if (error instanceof ProcessLeaseUnverifiableError) {
        // A commit runs one event-loop turn or more after the entry point
        // proved ownership. A read that fails here has two possible causes: a
        // moment of filesystem trouble, or a real change of holder. Re-read a
        // bounded number of times before treating it as terminal: the reads
        // are two small file operations and the window that matters is the
        // microsecond rename of a taken-over lease.
        if (attempt < LEASE_WRITE_READ_ATTEMPTS) continue;
        if (leaseUnverifiableSince === null) {
          leaseUnverifiableSince = Date.now();
        }
        stopForLeaseFailure(
          "single-writer lease unverifiable mid-write",
          `${error.message}. The data files were left untouched and this process exits ` +
            "so its restart reloads them",
        );
        throw error;
      }
      throw error;
    }
  }
}

const store = new OrderStore(config.dataFile, {
  presenceTtlS: config.presenceTtlS,
  assertOwned: assertBookOwnedForWrite,
  // Reported for every failed commit, including one nobody awaited, which is
  // the expiry sweep on a read path. Whatever the caller, a failure means
  // memory moved past the file, which is the one condition this process does
  // not continue through. A waiting request is refused through its own
  // rejected promise as well.
  onPersistenceFailure: (error: unknown) => {
    if (
      error instanceof ProcessLeaseLostError ||
      error instanceof ProcessLeaseUnverifiableError
    ) {
      // The in-write fence already stopped the process for this.
      return;
    }
    console.error(
      "[orderbook] fatal persistence failure in a commit; stopping",
    );
    initiateShutdown("storage failure", 1);
  },
});
const federationFeed = new FederationFeed(
  config.federationDataFile,
  undefined,
  undefined,
  assertBookOwnedForWrite,
);
const peerTransport = new FederationPeerTransport(config.federationOnionProxy, {
  connectTimeoutMs: config.federationRequestTimeoutMs,
});
let federationHealthy = true;

// The order store and relay feed use separate atomic files. Reconcile every
// currently live public proof before serving so a crash between those writes
// cannot leave an accepted mutation permanently invisible to existing peers.
federationFeed.reconcileSnapshot(store.federationSnapshot());

store.subscribeFederation((events) => {
  try {
    // One group commit's events, appended under one durability barrier.
    // Hashing the whole snapshot on every append costs more than the append;
    // the digest is written once at exit instead.
    federationFeed.appendBatch(events, Math.floor(Date.now() / 1000));
    federationHealthy = true;
  } catch (error) {
    federationHealthy = false;
    console.error("[orderbook] federation event persistence failed:", error);
    initiateShutdown("federation storage failure", 1);
    // Fails the commit, so every request in the batch is refused and none is
    // told its mutation reached a feed that never received it.
    throw new OrderStorePersistenceError(
      "federation events could not be persisted safely",
    );
  }
});

const peerSync = new FederationPeerSync({
  peers: config.federationPeers,
  peerIds: config.federationPeerIds,
  peerTokens: config.federationPeerTokens,
  fetch: peerTransport.fetch,
  timeoutMs: config.federationRequestTimeoutMs,
  staleAfterMs: Math.max(
    config.federationSyncMs * 3,
    config.federationRequestTimeoutMs * 2,
  ),
  apply: async (event, peer) => {
    try {
      // Applying a peer event rewrites the orders file and appends to the
      // feed, so ownership is proved before the in-memory change.
      assertBookOwned();
      const peerIndex = config.federationPeers.indexOf(peer);
      const peerId =
        peerIndex === -1
          ? "peer-unknown"
          : (config.federationPeerIds[peerIndex] ?? "peer-unknown");
      store.applyFederationEvent(event, peerId);
      // The peer cursor may only advance past an event this mirror has on
      // disk, so the applier waits for the group commit that carries it.
      await store.flush();
      return "applied";
    } catch (error) {
      if (error instanceof ProcessLeaseUnverifiableError) {
        // From the check above, nothing was applied at all. From the commit,
        // the event is in memory and the file was left untouched, and the
        // store has stopped accepting further durability requests, so the
        // process is already stopping. Either way this pass claims nothing:
        // the peer cursor stays put, and a restart reloads the file and pulls
        // the event again.
        return "deferred";
      }
      if (error instanceof ProcessLeaseLostError) {
        // Shutdown is already running. Rethrowing stops this sync pass.
        throw error;
      }
      if (error instanceof OrderStorePersistenceError) {
        console.error(
          "[orderbook] fatal persistence failure during federation sync",
        );
        initiateShutdown("storage failure", 1);
        throw error;
      }
      if (
        error instanceof ApiError &&
        (error.code === "federation_dependency" ||
          error.code === "transient_capacity")
      ) {
        return "deferred";
      }
      return "rejected";
    }
  },
  onError: (peer, error) => {
    const peerIndex = config.federationPeers.indexOf(peer);
    const peerId =
      peerIndex === -1 ? "peer-unknown" : config.federationPeerIds[peerIndex];
    console.warn(
      `[orderbook] federation ${peerId} sync failed:`,
      error instanceof Error ? error.message : "unknown transport error",
    );
  },
});
const peerSyncTimer =
  config.federationPeers.length === 0
    ? undefined
    : setInterval(() => void peerSync.syncAll(), config.federationSyncMs);
peerSyncTimer?.unref();
if (config.federationPeers.length > 0)
  setImmediate(() => void peerSync.syncAll());
// Made-to-size quotes and requests live in memory only. They never reach the
// orders file, the federation feed or /api/status.
const bookClockS = (): number => Math.floor(Date.now() / 1000);
const quoteTable = new QuoteTable({
  now: bookClockS,
  reserved: config.quoteReservedAccounts,
});
const requestTable = new RequestTable({ now: bookClockS, quotes: quoteTable });
// The maker's broadcast initiator lock, held for the swap page until the chain
// shows the lock. Memory only as well: see lock-sent.ts.
const lockSentTable = new LockSentTable({ now: bookClockS });

// Optional index of the on-chain OrderRegistry. Its records never enter the
// signed book, the federation feed or /api/orders: they are served read-only
// under /api/registry. Its snapshot sits beside the orders file, inside the
// same single-writer lease, and is a cache rebuilt from the chain whenever it
// is missing or unreadable, so a write the lease cannot vouch for is skipped
// and never stops the book.
const registryConfig = config.registry;
const registryIndex =
  registryConfig === null
    ? null
    : new RegistryIndex({
        address: registryConfig.address,
        endpoints: registryConfig.rpcUrls.map(
          (url) =>
            new HttpRegistryRpc(url, {
              timeoutMs: 10_000,
              maxResponseBytes: 32 * 1024 * 1024,
              maxLogs: 5000,
            }),
        ),
        expectedChainId: BigInt(protocolV2Config.qrlChainId),
        expectedGenesisHash: protocolV2Config.qrlGenesisHash,
        confirmations: registryConfig.confirmations,
        startBlock: registryConfig.startBlock,
        policy: bookRegistryPolicy,
        dataFile: registryConfig.dataFile,
        canWrite: () => {
          try {
            bookLease.assertOwned();
            return true;
          } catch {
            return false;
          }
        },
        log: (message) => {
          console.warn(`[orderbook] ${message}`);
        },
      });
let registryWithdrawnOrders = 0;

/** The cross-effect, run after every successful registry poll while it is enabled. It
 *  re-applies every retained withdrawal, so a signed order that arrives after
 *  the on-chain cancel is closed on the next poll. */
async function applyRegistryWithdrawals(): Promise<void> {
  if (
    registryIndex === null ||
    registryConfig?.withdrawSignedOrders !== true ||
    shuttingDown
  ) {
    return;
  }
  const withdrawals = registryIndex.withdrawals();
  if (withdrawals.length === 0) return;
  try {
    // Closing a row rewrites the orders file, so ownership is proved first.
    assertBookOwned();
  } catch {
    return;
  }
  let changed = 0;
  for (const withdrawal of withdrawals) {
    if (withdrawal.kind === "filled" && withdrawal.fill === undefined) continue;
    const closed = store.withdrawForRegistry(
      withdrawal.orderId.slice(2),
      withdrawal.maker,
      withdrawal.kind === "filled"
        ? (bytes) => fillMatchesOrder(withdrawal, bytes)
        : undefined,
    );
    if (closed) {
      changed += 1;
      console.info(
        `[orderbook] registry ${withdrawal.kind} in block ${String(
          withdrawal.source.blockNumber,
        )} closed signed order ${withdrawal.orderId.slice(2, 18)}`,
      );
    }
  }
  if (changed === 0) return;
  try {
    await store.flush();
    registryWithdrawnOrders += changed;
  } catch (error) {
    if (
      error instanceof ProcessLeaseLostError ||
      error instanceof ProcessLeaseUnverifiableError
    ) {
      return;
    }
    console.error(
      "[orderbook] fatal persistence failure during a registry withdrawal",
    );
    initiateShutdown("storage failure", 1);
  }
}

function registryStatus(): Record<string, unknown> {
  if (registryIndex === null) return { enabled: false };
  return {
    ...registryIndex.status(),
    withdrawSignedOrders: registryConfig?.withdrawSignedOrders === true,
    withdrawnSignedOrders: registryWithdrawnOrders,
  };
}

function bodyMember(body: Record<string, unknown>, key: string): unknown {
  return body[key];
}

function requireExactKeys(
  body: Record<string, unknown>,
  keys: readonly string[],
): void {
  const actual = Object.keys(body).sort();
  const expected = [...keys].sort();
  if (
    actual.length !== expected.length ||
    actual.some((key, index) => key !== expected[index])
  ) {
    throw new ApiError(400, "request body has unexpected fields");
  }
}

const ORDER_ID_RE = /^(?:[0-9a-f]{16}|[0-9a-f]{64})$/;
/** Methods that can change durable state. */
const MUTATION_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

function clientIp(req: IncomingMessage): string {
  return resolveClientIp(
    req.socket.remoteAddress,
    {
      "cf-connecting-ip": req.headers["cf-connecting-ip"],
      "x-forwarded-for": req.headers["x-forwarded-for"],
    },
    config.proxyTrust,
  );
}

// --- Book stream (SSE) ---------------------------------------------------
// Push replaces polling so the visible book is at most a broadcast behind
// reality; a taken row disappears before a second visitor can click it.
// X-Accel-Buffering keeps nginx from buffering the stream; the periodic
// ping keeps Cloudflare's idle timeout (~100s) away.

/**
 * Per-source and global bound on bodies being read. A body read is cheap, so
 * the global bound is wide and the short read deadline does the real work. Both
 * ceilings matter: a real client has one body in flight at a time, so the
 * per-source share is small, and the global share is split by lane below,
 * because a global bound that any source can fill would refuse every writer,
 * the maker's reserved mutation lane included, since a request that cannot read
 * its body never reaches that lane.
 */
const MAX_BODY_READS_PER_SOURCE = 2;
/** A maker may pipeline a few authenticated writes, so its lane allows more. */
const MAX_MAKER_BODY_READS_PER_SOURCE = 4;
const bodyReadLimiter = new FederationConcurrencyLimiter({
  perSourceLimit: MAX_MAKER_BODY_READS_PER_SOURCE,
  globalLimit: config.maxInflightBodyReads,
});

/**
 * Which share of each admission bound a request may use.
 *
 * - `maker` is a write to an order by a caller that presented that order's
 *   maker capability, checked against the stored commitment before the body is
 *   read. It may use the whole bound, so a maker can always withdraw or fill a
 *   stale-priced order while takers rush the book.
 * - `signed-create` is a maker action that carries no capability to check yet,
 *   because the commitment it would be checked against arrives inside the
 *   request. It gets a small sub-reserve of its own, so a create flood cannot
 *   consume the headroom the capability-authenticated routes need.
 * - `taker` is everything else, including the legacy unsigned create. It may
 *   use the bound minus the whole reservation.
 */
/**
 * The lane a write is admitted through, decided from the path and the
 * capability it presents. The arithmetic and the counter live in admission.ts,
 * so the ceilings are exercised without needing several requests to overlap
 * inside a running service.
 */
function laneFor(path: string, req: IncomingMessage): AdmissionLane {
  return admissionLane(path, req.headers["x-maker-token"], (orderId, token) =>
    store.matchesMakerCapability(orderId, token),
  );
}

const mutationBound = new InflightWriteBound(
  config.maxInflightMutations,
  config.reservedMakerMutations,
);

/**
 * Runs the expensive half of a mutating request under the in-flight bound. The
 * caller has already read the body, so a request that promised a body and
 * never sent it can never hold one of these slots. The slot is released in a
 * finally, so a thrown handler, a refused commit and an aborted client all
 * return it.
 */
async function withMutationSlot(
  res: ServerResponse,
  ip: string,
  lane: AdmissionLane,
  run: () => Promise<void>,
): Promise<void> {
  const release = mutationBound.acquire(lane);
  if (release === null) {
    sendShedJson(
      res,
      503,
      "order book has too many requests in flight, retry shortly",
      1,
    );
    return;
  }
  // Counted here, so a request the book refused at the door leaves the
  // source's mutation budget alone.
  recordRequest(ip, true);
  try {
    await run();
  } finally {
    release();
  }
}

const MAX_STREAM_CLIENTS = 200;
const MAX_STREAM_CLIENTS_PER_IP = 4;
const STREAM_TICK_MS = 15_000;
const streamClients = new Map<ServerResponse, BoundedSseWriter>();
const streamIpCounts = new Map<string, number>();
let lastBookPayload: string | null = null;
let pushQueued = false;

const bookPayload = (): string => JSON.stringify({ orders: store.listOpen() });

function pushBook(): void {
  if (streamClients.size === 0) {
    lastBookPayload = null;
    return;
  }
  let payload: string;
  try {
    // Listing sweeps expired orders, and that sweep can rewrite the orders
    // file, so a push needs the same ownership proof as a request. Skipping a
    // push is harmless: the next mutation or stream tick pushes the book.
    assertBookOwned();
    payload = bookPayload();
  } catch (error) {
    if (
      error instanceof ProcessLeaseUnverifiableError ||
      error instanceof ProcessLeaseLostError
    ) {
      return;
    }
    if (error instanceof OrderStorePersistenceError) {
      console.error(
        "[orderbook] fatal persistence failure while pushing the book; stopping",
      );
      initiateShutdown("storage failure", 1);
      return;
    }
    throw error;
  }
  if (payload === lastBookPayload) return;
  lastBookPayload = payload;
  for (const writer of [...streamClients.values()]) {
    writer.write(`event: book\ndata: ${payload}\n\n`);
  }
}

// Coalesce bursts (and break the pushBook -> sweep -> notify cycle).
store.subscribe(() => {
  if (pushQueued) return;
  pushQueued = true;
  setImmediate(() => {
    pushQueued = false;
    pushBook();
  });
});

// Presence expiry has no event to hook, so re-check on a timer; when the
// book is unchanged the tick doubles as the keep-alive ping.
setInterval(() => {
  const before = lastBookPayload;
  pushBook();
  if (lastBookPayload !== before) return;
  for (const writer of [...streamClients.values()]) {
    writer.write(": ping\n\n");
  }
}, STREAM_TICK_MS).unref();

function removeStream(res: ServerResponse, ip: string): void {
  if (!streamClients.delete(res)) return;
  const count = (streamIpCounts.get(ip) ?? 1) - 1;
  if (count <= 0) streamIpCounts.delete(ip);
  else streamIpCounts.set(ip, count);
}

function openStream(
  req: IncomingMessage,
  res: ServerResponse,
  ip: string,
): void {
  const perIp = streamIpCounts.get(ip) ?? 0;
  if (
    streamClients.size >= MAX_STREAM_CLIENTS ||
    perIp >= MAX_STREAM_CLIENTS_PER_IP
  ) {
    sendJson(res, 503, {
      error: "too many stream connections; fall back to polling",
    });
    return;
  }
  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-store",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  });
  const writer = new BoundedSseWriter(res, config.streamBackpressureMs, () => {
    removeStream(res, ip);
  });
  streamClients.set(res, writer);
  streamIpCounts.set(ip, perIp + 1);
  req.on("close", () => {
    writer.close();
  });
  writer.write(`event: book\ndata: ${bookPayload()}\n\n`);
}

// --------------------------------------------------------------------------

function requestOrigin(req: IncomingMessage): string | undefined {
  const origin = req.headers.origin;
  return typeof origin === "string" ? origin : undefined;
}

function applyHeaders(
  res: ServerResponse,
  headers: Record<string, string>,
): void {
  for (const [name, value] of Object.entries(headers))
    res.setHeader(name, value);
}

async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const method = req.method ?? "GET";
  const url = new URL(req.url ?? "/", "http://orderbook.invalid");
  const path = url.pathname;
  const ip = clientIp(req);

  if (method === "OPTIONS") {
    const headers = preflightHeaders(
      requestOrigin(req),
      typeof req.headers["access-control-request-method"] === "string"
        ? req.headers["access-control-request-method"]
        : undefined,
      typeof req.headers["access-control-request-headers"] === "string"
        ? req.headers["access-control-request-headers"]
        : undefined,
      config.corsOrigins,
    );
    if (headers === null) {
      sendJson(res, 403, { error: "cross-origin request is not allowed" });
    } else {
      applyHeaders(res, headers);
      res.writeHead(204, { "Cache-Control": "no-store" });
      res.end();
    }
    return;
  }
  applyHeaders(
    res,
    corsHeaders(requestOrigin(req), corsMode(method, path), config.corsOrigins),
  );

  if (shuttingDown && path !== "/api/health" && path !== "/api/status") {
    sendShedJson(res, 503, "order book is shutting down");
    return;
  }

  // Heartbeats are read-class: they mutate nothing durable and a maker
  // with several listings pings often by design. Every other write method is
  // mutation-class; GET and HEAD never reach the write path and OPTIONS was
  // answered above.
  const mutation = MUTATION_METHODS.has(method) && !path.endsWith("/heartbeat");
  if (path !== "/api/federation/v2/events" && rateLimitExceeded(ip, mutation)) {
    sendShedJson(res, 429, "rate limited, slow down");
    return;
  }
  // A read spends its budget here. A mutation spends it when the in-flight
  // gate admits it, so a refused one costs the source nothing.
  if (!mutation) recordRequest(ip, false);
  await dispatch(req, res, method, url, path, ip);
}

/**
 * Routes one request. Mutating routes read their body first and then run the
 * expensive half inside withMutationSlot, so the in-flight bound covers
 * verification and the group commit and nothing else.
 */
async function dispatch(
  req: IncomingMessage,
  res: ServerResponse,
  method: string,
  url: URL,
  path: string,
  ip: string,
): Promise<void> {
  if (method === "GET" && path === "/api/health") {
    const healthy =
      !shuttingDown &&
      store.storageReady() &&
      federationFeed.storageReady() &&
      federationHealthy;
    sendJson(res, healthy ? 200 : 503, { status: healthy ? "ok" : "degraded" });
    return;
  }
  if (method === "GET" && path === "/api/status") {
    const feedStatus = federationFeed.status();
    const storageReady = store.storageReady() && federationFeed.storageReady();
    // A failing compaction keeps appends durable, so the mirror still serves
    // and /api/health stays ready, while status reports the storage fault.
    const feedReady =
      federationFeed.storageReady() &&
      federationHealthy &&
      !feedStatus.compactionFailing;
    // Probe on every status call, so a book with no write traffic still
    // reports an unreadable lease promptly and stops reporting a cleared
    // fault. The check is two small reads and writes nothing.
    try {
      assertBookOwned();
    } catch {
      // Unverifiable or a proven loss, and both are already recorded.
    }
    // An unverifiable lease refuses writes while reads keep serving, so, like
    // a failing compaction, it reports the fault here without flipping
    // /api/health and restarting the container over a transient read error.
    const leaseReady = !leaseLost && leaseUnverifiableSince === null;
    const healthy = !shuttingDown && storageReady && feedReady && leaseReady;
    sendJson(res, healthy ? 200 : 503, {
      schemaVersion: 1,
      status: healthy ? "ok" : "degraded",
      uptimeS: Math.floor(process.uptime()),
      lease: {
        ready: leaseReady,
        lost: leaseLost,
        unverifiableSince: leaseUnverifiableSince,
      },
      feed: {
        ready: feedReady,
        ...feedStatus,
      },
      federation: peerSync.status(),
      registry: registryStatus(),
    });
    return;
  }
  if (
    method === "GET" &&
    (path === "/api/registry/orders" || path === "/api/registry/makers")
  ) {
    // Read-only views of memory. They write nothing, so like /api/prices they
    // are served without the ownership proof below.
    if (registryIndex === null) {
      throw new ApiError(404, "registry indexing is not enabled");
    }
    const position = {
      registry: registryIndex.address,
      ...registryIndex.position(),
    };
    sendJson(
      res,
      200,
      path === "/api/registry/orders"
        ? { ...position, orders: registryIndex.listOrders() }
        : { ...position, makers: registryIndex.listMakers() },
    );
    return;
  }
  if (method === "GET" && path === "/api/prices") {
    const prices = await spotPriceCache.get();
    sendJson(res, 200, prices);
    return;
  }
  if (method === "GET" && path === "/api/federation/v2/events") {
    const unexpected = [...url.searchParams.keys()].some(
      (key) => key !== "cursor" && key !== "limit",
    );
    if (unexpected)
      throw new ApiError(400, "unsupported federation query parameter");
    const rawLimit = url.searchParams.get("limit") ?? "256";
    if (!/^[0-9]+$/.test(rawLimit)) {
      throw new ApiError(400, "federation limit must be an integer");
    }
    const limit = Number(rawLimit);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 256) {
      throw new ApiError(400, "federation limit must be between 1 and 256");
    }
    const cursor = url.searchParams.get("cursor");
    const reset = federationFeed.requiresReset(cursor);
    const authenticated = federationBearerAuthorized(
      req.headers.authorization,
      config.federationReadToken,
    );
    const requestLimiter = authenticated
      ? authenticatedFederationRequestLimiter
      : publicFederationRequestLimiter;
    const resetLimiter = authenticated
      ? authenticatedFederationResetLimiter
      : publicFederationResetLimiter;
    const concurrencyLimiter = authenticated
      ? authenticatedFederationConcurrencyLimiter
      : publicFederationConcurrencyLimiter;
    const source = `${authenticated ? "peer" : "public"}:${ip}`;
    const release = concurrencyLimiter.acquire(source);
    if (release === null) {
      throw new ApiError(429, "federation response already in progress");
    }
    try {
      if (!requestLimiter.allow(source)) {
        throw new ApiError(429, "federation request rate limited, retry later");
      }
      if (reset && !resetLimiter.allow(source)) {
        throw new ApiError(429, "federation reset rate limited, retry later");
      }
      const status = federationFeed.status();
      const cacheKey = federationResponseCacheKey(
        reset,
        cursor,
        limit,
        status.oldestSequence,
        status.latestSequence,
      );
      // A reset snapshot is this mirror's public state under its current feed
      // identity, so it is served only while this process still owns that
      // data. Checked after the per-source request, reset and concurrency
      // limiters, so an unauthenticated flood is metered before it can cost
      // two lease reads, and inside their try/finally so the concurrency slot
      // is released either way. The snapshot below is also taken without the
      // expiry sweep, so this route cannot rewrite the orders file even while
      // ownership holds.
      assertBookOwned();
      if (reset) {
        // A reset snapshot is a view of memory, and it is cached and served to
        // peers as this mirror's current state, so it may not contain a row no
        // commit has written yet. Reset pages are rare and the response is
        // cached for seconds, so waiting for the pending commit costs a peer
        // nothing. A store whose commit failed rejects here, and the caller
        // sees the same 503 every write path returns.
        await store.flush();
      }
      const body = federationResponseCache.getOrCreate(cacheKey, () => {
        const page = federationFeed.page(cursor, limit, () =>
          // No expiry sweep on a read path: the sweep persists, and this
          // response is cached for seconds anyway, so a row that expires here
          // is dropped by the next mutation's sweep.
          store.federationSnapshot({ sweep: false }),
        );
        return federationPageBody(page);
      });
      await sendFederationJson(res, body);
    } finally {
      release();
    }
    return;
  }
  // The admission lane of a write is decided once here, from the path and the
  // presented maker capability, and used by both bounds so they cannot
  // disagree about which share a request may use. Only a write needs it, so a
  // read never pays the capability comparison: a GET on a maker path is not
  // admitted through either bound.
  const lane: AdmissionLane = MUTATION_METHODS.has(method)
    ? laneFor(path, req)
    : "taker";

  // Every route below can reach a persisted write: a mutation, or the
  // opportunistic expiry sweep that a plain read performs. Proving ownership
  // before the in-memory change keeps a refused write from leaving a change
  // the caller was told had failed. Only /api/health and /api/status are
  // exempt, because they must keep answering while the lease is unverifiable
  // so an operator can see it. The federation feed read above proves
  // ownership itself and takes its snapshot without the sweep.
  assertBookOwned();

  if (method === "GET" && path === "/api/orders/stream") {
    openStream(req, res, ip);
    return;
  }
  if (method === "GET" && path === "/api/orders") {
    sendJson(res, 200, { orders: store.listOpen() });
    return;
  }
  if (method === "GET" && path === "/api/quotes") {
    sendJson(res, 200, { quotes: quoteTable.list() });
    return;
  }
  if (method === "POST" && path === "/api/quotes") {
    const body = await readJsonBody(req, res, ip, lane, MAX_SIGNED_BODY_BYTES);
    await withMutationSlot(res, ip, lane, async () => {
      requireExactKeys(body, ["quote", "auth"]);
      const result = quoteTable.submit(
        bodyMember(body, "quote"),
        bodyMember(body, "auth"),
        ip,
      );
      sendJson(res, result === "stored" ? 201 : 200, { result });
      await Promise.resolve();
    });
    return;
  }
  if (method === "GET" && path === "/api/requests") {
    const maker = url.searchParams.get("maker");
    if (maker === null || !QRL_ACCOUNT_RE.test(maker)) {
      throw new ApiError(400, "maker must be a lower-case 64-byte QRL account");
    }
    sendJson(res, 200, { requests: requestTable.pendingFor(maker) });
    return;
  }
  if (method === "POST" && path === "/api/requests") {
    const body = await readJsonBody(req, res, ip, lane);
    await withMutationSlot(res, ip, lane, async () => {
      requireExactKeys(body, ["request"]);
      const result = requestTable.submit(bodyMember(body, "request"), ip);
      sendJson(res, result.duplicate ? 200 : 201, {
        requestDigest: result.requestDigest,
        orderId: result.orderId,
      });
      await Promise.resolve();
    });
    return;
  }
  if (method === "POST" && path === "/api/orders") {
    const body = await readJsonBody(req, res, ip, lane);
    await withMutationSlot(res, ip, lane, async () => {
      const created = store.create(body, ip);
      await store.flush();
      sendJson(res, 201, created);
    });
    return;
  }
  if (method === "POST" && path === "/api/orders/signed") {
    const body = await readJsonBody(req, res, ip, lane, MAX_SIGNED_BODY_BYTES);
    await withMutationSlot(res, ip, lane, async () => {
      const verified = verifyOrderV1(body["order"], body["auth"]);
      const expectedKeys =
        verified.terms.visibility === "private"
          ? ["auth", "makerToken", "order", "shareToken"]
          : ["auth", "makerToken", "order"];
      const actualKeys = Object.keys(body).sort();
      if (
        actualKeys.length !== expectedKeys.length ||
        actualKeys.some((key, index) => key !== expectedKeys[index])
      ) {
        throw new ApiError(400, "signed create request has unexpected fields");
      }
      const created = store.createVerified(
        verified,
        {
          makerToken: body["makerToken"],
          ...(body["shareToken"] === undefined
            ? {}
            : { shareToken: body["shareToken"] }),
        },
        ip,
      );
      await store.flush();
      sendJson(res, 201, created);
    });
    return;
  }
  if (method === "POST" && path === "/api/orders/take") {
    // Take by terms: fills the best open order at the caller's bounds or
    // better. Returns the taker token alongside the order, like accept.
    const body = await readJsonBody(req, res, ip, lane);
    await withMutationSlot(res, ip, lane, async () => {
      const taken = store.take(body, ip);
      await store.flush();
      sendJson(res, 200, taken);
    });
    return;
  }

  const signedCancelMatch = /^\/api\/orders\/([^/]+)\/cancel\/signed$/.exec(
    path,
  );
  if (signedCancelMatch && method === "POST") {
    const id = signedCancelMatch[1] ?? "";
    if (!ORDER_ID_RE.test(id)) throw new ApiError(404, "order not found");
    const body = await readJsonBody(req, res, ip, lane, MAX_SIGNED_BODY_BYTES);
    const headerToken = req.headers["x-maker-token"];
    await withMutationSlot(res, ip, lane, async () => {
      const order = store.cancelSigned(
        id,
        body["cancel"],
        body["auth"],
        typeof headerToken === "string" ? headerToken : body["token"],
      );
      await store.flush();
      sendJson(res, 200, { order });
    });
    return;
  }

  const protocolMatch = /^\/api\/orders\/([^/]+)\/(intents|fill)$/.exec(path);
  if (protocolMatch) {
    const id = protocolMatch[1] ?? "";
    const action = protocolMatch[2];
    if (!ORDER_ID_RE.test(id)) throw new ApiError(404, "order not found");
    if (action === "intents" && method === "GET") {
      const makerToken = req.headers["x-maker-token"];
      sendJson(res, 200, {
        intents: store.listFillIntents(
          id,
          typeof makerToken === "string" ? makerToken : undefined,
        ),
      });
      return;
    }
    if (action === "intents" && method === "POST") {
      const body = await readJsonBody(
        req,
        res,
        ip,
        lane,
        MAX_SIGNED_BODY_BYTES,
      );
      const shareToken = req.headers["x-share-token"];
      await withMutationSlot(res, ip, lane, async () => {
        const intent = store.submitFillIntent(
          id,
          body["intent"],
          body["auth"],
          ip,
          typeof shareToken === "string" ? shareToken : body["shareToken"],
        );
        await store.flush();
        sendJson(res, 201, { intent });
      });
      return;
    }
    if (action === "fill" && method === "POST") {
      const body = await readJsonBody(
        req,
        res,
        ip,
        lane,
        MAX_SIGNED_BODY_BYTES,
      );
      const makerToken = req.headers["x-maker-token"];
      await withMutationSlot(res, ip, lane, async () => {
        const order = store.fillOrder(
          id,
          body["fill"],
          body["auth"],
          body["intent"],
          body["intentAuth"],
          typeof makerToken === "string" ? makerToken : body["token"],
        );
        await store.flush();
        sendJson(res, 200, { order });
      });
      return;
    }
  }

  const lockSentMatch = /^\/api\/orders\/([^/]+)\/lock-sent$/.exec(path);
  if (lockSentMatch && (method === "GET" || method === "POST")) {
    const id = lockSentMatch[1] ?? "";
    if (!ORDER_ID_RE.test(id)) throw new ApiError(404, "order not found");
    if (method === "GET") {
      // Gated exactly like GET /api/orders/:id: without its share token a
      // private order answers the same 404 as an id that does not exist.
      const share = req.headers["x-share-token"];
      store.get(id, typeof share === "string" ? share : undefined);
      lockSentTable.retain((orderId) => store.lockingUnderSignedFill(orderId));
      sendJson(res, 200, { lockSent: lockSentTable.read(id) });
      return;
    }
    const body = await readJsonBody(req, res, ip, lane);
    // The header wins over a token in the body, as on the sibling maker
    // routes.
    const headerToken = req.headers["x-maker-token"];
    await withMutationSlot(res, ip, lane, async () => {
      const leg = store.lockReportLeg(
        id,
        typeof headerToken === "string" ? headerToken : body.token,
      );
      const report = parseLockSentReport(body, leg);
      lockSentTable.retain((orderId) => store.lockingUnderSignedFill(orderId));
      // Nothing is persisted, flushed or sent to the feed.
      sendJson(res, 200, {
        lockSent: lockSentTable.record(id, report.leg, report.txHash),
      });
      await Promise.resolve();
    });
    return;
  }

  const match =
    /^\/api\/orders\/([^/]+)(?:\/(accept|hashlock|cancel|release|heartbeat))?$/.exec(
      path,
    );
  if (match) {
    const id = match[1] ?? "";
    const action = match[2];
    if (!ORDER_ID_RE.test(id)) throw new ApiError(404, "order not found");
    if (method === "GET" && action === undefined) {
      // Private orders gate on the share token; it rides in a header (a
      // query string would land in nginx/CF access logs, and the browser
      // client keeps it in the URL fragment, which never leaves the page).
      const share = req.headers["x-share-token"];
      sendJson(res, 200, {
        order: store.get(id, typeof share === "string" ? share : undefined),
      });
      return;
    }
    if (method === "POST" && action !== undefined) {
      const body = await readJsonBody(req, res, ip, lane);
      if (action === "heartbeat") {
        // Presence only: it writes nothing durable, so it neither takes an
        // in-flight slot nor waits for a commit that belongs to other
        // requests. A maker with several listings pings often by design.
        sendJson(res, 200, { order: store.heartbeat(id, body) });
        return;
      }
      // The maker capability may ride in X-Maker-Token on these legacy routes
      // too, as it already does on the signed cancel and the fill. Presenting
      // it in the header is what lets the admission gate recognise a maker
      // before the body is read, so the two agree on who is calling. The
      // header wins over a token in the body when both are present, which is
      // what the sibling signed routes already do; the shipped maker clients
      // send the same value in both, so an order book from before the reserved
      // lane still authenticates them from the body.
      const headerToken = req.headers["x-maker-token"];
      const makerBody =
        typeof headerToken === "string"
          ? { ...body, token: headerToken }
          : body;
      await withMutationSlot(res, ip, lane, async () => {
        if (action === "accept") {
          // Returns the taker token alongside the order, like create does
          // for the maker token.
          const accepted = store.accept(id, body, ip);
          await store.flush();
          sendJson(res, 200, accepted);
          return;
        }
        const order =
          action === "hashlock"
            ? store.announceHashlock(id, makerBody)
            : action === "release"
              ? store.release(id, body)
              : store.cancel(id, makerBody);
        await store.flush();
        sendJson(res, 200, { order });
      });
      return;
    }
  }

  sendJson(res, 404, { error: "not found" });
}

const server = createServer((req, res) => {
  route(req, res).catch((err: unknown) => {
    if (err instanceof ApiError) {
      if (err.shedBeforeVerification) {
        sendShedJson(
          res,
          err.status,
          err.message,
          err.status === 503 ? 1 : undefined,
        );
      } else {
        sendJson(res, err.status, { error: err.message });
      }
    } else if (err instanceof ProcessLeaseLostError) {
      // Nothing durable changed. The shutdown is already running for a loss
      // the checks above detected, and this call is idempotent.
      onLeaseLost(err.message);
      sendJson(res, 503, {
        error: "order book no longer owns its data and is stopping",
      });
    } else if (err instanceof ProcessLeaseUnverifiableError) {
      // Ownership could neither be confirmed nor disproved, so this request
      // was refused before anything was written. The caller may retry.
      sendJson(res, 503, {
        error: "order book storage ownership is unverifiable, retry shortly",
      });
    } else if (err instanceof OrderStorePersistenceError) {
      console.error("[orderbook] fatal persistence failure; stopping");
      sendJson(res, 503, { error: "order book storage is unavailable" });
      initiateShutdown("storage failure", 1);
    } else {
      console.error("[orderbook] unhandled error:", err);
      sendJson(res, 500, { error: "internal error" });
    }
  });
});

server.requestTimeout = config.requestTimeoutMs;
server.headersTimeout = config.requestTimeoutMs;
server.keepAliveTimeout = 5000;
server.maxRequestsPerSocket = 1000;
serverConstructed = true;

registryIndex?.start(
  registryConfig?.pollMs ?? 15_000,
  applyRegistryWithdrawals,
);

// Refresh the lease heartbeat so a book in another container can tell this one
// still runs, and detect the moment the lease stops being ours. Started once
// shutdown is usable; startup itself is far shorter than the lease lifetime.
bookLease.startHeartbeat(onLeaseLost);

let shutdownTimer: NodeJS.Timeout | undefined;

function initiateShutdown(reason: string, exitCode = 0): void {
  if (shuttingDown) {
    const currentExitCode =
      typeof process.exitCode === "number" ? process.exitCode : 0;
    if (exitCode > currentExitCode) process.exitCode = exitCode;
    return;
  }
  shuttingDown = true;
  process.exitCode = exitCode;
  console.log(`[orderbook] stopping (${reason})`);

  if (peerSyncTimer !== undefined) clearInterval(peerSyncTimer);
  registryIndex?.stop();
  void peerTransport.close().catch((error: unknown) => {
    console.error(
      "[orderbook] federation transport shutdown error:",
      error instanceof Error ? error.message : "unknown transport error",
    );
  });
  for (const writer of [...streamClients.values()]) writer.end();
  server.close((error) => {
    if (shutdownTimer !== undefined) clearTimeout(shutdownTimer);
    if (error !== undefined) {
      console.error("[orderbook] shutdown error:", error.message);
      process.exitCode = 1;
    }
  });
  server.closeIdleConnections();
  shutdownTimer = setTimeout(() => {
    console.error("[orderbook] graceful shutdown deadline exceeded");
    process.exitCode = 1;
    server.closeAllConnections();
  }, config.shutdownTimeoutMs);
  shutdownTimer.unref();
}

// Record the final snapshot digest so an unchanged store keeps the feed
// identity, and existing peer cursors, across a clean restart. A nonzero exit
// code or a feed that stopped accepting mutations skips the checkpoint, and
// then, as after a crash, the digest stays unknown so the next start rotates
// the identity and peers take a reset snapshot.
process.once("exit", (code) => {
  exiting = true;
  try {
    if (
      !shouldRecordFederationCheckpoint({
        exitCode: code,
        feedHealthy: federationHealthy,
      })
    ) {
      return;
    }
    // An exit handler cannot wait for a group commit, and a digest may only
    // describe state that reached the file. A clean stop drains its commits
    // before the loop empties, so this only skips after an abrupt exit, where
    // the unknown digest rotates the feed identity and peers take a reset
    // snapshot, exactly as after a crash.
    if (store.hasUncommittedState()) {
      console.error(
        "[orderbook] federation checkpoint skipped: a group commit was still pending",
      );
      return;
    }
    try {
      federationFeed.checkpoint(store.federationSnapshot());
    } catch {
      console.error("[orderbook] federation checkpoint failed at exit");
    }
  } finally {
    // Release last, so the checkpoint above still ran as the owner. A clean
    // exit removes the lease files and the next start takes them at once; a
    // crash leaves them for the dead-PID or heartbeat-expiry path.
    bookLease.close();
  }
});

process.once("SIGTERM", () => {
  initiateShutdown("SIGTERM");
});
process.once("SIGINT", () => {
  initiateShutdown("SIGINT");
});

server.on("clientError", (_error, socket) => {
  if (socket.writable)
    socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
});

server.on("error", (error) => {
  console.error("[orderbook] server error:", error.message);
  process.exitCode = 1;
});

server.listen(config.port, config.host, () => {
  console.log(
    `[orderbook] listening on ${config.host}:${config.port}, data file ${config.dataFile}`,
  );
  console.log(
    `[orderbook] single-writer lease held on ${bookLease.paths.join(", ")}`,
  );
});
