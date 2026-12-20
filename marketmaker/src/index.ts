// QuantaSwap market maker. An always-online protocol-mode maker: keeps a
// target number of open orders listed per direction, and when one is
// taken it runs the maker side of the swap end-to-end: announce hashlock,
// lock the initiator leg, verify the taker's lock at confirmation depth,
// claim it (revealing the secret), refund on abandonment, repost.
//
// It is a bot driving the same public protocol as any browser maker: the
// order book stays coordination-only and every irreversible action is
// gated on chain state, exactly like frontend/src/lib/swapMachine.ts.

import type { Server } from "node:http";
import { assetInfo } from "./assets.js";
import { loadConfig, stateModeFor, type Config } from "./config.js";
import { EthLeg, QrlLeg } from "./chains.js";
import {
  assertPortableDeployment,
  assertRuntimeChainIds,
  makeDeploymentIdentity,
} from "./deployment.js";
import {
  assertDeliveryGasPolicy,
  erc20BalanceOf,
  getChainId,
  type LegKey,
  type LegRpc,
} from "./htlc.js";
import { OrderBookClient } from "./orderbook.js";
import {
  PriceFeed,
  biconomySource,
  coingeckoSource,
  coinpaprikaSource,
  mexcSource,
} from "./price.js";
import { ProtocolSigner } from "./protocol-signing.js";
import {
  StateFile,
  StateFilePoisonedError,
  StateLeaseLostError,
  StateProcessLease,
} from "./state.js";
import { listenHealthServer, MakerHealth } from "./health.js";
import { AdmissionBackoff } from "./admission.js";

import {
  createMakerEngine,
  type EngineControl,
  type EngineRegistry,
} from "./maker-engine.js";
import { RequestMaker, type BalanceReader } from "./request-mode.js";
import { rpc } from "./htlc.js";
import { assertRegistryRuntime, Web3RegistryChain } from "./registry-chain.js";
import { QrlNonceLane } from "./registry-lane.js";
import { RegistryIntentReader } from "./registry-intents.js";
import { RegistryPublisher } from "./registry-publisher.js";

const cfg: Config = loadConfig();
const deployment = makeDeploymentIdentity(cfg);
const book = new OrderBookClient(cfg.orderbookUrl, cfg.netTimeoutMs);
const eth = new EthLeg(cfg);
// With the OrderRegistry on, every QRL send of the maker's account takes its
// nonce from one lane, shared by the settlement sends and the registry.
const nonceLane =
  cfg.registry === null
    ? undefined
    : new QrlNonceLane(async () => {
        const raw = await rpc(
          cfg.qrlRpcUrl,
          "qrl_getTransactionCount",
          [qrl.address, "pending"],
          cfg.netTimeoutMs,
        );
        if (typeof raw !== "string" || !/^0x[0-9a-fA-F]{1,16}$/.test(raw)) {
          throw new Error("QRL RPC returned a malformed pending nonce");
        }
        return BigInt(raw);
      });
const qrl = new QrlLeg(cfg, nonceLane);
const protocolSigner = new ProtocolSigner(cfg.qrlHexseed);
const stateLease = StateProcessLease.acquire(cfg.stateFile, {
  deploymentFingerprint: deployment.configFingerprint,
  ethAccount: eth.address.toLowerCase(),
  qrlAccount: protocolSigner.address.toLowerCase(),
});
// Set the moment this process stops owning the state lease. Every loop reads
// it, so no further work is attempted while shutdown runs.
const control: EngineControl = {
  leaseLost: false,
  stopping: false,
  running: false,
};
stateLease.startHeartbeat((reason) => void exitOnLostLease(reason));
let state: StateFile;
try {
  state = new StateFile(
    cfg.stateFile,
    deployment,
    undefined,
    () => {
      stateLease.assertOwned();
    },
    stateModeFor(cfg),
  );
} catch (error) {
  stateLease.close();
  protocolSigner.close();
  throw error;
}
const health = new MakerHealth({
  deploymentFingerprint: deployment.configFingerprint,
  assets: cfg.assets,
  draining: cfg.drain,
  staleAfterMs: cfg.healthStaleS * 1000,
});

const legRpc: Record<LegKey, LegRpc> = {
  eth: {
    url: cfg.ethRpcUrl,
    ns: "eth",
    htlc: cfg.ethHtlc,
    timeoutMs: cfg.netTimeoutMs,
    logChunkBlocks: cfg.logChunkBlocks,
  },
  qrl: {
    url: cfg.qrlRpcUrl,
    ns: "qrl",
    htlc: cfg.qrlHtlc,
    timeoutMs: cfg.netTimeoutMs,
    logChunkBlocks: cfg.logChunkBlocks,
  },
};

