import {
  isArray,
  isRecord,
  requireHex,
  InvalidAddressError,
  InvalidInputError,
} from "@/utils/guards";
// Read/encode helpers for the HTLC deployed on both legs. Reads go through
// plain JSON-RPC (qrl_* namespace for the QRL leg, eth_* for Sepolia);
// writes are encoded here and signed by the user's wallets.

import { Interface } from "ethers";
import type { EventFragment } from "ethers";
import {
  ETH_LEG,
  ETH_LOGS_RPC,
  PRELOCK_INITIATOR_TIMEOUT_S,
  QRL_LEG,
  legByKey,
  type LegKey,
} from "../config";
import {
  formatQrlAddressFingerprint,
  hexToQ,
  isHexAddress,
  isQrlAddress,
  qToHex,
} from "./qrlAddress";
import { decodeQrvmSwap, decodeQrvmUints, encodeQrvmHtlc, qrvmEventTopic } from "./qrvmHtlc";
import { assertQrlNetwork } from "./qrlNetwork";
import { assertQip55ReadReady, QRVM_ZERO_ADDRESS } from "./qip55";

export { hexToQ, qToHex } from "./qrlAddress";

export const HTLC_ABI = [
  "function lockNative(bytes32 hashlock, address recipient, uint256 timeout) payable",
  "function lockToken(bytes32 hashlock, address recipient, address token, uint256 amount, uint256 timeout)",
  // HTLCv2 open-recipient locks (prelock): escrow with the recipient
  // unset, fix it later with one-time assign(), or reclaim on demand with
  // release() while still unassigned (release emits Refunded).
  "function lockNativeOpen(bytes32 hashlock, uint256 timeout) payable",
  "function lockTokenOpen(bytes32 hashlock, address token, uint256 amount, uint256 timeout)",
  "function assign(bytes32 hashlock, address recipient)",
  "function release(bytes32 hashlock)",
  "function claim(bytes32 hashlock, bytes32 preimage)",
  "function refund(bytes32 hashlock)",
  "function getSwap(bytes32 hashlock) view returns (tuple(address initiator, address recipient, address token, uint256 amount, uint256 timeout, uint8 status, bytes32 preimage))",
  // HTLCv3 payout credits. A settlement whose delivery fails is still
  // terminal: the amount becomes a credit owned by the payee, which only
  // that payee can redirect (withdraw/withdrawAll) and which anyone can
  // deliver to the payee itself (pushCredit).
  "function withdraw(address token, address to, uint256 amount)",
  "function withdrawAll(address token, address to)",
  "function pushCredit(address token, address account)",
  "function creditOf(address token, address account) view returns (uint256)",
  "function outstandingCredit(address token) view returns (uint256)",
  "function deliveryGasPolicy() view returns (uint256 gasLimit, uint256 gasReserve)",
  "event Locked(bytes32 indexed hashlock, address indexed initiator, address indexed recipient, address token, uint256 amount, uint256 timeout)",
  "event Assigned(bytes32 indexed hashlock, address indexed recipient)",
  "event Claimed(bytes32 indexed hashlock, bytes32 preimage, address caller)",
  "event Refunded(bytes32 indexed hashlock)",
  "event PayoutCredited(address indexed token, address indexed account, bytes32 indexed hashlock, uint256 amount)",
  "event PayoutWithdrawn(address indexed token, address indexed account, address to, uint256 amount)",
];

/** The HTLCv3 delivery budget and credit reserve, mirrored from
 *  contracts/hyperion/HTLCv3.hyp and published on chain by
 *  deliveryGasPolicy(). */
export const DELIVERY_GAS_LIMIT = 100_000n;
export const DELIVERY_GAS_RESERVE = 150_000n;

/** The settlement gas rule from docs/audit/HTLCV3_SCOPE.md (A1, A2): send
 *  claim, refund and release with `estimateGas + DELIVERY_GAS_LIMIT +
 *  DELIVERY_GAS_RESERVE`. Gas estimation minimises gas and the credit path
 *  is cheaper than a real transfer, so a bare estimate defers a payout that
 *  would have gone straight through. Unused gas is refunded, so the buffer
 *  costs only transaction-limit headroom. */
export const SETTLEMENT_GAS_BUFFER = DELIVERY_GAS_LIMIT + DELIVERY_GAS_RESERVE;

export const settlementGasLimit = (estimate: bigint): bigint => estimate + SETTLEMENT_GAS_BUFFER;

export const htlcInterface = new Interface(HTLC_ABI);

// Minimal ERC-20 surface for the token lock flow. `approve` is declared
// WITHOUT a return type on purpose: USDT-style tokens (tUSDT here, quirk
// noReturnValue) return no data from approve/transfer, so callers must
// never decode approve return data; success is judged by the receipt
// status alone. The selector is identical either way (return types are
// not part of the selector).
export const ERC20_ABI = [
  "function approve(address spender, uint256 amount)",
  "function allowance(address owner, address spender) view returns (uint256)",
];

