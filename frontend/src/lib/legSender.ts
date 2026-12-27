import { isUserRejection } from "@/utils/errorMessage";
import { requireHex } from "@/utils/guards";
// Wallet transaction sender for both legs, shared by the swap flow and
// the prelock post flow (which escrows before an order even exists, so it
// cannot live inside SwapFlow). Extracted verbatim from SwapFlow; the
// behavior notes below are load-bearing.

import type { BrowserProvider } from "ethers";
import { ETH_LEG, QRL_LEG, QRL_ORDER_REGISTRY, legByKey, type LegKey } from "../config";
import {
  hexToQ,
  shortAddr,
  allowanceOf,
  assertDeliveryGasPolicy,
  buildApproveData,
  getNativeBalance,
  qrlRpc,
  settlementGasLimit,
} from "./htlc";
import type { QrlTransport } from "../hooks/useQrlWallet";
import { sameAddr } from "./swapMachine";
import { assertQip55ExecutionReady } from "./qip55";
import { assertQrlNetwork } from "./qrlNetwork";

export interface LegSenderHandles {
  browserProvider: BrowserProvider | null;
  ensureSepolia: () => Promise<void>;
  qrlAccount: string | null;
  /** Active QRL transport; the extension needs an explicit gas limit. */
  qrlTransport: QrlTransport | null;
  qrlRequest: (args: { method: string; params?: unknown[] }) => Promise<unknown>;
  /** The swap's own account per leg. When set, the sender refuses to ask
   *  the wallet while the account that would sign differs from it. */
  ownAccounts?: Partial<Record<LegKey, string>> | undefined;
  /** Reads the QRL account the wallet holds right now. The sender calls it
   *  immediately before the QRL transaction goes to the wallet, because the
   *  account can change while the earlier checks await. */
  liveQrlAccount?: (() => string | null) | undefined;
}

/** The one sentence shown on a step button and thrown by the sender when the
 *  connected account is not the swap's own account for that leg. */
export const wrongAccountMessage = (leg: LegKey, own: string): string => {
  let shown = own;
  if (leg === "qrl" && own.startsWith("0x")) {
    try {
      shown = hexToQ(own);
    } catch {
      shown = own;
    }
  }
  return `This step needs the swap's ${leg === "eth" ? "Ethereum" : "QRL 2.0"} account ${shortAddr(shown)}. Connect it to continue.`;
};

/** Right before a QRL transaction goes to the wallet: the account the wallet
 *  holds now is the one the transaction is built for (and the swap's own). */
const assertLiveQrlAccount = (h: LegSenderHandles, from: string): void => {
  if (h.liveQrlAccount === undefined) return;
  const live = h.liveQrlAccount();
  if (live === null) throw new Error("QRL wallet not connected");
  if (sameAddr(live, from)) return;
  const own = h.ownAccounts?.qrl;
  throw new Error(
    own !== undefined
      ? wrongAccountMessage("qrl", own)
      : "The connected QRL 2.0 account changed. Start the step again.",
  );
};

const assertOwnAccount = (h: LegSenderHandles, leg: LegKey, actual: string | null): void => {
  const own = h.ownAccounts?.[leg];
  if (own === undefined || actual === null) return;
  if (!sameAddr(actual, own)) throw new Error(wrongAccountMessage(leg, own));
};

/** Called with the transaction hash as soon as the wallet returns it, before
 *  the transaction confirms. Presentation only. */
export type SentHashHandler = (hash: string) => void;

/** A transaction hash per leg: 32 bytes on Ethereum, 64 bytes (Keccak-512) on
 *  QRL 2.0. */
const TX_HASH: Readonly<Record<LegKey, RegExp>> = {
  eth: /^0x[0-9a-fA-F]{64}$/,
  qrl: /^0x[0-9a-fA-F]{128}$/,
};

/** Reports a hash only when it has the shape of one on its leg; wallets differ
 *  in what qrl_sendTransaction returns, and an unusable value shows no link. */
const reportSent = (leg: LegKey, onSent: SentHashHandler | undefined, hash: unknown): void => {
  if (onSent === undefined || typeof hash !== "string" || !TX_HASH[leg].test(hash)) return;
  try {
    onSent(hash);
  } catch {
    // A display callback must never turn a sent transaction into a failure.
  }
};

