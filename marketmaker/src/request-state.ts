// Counters of the request mode, derived from what the state file holds. Pure:
// every input is an argument, so the same numbers feed the quote, the signing
// policy and the fill gate, and a restart recomputes them from disk.

import type { AssetSymbol } from "./assets.js";
import type { ManagedOrder } from "./policy.js";
import type { FillRecord } from "./state.js";

const HOUR_S = 3600;
const DAY_S = 24 * 3600;
/** A lock sent this recently may not be mined yet: the balance has not fallen,
 *  so its funds still count as reserved. */
export const LOCK_UNCONFIRMED_S = 600;

const isRequestOrder = (order: ManagedOrder): boolean =>
  order.request !== undefined;

/** A proposal was selected or the fill signed: the swap is in flight until the
 *  record leaves the state. A persisted selection counts, so a crash between
 *  the selection and the fill never frees the slot. */
export function isInFlight(order: ManagedOrder): boolean {
  const protocol = order.protocol;
  return (
    isRequestOrder(order) &&
    protocol !== undefined &&
    (protocol.selectedIntent !== undefined || protocol.fillProof !== undefined)
  );
}

/** Signed, with no proposal selected, no cancel, and unexpired. */
export function isUnanswered(order: ManagedOrder, nowS: number): boolean {
  const protocol = order.protocol;
  return (
    isRequestOrder(order) &&
    protocol !== undefined &&
    protocol.selectedIntent === undefined &&
    protocol.fillProof === undefined &&
    protocol.cancelProof === undefined &&
    protocol.orderAuth.expiresAt > nowS
  );
}

export function countInFlight(
  orders: readonly ManagedOrder[],
  exceptId?: string,
): number {
  return orders.filter((o) => o.id !== exceptId && isInFlight(o)).length;
}

export function countUnanswered(
  orders: readonly ManagedOrder[],
  nowS: number,
): number {
  return orders.filter((o) => isUnanswered(o, nowS)).length;
}

/** Asset units of the fills of the last hour, for one asset. */
export function hourUsedUnits(
  fills: readonly FillRecord[],
  asset: AssetSymbol,
  nowS: number,
): bigint {
  return fills
    .filter((f) => f.asset === asset && f.at > nowS - HOUR_S)
    .reduce((sum, f) => sum + BigInt(f.assetUnits), 0n);
}

/** Fills of the last 24 hours, every asset. */
export function daySwapCount(
  fills: readonly FillRecord[],
  nowS: number,
): number {
  return fills.filter((f) => f.at > nowS - DAY_S).length;
}

/** QRL accounts with a swap in flight with this maker. */
export function inFlightAccounts(orders: readonly ManagedOrder[]): Set<string> {
  const accounts = new Set<string>();
  for (const order of orders) {
    const taker = order.protocol?.selectedIntent?.intent.takerQrlAccount;
    if (isInFlight(order) && taker !== undefined) {
      accounts.add(taker.toLowerCase());
    }
  }
  return accounts;
}

/** Live sponsored orders per lock network: "qrl->eth" locks QRL, "eth->qrl"
 *  locks ETH or a token. Counts every stored order whose sponsor marker is
 *  set, since the settlement steps honour the marker until the record goes. */
export function sponsoredLive(orders: readonly ManagedOrder[]): {
  qrl: number;
  eth: number;
} {
  let qrl = 0;
  let eth = 0;
  for (const order of orders) {
    if (order.request?.sponsored !== true) continue;
    if (order.direction === "qrl->eth") qrl += 1;
    else eth += 1;
  }
  return { qrl, eth };
}

/** QRL and asset units promised to orders that have not locked yet. QRL sums
 *  over every asset; the asset sum is for one asset. */
export function reservations(
  orders: readonly ManagedOrder[],
  asset: AssetSymbol,
  nowS: number,
): { qrlWei: bigint; assetUnits: bigint } {
  let qrlWei = 0n;
  let assetUnits = 0n;
  for (const order of orders) {
    if (!isRequestOrder(order)) continue;
    const unlocked =
      order.lockSentAt === null || nowS - order.lockSentAt < LOCK_UNCONFIRMED_S;
    if (!unlocked) continue;
    if (order.direction === "qrl->eth") {
      qrlWei += BigInt(order.fromAmount);
    } else if (order.asset === asset) {
      assetUnits += BigInt(order.fromAmount);
    }
  }
  return { qrlWei, assetUnits };
}
