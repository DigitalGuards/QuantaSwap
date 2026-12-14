// One nonce sequence for the maker's QRL account. The settlement sends of the
// QRL leg (lock, claim, refund, credit moves) and the OrderRegistry
// transactions come from the same account, and the registry keeps several
// transactions pending at once. Without a shared allocator a claim would read
// the mined nonce, collide with a pending registry transaction and either be
// refused or replace it.
//
// The lane hands out one nonce at a time. Its lock covers choosing the nonce,
// signing and broadcasting, never the wait for a receipt, so a settlement
// send waits at most for one broadcast in progress.

/** How long the lane trusts its own count over the node's pending count. A
 *  node behind a proxy can answer a pending count that lacks a transaction
 *  broadcast a moment ago; after this window the node's count wins again, so
 *  a transaction the node dropped leaves no permanent gap. */
export const LOCAL_NONCE_TRUST_MS = 120_000;

/** The lane never runs further ahead of the node's pending count than this. */
export const MAX_LOCAL_NONCE_LEAD = 32n;

export class QrlNonceLane {
  private tail: Promise<unknown> = Promise.resolve();
  private next: { nonce: bigint; atMs: number } | null = null;

  constructor(
    /** The node's pending transaction count of the account. */
    private readonly readPending: () => Promise<bigint>,
    private readonly nowMs: () => number = () => Date.now(),
  ) {}

  /**
   * Runs `broadcast` with the account's next nonce, one call at a time.
   * `broadcast` resolves once the node holds the transaction (or the caller
   * knows its fate) and rejects when it was not sent. A rejection makes the
   * lane ask the node again next time.
   */
  submit<T>(broadcast: (nonce: bigint) => Promise<T>): Promise<T> {
    return this.exclusive(async () => {
      const pending = await this.readPending();
      let nonce = pending;
      const local = this.next;
      if (
        local !== null &&
        this.nowMs() - local.atMs < LOCAL_NONCE_TRUST_MS &&
        local.nonce > pending &&
        local.nonce - pending <= MAX_LOCAL_NONCE_LEAD
      ) {
        nonce = local.nonce;
      }
      try {
        const result = await broadcast(nonce);
        this.next = { nonce: nonce + 1n, atMs: this.nowMs() };
        return result;
      } catch (error) {
        this.next = null;
        throw error;
      }
    });
  }

  /** Runs `task` while no other send of the account is in progress: a
   *  re-broadcast of a transaction whose nonce is already fixed. */
  exclusive<T>(task: () => Promise<T>): Promise<T> {
    const run = this.tail.then(task, task);
    this.tail = run.catch(() => undefined);
    return run;
  }

  /** Forget the local count, for a send whose nonce the node refused. */
  forget(): void {
    this.next = null;
  }
}