export type LegSender = (
  leg: LegKey,
  data: string,
  valueWei: bigint,
  ethTo?: string,
  onSent?: SentHashHandler,
) => Promise<void>;

/** A settlement re-checks its own safety immediately before broadcast and
 *  throws to abandon it. Used for the hard claim cutoff of
 *  docs/FINALITY.md section 3.3. */
export type BroadcastGuard = () => Promise<void>;

export type ClaimSender = (
  leg: LegKey,
  data: string,
  valueWei: bigint,
  guard?: BroadcastGuard,
  onSent?: SentHashHandler,
) => Promise<void>;

/** Settlement calldata (claim, refund, release) goes out with
 *  `estimateGas + 250000`: HTLCv3 hands a payout attempt its own bounded
 *  budget and keeps a reserve for the credit fallback, so a bare estimate
 *  defers a payout that would have been delivered. The estimate is per
 *  transport, because only the QRL relay estimates on the wallet's side.
 *  See docs/audit/HTLCV3_SCOPE.md A1 and A2. */
async function estimateQrlSettlementGas(tx: Record<string, unknown>): Promise<bigint> {
  const estimated = requireHex(await qrlRpc("qrl_estimateGas", [tx]));
  const gasLimit = settlementGasLimit(BigInt(estimated));
  if (gasLimit <= 0n || gasLimit > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error("Invalid QRL settlement gas estimate");
  }
  return gasLimit;
}

/** The QRL leg's transaction shape, per transport. The extension does not
 *  estimate: it feeds these fields into @theqrl/web3 signTransaction, whose
 *  legacy branch fails gas validation, so it gets type "0x2" with numeric
 *  gas under both keys and an explicit value, as a hex quantity like every
 *  other amount in JSON-RPC. The relay wallet does estimate, and honours an
 *  explicit `gas` when one is supplied, which is how the settlement buffer
 *  reaches it. */
function qrlSettlementTx(
  account: string,
  data: string,
  valueWei: bigint,
  transport: QrlTransport | null,
  gasLimit: bigint,
): Record<string, unknown> {
  if (transport === "extension") {
    return {
      from: account,
      to: QRL_LEG.htlc,
      chainId: QRL_LEG.chainIdHex,
      value: `0x${valueWei.toString(16)}`,
      data,
      gas: Number(gasLimit),
      gasLimit: Number(gasLimit),
      type: "0x2",
    };
  }
  return {
    from: account,
    to: QRL_LEG.htlc,
    chainId: QRL_LEG.chainIdHex,
    data,
    gas: `0x${gasLimit.toString(16)}`,
    ...(valueWei > 0n ? { value: `0x${valueWei.toString(16)}` } : {}),
  };
}

/** One QRL transaction from the connected wallet to `to`, a contract this
 *  build pins (the HTLC, or the order registry). `beforeWallet` runs after
 *  every check and immediately before the wallet is asked. */
async function sendQrlCall(
  h: LegSenderHandles,
  to: string,
  data: string,
  valueWei: bigint,
  onSent?: SentHashHandler,
  beforeWallet?: () => void,
): Promise<void> {
  if (!h.qrlAccount) throw new Error("QRL wallet not connected");
  assertOwnAccount(h, "qrl", h.qrlAccount);
  assertQip55ExecutionReady(h.qrlAccount, to);
  await assertQrlNetwork((method, params) => h.qrlRequest({ method, params }));
  let tx: Record<string, unknown> = {
    from: h.qrlAccount,
    to,
    chainId: QRL_LEG.chainIdHex,
    data,
    ...(valueWei > 0n ? { value: `0x${valueWei.toString(16)}` } : {}),
  };
  if (h.qrlTransport === "extension") {
    // The extension does not estimate gas; it feeds the dApp's fields
    // into @theqrl/web3 0.5 signTransaction. Its legacy (gasPrice)
    // branch fails web3 gas validation, so request type "0x2": the
    // extension then fills maxFee/maxPriorityFee itself, the exact
    // shape its own internal sends use. Numeric gas under both keys, and
    // the value always present as a hex quantity. The relay wallet
    // estimates itself, so it keeps the minimal hex shape.
    const estimated = requireHex(await qrlRpc("qrl_estimateGas", [tx]));
    const gasLimit = Number((BigInt(estimated) * 130n) / 100n);
    if (!Number.isSafeInteger(gasLimit) || gasLimit <= 0)
      throw new Error("Invalid QRL gas estimate");
    tx = {
      from: h.qrlAccount,
      to,
      chainId: QRL_LEG.chainIdHex,
      value: `0x${valueWei.toString(16)}`,
      data,
      gas: gasLimit,
      gasLimit,
      type: "0x2",
    };
  }
  await assertQrlNetwork((method, params) => h.qrlRequest({ method, params }));
  assertLiveQrlAccount(h, h.qrlAccount);
  beforeWallet?.();
  reportSent("qrl", onSent, await h.qrlRequest({ method: "qrl_sendTransaction", params: [tx] }));
}

