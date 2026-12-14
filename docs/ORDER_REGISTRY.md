# OrderRegistry

`contracts/hyperion/OrderRegistry.hyp` is an ownerless publication layer for
portable QuantaSwap orders. It takes over the parts of the order book server
that decide which orders exist: publishing, cancelling, and allowing one fill
per order. It does nothing else. The HTLCs stay the only settlement authority.
The registry holds no funds, calls no other contract and cannot move value.

Status: stage 1 of moving discovery off the book server. The contract, its
tests and a live smoke exist. Clients do not read it yet. Its only deployment is
on chain 3151910, the network before the QRL v2.0 RC1 Testnet, and it runs an
earlier source (see "Changes since the chain 3151910 instance"). RC1 has none
yet.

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
| `intent(maker, orderId, intentId, expiresAt, intent)` | taker | no state change; requires a non-zero `orderId` and an Open, unexpired order; `IntentPosted` |
| `fill(orderId, intentId, taker, hashlock, fillData)` | maker | None or unexpired Open -> Filled; `OrderFilled` names the taker and binds the hashlock |
| `announce(expiresAt, endpoint)` | maker | `MakerEndpoint`: where the maker answers quote requests; the newest per maker wins |
| `statusOf(maker, orderId)`, `isLive(maker, orderId)` | anyone | views |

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
The maker re-checks its price at fill time, so a resting order that is
a block or two old gives takers no free option.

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
  machine, namespaces, expiry, payload bounds, events, no value accepted).
- `scripts/abi-guards.js` pins the registry's address-taking functions for the
  QRL target.
- `QRL_RPC_URL=<url> node scripts/smoke-registry-qrl.js [<address>] --seed-file <path> --taker-seed-file <path>`
  (or `QRL_HEXSEED_FILE` and `QRL_TAKER_HEXSEED_FILE`), after `npm ci && npm run build`
  in `server/`: deploys (when no address is given) and drives every call on the
  QRL network with real canonical payloads, the maker account posting, filling,
  cancelling and announcing and a separate funded taker account sending
  `intent`. It finds each event by its 64-byte topics, applies the reader
  checks, and prints the gas used per call. It also reads the record through
  accounts that share only the poster's low 20, low 32 or high 32 bytes, which
  must see nothing (no truncated 64-byte keys).
