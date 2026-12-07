// What this browser remembers about its own made-to-size takes, so the form
// can say why a maker is quiet: a take released before the maker locked puts
// the wallet on the maker's short cooldown (MM_REQUEST_EARLY_RELEASE_COOLDOWN_S,
// 10 minutes by default). Only this browser's own actions are recorded, the
// window is approximate (the maker starts its pause when it sees the release,
// and may pause longer), and the page names no end time. The maker never
// reports its refusals, so other reasons stay "did not answer".

import { DEPLOYMENT_STORAGE_PREFIX } from "@/config";
import { isArray, isRecord } from "@/utils/guards";

const KEY = `${DEPLOYMENT_STORAGE_PREFIX}.madeToSizeTakes`;
const MAX_ENTRIES = 16;
/** The reference maker's short cooldown after a release before its lock. */
export const EARLY_RELEASE_COOLDOWN_MS = 10 * 60 * 1000;

interface TakeMemo {
  orderId: string;
  maker: string;
  taker: string;
  releasedAt: number | null;
}

function load(): TakeMemo[] {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(KEY) ?? "[]");
    if (!isArray(raw)) return [];
    return raw.filter(
      (item): item is TakeMemo =>
        isRecord(item) &&
        typeof item.orderId === "string" &&
        typeof item.maker === "string" &&
        typeof item.taker === "string" &&
        (item.releasedAt === null || typeof item.releasedAt === "number"),
    );
  } catch {
    return [];
  }
}

function save(entries: TakeMemo[]): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(entries.slice(-MAX_ENTRIES)));
  } catch {
    // Storage full or blocked: the memo is a convenience only.
  }
}

/** A made-to-size take began: remember which maker and wallet it was for. */
export function rememberMadeToSizeTake(orderId: string, maker: string, taker: string): void {
  const entries = load().filter((e) => e.orderId !== orderId);
  entries.push({
    orderId,
    maker: maker.toLowerCase(),
    taker: taker.toLowerCase(),
    releasedAt: null,
  });
  save(entries);
}

/** The user released a take; only made-to-size takes are on the list. */
export function noteTakeReleased(orderId: string, nowMs = Date.now()): void {
  const entries = load();
  const entry = entries.find((e) => e.orderId === orderId);
  if (entry?.releasedAt !== null) return;
  entry.releasedAt = nowMs;
  save(entries);
}

/** When this wallet's short cooldown with this maker ends, if one is running. */
export function earlyReleaseCooldownEnds(
  maker: string,
  taker: string,
  nowMs = Date.now(),
): number | null {
  let latest: number | null = null;
  for (const e of load()) {
    if (e.maker !== maker.toLowerCase() || e.taker !== taker.toLowerCase()) continue;
    if (e.releasedAt === null) continue;
    const ends = e.releasedAt + EARLY_RELEASE_COOLDOWN_MS;
    if (ends > nowMs && (latest === null || ends > latest)) latest = ends;
  }
  return latest;
}