// `ethTo` overrides the ETH-leg target for ERC-20 approve transactions
// (which go to the token contract); everything else goes to the HTLC.
// The QRL leg always targets its HTLC. Return data is never decoded
// (noReturnValue tokens forbid it); success = the receipt confirming
// without revert (tx.wait throws on a reverted receipt).
export const makeLegSender =
  (h: LegSenderHandles): LegSender =>
  async (leg, data, valueWei, ethTo = ETH_LEG.htlc, onSent) => {
    if (leg === "eth") {
      if (!h.browserProvider) throw new Error("Ethereum wallet not connected");
      await h.ensureSepolia();
      const signer = await h.browserProvider.getSigner();
      if (h.ownAccounts?.eth !== undefined) assertOwnAccount(h, "eth", await signer.getAddress());
      const tx = await signer.sendTransaction({ to: ethTo, data, value: valueWei });
      reportSent("eth", onSent, tx.hash);
      await tx.wait();
    } else {
      await sendQrlCall(h, QRL_LEG.htlc, data, valueWei, onSent);
    }
  };

/** The taker's intent() call to the order registry, with the same checks and
 *  transaction shape as a QRL leg send. Nothing waits for a receipt: the
 *  caller reads its answer from the registry's logs. `beforeWallet` runs
 *  right before the wallet is asked, after every check that can fail. */
export const sendRegistryIntent = (
  h: LegSenderHandles,
  data: string,
  opts: { beforeWallet?: () => void; onSent?: SentHashHandler } = {},
): Promise<void> => sendQrlCall(h, QRL_ORDER_REGISTRY, data, 0n, opts.onSent, opts.beforeWallet);

/** Refund, release and credit-moving calldata. It carries the HTLCv3
 *  settlement gas rule on every transport, because a refund that lands on
 *  the credit path costs the initiator an extra transaction for no reason.
 *  No secret rides here, so there is no preflight and no broadcast guard. */
export const makeSettlementSender =
  (h: LegSenderHandles): LegSender =>
  async (leg, data, valueWei, ethTo = ETH_LEG.htlc) => {
    if (leg === "eth") {
      if (!h.browserProvider) throw new Error("Ethereum wallet not connected");
      await h.ensureSepolia();
      const signer = await h.browserProvider.getSigner();
      const from = await signer.getAddress();
      await assertDeliveryGasPolicy(leg);
      const estimate = await h.browserProvider.estimateGas({
        from,
        to: ethTo,
        data,
        value: valueWei,
      });
      const tx = await signer.sendTransaction({
        to: ethTo,
        data,
        value: valueWei,
        gasLimit: settlementGasLimit(estimate),
      });
      await tx.wait();
      return;
    }
    if (!h.qrlAccount) throw new Error("QRL wallet not connected");
    assertQip55ExecutionReady(h.qrlAccount, QRL_LEG.htlc);
    await assertQrlNetwork((method, params) => h.qrlRequest({ method, params }));
    await assertDeliveryGasPolicy(leg);
    const gasLimit = await estimateQrlSettlementGas({
      from: h.qrlAccount,
      to: QRL_LEG.htlc,
      chainId: QRL_LEG.chainIdHex,
      data,
      ...(valueWei > 0n ? { value: `0x${valueWei.toString(16)}` } : {}),
    });
    await h.qrlRequest({
      method: "qrl_sendTransaction",
      params: [qrlSettlementTx(h.qrlAccount, data, valueWei, h.qrlTransport, gasLimit)],
    });
  };

/** What a failed claim send throws. Nothing of the wallet's own error travels
 *  on, because it can embed the claim calldata, and with it the secret. A
 *  decline before the broadcast keeps code 4001, so errorMessage() words it
 *  like a decline on any other step; only then is it certain nothing was sent. */