const nowS = (): number => Math.floor(Date.now() / 1000);
const short = (id: string): string => id.slice(0, 8);
const log = (...args: unknown[]) => {
  console.log(`[mm ${new Date().toISOString()}]`, ...args);
};
const priceSources =
  cfg.priceFeed === "coingecko"
    ? [coingeckoSource(), coinpaprikaSource(cfg.priceFallbackIntervalS)]
    : [
        mexcSource(),
        biconomySource(),
        coingeckoSource(),
        coinpaprikaSource(cfg.priceFallbackIntervalS),
      ];
const feed = new PriceFeed({
  sources: priceSources,
  refreshS: cfg.priceRefreshS,
  maxAgeS: cfg.priceMaxAgeS,
  staticMilli: cfg.priceFeed === "off" ? cfg.midPriceMilli : null,
  timeoutMs: cfg.netTimeoutMs,
  log,
});

// Set below when this process is a request maker.
let requestMaker: RequestMaker | undefined;
// Set in main() once the registry passed its boot check.
let registryPublisher: RegistryPublisher | undefined;
let intentReader: RegistryIntentReader | undefined;

// The registry as the engine sees it. With it on, the registry side of each
// quote goes on while the book does not answer.
const engineRegistry: EngineRegistry | undefined =
  cfg.registry === null
    ? undefined
    : {
        ...(cfg.registry.intents
          ? {
              requests: (orderId: string) =>
                intentReader?.requestsFor(orderId) ?? [],
            }
          : {}),
        canRecordFill: (orderId) =>
          registryPublisher?.canRecordFill(orderId) ?? false,
        fillState: (orderId) => registryPublisher?.fillState(orderId) ?? "none",
      };

const engine = createMakerEngine({
  cfg,
  deployment,
  book,
  eth,
  qrl,
  protocolSigner,
  state,
  health,
  feed,
  legRpc,
  admissionBackoff: new AdmissionBackoff(),
  control,
  nowS,
  log,
  requestStop: (reason, exitCode) => void stop(reason, exitCode),
  exitOnLostLease: (reason) => void exitOnLostLease(reason),
  requestStep: async () => {
    await requestMaker?.step();
  },
  ...(engineRegistry === undefined ? {} : { registry: engineRegistry }),
});
if (cfg.requestMode !== null) {
  const balances: BalanceReader = {
    native: (leg, account) =>
      leg === "eth" ? eth.balanceOf(account) : qrl.balanceOf(account),
    token: (token, account) => erc20BalanceOf(legRpc.eth, token, account),
  };
  requestMaker = new RequestMaker({
    cfg,
    request: cfg.requestMode,
    deployment,
    book,
    signer: protocolSigner,
    state,
    feed,
    eth,
    qrl,
    engine,
    balances,
    health,
    nowS,
    log,
  });
}

/** How often a request maker asks the book for requests addressed to it. */
const REQUEST_POLL_MS = 3_000;
let pollTimer: ReturnType<typeof setInterval> | undefined;

/** One poll for requests, run between ticks: it shares the tick's busy flag,
 *  so the two never overlap and a stop waits for either. */
async function pollRequests(): Promise<void> {
  if (
    requestMaker === undefined ||
    control.running ||
    control.stopping ||
    control.leaseLost
  ) {
    return;
  }
  control.running = true;
  try {
    await requestMaker.poll();
  } catch (err) {
    log("request poll error:", err instanceof Error ? err.message : err);
    if (err instanceof StateFilePoisonedError) {
      void stop("state durability failure", 1);
    }
    if (err instanceof StateLeaseLostError) {
      void exitOnLostLease(err.message);
    }
  } finally {
    control.running = false;
  }
}

let tickTimer: ReturnType<typeof setInterval> | undefined;
let healthServer: Server | undefined;

// A pass of the publisher right after each tick sends a fill the tick just
// signed before the next tick locks; it never waits on the tick. A request
// read on chain while a tick runs gets another tick right after that one.
let requestWaiting = false;
function runTick(): void {
  void engine.tick().then(() => {
    void registryPublisher?.pump();
    if (requestWaiting && !control.running && !control.stopping) {
      requestWaiting = false;
      runTick();
    }
  });
}

