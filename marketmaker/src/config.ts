// Env-driven configuration. The two signing secrets are required; every
// knob has a testnet-sized default. Amounts are base-unit bigints (wei
// for the native coins, token units for ERC-20 assets).

import { existsSync, readFileSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { protocolV2Config } from "./protocol-v2-config.js";
import {
  DEFAULT_ORDER_LIFETIME_S,
  DEFAULT_ORDER_REFRESH_LEAD_S,
  LOCAL_RETAINED_ORDER_BUDGET,
  SIGNED_ORDER_RETENTION_GRACE_S,
} from "./admission.js";
import { DEFAULT_LOG_CHUNK_BLOCKS } from "./htlc.js";
import {
  assetInfo,
  isAssetSymbol,
  ASSET_SYMBOLS,
  type AssetSymbol,
} from "./assets.js";
import { MIN_FALLBACK_INTERVAL_S } from "./price.js";
import { canonicalQip55QrlAddress, isQip55QrlAddress } from "./qip55.js";
import {
  REGISTRY_MAX_BATCH,
  REGISTRY_MAX_BATCH_BYTES,
} from "./registry-calls.js";
import type { StateMode } from "./state.js";

/** Per-asset limits of the request mode, in the asset's base units. */
export interface RequestAssetLimits {
  perOrderMin: bigint;
  perOrderMax: bigint;
  /** Asset units this maker may fill per rolling hour. */
  hourBudget: bigint;
  /** Inventory kept unlisted beyond the fee reserve. */
  floor: bigint;
}

/** Settings of the request mode (contract section 5). Absent in ladder
 *  mode. Each knob has a testnet default. */
export interface RequestModeConfig {
  assetLimits: Map<AssetSymbol, RequestAssetLimits>;
  maxInflight: number;
  maxUnanswered: number;
  dayMaxSwaps: number;
  /** Spread on each side of the mid, in basis points, 1 to 9999. */
  spreadBps: bigint;
  /** A quote is published only while the feed's mid is younger than this. */
  maxMidAgeS: number;
  /** Life of a made-to-size order. */
  orderLifetimeS: number;
  /** How long a taker stays refused after this maker locked and the taker
   *  never did. */
  cooldownS: number;
  /** How long a taker stays refused after releasing a filled take before this
   *  maker locked. The release left the maker's capital untouched, and its
   *  fill leaves the budgets again. */
  earlyReleaseCooldownS: number;
  qrlFloorWei: bigint;
  /** Fee for lock, collect and push of one sponsored order, per network. */
  sponsorFeeQrlWei: bigint;
  sponsorFeeEthWei: bigint;
  /** Rows the maker retains (state plus admissions) before it stops signing. */
  maxRetainedRows: number;
}

/** On-chain OrderRegistry publishing (docs/ORDER_REGISTRY.md). Absent
 *  unless MM_REGISTRY_ADDRESS is set; every switch is off by default. */
export interface RegistryConfig {
  /** The OrderRegistry on the pinned QRL chain, checksummed. */
  address: string;
  /** Post each public ladder order and cancel it when the maker withdraws
   *  it before its expiry. */
  post: boolean;
  /** Record each fill this maker accepts for an order it posted. */
  fill: boolean;
  /** Answer fill requests takers post on the registry (`intent`), so a
   *  swap goes ahead while the order book does not answer. */
  intents: boolean;
  /** The rolling hour guard holds new posts. All registry gas counts. */
  maxGasPerHour: bigint;
  /** Blocks on top of a registry transaction before it counts as done. */
  confirmations: number;
  /** Remaining signed lifetime needed before posting a quote. */
  minPostLifeS: number;
  /** Most posts or cancels sent together in one postMany or cancelMany,
   *  from 1 (every action its own transaction, the default) to 32. Batches
   *  go only to a registry runtime that takes them. */
  batchMax: number;
  /** Most calldata bytes in one batch. The default fits an RPC route that
   *  takes 50 KB requests; a maker sending to its own node can raise it up
   *  to the encoder's ceiling. */
  batchMaxBytes: number;
}

/** Ladder policy for one ETH-leg asset. */
export interface AssetPolicy {
  /** Rung-0 listing size in the asset's base units. */
  baseUnits: bigint;
  /** Inventory floor kept unlisted, in the asset's base units. */
  reserveUnits: bigint;
  /** Price-ladder rungs per direction for this asset's pair. */
  ordersPerDirection: number;
}

export interface Config {
  /** ETH-leg assets to stock, from MM_ASSETS (default native ETH only).
   *  Every entry must have a price feed; tUSDT (no feed) is rejected. */
  assets: AssetSymbol[];
  /** Per-asset ladder policy, one entry per configured asset. ETH reuses
   *  the wei knobs below; token assets read MM_<ASSET>_BASE,
   *  MM_<ASSET>_RESERVE (human units), MM_<ASSET>_ORDERS_PER_DIRECTION. */
  assetPolicies: Map<AssetSymbol, AssetPolicy>;
  orderbookUrl: string;
  ethRpcUrl: string;
  qrlRpcUrl: string;
  /** Expected deployment chain IDs, persisted with every managed order. */
  ethChainId: string;
  qrlChainId: string;
  ethHtlc: string;
  qrlHtlc: string;
  ethPrivateKey: string;
  qrlHexseed: string;
  /** Open orders to keep listed per direction. */
  ordersPerDirection: number;
  /** Concurrent listings per price rung. 2 lets a second taker start the
   *  same trade while the first swap is still settling. */
  ordersPerLevel: number;
  /** Short quote authorization bounds retained cancellation artifacts. */
  orderLifetimeS: number;
  /** An idle ladder rung with less signed life left than this plus one tick
   *  is withdrawn and reposted, so a take served after a skipped tick still
   *  has the 60 s a fill needs. */
  orderRefreshLeadS: number;
  /** Max orders simultaneously past `open` (accepted/locking). Caps how
   *  much inventory a griefer can tie up in half-open swaps at once. */
  maxInflight: number;
  ethOrderWei: bigint;
  /** Static mid (QRL/ETH integer milli); only used when the feed is off,
   *  and only for the ETH pair (token pairs never quote without a feed). */
  midPriceMilli: bigint;
  /** "mexc" tracks MEXC (Biconomy, CoinGecko, CoinPaprika fallback);
   *  "coingecko" starts at CoinGecko; "off" pins midPriceMilli. */
  priceFeed: "mexc" | "coingecko" | "off";
  priceRefreshS: number;
  /** Minimum gap between CoinPaprika fallback attempts, at least 900 (budget
   *  is 20,000 calls a month; each attempt costs up to three). */
  priceFallbackIntervalS: number;
  /** Stop posting when the cached price is older than this. */
  priceMaxAgeS: number;
  /** Before it answers a taker on a ladder order, the maker must have
   *  fetched the pair's price at most this many seconds ago: an older fetch
   *  is repeated first, and without a fresh fetch the taker waits. A move
   *  past the reprice threshold withdraws the order. The age runs from the
   *  fetch; priceMaxAgeS bounds the source's own timestamp. */
  fillPriceMaxAgeS: number;
  /** Cancel-and-repost open listings when the mid drifts beyond this. */
  repriceThresholdBps: bigint;
  /** Ladder step in basis points per level (asks above, bids below mid). */
  levelStepBps: bigint;
  /** Never let a chain balance fall below this (gas + griefing headroom). */
  ethReserveWei: bigint;
  qrlReserveWei: bigint;
  /** Blocks behind the head a counterparty lock must be visible at. */
  confirmations: number;
  tickMs: number;
  /** Hard deadline on any single network request (RPC call, book call,
   *  price fetch). Bounds a stalling or hostile endpoint so it can never
   *  wedge the single-threaded tick. */
  netTimeoutMs: number;
  /** Widest block range of one log query. Public endpoints refuse a wide
   *  range, so credit attribution walks the chain in chunks this size. */
  logChunkBlocks: number;
  /** Deadline on waiting for one of our own transactions to confirm.
   *  Larger than netTimeoutMs since mining legitimately takes blocks; a
   *  genuinely stuck tx throws and is reconciled from chain state next tick. */
  txTimeoutMs: number;
  /** Re-send a transaction if its effect is not on-chain after this long. */
  resendAfterS: number;
  /** Do not claim (or lock) within this margin of the responder timeout. */
  claimSafetyS: number;
  /** Wait this long after announcing before locking, so an instant taker
   *  walk-away releases before our funds move. */
  lockGraceS: number;
  initiatorWindowS: number;
  responderWindowS: number;
  stateFile: string;
  /** Read-only local health endpoint. It never exposes keys, addresses,
   *  endpoint URLs, balances, order ids, or raw error messages. */
  healthHost: string;
  healthPort: number;
  /** A running or completed tick older than this marks health degraded. */
  healthStaleS: number;
  /** Cancel open listings, settle active swaps, and post no replacements. */
  drain: boolean;
  /** Claim our own initiator lock for the taker once the preimage is
   *  public, so takers need no gas on the chain they receive on. */
  sponsorClaims: boolean;
  /** Present when this process is a request maker. A ladder process has
   *  null and behaves as before. */
  requestMode: RequestModeConfig | null;
  /** Present when MM_REGISTRY_ADDRESS is set. */
  registry: RegistryConfig | null;
  /** MM_REFILL_BATCH: a ladder pair's missing listings are signed and
   *  stored in one tick, so the registry publisher posts them together, and
   *  a new listing takes its pair's latest expiry when that leaves enough
   *  life for a batch. A listing a taker took still comes back one per pair
   *  and direction per tick. Takes effect only with the registry on. */
  refillBatch: boolean;
}

/** Defaults of the request mode per asset, in human units. */
const REQUEST_ASSET_DEFAULTS: Record<
  string,
  { min: string; max: string; hour: string; floor: string }
> = {
  ETH: { min: "0.001", max: "0.1", hour: "0.3", floor: "0.05" },
  USDC: { min: "1", max: "200", hour: "600", floor: "5" },
  tUSDT: { min: "1", max: "200", hour: "600", floor: "5" },
};

export function env(name: string, fallback: string): string {
  const v = process.env[name];
  return v === undefined || v === "" ? fallback : v;
}

/** The state file mode of a process: the settings decide which kind it is. */
export function stateModeFor(cfg: Pick<Config, "requestMode">): StateMode {
  return cfg.requestMode === null ? "ladder" : "request";
}

/** A request setting: a positive whole number. A fraction that would floor to
 *  a smaller value is refused. */
function envWhole(name: string, fallback: number): number {
  const v = Number(env(name, String(fallback)));
  if (!Number.isSafeInteger(v) || v <= 0)
    throw new Error(`${name} must be a positive whole number`);
  return v;
}

export function envInt(name: string, fallback: number): number {
  const v = Number(env(name, String(fallback)));
  if (!Number.isFinite(v) || v <= 0)
    throw new Error(`${name} must be a positive number`);
  return Math.floor(v);
}

export function envBool(name: string, fallback: boolean): boolean {
  const raw = env(name, String(fallback)).toLowerCase();
  if (raw !== "true" && raw !== "false")
    throw new Error(`${name} must be true or false`);
  return raw === "true";
}

/** A switch spelled on or off. */
export function envOnOff(name: string, fallback: boolean): boolean {
  const raw = env(name, fallback ? "on" : "off")
    .trim()
    .toLowerCase();
  if (raw !== "on" && raw !== "off")
    throw new Error(`${name} must be on or off`);
  return raw === "on";
}

export function envWei(name: string, fallback: bigint): bigint {
  const raw = env(name, fallback.toString());
  if (!/^[0-9]{1,30}$/.test(raw))
    throw new Error(`${name} must be a decimal wei string`);
  return BigInt(raw);
}

export function envChainId(name: string, fallback: string): string {
  const raw = env(name, fallback);
  if (!/^[0-9]+$/.test(raw) || BigInt(raw) <= 0n) {
    throw new Error(`${name} must be a positive decimal chain ID`);
  }
  return BigInt(raw).toString(10);
}

/** Load a signing secret directly or through Docker/Kubernetes-style
 *  NAME_FILE indirection. Exactly one source must be configured. */
export function readRequiredSecret(name: string): string {
  const direct = process.env[name];
  const fileName = `${name}_FILE`;
  const file = process.env[fileName];
  const hasDirect = direct !== undefined && direct !== "";
  const hasFile = file !== undefined && file !== "";
  if (hasDirect && hasFile) {
    throw new Error(`${name} and ${fileName} are mutually exclusive`);
  }
  if (hasDirect) return direct;
  if (!hasFile) throw new Error(`${name} or ${fileName} is required`);

  let value: string;
  try {
    value = readFileSync(file, "utf8").trim();
  } catch (err) {
    const reason = err instanceof Error ? err.message : "unknown read error";
    throw new Error(`${fileName} could not be read: ${reason}`);
  }
  if (value === "")
    throw new Error(`${fileName} points to an empty secret file`);
  return value;
}

/** A 51-byte QRL extended seed in any spelling @theqrl/web3 1.0.3 parsed. */
const QRL_HEXSEED_SPELLING = /^(?:0[xX])?([0-9a-fA-F]{102})$/;

/**
 * Spell a QRL extended seed the one way @theqrl/web3 2.0.0 parses it: with
 * a lowercase 0x prefix. 2.0.0 throws InvalidSeedError on the bare hex and
 * on 0X, both of which 1.0.3 signed with, and a seed file written by hand
 * can carry either. Surrounding whitespace is dropped and the hex digits
 * keep their case. Any other value comes back unchanged, so the signer
 * refuses it as it did before. The value never enters a message here.
 */
export function normalizeQrlHexseed(value: string): string {
  const digits = QRL_HEXSEED_SPELLING.exec(value.trim())?.[1];
  return digits === undefined ? value : `0x${digits}`;
}

/** readRequiredSecret for a QRL extended seed, spelled for @theqrl/web3. */
export function readQrlHexseed(name: string): string {
  return normalizeQrlHexseed(readRequiredSecret(name));
}

/** Human-unit decimal amount (e.g. "5" or "2.5" USDC) to base units. */
function envUnits(name: string, fallback: string, decimals: number): bigint {
  const raw = env(name, fallback);
  const m = /^([0-9]{1,15})(?:\.([0-9]+))?$/.exec(raw);
  if (m === null || (m[2] !== undefined && m[2].length > decimals)) {
    throw new Error(
      `${name} must be a decimal amount with at most ${decimals} fractional digits`,
    );
  }
  return BigInt((m[1] ?? "0") + (m[2] ?? "").padEnd(decimals, "0"));
}

function envPositiveUnits(
  name: string,
  fallback: string,
  decimals: number,
): bigint {
  const value = envUnits(name, fallback, decimals);
  if (value <= 0n) throw new Error(`${name} must be a positive amount`);
  return value;
}

function envPositiveWei(name: string, fallback: bigint): bigint {
  const value = envWei(name, fallback);
  if (value <= 0n) throw new Error(`${name} must be a positive amount`);
  return value;
}

/** A positive integer setting with an upper bound the state file's logs
 *  depend on. */
function envWholeAtMost(name: string, fallback: number, max: number): number {
  const value = envWhole(name, fallback);
  if (value > max) throw new Error(`${name} must be at most ${max}`);
  return value;
}

/** Settings of the request mode. A knob that is no positive number refuses
 *  to start. The state file must be named: a request maker never shares one
 *  with a ladder instance. */
export function loadRequestModeConfig(
  assets: AssetSymbol[],
): RequestModeConfig | null {
  if (!envBool("MM_REQUEST_MODE", false)) return null;
  const spread = envWhole("MM_REQUEST_SPREAD_BPS", 100);
  if (spread < 1 || spread > 9999) {
    throw new Error("MM_REQUEST_SPREAD_BPS must be between 1 and 9999");
  }
  const orderLifetimeS = envWhole("MM_REQUEST_ORDER_LIFETIME_S", 480);
  if (orderLifetimeS < 360 || orderLifetimeS > 1800) {
    throw new Error("MM_REQUEST_ORDER_LIFETIME_S must be between 360 and 1800");
  }
  const assetLimits = new Map<AssetSymbol, RequestAssetLimits>();
  for (const symbol of assets) {
    const info = assetInfo(symbol);
    const defaults = REQUEST_ASSET_DEFAULTS[symbol];
    if (defaults === undefined) continue;
    const prefix = `MM_REQUEST_${symbol.toUpperCase()}`;
    const limits: RequestAssetLimits = {
      perOrderMin: envPositiveUnits(
        `${prefix}_MIN`,
        defaults.min,
        info.decimals,
      ),
      perOrderMax: envPositiveUnits(
        `${prefix}_MAX`,
        defaults.max,
        info.decimals,
      ),
      hourBudget: envPositiveUnits(
        `${prefix}_HOUR_BUDGET`,
        defaults.hour,
        info.decimals,
      ),
      floor: envUnits(`${prefix}_FLOOR`, defaults.floor, info.decimals),
    };
    if (limits.perOrderMin > limits.perOrderMax) {
      throw new Error(`${prefix}_MIN must not exceed ${prefix}_MAX`);
    }
    assetLimits.set(symbol, limits);
  }
  return {
    assetLimits,
    maxInflight: envWhole("MM_REQUEST_MAX_INFLIGHT", 2),
    maxUnanswered: envWhole("MM_REQUEST_MAX_UNANSWERED", 4),
    dayMaxSwaps: envWholeAtMost("MM_REQUEST_DAY_MAX_SWAPS", 40, 1000),
    spreadBps: BigInt(spread),
    maxMidAgeS: envWhole("MM_REQUEST_MAX_MID_AGE_S", 600),
    orderLifetimeS,
    cooldownS: envWhole("MM_REQUEST_COOLDOWN_S", 24 * 3600),
    earlyReleaseCooldownS: envWhole("MM_REQUEST_EARLY_RELEASE_COOLDOWN_S", 600),
    qrlFloorWei: envWei("MM_REQUEST_QRL_FLOOR_WEI", 5n * 10n ** 18n),
    sponsorFeeQrlWei: envPositiveWei(
      "MM_REQUEST_SPONSOR_FEE_QRL_WEI",
      5n * 10n ** 17n,
    ),
    sponsorFeeEthWei: envPositiveWei(
      "MM_REQUEST_SPONSOR_FEE_ETH_WEI",
      10n ** 16n,
    ),
    maxRetainedRows: envWhole("MM_REQUEST_MAX_RETAINED_ROWS", 40),
  };
}

/** Approximate length of one QRL slot in seconds. */
export const REGISTRY_SLOT_S = 60;

/** Two slots for inclusion, the reader's depth, its default poll interval,
 *  one minute for a response, and the maker's refresh window. */
export function registryPostLifeS(
  confirmations: number,
  leadS: number,
  tickS: number,
): number {
  return (2 + confirmations) * REGISTRY_SLOT_S + 15 + 60 + leadS + tickS;
}

/** Default spend guard: a 28-order ladder that reposts every rung every
 *  10 minutes posts 168 orders an hour, about 14.9 million gas. */
export const DEFAULT_REGISTRY_MAX_GAS_PER_HOUR = 20_000_000n;
/** The guard must leave room for at least one post, one fill and a cancel. */
const MIN_REGISTRY_MAX_GAS_PER_HOUR = 250_000n;
/** 16,384 calldata bytes (8 typical orders) and the 7,219-byte ML-DSA-87
 *  signature and key, sent as hex, fit a 50 KB JSON-RPC request. */
export const DEFAULT_REGISTRY_BATCH_MAX_BYTES = 16_384;
const MIN_REGISTRY_BATCH_MAX_BYTES = 4_096;

/** OrderRegistry settings. Off unless MM_REGISTRY_ADDRESS is set; a switch
 *  without an address, an address without a switch, a fill switch without
 *  posting and a request maker are refused, so a misread setting never
 *  starts a maker that does something else than the operator meant. */
export function loadRegistryConfig(
  requestMode: RequestModeConfig | null,
  leadS = DEFAULT_ORDER_REFRESH_LEAD_S,
  tickS = 15,
): RegistryConfig | null {
  const address = env("MM_REGISTRY_ADDRESS", "").trim();
  const post = envBool("MM_REGISTRY_POST", false);
  const fill = envBool("MM_REGISTRY_FILL", false);
  const intents = envBool("MM_REGISTRY_INTENTS", false);
  const rawGas = env(
    "MM_REGISTRY_MAX_GAS_PER_HOUR",
    DEFAULT_REGISTRY_MAX_GAS_PER_HOUR.toString(),
  );
  const rawConfirmations = env("MM_REGISTRY_CONFIRMATIONS", "3");
  const rawBatchMax = env("MM_REGISTRY_BATCH_MAX", "1");
  const rawBatchMaxBytes = env(
    "MM_REGISTRY_BATCH_MAX_BYTES",
    DEFAULT_REGISTRY_BATCH_MAX_BYTES.toString(),
  );
  if (address === "") {
    if (post || fill || intents) {
      throw new Error(
        "MM_REGISTRY_POST, MM_REGISTRY_FILL and MM_REGISTRY_INTENTS need MM_REGISTRY_ADDRESS",
      );
    }
    return null;
  }
  if (!isQip55QrlAddress(address)) {
    throw new Error(
      "MM_REGISTRY_ADDRESS must be a 64-byte QRL address (Q and 128 hex digits, valid checksum)",
    );
  }
  if (!post && !fill) {
    throw new Error(
      "MM_REGISTRY_ADDRESS is set but MM_REGISTRY_POST and MM_REGISTRY_FILL are both false: set MM_REGISTRY_POST=true, or clear the address",
    );
  }
  if (fill && !post) {
    throw new Error(
      "MM_REGISTRY_FILL records fills of orders this maker posted on chain, so it needs MM_REGISTRY_POST=true",
    );
  }
  if (intents && !(post && fill)) {
    throw new Error(
      "MM_REGISTRY_INTENTS answers requests for orders this maker posted, with a fill recorded on chain, so it needs MM_REGISTRY_POST=true and MM_REGISTRY_FILL=true",
    );
  }
  if (requestMode !== null) {
    throw new Error(
      "MM_REGISTRY_* applies to the ladder maker: a request maker signs private orders, which are never published on chain",
    );
  }
  if (!/^[0-9]{1,15}$/.test(rawGas)) {
    throw new Error("MM_REGISTRY_MAX_GAS_PER_HOUR must be a whole gas amount");
  }
  const maxGasPerHour = BigInt(rawGas);
  if (maxGasPerHour < MIN_REGISTRY_MAX_GAS_PER_HOUR) {
    throw new Error(
      `MM_REGISTRY_MAX_GAS_PER_HOUR must be at least ${MIN_REGISTRY_MAX_GAS_PER_HOUR}`,
    );
  }
  const confirmations = Number(rawConfirmations);
  if (
    !/^[0-9]+$/.test(rawConfirmations) ||
    !Number.isSafeInteger(confirmations) ||
    confirmations < 1 ||
    confirmations > 64
  ) {
    throw new Error(
      "MM_REGISTRY_CONFIRMATIONS must be a whole number from 1 to 64",
    );
  }
  const batchMax = Number(rawBatchMax);
  if (
    !/^[0-9]{1,2}$/.test(rawBatchMax) ||
    batchMax < 1 ||
    batchMax > REGISTRY_MAX_BATCH
  ) {
    throw new Error(
      `MM_REGISTRY_BATCH_MAX must be a whole number from 1 to ${REGISTRY_MAX_BATCH}`,
    );
  }
  const batchMaxBytes = Number(rawBatchMaxBytes);
  if (
    !/^[0-9]{1,6}$/.test(rawBatchMaxBytes) ||
    batchMaxBytes < MIN_REGISTRY_BATCH_MAX_BYTES ||
    batchMaxBytes > REGISTRY_MAX_BATCH_BYTES
  ) {
    throw new Error(
      `MM_REGISTRY_BATCH_MAX_BYTES must be a whole number from ${MIN_REGISTRY_BATCH_MAX_BYTES} to ${REGISTRY_MAX_BATCH_BYTES}`,
    );
  }
  return {
    address: canonicalQip55QrlAddress(address),
    post,
    fill,
    intents,
    maxGasPerHour,
    confirmations,
    minPostLifeS: registryPostLifeS(confirmations, leadS, tickS),
    batchMax,
    batchMaxBytes,
  };
}

function parseAssets(raw: string): AssetSymbol[] {
  const out: AssetSymbol[] = [];
  for (const part of raw.split(",")) {
    const sym = part.trim();
    if (sym === "") continue;
    if (!isAssetSymbol(sym)) {
      throw new Error(
        `MM_ASSETS: unknown asset "${sym}" (valid: ${ASSET_SYMBOLS.join(", ")})`,
      );
    }
    if (assetInfo(sym).priceIds === null) {
      throw new Error(
        `MM_ASSETS: ${sym} has no price feed and cannot be stocked`,
      );
    }
    if (out.includes(sym))
      throw new Error(`MM_ASSETS: duplicate asset "${sym}"`);
    out.push(sym);
  }
  if (out.length === 0)
    throw new Error("MM_ASSETS must list at least one asset");
  return out;
}

/** Per-asset ladder knobs. ETH keeps its original env surface; token
 *  assets read MM_<ASSET>_* in human units (defaults sized for USDC). */
function loadAssetPolicies(
  assets: AssetSymbol[],
  eth: AssetPolicy,
): Map<AssetSymbol, AssetPolicy> {
  const policies = new Map<AssetSymbol, AssetPolicy>();
  for (const symbol of assets) {
    if (symbol === "ETH") {
      policies.set(symbol, eth);
      continue;
    }
    const info = assetInfo(symbol);
    const prefix = `MM_${symbol.toUpperCase()}`;
    const policy: AssetPolicy = {
      baseUnits: envUnits(`${prefix}_BASE`, "5", info.decimals),
      reserveUnits: envUnits(`${prefix}_RESERVE`, "6", info.decimals),
      ordersPerDirection: envInt(`${prefix}_ORDERS_PER_DIRECTION`, 2),
    };
    if (policy.baseUnits < info.minBaseUnits) {
      throw new Error(
        `${prefix}_BASE is below the ${symbol} minimum lock amount`,
      );
    }
    policies.set(symbol, policy);
  }
  return policies;
}

/** Two spellings of one file: resolved, and through symbolic links where the
 *  file exists. */
function samePath(a: string, b: string): boolean {
  const real = (p: string): string =>
    existsSync(p) ? realpathSync(p) : resolve(p);
  return resolve(a) === resolve(b) || real(a) === real(b);
}

export function loadConfig(): Config {
  const assets = parseAssets(env("MM_ASSETS", "ETH"));
  const ordersPerDirection = envInt("MM_ORDERS_PER_DIRECTION", 2);
  const ethOrderWei = envWei("MM_ETH_ORDER_WEI", 2n * 10n ** 16n); // 0.02 ETH base size
  const ethReserveWei = envWei("MM_ETH_RESERVE_WEI", 5n * 10n ** 16n);
  const healthPort = envInt("MM_HEALTH_PORT", 8092);
  if (healthPort > 65_535)
    throw new Error("MM_HEALTH_PORT must be at most 65535");
  const priceFallbackIntervalS = envInt(
    "MM_PRICE_FALLBACK_INTERVAL_S",
    MIN_FALLBACK_INTERVAL_S,
  );
  if (priceFallbackIntervalS < MIN_FALLBACK_INTERVAL_S) {
    throw new Error(
      `MM_PRICE_FALLBACK_INTERVAL_S must be at least ${MIN_FALLBACK_INTERVAL_S}`,
    );
  }
  const requestMode = loadRequestModeConfig(assets);

  // A request maker has its own state file: a ladder instance's default path
  // is never picked up by accident.
  const stateFile = env("MM_STATE_FILE", "");
  const ladderStateFile = new URL(
    "../data/v3-private-state.json",
    import.meta.url,
  ).pathname;
  if (requestMode !== null && stateFile === "") {
    throw new Error("MM_STATE_FILE is required when MM_REQUEST_MODE is true");
  }
  if (
    requestMode !== null &&
    stateFile !== "" &&
    samePath(stateFile, ladderStateFile)
  ) {
    throw new Error(
      "MM_STATE_FILE must not be the ladder maker's default state file",
    );
  }
  const tickMs = envInt("MM_TICK_MS", requestMode === null ? 15_000 : 5_000);
  const ordersPerLevel = envInt("MM_ORDERS_PER_LEVEL", 1);
  const assetPolicies = loadAssetPolicies(assets, {
    baseUnits: ethOrderWei,
    reserveUnits: ethReserveWei,
    ordersPerDirection,
  });
  // A rung is replaced at the first tick with less than the lead plus one
  // tick of signed life left. A tick that falls while the previous one still
  // runs is skipped, so a take can be served two ticks after the last check,
  // with the lead minus one tick left: the floor keeps that at the fill's
  // 60 s. The ceiling keeps every rung listed for at least 60 s.
  const tickS = Math.ceil(tickMs / 1000);
  const orderRefreshLeadS = Number(
    env("MM_ORDER_REFRESH_LEAD_S", String(DEFAULT_ORDER_REFRESH_LEAD_S)),
  );
  const registry = loadRegistryConfig(requestMode, orderRefreshLeadS, tickS);
  const defaultLife =
    registry === null
      ? DEFAULT_ORDER_LIFETIME_S
      : Math.max(600, registry.minPostLifeS + REGISTRY_SLOT_S);
  const orderLifetimeS = Number(
    env("MM_ORDER_LIFETIME_S", String(defaultLife)),
  );
  if (
    !Number.isSafeInteger(orderLifetimeS) ||
    orderLifetimeS < 180 ||
    orderLifetimeS > 1800
  ) {
    throw new Error(
      "MM_ORDER_LIFETIME_S must be an integer between 180 and 1800",
    );
  }
  if (registry !== null && orderLifetimeS <= registry.minPostLifeS) {
    throw new Error(
      `MM_ORDER_LIFETIME_S must exceed ${String(registry.minPostLifeS)} seconds for MM_REGISTRY_CONFIRMATIONS, reader polling, refresh and response time`,
    );
  }
  const minOrderRefreshLeadS = 60 + tickS;
  const maxOrderRefreshLeadS = orderLifetimeS - 60 - tickS;
  if (
    !Number.isSafeInteger(orderRefreshLeadS) ||
    orderRefreshLeadS < minOrderRefreshLeadS ||
    orderRefreshLeadS > maxOrderRefreshLeadS
  ) {
    throw new Error(
      `MM_ORDER_REFRESH_LEAD_S must be an integer between ${minOrderRefreshLeadS} and ${maxOrderRefreshLeadS} (60 plus the ${tickS} s MM_TICK_MS, up to MM_ORDER_LIFETIME_S minus 60 and the tick)`,
    );
  }
  // Each replacement is one more signed order, retained until its expiry
  // plus the grace (orderRetentionUntil). A listing is replaced at most once
  // per (lifetime - lead - tick + 1) s, so this is the most records the
  // ladder's own turnover keeps at once. Refill posts nothing while the
  // budget is full, so a ladder that could fill it would thin out by itself.
  if (requestMode === null) {
    let listings = 0;
    for (const policy of assetPolicies.values()) {
      listings += 2 * policy.ordersPerDirection * ordersPerLevel;
    }
    const perListing =
      Math.floor(
        (orderLifetimeS + SIGNED_ORDER_RETENTION_GRACE_S) /
          (orderLifetimeS - orderRefreshLeadS - tickS + 1),
      ) + 1;
    if (listings * perListing > LOCAL_RETAINED_ORDER_BUDGET) {
      throw new Error(
        `the ladder's ${listings} listings can retain ${listings * perListing} signed orders at once, above the budget of ${LOCAL_RETAINED_ORDER_BUDGET}: list fewer, raise MM_ORDER_LIFETIME_S or lower MM_ORDER_REFRESH_LEAD_S`,
      );
    }
  }
  return {
    assets,
    assetPolicies,
    orderbookUrl: env("MM_ORDERBOOK_URL", "http://127.0.0.1:8091/api"),
    ethRpcUrl: env(
      "MM_ETH_RPC_URL",
      "https://ethereum-sepolia-rpc.publicnode.com",
    ),
    qrlRpcUrl: env("MM_QRL_RPC_URL", "https://qrlwallet.com/api/qrl-rpc/rc1"),
    ethChainId: envChainId("MM_ETH_CHAIN_ID", protocolV2Config.ethChainId),
    qrlChainId: envChainId("MM_QRL_CHAIN_ID", protocolV2Config.qrlChainId),
    ethHtlc: env("MM_ETH_HTLC", protocolV2Config.ethHtlc),
    qrlHtlc: env("MM_QRL_HTLC", protocolV2Config.qrlHtlc),
    ethPrivateKey: readRequiredSecret("MM_ETH_PRIVATE_KEY"),
    qrlHexseed: readQrlHexseed("MM_QRL_HEXSEED"),
    ordersPerDirection,
    ordersPerLevel,
    orderLifetimeS,
    orderRefreshLeadS,
    maxInflight: envInt("MM_MAX_INFLIGHT", 2),
    ethOrderWei,
    // Fallback for MM_PRICE_FEED=off (roughly the mid-2026 cross rate).
    midPriceMilli: envWei("MM_MID_PRICE_MILLI", 1_700_000n), // 1700 QRL/ETH
    priceFeed: (() => {
      const raw = env("MM_PRICE_FEED", "mexc");
      if (raw === "off") return "off";
      if (raw === "coingecko") return "coingecko";
      return "mexc";
    })(),
    priceRefreshS: envInt("MM_PRICE_REFRESH_S", 300),
    priceFallbackIntervalS,
    priceMaxAgeS: envInt("MM_PRICE_MAX_AGE_S", 1800),
    fillPriceMaxAgeS: envInt("MM_FILL_PRICE_MAX_AGE_S", 30),
    repriceThresholdBps: envWei("MM_REPRICE_THRESHOLD_BPS", 100n), // 1%
    levelStepBps: envWei("MM_LEVEL_STEP_BPS", 50n), // 0.5% per rung
    ethReserveWei,
    qrlReserveWei: envWei("MM_QRL_RESERVE_WEI", 5n * 10n ** 18n),
    confirmations: envInt("MM_CONFIRMATIONS", 3),
    tickMs,
    netTimeoutMs: envInt("MM_NET_TIMEOUT_MS", 20_000),
    logChunkBlocks: envInt("MM_LOG_CHUNK_BLOCKS", DEFAULT_LOG_CHUNK_BLOCKS),
    txTimeoutMs: envInt("MM_TX_TIMEOUT_MS", 180_000),
    resendAfterS: envInt("MM_RESEND_AFTER_S", 240),
    claimSafetyS: envInt("MM_CLAIM_SAFETY_S", 600),
    lockGraceS: envInt("MM_LOCK_GRACE_S", 30),
    initiatorWindowS: envInt(
      "MM_INITIATOR_WINDOW_S",
      requestMode === null ? 7200 : 4500,
    ),
    responderWindowS: envInt(
      "MM_RESPONDER_WINDOW_S",
      requestMode === null ? 3600 : 1800,
    ),
    stateFile: stateFile === "" ? ladderStateFile : stateFile,
    healthHost: env("MM_HEALTH_HOST", "127.0.0.1"),
    healthPort,
    healthStaleS: envInt("MM_HEALTH_STALE_S", 600),
    drain: envBool("MM_DRAIN", false),
    sponsorClaims: envBool("MM_SPONSOR_CLAIMS", true),
    requestMode,
    registry,
    refillBatch: envOnOff("MM_REFILL_BATCH", false),
  };
}