const claimSendFailure = (err: unknown, broadcast: boolean, fallback: string): Error =>
  !broadcast && isUserRejection(err)
    ? Object.assign(new Error("User rejected the request"), { code: 4001 })
    : new Error(fallback);

/** How long the zero-balance check waits before it reads a second time. A node
 *  that lags can report 0 for an account that was just funded. */
export const CLAIM_BALANCE_RECHECK_MS = 3_000;

/** Advisory pre-broadcast zero-balance check for claims. Because
 *  claimSendFailure strips wallet errors to protect the secret, a zero-gas
 *  sender would otherwise see only a generic failure. A failed balance read
 *  fails open so an RPC hiccup never blocks a funded claimer. A zero stops
 *  the send only when a second reading, after a short wait, is also zero.
 *  It runs before the simulation and the fee estimate: when a balance read
 *  confirms a zero, nothing that carries the code leaves the page. When a
 *  read fails the collect goes on by design, and the simulation then carries
 *  the code. The same sender serves the maker's own collect and the collect
 *  for the taker, so the message names the two ways out that hold for both. */
async function assertClaimSenderHasGas(leg: LegKey, account: string): Promise<void> {
  const first = await getNativeBalance(leg, account).catch(() => null);
  if (first !== 0n) return;
  await new Promise<void>((resolve) => setTimeout(resolve, CLAIM_BALANCE_RECHECK_MS));
  const second = await getNativeBalance(leg, account).catch(() => null);
  if (second !== 0n) return;
  const cfg = legByKey(leg);
  throw new Error(
    `Your ${cfg.name} wallet has 0 ${cfg.display} for the fee, so nothing was sent. Switch to a funded account or add a little ${cfg.display}.`,
  );
}

/** Send secret-bearing claim calldata only after an exact call from the
 *  actual sender succeeds against the same HTLC. The simulation and send
 *  share one signer/account within this operation. It prevents publishing
 *  a secret when the current payout would revert, while a token issuer or
 *  recipient can still change state between simulation and mining.
 *  `guard` runs after the simulation and immediately before the broadcast,
 *  and throwing from it abandons the claim without publishing anything. */
export const makePreflightedClaimSender =
  (h: LegSenderHandles): ClaimSender =>
  async (leg, data, valueWei, guard, onSent) => {
    if (leg === "eth") {
      if (!h.browserProvider) throw new Error("Ethereum wallet not connected");
      await h.ensureSepolia();
      const signer = await h.browserProvider.getSigner();
      const from = await signer.getAddress();
      await assertClaimSenderHasGas("eth", from);
      try {
        const result: unknown = await h.browserProvider.send("eth_call", [
          { from, to: ETH_LEG.htlc, data, value: `0x${valueWei.toString(16)}` },
          "latest",
        ]);
        if (typeof result !== "string" || !/^0x[0-9a-fA-F]*$/.test(result)) {
          throw new Error("malformed simulation result");
        }
      } catch {
        throw new Error("The check before collecting on Ethereum failed; the code was not sent");
      }
      // Claims fail closed on estimation: a claim sent without the credit
      // reserve can revert after the preimage check on a token that needs
      // more than a bare estimate.
      await assertDeliveryGasPolicy(leg);
      let estimate: bigint;
      try {
        estimate = await h.browserProvider.estimateGas({
          from,
          to: ETH_LEG.htlc,
          data,
          value: valueWei,
        });
      } catch {
        throw new Error(
          "The fee estimate for collecting on Ethereum failed; the code was not sent",
        );
      }
      await guard?.();
      let broadcast = false;
      try {
        const sent = await signer.sendTransaction({
          to: ETH_LEG.htlc,
          data,
          value: valueWei,
          gasLimit: settlementGasLimit(estimate),
        });
        broadcast = true;
        reportSent("eth", onSent, sent.hash);
        await sent.wait();
      } catch (err) {
        throw claimSendFailure(
          err,
          broadcast,
          "Collecting on Ethereum failed; check the network state before trying again",
        );
      }
      return;
    }

    if (!h.qrlAccount) throw new Error("QRL wallet not connected");
    assertQip55ExecutionReady(h.qrlAccount, QRL_LEG.htlc);
    await assertQrlNetwork((method, params) => h.qrlRequest({ method, params }));
    await assertClaimSenderHasGas("qrl", h.qrlAccount);
    const callTx: Record<string, unknown> = {
      from: h.qrlAccount,
      to: QRL_LEG.htlc,
      chainId: QRL_LEG.chainIdHex,
      data,
      ...(valueWei > 0n ? { value: `0x${valueWei.toString(16)}` } : {}),
    };
    try {
      const result = await qrlRpc("qrl_call", [callTx, "latest"]);
      if (typeof result !== "string" || !/^0x(?:[0-9a-fA-F]{2})*$/.test(result))
        throw new Error("Invalid QRL simulation result");
    } catch {
      throw new Error("The check before collecting on QRL 2.0 failed; the code was not sent");
    }

    // Claims fail closed if strict estimation is unavailable, on both
    // transports. Falling back after a successful call could still publish
    // a secret in a transaction whose gas context cannot deliver, and the
    // HTLCv3 reserve is only guaranteed to a caller that carries it.
    await assertDeliveryGasPolicy(leg);
    let gasLimit: bigint;
    try {
      gasLimit = await estimateQrlSettlementGas(callTx);
    } catch {
      throw new Error("The fee estimate for collecting on QRL 2.0 failed; the code was not sent");
    }
    const sendTx = qrlSettlementTx(h.qrlAccount, data, valueWei, h.qrlTransport, gasLimit);
    // The network recheck runs before the cutoff guard, so nothing
    // network-bound sits between the guard reading the escrow's deadline and
    // the broadcast: a slow call there would widen the very window the guard
    // exists to close.
    await assertQrlNetwork((method, params) => h.qrlRequest({ method, params }));
    await guard?.();
    try {
      reportSent(
        "qrl",
        onSent,
        await h.qrlRequest({ method: "qrl_sendTransaction", params: [sendTx] }),
      );
    } catch (err) {
      throw claimSendFailure(
        err,
        false,
        "Collecting on QRL 2.0 failed; check the network state before trying again",
      );
    }
  };