async function main(): Promise<void> {
  if (protocolSigner.address.toLowerCase() !== qrl.address.toLowerCase()) {
    throw new Error(
      "protocol signer address does not match the QRL transaction signer",
    );
  }
  assertPortableDeployment(deployment);
  for (const managed of state.all()) {
    const order = managed.protocol?.order;
    if (
      order !== undefined &&
      (order.makerEthAccount.toLowerCase() !== eth.address.toLowerCase() ||
        order.makerQrlAccount.toLowerCase() !==
          protocolSigner.address.toLowerCase())
    ) {
      throw new Error(
        `portable order ${short(managed.id)} belongs to different operator keys`,
      );
    }
  }
  healthServer = await listenHealthServer(
    health,
    cfg.healthHost,
    cfg.healthPort,
  );
  log(`health endpoint listening on ${cfg.healthHost}:${cfg.healthPort}`);
  const [ethRpcChainId, qrlRpcChainId] = await Promise.all([
    getChainId(legRpc.eth),
    getChainId(legRpc.qrl),
  ]);
  assertRuntimeChainIds(deployment, ethRpcChainId, qrlRpcChainId);
  // Only HTLCv3 answers deliveryGasPolicy(), so this both proves the pinned
  // addresses are the interface this build settles against and pins the
  // constants the settlement gas rule adds. A wrong contract generation
  // stops the daemon here, before a single payout can quietly defer.
  await Promise.all([
    assertDeliveryGasPolicy(legRpc.eth),
    assertDeliveryGasPolicy(legRpc.qrl),
  ]);
  if (cfg.registry !== null && nonceLane !== undefined) {
    // The address must hold the OrderRegistry runtime on the pinned chain,
    // or the maker refuses to start.
    const runtime = await assertRegistryRuntime(
      legRpc.qrl,
      cfg.registry.address,
    );
    if (cfg.registry.batchMax > 1) {
      log(
        runtime.batch
          ? `registry batches on: up to ${cfg.registry.batchMax} orders and ${cfg.registry.batchMaxBytes} bytes of calldata per transaction`
          : "registry batches off: the registry at MM_REGISTRY_ADDRESS has no postMany or cancelMany; every action goes out on its own",
      );
    }
    const chain = new Web3RegistryChain({
      rpcUrl: cfg.qrlRpcUrl,
      registry: cfg.registry.address,
      hexseed: cfg.qrlHexseed,
      chainId: BigInt(cfg.qrlChainId),
      timeoutMs: cfg.netTimeoutMs,
      warn: (message) => {
        log(message);
      },
    });
    if (chain.account.toLowerCase() !== qrl.address.toLowerCase()) {
      throw new Error("registry sender differs from the QRL leg account");
    }
    registryPublisher = new RegistryPublisher({
      cfg: cfg.registry,
      chain,
      lane: nonceLane,
      chainId: cfg.qrlChainId,
      journalFile: `${cfg.stateFile}.registry`,
      orders: () => state.all(),
      assertOwned: () => {
        stateLease.assertOwned();
      },
      nowS,
      log,
      onHealth: (info) => {
        health.markRegistry(info);
      },
      batchRegistry: runtime.batch,
    });
    if (cfg.registry.intents) {
      intentReader = new RegistryIntentReader({
        chain,
        chainId: cfg.qrlChainId,
        registry: cfg.registry.address,
        cursorFile: `${cfg.stateFile}.registry-intents`,
        orders: () => state.all(),
        assertOwned: () => {
          stateLease.assertOwned();
        },
        nowS,
        log,
        // A new request is answered by a tick right away. Until the loop
        // starts, the first tick answers it.
        onRequest: () => {
          if (tickTimer === undefined) return;
          if (control.running) requestWaiting = true;
          else runTick();
        },
      });
    }
    log(
      `registry ${cfg.registry.address.slice(0, 12)}...: posting ${cfg.registry.post ? "on" : "off"}, fills ${cfg.registry.fill ? "on" : "off"}, requests ${cfg.registry.intents ? "answered" : "off"}, at most ${cfg.registry.maxGasPerHour} gas per hour, ${cfg.registry.confirmations} confirmation(s)`,
    );
  }
  health.markRuntimeVerified();
  if (cfg.requestMode === null) {
    log(
      !cfg.refillBatch
        ? "refill batch off: the ladder refills one listing per pair and direction per tick"
        : cfg.registry === null
          ? "refill batch inactive: MM_REFILL_BATCH needs MM_REGISTRY_ADDRESS; the ladder refills one listing per pair and direction per tick"
          : "refill batch on: missing listings of a pair are signed in one tick and posted together; a listing a taker took comes back one per tick",
    );
  }
  if (cfg.drain)
    log(
      "drain mode active: cancelling open listings and posting no replacements",
    );
  // A record this state file could not read points at money in the contract,
  // so a silent drop is the one outcome an operator must never get. The next
  // persist erases the row, and this line is the only trace left.
  for (const warning of state.warnings) log(`ATTENTION ${warning}`);
  // Parked credits are money sitting in the contract with no order left to
  // chase it, so an operator is told at every start, loudly and by name. Split
  // by owner, because only one kind can actually be collected.
  const ownParked = state.ownStrandedCredits();
  const theirParked = state.counterpartyStrandedCredits();
  if (ownParked.length > 0) {
    log(
      `ATTENTION ${ownParked.length} payout credit(s) owed to this maker need an operator. Collect each with withdrawAll(token, to) from the credited account; the entry clears itself within the hour once its balance reads zero, and a drain waits for it. Run \`npm run credits -- list\` with the maker stopped.`,
    );
    for (const entry of ownParked) {
      log(
        `  stranded (maker): order ${short(entry.orderId)} leg ${entry.leg} amount ${entry.amount} parked ${new Date(entry.parkedAt * 1000).toISOString()}`,
      );
    }
  }
  if (theirParked.length > 0) {
    log(
      `${theirParked.length} parked payout credit(s) are owed to a counterparty. Only their own address can be paid, so if it can never receive, nothing here clears them; they never gate a drain. Dismiss one with \`npm run credits -- dismiss <key>\` when you want it to stop being reported.`,
    );
    for (const entry of theirParked) {
      log(
        `  parked (counterparty): order ${short(entry.orderId)} leg ${entry.leg} amount ${entry.amount} parked ${new Date(entry.parkedAt * 1000).toISOString()}`,
      );
    }
  }
  log(`maker eth=${eth.address} qrl=${qrl.address}`);
  log(
    `deployment ${deployment.configFingerprint} | ` +
      `chains ${deployment.ethChainId}/${deployment.qrlChainId} | ` +
      `HTLCs ${deployment.ethHtlc}/${deployment.qrlHtlc}`,
  );
  log(
    `balances eth=${await eth.balance()} qrl=${await qrl.balance()} | ` +
      `max inflight ${cfg.maxInflight}, ${cfg.ordersPerLevel} listing(s)/rung, ` +
      `price ${cfg.priceFeed === "off" ? `static ${cfg.midPriceMilli} milli (ETH pair only)` : `${priceSources.map((s) => s.name).join(" -> ")} feed (coinpaprika >= ${cfg.priceFallbackIntervalS}s apart), reprice > ${cfg.repriceThresholdBps} bps drift`}`,
  );
  for (const asset of cfg.assets) {
    const info = assetInfo(asset);
    const policy = cfg.assetPolicies.get(asset);
    if (policy === undefined || cfg.requestMode !== null) continue;
    const inventory =
      info.tokenAddress === null
        ? "native"
        : `${await erc20BalanceOf(legRpc.eth, info.tokenAddress, eth.address)} base units`;
    log(
      `pair QRL/${asset}: inventory ${inventory}, ${policy.ordersPerDirection} rung(s) per direction, ` +
        `base size ${policy.baseUnits}, reserve ${policy.reserveUnits} (base units)`,
    );
  }
  log(`managing ${state.all().length} persisted order(s)`);
  await intentReader?.poll();
  await engine.tick();
  if (!control.stopping) {
    registryPublisher?.start();
    intentReader?.start();
    tickTimer = setInterval(runTick, cfg.tickMs);
    if (requestMaker !== undefined) {
      log("request mode: publishing quotes and answering requests");
      pollTimer = setInterval(() => void pollRequests(), REQUEST_POLL_MS);
    }
  }
}

