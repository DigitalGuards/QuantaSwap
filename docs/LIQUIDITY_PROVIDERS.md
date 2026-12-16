# Providing liquidity on QuantaSwap

Anyone can be a liquidity provider (maker) in protocol mode. There is no
registration, no permission, no operator to ask: you post orders to the
coordination-only order book and settle every fill through the on-chain HTLCs,
which have no owner, no pause and no upgrade path. This guide covers both ways
to do it and the rules that keep you safe.

Wire-level details for every endpoint mentioned here:
[ORDERBOOK_API.md](ORDERBOOK_API.md). Protocol background:
[ARCHITECTURE.md](ARCHITECTURE.md). The other seat, taking orders from a
script: [TAKERS.md](TAKERS.md).

## Two ways to make markets

### 1. Browser (casual / one-off liquidity)

The frontend at [quantaswap.io](https://quantaswap.io) has the full maker flow
built in: post an order from the *Post order* card with your connected
Ethereum (EIP-6963) and QRL (MyQRLWallet connect) accounts, and your listing
card walks you through the signed intent, terminal fill, lock, claim, or refund
flow with secrets generated and held in the browser. MyQRLWallet Extension is
the recommended portable typed-data signer; the official QRL wallet's
`qrl_signTypedData_v4` scheme is also verified.

The catch: **maker presence is tied to the open tab.** Your client heartbeats
the listing while its card is open; close the tab and after 90 seconds the
order is dimmed in the book and skipped by take-by-terms matching (it stays
takeable by explicit id). Fine for occasional liquidity; not for an
always-on book.

### 2. Headless (always-online liquidity)

Run a client against the order book API. You have two starting points:

- **Run or adapt `marketmaker/`**: the reference implementation used to stock
  the public book. The [self-hosted LP kit](../marketmaker/README.md) includes a
  digest-pinned container, Compose runtime, independent wallet bootstrap,
  persistent recovery state and a sanitized health endpoint. Hardened
  TypeScript with direct QRL signing and verification dependencies. It signs
  portable orders, independently verifies taker intents, and runs the whole
  lifecycle unattended: fill, lock, depth-verified
  claim, refund, repost, plus a price ladder tracking the QRL/USDT cross rate
  from MEXC (Biconomy, CoinGecko and CoinPaprika as fallbacks),
  inventory reserves and reprice-on-drift. Every irreversible action flows
  through the pure decision core in `marketmaker/src/policy.ts` (tested by
  `npm test`). Configuration is documented in `marketmaker/.env.example`; the
  packaged runtime mounts the two signing secrets from untracked mode-0600
  files and never copies them into the image.
- **Request mode of the same program** (`MM_REQUEST_MODE=true`): a second
  instance with its own keys posts no ladder. It signs a price quote per asset
  and answers swap requests with private orders made to the requested size. It
  keeps its own state file, applies caps on swaps in flight, unanswered orders,
  hourly and daily volume, and a cooldown for takers who never lock, and runs the
  same lifecycle and decision core as the ladder. See
  [Request mode](../marketmaker/README.md#request-mode-made-to-size-swaps).
- **On-chain publishing, optional**: the kit can also post its public orders,
  their cancels and its accepted fills to the on-chain OrderRegistry
  (`MM_REGISTRY_ADDRESS`, `MM_REGISTRY_POST`, `MM_REGISTRY_FILL`; all off by
  default), so anyone can find them without the order book server. The
  payloads are the unsigned canonical messages the maker already signs for
  the book, checked with the readers' own rules before they are sent. It costs
  QRL gas (a post is about 0.00022 Quanta on the RC1 testnet, a 28-order ladder
  about 0.9 Quanta a day), stays under an hourly spend guard, and never holds
  up quoting or settlement. While the order book does not answer, the posted
  ladder stays live on chain: quotes are reposted, repriced and refreshed
  there. `MM_REGISTRY_INTENTS=true` (off by default, needs posts and fills)
  also answers fill requests takers post on chain, so a swap can finish
  while the order book server is down. See
  [Publishing to the OrderRegistry](../marketmaker/README.md#publishing-to-the-orderregistry-optional).
- **Write your own**: the API is small. Portable authority is ML-DSA-87 signed;
  bearer capabilities remain only for origin-local presence and private rows.
  `marketmaker/src/orderbook.ts` and
  `frontend/src/lib/orderbook.ts` are compact client references.

## The maker lifecycle

The maker is always the **initiator**: after selecting a taker's signed
proposal, you generate the secret, publish the terminal fill, lock first, and
your claim of the taker's leg reveals the secret that lets the taker claim
yours.

1. **Create, commit, sign, and stage**: generate a fresh raw 32-byte maker
   capability. A private browser order also generates a fresh 32-byte share
   capability. Sign OrderV2 over direction, asset, amounts, both maker accounts,
   deployment, expiry, a fresh nonce, and the two domain-separated SHA-256
   capability commitments. Public orders sign a zero share commitment; private
   orders sign a nonzero one. Persist the exact `{order, auth, makerToken}`
   request, plus `shareToken` when private, before the first
   `POST /orders/signed`. The stable cross-mirror id is SHA-256 over the fixed
   OrderV2 id domain, your raw 64-byte QRL account, and the raw 32-byte nonce.
   Keep the staged envelope until the origin returns the same authenticated
   OrderV2. Retry it without changing any field after an uncertain response.
2. **Heartbeat**: `POST /orders/:id/heartbeat` at least every 90 s per open
   listing (the reference maker beats every tick). It communicates origin
   liveness and keeps legacy rows eligible for take-by-terms matching.
3. **Verify proposals**: poll `GET /orders/:id/intents`. Independently verify
   every FillIntentV2 signature, deployment, order digest, taker accounts,
   release commitment, and expiry. Discard future-issued proposals, then select
   first-come: lowest `max(auth.issuedAt, receivedAt)`, then `auth.issuedAt`,
   then semantic `intentDigest`. The taker picks `issuedAt`, so ranking on it
   alone rewards backdating; clamping to your book's receipt time removes that,
   and a book that under-reports `receivedAt` only falls back to issuance
   order. Proposals relayed from other mirrors rank by when your book pulled
   them. Persist that exact proposal before making a terminal decision.
4. **Generate and persist**: generate a fresh 32-byte CSPRNG secret, compute
   `hashlock = sha256(secret)`, choose safe T1/T2, and persist the secret and
   terms. Never reuse a secret across swaps or chains.
5. **Sign the terminal fill**: sign FillV2 over the selected intent digest,
   taker accounts, release commitment, hashlock, timeouts, deployment, and a
   short `respondBy`. Persist the exact proof before
   `POST /orders/:id/fill`. If the response says `released: true`, stop before
   funding. Authenticate the returned OrderV2, FillV2, selected intent,
   semantic digests, status, and absence of cancellation or conflict evidence.
   Persist a separate `fillAcknowledged` flag only after authenticating that
   exact locking response, and make the acknowledgment durable before changing
   the live decision state. The reference maker requires this flag before its
   first lock; the locally persisted FillV2 proof alone is insufficient. A fill
   never reopens; use a fresh OrderV2 to quote again.
6. **Lock first**: lock your leg on-chain with the selected taker as recipient
   and the FillV2 initiator timeout. The contract enforces hashlock freshness.
7. **Verify the taker's lock, then claim**: wait for the taker's HTLC lock,
   re-read it on-chain **at your confirmation depth** (the reference maker
   re-reads at `head - N`), and verify recipient, amount, token address and
   timeout against your own registry, never against book data. Only then
   claim the taker's leg, which publishes the secret.
8. **Sponsor the taker's claim (recommended)**: once your claim is visible at
   your confirmation depth, the secret is public and anyone may claim your
   own lock for the taker. `claim()` pays only the recipient fixed at lock
   time, so submitting it yourself moves nothing the taker is not already
   owed, and it spares a taker who arrived from the other chain from holding
   gas where they receive. The reference maker does this by default
   (`MM_SPONSOR_CLAIMS=true`) with the same simulate-then-send path as its own
   claim, only for the exact lock it funded for that taker, and stops one
   transaction timeout plus 60 s before the lock's timeout. A failed attempt
   is logged and retried after `MM_RESEND_AFTER_S`.
9. **Or refund**: if the taker never locks (or locks wrong), do nothing until
   your initiator timeout passes, then refund. Walk-away is always safe;
   abandonment costs only time.
10. **Collect a deferred payout**: HTLCv3 keeps a settled swap terminal even
    when the payout cannot be handed over, for example because an issuer
    blocklisted the payee or a recipient contract refuses the transfer. The
    amount is then held as a credit for the address it was owed to, so
    `Claimed` no longer means the recipient holds the funds. Read
    `creditOf(token, account)` after every settlement, and attribute it with
    the `PayoutCredited(token, account, hashlock, amount)` log: `creditOf` is
    one ledger per address and asset, shared by every swap that address has
    settled, so it cannot tell you which swap a balance came from. Your own
    credit comes out with `withdrawAll(token, to)`, where you choose `to`, and
    nobody else can redirect it. A credit owed to your taker on the leg you
    funded is finished with `pushCredit(token, account)`, which is
    permissionless and takes no destination, so it can only pay the taker: that
    is the credit-path half of a sponsored claim, and it keeps a taker with no
    gas on the paying chain from sitting behind a withdrawal they cannot send.
    The reference maker does both automatically, with the same persisted send
    markers and retry spacing as its claim and refund, and it holds an order
    open while a credit attributable to that order's hashlock is outstanding.
    It gives up after five refusals by the contract, and only then if a day has
    passed since the first: a token that refuses to pay anyone cannot be made
    to, and an uncapped retry would let a taker pin a listing slot forever by
    locking to a recipient no payout can reach. A network fault never counts
    towards that, because it says nothing about whether the credit can move. A
    parked credit owed to the maker is reported as `strandedCredits` and is
    collectable; one owed to a taker is reported as
    `parkedCounterpartyCredits`, can only ever be paid to that taker, and is
    dismissed, because there is nothing to collect it into.
11. **Cancel or repost**: before selecting an intent, a maker may sign and
   persist CancelV2, then `POST /orders/:id/cancel/signed`. A filled or
   cancelled listing is terminal. Authenticate the exact CancelV2 and digest
   in the response before deleting local state. Sign a fresh OrderV2 to stay in
   the book.

**Send every settlement with the published gas buffer.** HTLCv3 hands a payout
attempt its own bounded budget and keeps a reserve so the credit fallback
always fits, and gas estimation minimises gas, so a bare estimate lands on the
cheaper credit path and defers a payout that would have gone straight through.
Submit `claim`, `refund`, `release` and the credit calls with
`estimateGas + DELIVERY_GAS_LIMIT + DELIVERY_GAS_RESERVE`, which is 250,000 at
the current constants and is published on chain by `deliveryGasPolicy()`.
Unused gas is refunded, so the buffer costs only transaction-limit headroom. It
matters most on a sponsored claim, where the recipient cannot withdraw a credit
for lack of gas. The reference maker and the scripted taker read
`deliveryGasPolicy()` on both legs at startup and refuse to run against a
contract that publishes anything else.

**Never broadcast a claim inside its safety margin.** `claim` closes hard at
the escrow's own timeout, so a claim that mines at or after it reverts with the
preimage already public. Check the margin against a fresh read of that timeout
immediately before submission, as well as when the decision is taken, and fall
back to the refund path inside it. See [FINALITY.md](FINALITY.md) section 3.3.

A taker can reveal the release preimage committed in FillIntentV2. It marks the
proposal or selected fill released and means commit no further funds. It never
relists the consumed OrderV2. If you already locked, follow the refund path.

## Pre-funded listings (prelock)

Instead of locking at match time, a maker may escrow up front with the HTLC's
open-recipient lock (`lockNativeOpen`/`lockTokenOpen`, recipient unset) and
list with `prelock: { hashlock, initiatorTimeout }` (see
[ORDERBOOK_API.md](ORDERBOOK_API.md#pre-funded-prelocked-orders)). The browser
flow is the *Lock now* checkbox on the post card, which is ticked by default.
What changes:

- your listing is provably funded (takers verify the escrow on-chain before
  reserving), and your only match-time transaction is a one-time
  `assign(hashlock, taker)`;
- you can reclaim the escrow **on demand** with `release(hashlock)` at any
  moment before assigning; after assign, the escrow behaves exactly like a
  classic lock (refund only at T1);
- the escrow's T1 is fixed at post (the frontend uses 48 h, matching the
  listing TTL), and the book stops offering the order once less than 2 h 30 m
  of runway remains: release and relist at that point;
- order of operations at match is publish FillV2 first, assign second, and **never
  assign while the shared hashlock already exists on the responder chain**
  (a dust-cost squat there would strand your escrow until T1: release and
  relist with a fresh secret instead). Never reveal the secret while your own
  escrow is unassigned.

The reference market maker intentionally does **not** prelock: it is always
online, so lock-at-match costs its takers nothing, and unfunded listings keep
its inventory fungible across the whole ladder instead of parked per rung.

Portable timing bounds are enforced by the signer and verifier. FillIntentV2
lasts at most 120 s. FillV2 `respondBy` is 60 to 900 s after issuance and leaves
more than 600 s before T2. T2 is at most 2 h after FillV2 issuance. A classic
T1 is at most 4 h after issuance and provides at least twice the T2 window. A
signed prelock anchors T1 from 3 h through 72 h after OrderV2 issuance, cannot
expire before OrderV2, and must retain at least 2 h 30 m when matched.

## Safety rules (non-negotiable)

These mirror the repo's core invariants; a maker that skips them is the one at
risk:

- **Never trust the book for fund movement.** It is coordination only. Verify
  every recipient, amount, token address and timeout on-chain before locking,
  claiming or revealing anything.
- **Secrets**: 32 bytes from a CSPRNG, fresh per swap, held only by you until
  your claim reveals them.
- **Hashlocks**: `sha256(secret)`, enforced fresh by the contracts.
- **Timelock asymmetry**: initiator window ≥ 2× responder window, always.
- **Reorg safety**: act on counterparty locks only at confirmation depth,
  fail-closed when the historical read fails.
- **Token resolution**: orders carry symbols, not addresses. Resolve symbols
  against your own registry (`config/tokens.json`) and verify the escrowed
  token on-chain.
- **Claim preflight**: simulate the exact claim calldata from the actual
  sender at `latest` immediately before submission, and never broadcast if
  it fails. This prevents publishing a secret for an already-reverting
  token or native payout. Issuer state can still change before mining, and
  the RPC sees the secret, so centrally controlled assets and the configured
  RPC remain explicit trust boundaries.

## Operational notes

- **Rate limits** (per IP): 1440 reads + 120 mutations per minute; heartbeats
  count as reads. Budget roughly two reads per open listing per tick when
  sizing a ladder. Full numbers in
  [ORDERBOOK_API.md](ORDERBOOK_API.md#rate-limits).
- **Gas on both chains**: protocol-mode makers need ETH for the Ethereum leg
  and QRL for the QRL leg (approve + lock + claim/refund). Keep reserves; the
  reference maker refuses to list below its configured floors.
- **Book capacity**: 200 open orders globally; listings expire after 48 h
  without updates, so long-lived makers repost rather than rely on stale rows.
  The mirror also retains at most 256 order artifacts, 64 per maker pair, 64
  per local source, and 8 signed intents per order. Capacity errors are normal
  backpressure: preserve local signed state and retry or use another mirror.
- **One active process per state and key set**: the reference maker acquires an
  exclusive mode-0600 `state.json.lock` lease before reading state. The lease
  binds the deployment fingerprint and both operator accounts, identifies the
  Linux boot, process start time and PID namespace, refuses a live second
  process, and safely recovers a stale lease file, or a recovery guard whose
  creator is provably gone, after a crash or reboot. A holder in
  another PID namespace, which is how a second container on the same state volume
  appears, is judged by the lease heartbeat: the holder refreshes it every 10 s
  and it stays live for 90 s after the last refresh, so a crashed container's
  replacement takes over automatically once that lifetime passes. Startup refuses
  during that window, and with a container restart policy the backoff puts
  unattended recovery at up to roughly two minutes. A maker that loses its lease
  refuses every further state write and exits non-zero. This covers containers on
  one host, which share a clock and a kernel boot id; a state volume shared
  between machines is unsupported. Distinct LP instances still need distinct
  state volumes and keys.
- **Authenticated book responses**: the reference maker checks exact signed
  order, fill, cancel, selected intent, semantic digests, terminal state, and
  conflict absence before funding or deleting state. Preserve this gate in
  custom integrations and treat a contradictory success response as hostile.
  An authenticated `released: true` observation is persisted and sticky, so a
  later stale or unavailable response cannot authorize a new lock.
- **Book-outage continuity**: a portable first lock requires a durably
  authenticated FillV2 acknowledgment. During a book outage, the reference
  maker continues chain settlement only when it already has that acknowledgment,
  a persisted lock attempt, or observed exposure on either HTLC leg. A prior
  lock attempt is never abandoned merely because an RPC currently reports
  `None` or the timeout passed. Released records with possible exposure stay
  managed for claim or refund, and they never re-lock.
- **Capability recovery**: signed creates are client-authored. The mirror stores
  the signed commitments and echoes the raw preimages supplied by an exact
  retry; it cannot reconstruct them. The browser stages one unresolved create
  in local storage, and the headless kit writes its envelope to mode-0600 state
  before transport. Never place maker or share preimages in federation payloads,
  application logs, reverse-proxy logs, or metrics.
- **State recovery identity**: the reference maker binds its state envelope
  and every order to both chain IDs and both HTLC addresses. It refuses a
  nonempty legacy or mismatched file without changing it. Recover those
  orders with their original configuration; never delete or reset the file
  merely to make the daemon start.
- **Operator independence**: each LP needs distinct keys, capital, host, RPC
  trust choices, policy, monitoring and encrypted backups. Do not clone the
  original operator's secret files, state volume or server access.
- **Testnet only for now**: real-value production waits on QRL 2.0 mainnet.
  Current contract addresses: [DEPLOYMENTS.md](DEPLOYMENTS.md). QRL v2.0 RC1
  Testnet Quanta: the [ShorScan faucet](https://shorscan.com/faucet) (1 Quanta
  per claim, once per address and per IP every 24 hours; RC1 test Quanta is
  scarce). Funding figures for the reference kit:
  [marketmaker/README.md](../marketmaker/README.md#funding).