/** The exact-amount, USDT-safe ERC-20 lock sequence (up to three
 *  transactions, every send confirmed before the next):
 *  1. read allowance(owner, htlc); equal to the lock amount means a
 *     previous run already approved (crash-resume idempotency): skip
 *     straight to the lock.
 *  2. a stale NONZERO allowance on an approvalRace token (tUSDT) must
 *     be reset with approve(htlc, 0) first, or the next approve reverts.
 *  3. approve(htlc, exact amount), then the lock with value 0 (the
 *     amount rides in calldata and the HTLC pulls via transferFrom).
 *  Every send targets the configured HTLC or the registry token address
 *  only, and approve return data is never decoded (noReturnValue).
 *  `lockData` is the final calldata: classic lockToken for the swap flow,
 *  lockTokenOpen for a prelock. */
export async function sendEthTokenLock(opts: {
  send: LegSender;
  ethAccount: string | null;
  token: string;
  symbol: string;
  amount: bigint;
  /** The asset's approvalRace quirk (see config ETH_ASSETS). */
  approvalRace: boolean;
  lockData: string;
  onStage: (label: string) => void;
  /** Receives the hash of the lock transaction only; approvals report nothing. */
  onSent?: SentHashHandler;
}): Promise<void> {
  const { send, ethAccount, token, symbol, amount, approvalRace, lockData, onStage, onSent } = opts;
  if (!ethAccount) throw new Error("Ethereum wallet not connected");
  const allowance = await allowanceOf(token, ethAccount, ETH_LEG.htlc);
  const needsApprove = allowance !== amount;
  const needsReset = needsApprove && allowance !== 0n && approvalRace;
  const total = 1 + (needsApprove ? 1 : 0) + (needsReset ? 1 : 0);
  let stepNo = 0;
  const stage = (label: string) => {
    stepNo += 1;
    onStage(total > 1 ? `${label} (${stepNo}/${total})` : label);
  };
  if (needsReset) {
    stage(`Reset ${symbol} approval`);
    await send("eth", buildApproveData(ETH_LEG.htlc, 0n), 0n, token);
  }
  if (needsApprove) {
    stage(`Approve ${symbol}`);
    await send("eth", buildApproveData(ETH_LEG.htlc, amount), 0n, token);
  }
  stage(`Lock ${symbol}`);
  await send("eth", lockData, 0n, undefined, onSent);
}