/**
 * Another process now owns the state lease, so this maker was displaced and
 * every further state write is already refused. Shut down and let the
 * supervisor restart us: the restart either re-acquires the lease or fails
 * closed against the live holder.
 */
async function exitOnLostLease(reason: string): Promise<void> {
  if (control.leaseLost) return;
  control.leaseLost = true;
  log(
    `FATAL: this maker no longer holds the state lease ${cfg.stateFile}.lock: ${reason}. ` +
      "It stopped writing state and exits so its supervisor can restart it",
  );
  try {
    await stop("state lease lost", 1);
  } finally {
    process.exit(1);
  }
}

async function stop(reason: string, exitCode: number): Promise<void> {
  if (control.stopping) return;
  control.stopping = true;
  process.exitCode = exitCode;
  if (tickTimer !== undefined) clearInterval(tickTimer);
  if (pollTimer !== undefined) clearInterval(pollTimer);
  log(`stopping (${reason})`);
  while (control.running) {
    await new Promise<void>((resolve) => setTimeout(resolve, 25));
  }
  await intentReader?.stop();
  await registryPublisher?.stop();
  protocolSigner.close();
  if (healthServer !== undefined) {
    await new Promise<void>((resolve) =>
      healthServer?.close(() => {
        resolve();
      }),
    );
  }
  stateLease.close();
}

process.once("SIGTERM", () => void stop("SIGTERM", 0));
process.once("SIGINT", () => void stop("SIGINT", 0));

main().catch((err: unknown) => {
  console.error("[mm] fatal:", err);
  void stop("fatal error", 1);
});
