# OrderRegistry

`contracts/hyperion/OrderRegistry.hyp` is an ownerless publication layer for
portable QuantaSwap orders. It takes over the parts of the order book server
that decide which orders exist: publishing, cancelling, and allowing one fill
per order. It does nothing else. The HTLCs stay the only settlement authority.
The registry holds no funds, calls no other contract and cannot move value.

Status: stage 1 of moving discovery off the book server. The contract, its
tests and a live smoke exist. It is deployed on the QRL v2.0 RC1 Testnet
(`docs/DEPLOYMENTS.md`), and an older instance runs on chain 3151910 (see
"Changes since the chain 3151910 instance"). The book server can index it as
an optional, read-only source (see "Indexing"). Stage 2, maker side: the LP
kit can answer fill requests takers post with `intent`, so a swap can finish
while the book server is down (`MM_REGISTRY_INTENTS`, see "Publishing from the
LP kit").

## Model

- **Namespaces.** Every record is keyed by `(maker, orderId)`, where `maker` is
  the caller. Nobody can post, cancel or fill inside another maker's namespace,
  so an order id cannot be taken over.
- **Opaque, unsigned payloads.** `order`, `intent` and `fillData` are the
  unsigned canonical OrderV2, FillIntentV2 and FillV2 message bytes (the bytes
  a wallet signs off-chain: the `QuantaSwap Protocol V2` prefix and the
  canonical JSON that `protocolMessageBytes` builds). The poster's QRL
  transaction (`msg.sender`) authenticates them, so no ML-DSA-87 signature
  travels with them. A signed envelope would not fit: the signature (4,627
  bytes) and public key (2,592 bytes) alone are 7,219 bytes, and with an
  order they pass the 8,192-byte cap. Payloads are stored only in event logs.
  Clients decode them and verify their terms the way the book server does
  (direction, asset, amounts, lifetimes, timeouts) and apply the reader
  checks below; a record that fails any check is ignored.
- **Payload sizes** on the RC1 profile (`config/protocol-v2.json`), measured
  with the order book's encoders: OrderV2 1,627 bytes for a typical public
  order, up to 1,847 bytes for a private, prelocked order with 30-digit
  amounts; FillIntentV2 1,317 bytes; FillV2 1,628 bytes. Intents and fills
  have a fixed width. An order grows with the amounts' digit count, a private
  order's two allowed-taker accounts (187 bytes), and the asset name,
  visibility, prelock flag and initiator timeout.
- **One-way status.** `None -> Open -> Cancelled | Filled`. `cancel` and `fill`
  also accept an id that was never posted here, so an order published
  elsewhere can be withdrawn or finalised for every reader of the registry. A
  record never reopens.
- **One fill per order**, enforced by the contract. This is the on-chain form
  of the book's rule that two distinct fills are equivocation.
- **Expiry is data.** An Open record at or past `expiresAt` is expired for
  every reader. `intent` and `fill` refuse it, and no transaction is needed to
  retire it.
- **Admission is the transaction fee.** Payloads are capped at 8192 bytes and
  endpoints at 512 bytes, so one call cannot bloat the logs past a known size.

## Calls

| Call | Who | Effect |
|---|---|---|
| `post(orderId, expiresAt, order)` | maker | None -> Open, `OrderPosted` |
| `cancel(orderId)` | maker | None or Open -> Cancelled, `OrderCancelled` |
| `postMany(orderIds, expiresAts, orders)` | maker | `post` for each order, in order, in one transaction |
| `cancelMany(orderIds)` | maker | `cancel` for each id, in order, in one transaction |
| `intent(maker, orderId, intentId, expiresAt, intent)` | taker | no state change; requires a non-zero `orderId` and an Open, unexpired order; `IntentPosted` |
| `fill(orderId, intentId, taker, hashlock, fillData)` | maker | None or unexpired Open -> Filled; `OrderFilled` names the taker and binds the hashlock |
| `announce(expiresAt, endpoint)` | maker | `MakerEndpoint`: where the maker answers quote requests; the newest per maker wins |
| `statusOf(maker, orderId)`, `isLive(maker, orderId)` | anyone | views |

`postMany` and `cancelMany` take 1 to `MAX_BATCH` (32) entries. Each entry
runs the same code as `post` or `cancel` and emits the same event, so a
reader cannot tell a batched order from a single one and needs no change. A
batch is all or nothing: empty, more than 32 entries or arrays of unequal
length revert `InvalidParams()`, and one entry failing its check reverts the
whole call with that entry's error. A batch saves the 21,000 gas every
transaction pays and most of the per-call overhead, and it takes one place in
the maker's transaction queue in place of one per order. Its size is bounded
by the node's 128 KB transaction limit and by the body limit of the RPC route
the maker sends through (a typical OrderV2 takes about 1.9 KB of calldata in
a batch). The LP kit's encoder refuses a batch over 120,000 bytes of
calldata, and its boot check reports whether the runtime at
`MM_REGISTRY_ADDRESS` takes batches at all: the first RC1 instance does not,
the second (16 Dec 2026) does. With `MM_REGISTRY_BATCH_MAX` above 1 the kit
sends posts and cancels in batches (`marketmaker/README.md`, "Publishing to
the OrderRegistry").

An intent is a proposal only, and intent ids are not unique: anyone can post
an intent with any id. The maker accepts by calling `fill`, which names the
taker, and then locking its HTLC leg to that taker; the taker locks only after
it sees both. `fill` does not require an on-chain intent (intents may reach the
maker off-chain), so readers take the counterparty from the fill's `taker`.
For an order id never posted here the contract cannot check expiry. The
order's own expiry is not in the FillV2 bytes, so readers take the deadline
from the maker's own fill payload, which the maker's transaction
authenticates: the FillV2 `respondBy`. The protocol caps `respondBy` at the
order's expiry, but a reader can check that cap only when it holds the order
(from `OrderPosted` or from another source). Without the order, the deadline
is only the maker's own claim, and a reader shows such a fill as unverified.
Before it answers a proposal or a request, the maker checks its price
again: it fetches the pair's mid unless it fetched it in the last
`MM_FILL_PRICE_MAX_AGE_S` (30 s by default), and a mid past the reprice
threshold withdraws the order. Without such a fetch the maker does not
answer. The price is as recent as its source: the primary (MEXC) reports a
time seconds before the fetch, the fallbacks a minute or more, and
`MM_PRICE_MAX_AGE_S` bounds every source.

## Reader checks (mandatory)

A reader decodes each payload as its canonical type and re-encodes it: bytes
that do not re-encode to themselves, or that carry another deployment domain,
are refused. Round-tripping proves only the encoding; the reader still
verifies the terms as the book server does. Then every check below must
hold, or the reader ignores the record. The maker of a record is the event's
`maker` (the poster of `post`, `cancel` and `fill`).

| Event | Check |
|---|---|
| `OrderPosted` | OrderV2 `makerQrlAccount` equals `maker` |
| | `orderId` equals the order id derived from `makerQrlAccount` and the OrderV2 `nonce` (`deriveOrderV2Id`) |
| | `expiresAt` equals the OrderV2 `expiresAt` |
| `IntentPosted` | `taker` (the poster) equals the FillIntentV2 `takerQrlAccount` |
| | `intentId` equals the SHA-256 digest of the intent bytes |
| | `expiresAt` equals the FillIntentV2 `expiresAt` |
| | the FillIntentV2 `orderDigest` equals the SHA-256 digest of the bytes of the order posted as (`maker`, `orderId`); an intent for an order the reader does not hold is ignored |
| `OrderFilled` | `taker` equals the FillV2 `takerQrlAccount` |
| | `intentId` equals the FillV2 `intentDigest` |
| | `hashlock` equals the FillV2 `hashlock` |
| | `orderId` equals the order id derived from `maker` and the FillV2 `orderNonce` |
| | the block holding the fill is dated before the FillV2 `respondBy` |
| | when the reader holds the order (an `OrderPosted` for (`maker`, `orderId`), or the order from another source): the FillV2 `orderDigest` equals the SHA-256 digest of its bytes, and `respondBy` is at or before its `expiresAt` |
| | when the reader holds the intent named by `intentId`: its digest equals the FillV2 `intentDigest`, and its `takerQrlAccount` and `releaseCommitment` equal the FillV2's |

The registry checks none of these: it only sees opaque bytes. A record that
passes them still settles only through the HTLCs, which check the hashlock,
the parties and the timeouts on their own. `scripts/smoke-registry-qrl.js`
applies every check above to the events it reads.

## Maker discovery (`MakerEndpoint`)

`announce` stays an event with no storage. The discovery rule:

- A maker re-announces at least once an hour while it serves quotes (about
  26,000 gas each), with `expiresAt` a little past the next announcement.
- A reader looks back a bounded window, 3 hours of blocks (about 180 blocks at
  one block a minute), takes each maker's newest announcement in it, and uses
  that endpoint only while its `expiresAt` is in the future. A newer
  announcement replaces an older one, so an announcement with a past
  `expiresAt` withdraws the endpoint.
- A maker that went quiet for longer than the window drops out of discovery
  by itself. A longer history needs an indexer; anyone can rebuild one from
  the logs, so no reader depends on a particular indexer.

## Indexing

The book server (`server/`) can read the registry as an optional source. It is
off unless the operator sets `ORDERBOOK_REGISTRY_ADDRESS` and
`ORDERBOOK_REGISTRY_RPC_URLS` (`server/README.md`, "Optional registry index").
The reader checks live in `server/src/registry-payload.ts`; the market maker
carries a byte-identical copy, so a maker can check a record the same way.

What the server does:

- It polls plain QRL JSON-RPC (`qrl_getLogs`, `qrl_getBlockByNumber`) every
  `ORDERBOOK_REGISTRY_POLL_MS` for the registry's logs, matched by their
  64-byte topic 0. Before it uses an endpoint, the endpoint must answer the
  chain id and block 0 hash of `config/protocol-v2.json`. Every answer is
  validated and bounded; a malformed or oversized answer fails the poll.
- It reads a block only once `ORDERBOOK_REGISTRY_CONFIRMATIONS` blocks (3 by
  default) sit on top of it. Block timestamps come from the blocks themselves.
- It applies every check of "Reader checks" above, plus the term rules the
  book applies to a signed order: the deployment fields, the asset and amount
  bounds, the lifetimes and the fill timing. A record that fails is counted as
  `refused` and ignored. A confirmed `OrderFilled` always closes the order it
  names; when its payload fails a check it is counted as `unverifiedFills`.
  Only the order's own maker can close it, because the contract scopes
  `orderId` to the poster.
- It keeps its cursor and the logs it still needs in `<ORDERBOOK_DATA>.registry`
  beside the book's data, inside the same single-writer lease, and re-checks
  every persisted log on start. The file is a cache: when it is missing,
  unreadable or built for a different chain, registry, start block or
  confirmation depth, the index rebuilds it from the chain.
- Live quotes have 256 slots (32 per maker). Expired and closed posts have
  a separate 256 slots (32 per maker). Each post keeps up to four intents,
  newest first. The index also allows 512 standalone cancel or fill records
  (64 per maker) and four announcements for each of 256 makers. Within a
  full budget the index skips newer records and reports them in `capped`.
  A closed post that has not expired stays outside a full history budget,
  within its own limits of the live size, so a reorg that removes its
  closure brings it back.
- An expired post leaves after an hour. A terminal record and its retained
  post and matching intent stay for 49 hours from the terminal block. Other
  intents leave 20 minutes after expiry. Announcements leave after 3 hours.
- An RPC failure is recorded in the status block and the next poll uses the
  next configured endpoint. The book keeps serving.

Reorgs. The index remembers the hashes of the last 16 blocks it read. Each
poll walks them newest first against the endpoint to find the newest block
that is still on the chain, then re-reads from three blocks below it (the
overlap catches a log the node indexed late). If anything in that window
changed, the records of the replaced blocks are dropped and the new ones are
applied; the whole state is then rebuilt from the retained logs, in chain
order. A reorg deeper than every remembered block starts a fresh read from the
first block. Within one poll the index re-reads the top block and refuses the
window if its hash moved.

Endpoints, read-only (`docs/ORDERBOOK_API.md`):

- `GET /api/registry/orders`: open, unexpired, verified orders with their
  provenance (block number, block hash, block time, transaction hash, log
  index, confirmations).
- `GET /api/registry/makers`: each maker's newest unexpired `MakerEndpoint` of
  the last 3 hours.
- `GET /api/status`, block `registry`: enabled, cursor, head, lag, last error
  and counters.

Registry orders stay out of the signed book: they never appear in
`/api/orders`, its stream or the federation feed, and the signed book's caps do
not change.

Cross-effect on the signed book (`ORDERBOOK_REGISTRY_WITHDRAW_SIGNED_ORDERS`,
off by default). Only a successful poll under the current policy authorizes
withdrawals through the reconciled confirmed block. A loaded snapshot alone
can serve reads. When enabled, a confirmed `OrderCancelled` or `OrderFilled` by
maker M for order id X closes M's open signed order whose derived id is X
(status `cancelled`). The registry and the book derive the id from the same
maker account and nonce, so only that order's own maker can trigger it. A fill
closes the order only when it passes every reader check against the book's
own copy of the order (same digest, `respondBy` within its expiry), whether
or not it passed against the registry's copy. A fill
sets the same `cancelled` status as a cancel: the book has no signed FillV2
for it. Limits:

- The change is local to this book and is not federated. It carries no
  CancelV2 proof, so peers keep the order until its maker cancels it there or
  it expires, and a federated FillV2 for the order can still move the row on
  to `locking`.
- An on-chain cancel works as a tombstone for its id: a signed order with the
  same maker and nonce that reaches the book later is withdrawn on the next
  poll, while the cancel is retained (49 hours).
- A reorg deeper than the confirmations does not undo it.

## Publishing from the LP kit

The market maker (`marketmaker/`) can publish to the registry from the
maker's own QRL account. It is off unless the operator sets
`MM_REGISTRY_ADDRESS` and `MM_REGISTRY_POST=true`; `MM_REGISTRY_FILL=true`
adds fills, and `MM_REGISTRY_INTENTS=true` (which needs both) answers requests
posted on chain (`marketmaker/README.md`, "Publishing to the OrderRegistry").

- **Post.** Each public ladder order with sufficient life remaining gets
  `post(orderId, expiresAt, order)`, with the unsigned bytes of the OrderV2 it
  signed for the book, the same order id and the same expiry. Private and
  prelocked orders are not published, and a request-mode maker cannot turn
  publishing on. The maker budgets two slots for inclusion, confirmation
  depth, polling, a response minute and the refresh window. Registry posting
  defaults to a 600-second lifetime at the usual depth of three. Check the
  signed order and maker availability before taking a discovered quote.
- **Cancel.** When the maker withdraws an order it posted (reprice, drain,
  decline), it sends `cancel(orderId)` unless the order has 3 minutes or less
  to live. A replaced order is a cancel of the old id and a post of the new
  one. Expiry needs no transaction.
- **Fill.** With fills on, an accepted fill of a posted order gets
  `fill(orderId, intentId, taker, hashlock, fillData)` with the unsigned FillV2
  bytes, sent while the FillV2 `respondBy` is more than 2 minutes away. The
  maker locks its HTLC leg without waiting for it. One fill per order holds
  because the maker signs one FillV2 per order; a filled order is never
  cancelled.
- **Checks.** Before sending, the kit runs every payload through the reader
  checks above with the copy of `registry-payload.ts` it carries, using the
  book's amount bounds and a time two minutes ahead of now, and drops a
  payload that fails them.
- **Transactions.** One sender account, one serialized nonce lane shared with
  the maker's HTLC sends, a journal of order ids, hashes, blocks and states
  beside the state file, re-sends for dropped transactions, fee bumps for
  stuck ones, and `statusOf` as the answer after a revert. A registry
  transaction still pending two slots past its deadline (at most until the
  order expires) or after its fee raises enters journalled recovery. The maker tries a bounded zero-value self-send and
  follows both original and recovery receipts. A cancel or fill waits until
  its post is on chain. Confirmation requires blocks above inclusion (three
  by default). The hourly gas guard holds new posts and counts the winning
  receipt once, including recovery.
- **Isolation.** Registry failures are logged, counted in `/health` and
  retried with backoff. Quoting and settlement run independently, though an
  unresolved earlier nonce can delay mining of subsequent settlement sends.

With posting on and fills off, a filled order stays Open on chain until it
expires. A reader that also follows the book sees the fill there.

### Requests posted on chain (`MM_REGISTRY_INTENTS`)

A taker that cannot reach the book sends
`intent(maker, orderId, intentId, expiresAt, intentData)`: `intentData` is the
unsigned canonical FillIntentV2 message and `intentId` its SHA-256 digest. It
then waits for the maker's `OrderFilled` naming its own account as `taker`,
checks it with the reader checks above (holding both the order and its
intent), and locks only after its own confirmation depth.

- **Reading.** The kit reads `IntentPosted` with the `maker` topic set to its
  own account every 5 seconds, at the head of the chain, rereads the last 3
  blocks each pass, and keeps its cursor and the live requests beside the
  state file. A request lives at most 120 seconds, so waiting for
  confirmations would let it expire unread.
- **Checks.** Each request passes `verifyIntentPosted` against the order bytes
  the maker posted, then the acceptance checks the kit applies to a proposal
  on the book (order digest, accounts, window inside the order's, 120-second
  lifetime, issued no later than now).
- **One fill per order.** The earliest valid request by block and log index
  wins; the rest are ignored. A valid proposal on the book goes first while
  the book answers; a book that cannot list the proposals holds up no
  request. The kit answers only while the order has more than 135
  seconds of life left.
- **Answer.** The FillV2 is built as for a book proposal (response window 300
  seconds, capped at the order's expiry) and sent with `fill` through the
  registry lane. Before sending, the kit checks it against the request, as
  the taker will. The book is not told of the fill. The kit locks its HTLC
  leg to that taker once the `fill` transaction is mined with success.
- **Failure and restarts.** A `fill` that reverts (`AlreadyFinal`, `Expired`)
  or misses its deadline is not sent again; the order is dropped without a
  lock, and the publisher cancels its record on chain while more than 3
  minutes of its life are left. The selection, the fill and the lock are
  saved before they are acted on, and the publisher's journal holds the
  transaction, so a restart neither fills nor locks twice.

Timing (blocks are 60 seconds). The kit sends `fill` about 5 to 10 seconds
after its node has the request's block, and within about 30 seconds when the
book hangs (one 20-second book timeout in the pass that is running). Each
swap taken on the book and still in progress adds one more book timeout to
that pass. When eight registry transactions already wait to be mined, or a
stuck nonce is being cleared, the fill waits for a block; fills go first in
the queue. The fill lands in the next block or the one after. A request
therefore needs the full 120-second life, signed right before it is sent,
and an order with more than about 4 minutes left.

Maker-side risks, accepted for stage 2:

- Requests are read at depth 0, so a reorg can remove a request the kit has
  already answered.
- A fill counts as final once mined, without confirmations, so a reorg can
  undo it after the kit has locked.

Either way the exposure is the maker's own lock, which refunds at its
timeout (t1). The taker is protected by its own confirmation-depth check of
the fill before it locks.

Once the kit selects a request, it withdraws the order's book listing with a
signed cancellation, best effort and without waiting for the book; the fill
goes out either way, and the record on chain is never cancelled for it. A
book row this does not reach stays open until it expires, unless the book's
cross-effect above closes it once the fill has its confirmations. A proposal
sent to the book for it in the meantime goes unanswered.

### With the book down

With posting on (`MM_REGISTRY_POST=true`, with `MM_REGISTRY_INTENTS` on or
off), the registry side of the ladder runs without the book. Quotes are still
signed and posted on schedule. A reprice or drain withdraws a
quote with a signed cancellation and cancels it on chain when more than 3
minutes are left, and a refresh near expiry posts the replacement. Requests
posted on chain are answered when `MM_REGISTRY_INTENTS` is on, and swaps
already under way settle. Book listings, heartbeats and book proposals stop
until the book answers again. It then gets the live quotes (after its
admission backoff) and the signed cancellations of the quotes it listed. The
same holds while the book defers new listings after a failed create, an HTTP
429 rate or capacity limit included: new quotes go on chain alone until the
admission backoff ends (15 seconds, doubling to 5 minutes). The kit's
`/health` is degraded with `bookUnavailable: true` while the book does not
answer. With posting off, nothing changes: quotes wait for the book.

## Changes since the chain 3151910 instance

The chain 3151910 instance runs the source of dev `dd18cba` (#176). The source
here differs in two ways that reach the ABI or the runtime:

- The last field of `OrderFilled` is named `fillData` (it was `fill`), the
  name of the `fill` function's parameter. In ethers, `ev.args.fill` returned
  `Result.fill` (the array method), so the payload could only be read by
  position. The event signature and topic 0 are unchanged, because a topic
  hashes only the types.
- `intent()` reverts `InvalidParams()` for `orderId == 0`. The old source
  reverted `NotOpen()` there.

The runtime differs, so a fresh deployment is needed on RC1.

## Gas (QRL test network, chain 3151910, previous source)

From `scripts/smoke-registry-qrl.js` on the `dd18cba` source with random
payload bytes: post with an 800-byte order 68,574; intent with 600 bytes
46,479; fill with 700 bytes 51,843; cancel 28,992; announce 26,469; deployment
570,196. The RC1 run uses real-size payloads (above) and prints gas per call;
its figures go in `docs/DEPLOYMENTS.md`.

## Tests

- `npm run test:registry`: the EVM artifact on a throwaway anvil (status
  machine, namespaces, expiry, payload bounds, events, no value accepted,
  batches: lengths, the 32-entry cap, all or nothing, one event and status
  per entry, gas per entry).
- `npm run test:registry:qrl` runs the compiled QRVM runtime in an offline
  QRVMC host and feeds its logs to the production book reader. It checks a
  100-second intent, a fill against both retained records and rejection of
  the historical 600-second intent. It sends `postMany` and `cancelMany` built
  by the LP kit's own encoders, checks that calldata against the QRL ABI
  coder, feeds every batch event to the book reader, checks the refused
  batches, and checks that the kit knows the compiled runtime's digest. The
  root `npm test` includes this check. Install the book and kit build
  dependencies with `npm --prefix server ci` and `npm --prefix marketmaker ci`
  first.
  Use a C++20 compiler (`CXX`), Hyperion test headers under
  `HYPERION_SOURCE_ROOT` and the same `QRVMONE_LIBRARY` as the semantic tests.
  For a standalone run, compile the QRL artifacts first.
- `scripts/abi-guards.js` pins the registry's address-taking functions for the
  QRL target.
- `QRL_RPC_URL=<url> node scripts/smoke-registry-qrl.js [<address>] --seed-file <path> --taker-seed-file <path>`
  (or `QRL_HEXSEED_FILE` and `QRL_TAKER_HEXSEED_FILE`), after `npm ci && npm run build`
  in `server/`: deploys (when no address is given) and drives every call on the
  QRL network with real canonical payloads, the maker account posting, filling,
  cancelling and announcing and a separate funded taker account sending
  `intent`. Its intent lasts 120 seconds and can expire during slow inclusion.
  The fill must be issued inside that window (the reader checks the fill's
  `issuedAt` before the intent's expiry), so the smoke takes the fill time as
  soon as the intent is mined and stops with "intent window passed" when a
  slow block used it up. Run it again then.
  It also posts 20 orders with one `postMany` and cancels them with one
  `cancelMany`, after checking with a call that a batch holding a posted id
  reverts `AlreadyExists()`. That `postMany` is a 46 KB transaction (92 KB as
  hex in the JSON request), so `QRL_RPC_URL` must accept requests of that
  size: the node itself does, an RPC proxy with a smaller body limit refuses
  it.
  It finds each event by its 64-byte topics, reports contract execution and
  book reader acceptance separately, and prints the gas used per call and per
  batched order.
  It also reads the record through
  accounts that share only the poster's low 20, low 32 or high 32 bytes, which
  must see nothing (no truncated 64-byte keys).