export const erc20Interface = new Interface(ERC20_ABI);

export const SwapStatus = { None: 0, Open: 1, Claimed: 2, Refunded: 3 } as const;
export type SwapStatusValue = (typeof SwapStatus)[keyof typeof SwapStatus];

export interface LegState {
  status: SwapStatusValue;
  initiator: string;
  recipient: string;
  /** ERC-20 address escrowed, or the zero address for the native coin. A
   *  swap is only honest when this is native: a lockToken() record shares
   *  the same struct and would otherwise pass every recipient/amount check
   *  while paying out a worthless token on claim. */
  token: string;
  amount: bigint;
  timeout: number;
  preimage: string;
}

/** Ethereum address(0). QRL QRVM64 uses QRL_NATIVE_TOKEN. */
export const NATIVE_TOKEN = `0x${"0".repeat(40)}`;
export const QRL_NATIVE_TOKEN = QRVM_ZERO_ADDRESS;

export const nativeTokenForLeg = (leg: LegKey): string =>
  leg === "qrl" ? QRL_NATIVE_TOKEN : NATIVE_TOKEN;

async function rpc(url: string, method: string, params: unknown[]): Promise<unknown> {
  const res = await fetch(url, {
    signal: AbortSignal.timeout(20_000),
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  if (!res.ok) throw new Error(`RPC ${method} failed: HTTP ${res.status}`);
  let body: unknown;
  try {
    body = await res.json();
  } catch {
    throw new InvalidInputError("Invalid RPC JSON response");
  }
  if (!isRecord(body)) throw new InvalidInputError("Invalid RPC response");
  if (body.error !== undefined && body.error !== null) {
    if (!isRecord(body.error) || typeof body.error.message !== "string") {
      throw new InvalidInputError("Invalid RPC error response");
    }
    throw new Error(body.error.message);
  }
  if (!("result" in body)) throw new InvalidInputError("Missing RPC result");
  return body.result;
}

export const qrlRpc = async (method: string, params: unknown[]): Promise<unknown> => {
  await assertQrlNetwork((identityMethod, identityParams) =>
    rpc(QRL_LEG.rpc, identityMethod, identityParams),
  );
  return rpc(QRL_LEG.rpc, method, params);
};
/** One QRL JSON-RPC call without the two identity reads qrlRpc adds to every
 *  call. Only for the order registry reader (lib/chainBook.ts), which polls
 *  and runs assertQrlNetwork on its own schedule to save requests on the
 *  shared RPC route. */
export const qrlRpcUnchecked = (method: string, params: unknown[]): Promise<unknown> =>
  rpc(QRL_LEG.rpc, method, params);
export const ethRpc = (method: string, params: unknown[]) => rpc(ETH_LEG.rpc, method, params);

export async function getLegState(
  leg: LegKey,
  hashlock: string,
  blockTag = "latest",
): Promise<LegState> {
  if (leg === "qrl") assertQip55ReadReady(QRL_LEG.htlc);
  if (leg === "qrl") {
    return decodeQrvmSwap(
      await qrlRpc("qrl_call", [
        { to: QRL_LEG.htlc, data: encodeQrvmHtlc("getSwap", [hashlock]) },
        blockTag,
      ]),
    );
  }
  const data = htlcInterface.encodeFunctionData("getSwap", [hashlock]);
  const call = ethRpc("eth_call", [{ to: ETH_LEG.htlc, data }, blockTag]);
  const raw = requireHex(await call);
  const decoded = decodeResult(htlcInterface, "getSwap", raw);
  if (!isArray(decoded) || !isArray(decoded[0])) throw new InvalidInputError("Invalid swap result");
  const [initiator, recipient, token, amount, timeout, rawStatus, preimage] = decoded[0];
  if (
    typeof initiator !== "string" ||
    typeof recipient !== "string" ||
    typeof token !== "string" ||
    typeof amount !== "bigint" ||
    typeof timeout !== "bigint" ||
    typeof rawStatus !== "bigint" ||
    typeof preimage !== "string" ||
    timeout > BigInt(Number.MAX_SAFE_INTEGER)
  ) {
    throw new InvalidInputError("Invalid swap fields");
  }
  const status = Number(rawStatus);
  if (status !== 0 && status !== 1 && status !== 2 && status !== 3) {
    throw new InvalidInputError("Unknown swap status");
  }
  return { initiator, recipient, token, amount, timeout: Number(timeout), status, preimage };
}

/** Undelivered payout owned by `account` in `token` on this leg. Zero for
 *  every swap whose payout was delivered, which is the normal case. */
export async function getCredit(leg: LegKey, token: string, account: string): Promise<bigint> {
  if (leg === "qrl") {
    assertQip55ReadReady(QRL_LEG.htlc);
    const raw = await qrlRpc("qrl_call", [
      { to: QRL_LEG.htlc, data: encodeQrvmHtlc("creditOf", [token, account]) },
      "latest",
    ]);
    return decodeQrvmUints(raw, 1)[0] ?? 0n;
  }
  const data = htlcInterface.encodeFunctionData("creditOf", [token, qToHex(account)]);
  const raw = requireHex(await ethRpc("eth_call", [{ to: ETH_LEG.htlc, data }, "latest"]));
  const decoded = decodeResult(htlcInterface, "creditOf", raw);
  return decodedUint(decoded);
}

export interface DeliveryGasPolicy {
  gasLimit: bigint;
  gasReserve: bigint;
}

/** The deployed contract's own delivery budget and credit reserve. Only
 *  HTLCv3 answers this call, so a successful read is also proof that the
 *  configured address is the interface this build settles against. */
export async function getDeliveryGasPolicy(leg: LegKey): Promise<DeliveryGasPolicy> {
  if (leg === "qrl") {
    assertQip55ReadReady(QRL_LEG.htlc);
    const raw = await qrlRpc("qrl_call", [
      { to: QRL_LEG.htlc, data: encodeQrvmHtlc("deliveryGasPolicy", []) },
      "latest",
    ]);
    const [gasLimit, gasReserve] = decodeQrvmUints(raw, 2);
    return { gasLimit: gasLimit ?? 0n, gasReserve: gasReserve ?? 0n };
  }
  const data = htlcInterface.encodeFunctionData("deliveryGasPolicy", []);
  const raw = requireHex(await ethRpc("eth_call", [{ to: ETH_LEG.htlc, data }, "latest"]));
  const decoded = decodeResult(htlcInterface, "deliveryGasPolicy", raw);
  if (!isArray(decoded) || typeof decoded[0] !== "bigint" || typeof decoded[1] !== "bigint") {
    throw new InvalidInputError("Invalid delivery gas policy");
  }
  return { gasLimit: decoded[0], gasReserve: decoded[1] };
}

const policyChecked = new Map<LegKey, Promise<void>>();
const policyUnverified = new Set<LegKey>();

/** Legs whose delivery-policy read has failed and not yet succeeded. The
 *  settlement gas rule is then unconfirmed against the deployed contract, so
 *  the UI says so: settlements still go out with the compiled-in buffer,
 *  which is the safe direction, and the next settlement retries the check. */
export const unverifiedDeliveryPolicyLegs = (): LegKey[] => [...policyUnverified];

/** Confirm per leg that the deployed contract publishes the budget this
 *  build's settlement gas rule is built from. A mismatch fails closed: the
 *  rule would then be wrong and every deferred payout on that leg would be a
 *  surprise. A read that cannot complete leaves the question open and lets
 *  the settlement through, because the pinned `htlcInterface` field in
 *  config/protocol-v2.json already refuses a profile from the wrong contract
 *  generation. Only a completed check is remembered, so a settlement during
 *  an RPC outage does not retire the guard for the rest of the session. */
export function assertDeliveryGasPolicy(leg: LegKey): Promise<void> {
  const pending = policyChecked.get(leg);
  if (pending !== undefined) return pending;
  const check = getDeliveryGasPolicy(leg).then(
    (policy) => {
      if (policy.gasLimit !== DELIVERY_GAS_LIMIT || policy.gasReserve !== DELIVERY_GAS_RESERVE) {
        throw new Error(
          `The swap contract on ${legByKey(leg).name} uses a fee setting this app was not built for, so it will not send`,
        );
      }
      policyUnverified.delete(leg);
    },
    (error: unknown) => {
      if (error instanceof InvalidInputError) throw error;
      policyChecked.delete(leg);
      policyUnverified.add(leg);
    },
  );
  policyChecked.set(leg, check);
  return check;
}

/** Test seam: forget the per-session delivery-policy verdicts. */
export const resetDeliveryGasPolicyCache = (): void => {
  policyChecked.clear();
  policyUnverified.clear();
};

/** Pure depth arithmetic for the confirmed snapshot: the block a lock
 *  must be visible at, `confirmations` behind the head, clamped at
 *  genesis. 0 reads the head block itself. */
export const confirmedBlock = (head: number, confirmations: number): number =>
  Math.max(0, head - confirmations);

/** The swap struct as it looked `confirmations` blocks behind the head.
 *  Irreversible responses (locking the other leg, revealing the secret)
 *  only trust a lock once it is visible at this depth. The reorg
 *  protection is exactly as strong as the configured depth: 0 trusts
 *  the head block, so a 1-block reorg can drop a lock this snapshot
 *  just reported (accepted for testnet speed, see config.ts; mainnet
 *  gates on the `finalized` tag). The struct is immutable once created
 *  (hashlock freshness is enforced by the contract), so a confirmed
 *  snapshot's fields are canonical. */
export async function getConfirmedLegState(leg: LegKey, hashlock: string): Promise<LegState> {
  if (leg === "qrl") assertQip55ReadReady(QRL_LEG.htlc);
  const head = await getBlockNumber(leg);
  const depth = confirmedBlock(head, legByKey(leg).confirmations);
  return getLegState(leg, hashlock, `0x${depth.toString(16)}`);
}

export async function getBlockNumber(leg: LegKey): Promise<number> {
  const method = leg === "qrl" ? "qrl_blockNumber" : "eth_blockNumber";
  const fn = leg === "qrl" ? qrlRpc : ethRpc;
  const number = Number(BigInt(requireHex(await fn(method, []))));
  if (!Number.isSafeInteger(number)) throw new InvalidInputError("Unsafe block number");
  return number;
}

/** Native fee-coin balance (wei / Shor) of `address` on `leg`. */
export async function getNativeBalance(leg: LegKey, address: string): Promise<bigint> {
  if (leg === "qrl") {
    let target: string;
    try {
      target = hexToQ(address);
    } catch {
      throw new InvalidAddressError("Expected a Q-prefixed or 0x-prefixed 64-byte address");
    }
    return BigInt(requireHex(await qrlRpc("qrl_getBalance", [target, "latest"])));
  }
  if (!isHexAddress(address)) {
    throw new InvalidAddressError("Expected a 20-byte Ethereum address");
  }
  return BigInt(requireHex(await ethRpc("eth_getBalance", [address, "latest"])));
}

export type SwapEventKind = "locked" | "assigned" | "claimed" | "refunded";

export interface SwapEvent {
  kind: SwapEventKind;
  txHash: string;
  /** Block that holds the event, when the log reports it. */
  blockNumber?: number;
}

function htlcEvent(name: string): EventFragment {
  const frag = htlcInterface.getEvent(name);
  if (frag === null) throw new Error(`unknown HTLC event ${name}`);
  return frag;
}

/** Topic 0 of an HTLC event on Ethereum: the Keccak-256 hash of its signature. */
const eventTopic = (name: string): string => htlcEvent(name).topicHash;

/** Topic 0 of an HTLC event on the QRL leg: the whole 64-byte Keccak-512 hash
 *  of the same canonical signature. */
export const qrlEventTopic = (name: string): string =>
  qrvmEventTopic(htlcEvent(name).format("sighash"));

const TOPIC_KIND: ReadonlyMap<string, SwapEventKind> = new Map([
  [eventTopic("Locked"), "locked"],
  [eventTopic("Assigned"), "assigned"],
  [eventTopic("Claimed"), "claimed"],
  [eventTopic("Refunded"), "refunded"],
]);

/** QRVM64 log topics are 64-byte ABI words. An indexed bytes32 value, such as
 *  the hashlock, occupies the high half, followed by 32 zero bytes. */
export function qrvm64Topic(word: string): string {
  if (!/^0x[0-9a-fA-F]{64}$/.test(word)) {
    throw new Error("QRVM64 topic source must be exactly 32 bytes");
  }
  return `${word.toLowerCase()}${"0".repeat(64)}`;
}

const QRL_TOPIC_KIND: ReadonlyMap<string, SwapEventKind> = new Map([
  [qrlEventTopic("Locked"), "locked"],
  [qrlEventTopic("Assigned"), "assigned"],
  [qrlEventTopic("Claimed"), "claimed"],
  [qrlEventTopic("Refunded"), "refunded"],
]);

export function swapEventKindFromTopic(leg: LegKey, topic: string): SwapEventKind | undefined {
  return (leg === "qrl" ? QRL_TOPIC_KIND : TOPIC_KIND).get(topic.toLowerCase());
}

/** An indexed `address` topic word: 32 bytes left-padded on Ethereum, the
 *  64-byte address itself on QRVM-512. */
function addressTopic(leg: LegKey, address: string): string {
  const hex = qToHex(address).slice(2).toLowerCase();
  return leg === "qrl" ? `0x${hex.padStart(128, "0")}` : `0x${hex.padStart(64, "0")}`;
}

const PAYOUT_CREDITED_TOPIC = eventTopic("PayoutCredited");
const QRL_PAYOUT_CREDITED_TOPIC = qrlEventTopic("PayoutCredited");

/**
 * The four pinned topics of a `PayoutCredited` filter for one swap, token and
 * account. Exported because the widths are the whole correctness question:
 * on QRVM-512 every topic is a 64-byte word, so topic 0 is the whole
 * Keccak-512 hash of the signature, a 32-byte value sits in the high half and
 * an address fills the word, while on Ethereum a topic is 32 bytes, topic 0 is
 * the Keccak-256 hash and an address is left-padded into it. A topic built the
 * wrong way matches nothing, and a filter that matches nothing reads as a
 * payout that was delivered.
 */
export function creditFilterTopics(
  leg: LegKey,
  token: string,
  account: string,
  hashlock: string,
): [string, string, string, string] {
  return [
    leg === "qrl" ? QRL_PAYOUT_CREDITED_TOPIC : PAYOUT_CREDITED_TOPIC,
    addressTopic(leg, token),
    addressTopic(leg, account),
    leg === "qrl" ? qrvm64Topic(hashlock) : hashlock.toLowerCase(),
  ];
}

/** One `PayoutCredited` data word: 32 bytes on Ethereum, 64 on QRVM-512.
 *  Null for anything else, so a malformed answer is never read as a number. */
export function decodeCreditedAmount(leg: LegKey, data: unknown): bigint | null {
  const width = leg === "qrl" ? 128 : 64;
  if (typeof data !== "string" || !new RegExp(`^0x[0-9a-fA-F]{${width}}$`).test(data)) {
    return null;
  }
  return BigInt(data);
}

/** Widest block range one log query may span. Public endpoints refuse a
 *  wide range (50,000 blocks on one, less on another); 5,000 is accepted by
 *  both. */
export const CREDIT_LOG_CHUNK_BLOCKS = 5_000;

/** Subtracted from a caller's "began no earlier than" time so clock skew
 *  between the browser and the chain cannot cut a real event out of the
 *  range. A day adds one or two chunks. */
export const CREDIT_LOOKBACK_MARGIN_S = 86_400;

/** How long a credit scan waits for the logs endpoint to reach the head of
 *  the main RPC before it gives up. The two are a block apart now and then. */
const LOGS_HEAD_ATTEMPTS = 5;
const LOGS_HEAD_RETRY_MS = 3_000;

const chainRpc = (leg: LegKey, method: string, params: unknown[]): Promise<unknown> =>
  leg === "qrl" ? qrlRpc(method, params) : ethRpc(method, params);

async function blockTimestampS(leg: LegKey, block: number): Promise<number> {
  const raw = await chainRpc(leg, `${leg}_getBlockByNumber`, [`0x${block.toString(16)}`, false]);
  if (!isRecord(raw)) throw new InvalidInputError("Block response was not an object");
  const seconds = Number(BigInt(requireHex(raw.timestamp)));
  if (!Number.isSafeInteger(seconds)) throw new InvalidInputError("Unsafe block timestamp");
  return seconds;
}

/** Chain time (unix seconds) of the newest block of a leg. */
async function headTimestampS(leg: LegKey): Promise<number> {
  return blockTimestampS(leg, await getBlockNumber(leg));
}

export interface ChainClockReading {
  /** How long before the newest block of the reveal leg the reveal block was
   *  mined, on that chain's own clock. Never negative. */
  ageS: number;
  /** Chain time of the newest block of the claim leg. */
  claimHeadS: number;
}

/**
 * What the chains say about timing, free of the device clock: the age of the
 * block that revealed the secret (newest block timestamp minus the reveal
 * block timestamp, both from the reveal leg's RPC) and the newest block time
 * of the leg the claim pays out from.
 */
export async function getChainClockReading(
  revealLeg: LegKey,
  revealBlock: number,
  claimLeg: LegKey,
): Promise<ChainClockReading> {
  const [head, revealed, claimHeadS] = await Promise.all([
    headTimestampS(revealLeg),
    blockTimestampS(revealLeg, revealBlock),
    headTimestampS(claimLeg),
  ]);
  return { ageS: Math.max(0, head - revealed), claimHeadS };
}

/** The sender of a transaction, or null when the node does not know the
 *  transaction or reports a sender in a form this page cannot read. */
export async function getTxSender(leg: LegKey, txHash: string): Promise<string | null> {
  const raw = await chainRpc(
    leg,
    leg === "qrl" ? "qrl_getTransactionByHash" : "eth_getTransactionByHash",
    [txHash],
  );
  if (!isRecord(raw) || typeof raw.from !== "string") return null;
  try {
    qToHex(raw.from);
  } catch {
    return null;
  }
  return raw.from;
}

/**
 * The block a credit scan runs to. It is the head of the main RPC, the one
 * the caller's own state reads use, so the scan reaches the block where the
 * caller saw the escrow settle.
 *
 * On the ETH leg the logs come from a second endpoint. One that is still
 * behind that block could answer the last chunk with an empty list, which
 * would read as nothing credited. So its own head has to have reached the
 * main one first. It gets a few seconds to catch up, then the scan fails.
 */
async function creditScanHead(leg: LegKey): Promise<number> {
  const head = await getBlockNumber(leg);
  if (leg === "qrl") return head;
  for (let attempt = 1; ; attempt += 1) {
    const logsHead = Number(BigInt(requireHex(await rpc(ETH_LOGS_RPC, "eth_blockNumber", []))));
    if (Number.isSafeInteger(logsHead) && logsHead >= head) return head;
    if (attempt >= LOGS_HEAD_ATTEMPTS) {
      throw new Error("The logs endpoint has not reached the chain head yet");
    }
    await new Promise<void>((resolve) => {
      setTimeout(resolve, LOGS_HEAD_RETRY_MS);
    });
  }
}

/**
 * The block a scan bounded by `notBeforeS` starts at: the first block at or
 * after that time minus CREDIT_LOOKBACK_MARGIN_S. Anything mined from that
 * time on sits in this block or a later one.
 *
 * A record time ahead of the chain's own clock cannot be right (a browser
 * clock that runs fast), so the head's timestamp caps it before the slack is
 * taken. The scan then covers at least the last day.
 */
async function resolveScanStart(leg: LegKey, notBeforeS: number, head: number): Promise<number> {
  const headS = await blockTimestampS(leg, head);
  const sinceS = Math.min(notBeforeS, headS) - CREDIT_LOOKBACK_MARGIN_S;
  let low = 0;
  let high = head; // invariant: timestamp(high) >= sinceS, which holds at the head
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if ((await blockTimestampS(leg, mid)) >= sinceS) high = mid;
    else low = mid + 1;
  }
  return high;
}

/** A bound resolves to the same block on every read, and the views that pass
 *  one repeat the read every few seconds, so the search runs once per leg and
 *  bound. A start resolved against an older head stays sound, because a
 *  fresh one could only be later. A failed search is forgotten, so the next
 *  read tries again. */
const scanStartMemo = new Map<string, Promise<number>>();
const SCAN_START_MEMO_MAX = 64;

function scanStartBlock(leg: LegKey, notBeforeS: number, head: number): Promise<number> {
  const key = `${leg}|${notBeforeS.toString()}`;
  const known = scanStartMemo.get(key);
  if (known !== undefined) return known;
  if (scanStartMemo.size >= SCAN_START_MEMO_MAX) {
    const oldest = scanStartMemo.keys().next();
    if (oldest.done !== true) scanStartMemo.delete(oldest.value);
  }
  const search = resolveScanStart(leg, notBeforeS, head);
  scanStartMemo.set(key, search);
  void search.catch(() => {
    if (scanStartMemo.get(key) === search) scanStartMemo.delete(key);
  });
  return search;
}

/** The genesis block holds no transactions, so no log scan needs it, and the
 *  QRL proxy refuses a scan that starts there. */
const FIRST_LOG_BLOCK = 1;

/**
 * Every log of the leg's HTLC that matches `topics`, from the block of
 * `notBeforeS` (minus a day of slack, see scanStartBlock) to the head.
 *
 * Public endpoints refuse a wide range, and the QRL proxy also refuses a
 * bound that is not a number, so the range is walked in chunks of
 * CREDIT_LOG_CHUNK_BLOCKS with numeric bounds. Without `notBeforeS` the walk
 * covers the whole chain, which is correct and slow.
 *
 * The walk runs to the head of the main RPC, and on the ETH leg only once
 * the logs endpoint has reached that head too (see creditScanHead). Any
 * chunk that fails, or answers with something other than an array, fails the
 * whole scan: a partial list is never returned.
 */
async function scanLogs(
  leg: LegKey,
  topics: (string | null)[],
  notBeforeS?: number,
): Promise<Record<string, unknown>[]> {
  if (leg === "qrl") assertQip55ReadReady(QRL_LEG.htlc);
  const cfg = legByKey(leg);
  const head = await creditScanHead(leg);
  const start = Math.max(
    FIRST_LOG_BLOCK,
    notBeforeS === undefined ? 0 : await scanStartBlock(leg, notBeforeS, head),
  );
  const entries: Record<string, unknown>[] = [];
  for (let from = start; from <= head; from += CREDIT_LOG_CHUNK_BLOCKS) {
    const to = Math.min(head, from + CREDIT_LOG_CHUNK_BLOCKS - 1);
    const params = [
      {
        address: cfg.htlc,
        topics,
        fromBlock: `0x${from.toString(16)}`,
        toBlock: `0x${to.toString(16)}`,
      },
    ];
    const raw = await (leg === "qrl"
      ? qrlRpc("qrl_getLogs", params)
      : rpc(ETH_LOGS_RPC, "eth_getLogs", params));
    // A non-array answer is a malformed reply. Reading it as an empty result
    // would turn an unknown answer into "nothing there".
    if (!isArray(raw)) throw new InvalidInputError("Log response was not an array");
    for (const entry of raw) {
      if (isRecord(entry)) entries.push(entry);
    }
  }
  return entries;
}

/**
 * The earliest block time the events of the given legs can carry, from the
 * chain's own state: the earliest `timeout` among those that hold a lock,
 * minus the longest timeout window this app sets
 * (PRELOCK_INITIATOR_TIMEOUT_S). The events of a leg come after its own
 * lock, so a caller that scans one leg passes that leg alone. Null when none
 * of them holds a lock, which means there is nothing to find. A lock made by
 * other tooling with a longer window would lose only its explorer link.
 */
export function swapEventsNotBeforeS(
  states: readonly (Pick<LegState, "status" | "timeout"> | null | undefined)[],
): number | null {
  let earliest: number | null = null;
  for (const state of states) {
    if (state === null || state === undefined || state.status === SwapStatus.None) continue;
    if (earliest === null || state.timeout < earliest) earliest = state.timeout;
  }
  return earliest === null ? null : earliest - PRELOCK_INITIATOR_TIMEOUT_S;
}

/** Every HTLC action (both parties') indexed by the shared hashlock, with
 *  its transaction hash for explorer links. Chain-derived, so it works for
 *  any visitor with no order-book record and no wallet. `notBeforeS` comes
 *  from swapEventsNotBeforeS; null means no leg holds a lock, so there is
 *  nothing to look up and no request is made. */
export async function getSwapEvents(
  leg: LegKey,
  hashlock: string,
  notBeforeS: number | null,
): Promise<SwapEvent[]> {
  if (notBeforeS === null) return [];
  const entries = await scanLogs(
    leg,
    [null, leg === "qrl" ? qrvm64Topic(hashlock) : hashlock],
    notBeforeS,
  );
  const events: SwapEvent[] = [];
  for (const log of entries) {
    const topic0 = isArray(log.topics) && typeof log.topics[0] === "string" ? log.topics[0] : null;
    const kind = topic0 === null ? undefined : swapEventKindFromTopic(leg, topic0);
    if (kind === undefined || typeof log.transactionHash !== "string") continue;
    const block =
      typeof log.blockNumber === "string" && /^0x[0-9a-fA-F]+$/.test(log.blockNumber)
        ? Number(BigInt(log.blockNumber))
        : null;
    events.push(
      block !== null && Number.isSafeInteger(block)
        ? { kind, txHash: log.transactionHash, blockNumber: block }
        : { kind, txHash: log.transactionHash },
    );
  }
  return events;
}

/**
 * The amount `PayoutCredited` recorded for this exact swap, in this token,
 * for this account. `creditOf` is a per-(token, account) ledger shared by
 * every swap that account ever settled, so it cannot answer "what did THIS
 * swap leave behind". The event can: its third indexed field is the
 * hashlock, which names one swap.
 *
 * The log is read with scanLogs. `notBeforeS` (unix seconds) is the browser's
 * own record of when this swap or its escrow began. The event is emitted by a
 * claim, refund or release this swap's participants make after that record
 * exists, so nothing earlier can carry it. Every caller in the app passes
 * one.
 *
 * A failed scan fails the read, and a partial sum is never returned: an
 * unknown amount must not read as zero. Returns 0 only after every chunk
 * answered, which is the normal case when the payout was delivered.
 */
export async function getCreditedForSwap(
  leg: LegKey,
  token: string,
  account: string,
  hashlock: string,
  notBeforeS?: number,
): Promise<bigint> {
  const entries = await scanLogs(
    leg,
    creditFilterTopics(leg, token, account, hashlock),
    notBeforeS,
  );
  let total = 0n;
  for (const entry of entries) {
    const { data } = entry;
    const amount = decodeCreditedAmount(leg, data);
    if (amount === null) continue;
    total += amount;
  }
  return total;
}

/** What one payee still holds, and how much of it this swap left behind. */
export interface CreditReading {
  /** The per-(token, account) ledger balance, across every swap. */
  global: bigint;
  /** What this swap's settlement credited, from its PayoutCredited log. */
  credited: bigint;
}

/**
 * Read both halves together. A withdrawal drains the shared ledger without
 * naming a swap, so the amount this swap can still be said to be owed is
 * the smaller of the two: `credited` is the ceiling, `global` is what is
 * actually left to move.
 */
export async function readSwapCredit(
  leg: LegKey,
  token: string,
  account: string,
  hashlock: string,
  notBeforeS?: number,
): Promise<CreditReading> {
  const global = await getCredit(leg, token, account);
  // The log query only earns its cost once something is actually there.
  const credited =
    global > 0n ? await getCreditedForSwap(leg, token, account, hashlock, notBeforeS) : 0n;
  return { global, credited };
}

function assertEthersAddressRecipient(recipient: string): void {
  if (isQrlAddress(recipient))
    throw new Error("The Ethereum leg requires a 20-byte Ethereum recipient");
}

function assertLegCalldataReady(leg: LegKey): void {
  if (leg === "qrl") assertQip55ReadReady(QRL_LEG.htlc);
}

export const buildLockNativeData = (
  leg: LegKey,
  hashlock: string,
  recipient: string,
  timeout: number,
): string => {
  assertLegCalldataReady(leg);
  if (leg === "qrl") return encodeQrvmHtlc("lockNative", [hashlock, recipient, timeout]);
  assertEthersAddressRecipient(recipient);
  return htlcInterface.encodeFunctionData("lockNative", [hashlock, qToHex(recipient), timeout]);
};

/** ERC-20 escrow lock: the amount rides in calldata (msg.value must be 0)
 *  and the HTLC pulls the tokens via transferFrom, so the exact-amount
 *  allowance must already be in place. */
export const buildLockTokenData = (
  hashlock: string,
  recipient: string,
  token: string,
  amount: bigint,
  timeout: number,
): string => {
  assertEthersAddressRecipient(recipient);
  return htlcInterface.encodeFunctionData("lockToken", [
    hashlock,
    qToHex(recipient),
    token,
    amount,
    timeout,
  ]);
};

/** approve(spender, amount) calldata; sent to the TOKEN contract, not the
 *  HTLC. Raw calldata by design: see the noReturnValue note on ERC20_ABI. */
export const buildApproveData = (spender: string, amount: bigint): string =>
  erc20Interface.encodeFunctionData("approve", [spender, amount]);

/** Current allowance(owner, spender) on an ERC-20, read via eth_call on
 *  the Sepolia leg. Used to skip an already-exact approval (crash-resume
 *  idempotency) and to detect a stale nonzero allowance that approvalRace
 *  tokens require resetting to 0 first. */
export async function allowanceOf(token: string, owner: string, spender: string): Promise<bigint> {
  const data = erc20Interface.encodeFunctionData("allowance", [owner, spender]);
  const raw = requireHex(await ethRpc("eth_call", [{ to: token, data }, "latest"]));
  const decoded = decodeResult(erc20Interface, "allowance", raw);
  return decodedUint(decoded);
}

export const buildClaimData = (leg: LegKey, hashlock: string, preimage: string): string => {
  assertLegCalldataReady(leg);
  if (leg === "qrl") return encodeQrvmHtlc("claim", [hashlock, preimage]);
  return htlcInterface.encodeFunctionData("claim", [hashlock, preimage]);
};

export const buildRefundData = (leg: LegKey, hashlock: string): string => {
  assertLegCalldataReady(leg);
  if (leg === "qrl") return encodeQrvmHtlc("refund", [hashlock]);
  return htlcInterface.encodeFunctionData("refund", [hashlock]);
};

/** Open-recipient (prelock) escrow: no recipient in the calldata; it is
 *  fixed later by assign(). */
export const buildLockNativeOpenData = (leg: LegKey, hashlock: string, timeout: number): string => {
  assertLegCalldataReady(leg);
  if (leg === "qrl") return encodeQrvmHtlc("lockNativeOpen", [hashlock, timeout]);
  return htlcInterface.encodeFunctionData("lockNativeOpen", [hashlock, timeout]);
};

export const buildLockTokenOpenData = (
  hashlock: string,
  token: string,
  amount: bigint,
  timeout: number,
): string => htlcInterface.encodeFunctionData("lockTokenOpen", [hashlock, token, amount, timeout]);

/** One-time, initiator-only recipient assignment on an open lock. */
export const buildAssignData = (leg: LegKey, hashlock: string, recipient: string): string => {
  assertLegCalldataReady(leg);
  if (leg === "qrl") return encodeQrvmHtlc("assign", [hashlock, recipient]);
  assertEthersAddressRecipient(recipient);
  return htlcInterface.encodeFunctionData("assign", [hashlock, qToHex(recipient)]);
};

/** On-demand escrow reclaim, valid only while the lock is unassigned. */
export const buildReleaseData = (leg: LegKey, hashlock: string): string => {
  assertLegCalldataReady(leg);
  if (leg === "qrl") return encodeQrvmHtlc("release", [hashlock]);
  return htlcInterface.encodeFunctionData("release", [hashlock]);
};

/** Move the caller's whole credit in `token` to `to`. Only the credited
 *  account can call this, and it chooses the destination. */
export const buildWithdrawAllData = (leg: LegKey, token: string, to: string): string => {
  assertLegCalldataReady(leg);
  if (leg === "qrl") return encodeQrvmHtlc("withdrawAll", [token, to]);
  assertEthersAddressRecipient(to);
  return htlcInterface.encodeFunctionData("withdrawAll", [token, qToHex(to)]);
};

/** Move part of the caller's credit in `token` to `to`. */
export const buildWithdrawData = (
  leg: LegKey,
  token: string,
  to: string,
  amount: bigint,
): string => {
  assertLegCalldataReady(leg);
  if (leg === "qrl") return encodeQrvmHtlc("withdraw", [token, to, amount]);
  assertEthersAddressRecipient(to);
  return htlcInterface.encodeFunctionData("withdraw", [token, qToHex(to), amount]);
};

/** Deliver `account`'s whole credit in `token` to `account`. Permissionless
 *  and with no destination parameter, so it can only ever pay the address
 *  the fund owner chose: a payee with no gas on this chain can be paid by
 *  anyone without handing anyone redirect authority. */
export const buildPushCreditData = (leg: LegKey, token: string, account: string): string => {
  assertLegCalldataReady(leg);
  if (leg === "qrl") return encodeQrvmHtlc("pushCredit", [token, account]);
  assertEthersAddressRecipient(account);
  return htlcInterface.encodeFunctionData("pushCredit", [token, qToHex(account)]);
};

export const shortAddr = (addr: string): string =>
  addr.startsWith("Q")
    ? formatQrlAddressFingerprint(addr)
    : addr.length > 12
      ? `${addr.slice(0, 8)}…${addr.slice(-4)}`
      : addr;

function decodedUint(value: unknown): bigint {
  if (!isArray(value) || typeof value[0] !== "bigint") {
    throw new InvalidInputError("Invalid ABI integer result");
  }
  return value[0];
}

function decodeResult(codec: Interface, method: string, raw: string): unknown {
  try {
    return codec.decodeFunctionResult(method, raw);
  } catch {
    throw new InvalidInputError("Invalid ABI result");
  }
}
