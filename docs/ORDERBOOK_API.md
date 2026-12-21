# Order Book API

Wire-level reference for the QuantaSwap order book service (`server/`). This is
the coordination layer for protocol-mode swaps: makers list orders, takers
reserve them, and the maker announces the hashlock that both sides feed into
their on-chain HTLC `lock` calls. Reference clients:
`frontend/src/lib/orderbook.ts` (browser) and `marketmaker/src/orderbook.ts`
(headless). How to run the maker side end-to-end:
[LIQUIDITY_PROVIDERS.md](LIQUIDITY_PROVIDERS.md).

## Trust model (read this first)

**The order book is coordination only, never custody.** Nothing it returns is
trusted for fund movement. It carries order parameters, the taker's addresses
and the maker's hashlock announcement; both clients re-verify recipients,
amounts, token addresses and timeouts against on-chain HTLC state before
committing funds or revealing a secret. A malicious or corrupted order book can
waste your time; it cannot redirect a swap. Losing it strands no funds.
(Details: [ARCHITECTURE.md](ARCHITECTURE.md), section 3.)

Consequences for integrators:

- Orders carry asset **symbols**, never token addresses. Resolve the symbol
  against your own compiled-in registry (`config/tokens.json`) and verify the
  escrowed token address on-chain before acting.
- Never move funds on the basis of a book read alone. Verify the counterparty's
  lock on-chain, at your confirmation depth, before responding or claiming.

## Transport

- Primary base URL: `https://quantaswap.io/api` (same-origin `/api` proxy in
  front of the service). Independent mirrors expose the same API and are
  configured by clients with stable local ids.
- JSON over HTTP. Every POST requires `Content-Type: application/json`; other
  content types receive `415`. Request bodies must be JSON objects. Ordinary
  bodies are capped at **4096 bytes**; endpoints carrying ML-DSA-87 proofs use
  a **32 KiB** cap (`413 body too large`).
- Every error response is `{ "error": "<message>" }` with an appropriate HTTP
  status. Success shapes are given per endpoint below.
- Responses are `Cache-Control: no-store`.
- `GET /orders`, `GET /orders/stream`, and the federation feed allow wildcard
  CORS because they contain public data. Mutations and capability-gated reads
  echo only exact origins configured in `ORDERBOOK_CORS_ORIGINS`. Cookies and
  credentialed CORS are not used.

## Authentication and capabilities

There is no registration, no accounts, no API keys. Authorization uses
per-order capability tokens serialized as 64 lowercase hex characters without
`0x`, representing exactly 32 CSPRNG bytes:

- **Maker token**: authorizes `heartbeat` and the legacy `hashlock`/`cancel`
  lifecycle. On a private signed order it also proves access to origin-local
  intent, fill, and cancel routes. Legacy create mints it at the server. Signed
  create generates it at the client before signing and submits it as an outer
  request preimage.
- **Taker token**: returned once by legacy `POST /orders/:id/accept` or
  `POST /orders/take`. Authorizes `release` on that order.
- **Share token** (private orders only): gates reads and acceptance on the
  origin. Legacy create mints it at the server. Signed create generates it at
  the client before signing. The maker normally passes it in a share-link URL
  fragment, which keeps it out of HTTP requests until the taker deliberately
  uses it.

Signed OrderV2 binds the raw maker token and, for private orders, the raw share
token through separate domain-separated commitments:

```text
makerTokenCommitment = sha256(
  UTF8("QuantaSwap Maker capability V2\0") || makerToken as 32 raw bytes
)

shareTokenCommitment = sha256(
  UTF8("QuantaSwap Share capability V2\0") || shareToken as 32 raw bytes
)
```

Commitments are `0x` plus 64 lowercase hex characters. The maker commitment is
always nonzero. A public OrderV2 signs an all-zero share commitment and its
outer create request has no `shareToken`. A private OrderV2 signs a nonzero
share commitment and its outer request must provide the matching `shareToken`.

The service stores only the legacy SHA-256 token hash or the signed
domain-separated commitment. It never stores a signed create's raw preimage.
Raw maker and share tokens never enter federation events or application logs.
Deployments must also keep request bodies and capability headers out of reverse
proxy and observability logs. Losing every local copy leaves no recovery path.

These capabilities authorize origin-local operations and never federate.
Portable protocol authority comes from ML-DSA-87 proofs: FillIntentV2 is signed
by the taker, while FillV2 and CancelV2 are signed by the OrderV2 maker. Any
mirror or client can verify those proofs without trusting the server.

## The order object

All read and mutation endpoints return orders in this public shape (token
hashes and taker-IP bookkeeping are never serialized):

```jsonc
{
  "id": "a1b2c3d4e5f60718", // 16 hex legacy id, or 64 hex signed derived id
  "direction": "eth->qrl", // or "qrl->eth"; the maker escrows the from side
  "asset": "ETH", // ETH-leg asset symbol: ETH | USDC | tUSDT.
  // Absent means ETH (rows predating stable pairs).
  "fromAmount": "20000000000000000", // base units of the maker leg, decimal string
  "toAmount": "2000000000000000000", // base units of the taker leg, decimal string
  "makerEthAccount": "0x…", // 0x + 40 hex
  "makerQrlAccount": "Q…", // Q + 128 hex
  "status": "open", // open | accepted | locking | cancelled
  "takerEthAccount": null, // set once accepted
  "takerQrlAccount": null,
  "hashlock": null, // set by the maker's hashlock announcement
  "initiatorTimeout": null, // unix seconds, set with the hashlock
  "responderTimeout": null,
  "released": false, // authorized taker release observed
  "makerSeen": true, // maker heartbeated within the presence TTL (90s)
  "visibility": "public", // public | private (see Private orders)
  "allowedTakerEth": "0x…", // present only on restricted private orders
  "allowedTakerQrl": "Q…", // present only on restricted private orders
  "prelocked": true, // present only on pre-funded orders (see below);
  // hashlock/initiatorTimeout are then set while open
  "createdAt": 1752300000, // unix seconds
  "updatedAt": 1752300000,
  "makerAuth": {
    // present on portable OrderV2 listings
    "version": "2",
    "scheme": "qrl-sign-message-v2",
    "issuedAt": 1752300000,
    "expiresAt": 1752472800,
    "nonce": "0x<64 lowercase hex>",
    "signature": "0x<9254 lowercase hex>",
    "publicKey": "0x<5184 lowercase hex>",
    "descriptor": "0x010000",
    "makerTokenCommitment": "0x<64 lowercase hex, nonzero>",
    "shareTokenCommitment": "0x<64 lowercase hex>",
  },
}
```

- `direction` is from the maker's perspective: `eth->qrl` means the maker
  escrows the ETH-leg asset (`fromAmount` in that asset's base units) and wants
  QRL (`toAmount` in QRL wei); `qrl->eth` is the mirror.
- The QRL leg is always native QRL, 18 decimals.

### Amount bounds

Amounts are decimal base-unit strings (1-30 digits, no sign, no decimals).
Per-asset bounds (server: `server/src/assets.ts`, mirrored in
`frontend/src/config.ts`):

| Asset        | Decimals | Min                     | Max         |
| ------------ | -------- | ----------------------- | ----------- |
| QRL (native) | 18       | 0.001 QRL (`10^15` wei) | `10^24` wei |
| ETH          | 18       | 0.001 ETH (`10^15` wei) | `10^24` wei |
| USDC         | 6        | 1 USDC (`10^6`)         | `10^13`     |
| tUSDT        | 6        | 1 tUSDT (`10^6`)        | `10^13`     |

Out-of-bounds or malformed amounts are `400` with a field-specific message.

### Order lifecycle

Legacy origin-local rows retain the original reservation flow:

```
open ──accept/take──> accepted ──hashlock (maker locked first)──> locking
 │  ^                    │                                          │
 │  └──taker release─────┘ (pre-lock walk-away: order relists)      │
 └─cancel/expiry─> cancelled <──cancel (listing only; funds stay   │
                                        governed on-chain) ────────┘
```

New portable OrderV2 rows are single-use. A short-lived taker FillIntentV2 is
a proposal only. The maker then signs exactly one terminal child:

```
open ──FillIntentV2 proposal──> open ──FillV2──> locking
  └───────────────────────────────CancelV2──> cancelled
```

A FillV2 selects one intent and carries the hashlock and both timeouts. It
never reopens. A release-secret preimage may mark the proposal or terminal fill
released, after which the maker must stop and post a fresh OrderV2 if it still
wants to quote. Exact proof replays are idempotent. Distinct fills, a fill plus
a cancellation, or two OrderV2 term sets under one derived id are signed
equivocation: mirrors retain bounded proof evidence and suppress the order.

Server-side expiry (sweep) keeps the book readable; chain state remains the
source of truth for funds:

- `open` orders auto-cancel after **48 h** without updates.
- Signed `open` orders also auto-cancel at `makerAuth.expiresAt`, whichever is
  earlier.
- `accepted` orders that never reach a hashlock auto-cancel after **1 h**.
- Legacy `cancelled` records are purged after **1 h**. Signed cancellations
  remain through OrderV2 expiry plus a short clock-skew grace period.
- `locking` records are purged **24 h after the initiator timeout** (they
  linger for audit; the book never learns the on-chain outcome).
- FillIntentV2 and any associated ReleaseV2 are retained until **20 min after
  the intent expiry** while their order record exists. This covers the maximum
  15 min FillV2 response window plus a 5 min terminal grace, including a fill
  published near the end of a 120 s intent.

The book holds at most **200 open orders**, **40 open orders per ETH/QRL maker
address pair**, and **50 open orders per source IP**. Create endpoints return
`503 order book is full` at the global bound and `429` at either narrower
bound. Signed maker addresses are authenticated, but one actor can still own
many keys, so the source and global caps remain necessary.

Retained terminal and expiry artifacts have separate bounds: **256 orders
globally**, **64 per maker pair**, **64 per local source IP**, and **128 total
from federation**. Public portable orders have an additional **64-order global
bound** across local and federated sources, with at most **48 federated public
portable orders** and **16 first supplied by one direct peer**. These bounds are
also checked while loading persisted state. Each order retains at most **8
FillIntentV2 proposals** and **2 conflicting proof artifacts** per conflict
class. Only unexpired proposals count against the intent bound. When the
retained set is full, a new proposal evicts an expired one: unreleased
before released, earliest expiry first. An unexpired released proposal keeps
its slot so its release evidence can still stop a late FillV2. A full retained store rejects new creates while preserving active
recovery evidence.

These are resource ceilings, not Sybil resistance. A public client with enough
maker keys and source addresses can occupy available listing slots until the
orders expire. Testnet operators should monitor capacity and restrict access
when abused. A real-value permissionless deployment needs an economic or
identity-based admission policy reviewed separately from this transport.

### Portable OrderV2 maker proofs

`POST /orders/signed` accepts one canonical economic order plus an ML-DSA-87
proof. The server reconstructs the payload; it never trusts a client-supplied
message document. OrderV2 commits to direction, asset and amounts, both
maker accounts, visibility and private taker restrictions, any pre-funded
hashlock/T1, issuance, expiry, a 32-byte nonce, both capability commitments,
both chain IDs, and both HTLC deployments. Its canonical message field order is part
of the protocol and must be reproduced exactly:

```text
direction:string
asset:string
fromAmount:uint256
toAmount:uint256
makerEthAccount:string
makerQrlAccount:string
visibility:string
allowedTakerEth:string
allowedTakerQrl:string
prelocked:bool
hashlock:bytes32
initiatorTimeout:uint64
issuedAt:uint64
expiresAt:uint64
nonce:bytes32
makerTokenCommitment:bytes32
shareTokenCommitment:bytes32
ethChainId:uint256
ethHtlc:string
qrlChainId:uint256
qrlHtlc:string
```

The 64-hex order id is signer-bound:

```text
sha256(
  UTF8("QuantaSwap OrderV2 id\0") ||
  makerQrlAccount[1..] as 64 raw bytes ||
  nonce as 32 raw bytes
)
```

The digest is returned as 64 lowercase hex characters without `0x`. This keeps
the identity stable across mirrors and prevents another signer from claiming a
victim's bare nonce. Fixed interoperability vector:

```text
makerQrlAccount = Q22222222222222222222222222222222222222222222222222222222222222222222222222222222222222222222222222222222222222222222222222222222
nonce            = 0x4242424242424242424242424242424242424242424242424242424242424242
id               = 680f1ac51008253a70792f659dfd37f2371ee2f3fcddf853605e8eea2711f079
```

The active protocol is V2. Its only authentication scheme is
`qrl-sign-message-v2`; auth `version` is the string `"2"`. Wallets receive
`qrl_signMessage([signer, messageHex])`. The SDK 5 signing primitive remains
`QRL-SIGN-MSG-v1`: SHAKE256 over that tag plus the exact message bytes, with
a 64-byte digest and the same ML-DSA context tag. Typed-data methods are not
used by V2. Verifiers derive the full 64-byte signer identity from the exact
three-byte descriptor and ML-DSA-87 public key before accepting a proof.

The canonical message is UTF-8 encoding of `QuantaSwap Protocol V2\0` followed
by JSON.stringify of this array, with no whitespace:

`["2", primaryType, domainPairs, fieldPairs]`

`primaryType` is exactly OrderV2, FillIntentV2, FillV2 or CancelV2. Domain pairs
are ordered as name, version, ethChainId, ethHtlc, qrlChainId, qrlGenesisHash,
qrlHtlc. They bind QuantaSwap version 2, Sepolia 11155111, QRL chain 32382 (RC1),
its pinned 64-byte block 0 hash and both qualified HTLC deployments from
`config/protocol-v2.json`. Every artifact contains the complete domain.

Field pairs follow their fixed schema order. Integers serialize as canonical
unsigned decimal strings, including reasonCode. Input integers must be safe
nonnegative integers and cannot be negative zero; numeric strings cannot
have leading zeros, decimal points or exponents. Booleans remain JSON
booleans. Hashes use lowercase bytes32 hex. Strings are ASCII. Unknown,
missing or reordered schema fields fail closed; JSON object member order in
transport does not affect canonical message bytes. Ethereum accounts use
`eip155:11155111:0x...`; QRL accounts use uppercase Q plus 128 lowercase hex
characters. The semantic digest linking artifacts is SHA-256 of the exact
canonical message bytes, represented as lowercase 0x-prefixed hex.

V2 uses separate order-ID, capability and release domains. V1 auth, signature
schemes, 20-byte identities and federation event kinds are rejected. A
nonempty incompatible state file is preserved and startup fails for manual
recovery under its original deployment. It must not be reinterpreted or
overwritten during a v3 cutover.

Capability and digest interoperability vectors use the canonical fixtures in
[`config/protocol-v2-vectors.json`](../config/protocol-v2-vectors.json), which
the server, browser and headless-maker tests all read. The domain binds both
HTLC addresses, so a deployment cutover rotates every digest below: the values
here are bound to the HTLCv3 deployment recorded in
[DEPLOYMENTS.md](DEPLOYMENTS.md), and an order signed under the HTLCv2 domain
cannot be verified by an HTLCv3 client or the reverse.

| Value                                        | Golden vector                                                                                                                        |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| Maker capability, raw `00` repeated 32 bytes | `0x59aa4f3115692702a2fac436240f220c24b278d6e8720a6bd0ddc697cbdd1549`                                                                 |
| Share capability, raw `11` repeated 32 bytes | `0x35ce99bb9155eaf860a94bfcb1669cceca9acd5351c89e2d2a65ae2e5a4a6b30`                                                                 |
| OrderV2 semantic SHA-256 digest              | `0x94e2f4a057bc14989b967619c36f57127c8f698675f1f62730f2633fd1e21997`                                                                 |
| SDK message SHAKE256-64 digest               | `0x2c11f4d3ca6047dd467c65329d6958dcb4feafcbf8e95da4767ace4117eea19f927e4b78ae2702a44d46078b2441e6c264f9e322b2305d5f7f0e52737f32b024` |
| ReleaseV2 commitment                         | `0xfe273f1e69d28e5315703759ff463096aca0dc3772dd2c1e76b85643e6a2571c`                                                                 |
| FillIntentV2 semantic digest                 | `0x2273209b1254140f94cac8f4f47e2eed7276b894c05122a7818fba6842e2e6f8`                                                                 |
| FillV2 semantic digest                       | `0x1902ea73384c00f95ba3e373fdd3199925f758bd73fb7cf79dcdcc407004607a`                                                                 |
| CancelV2 semantic digest                     | `0xa78d77cc128303c1f26cee568d97a0d0d1a2f788265eb9d9fa9cca4904b304f0`                                                                 |

Exact input terms are pinned in
[`server/src/order-signing.test.ts`](../server/src/order-signing.test.ts) and
cross-checked by
[`marketmaker/src/protocol-signing.test.ts`](../marketmaker/src/protocol-signing.test.ts)
plus [`frontend/src/lib/orderSigning.test.ts`](../frontend/src/lib/orderSigning.test.ts).

Unsigned rows remain available as origin-local compatibility data and never
enter federation. This capability-aware signed schema is predeployment, so
there is no signed-artifact migration path. Startup rejects persisted signed
rows missing either capability commitment, including earlier bare-nonce
OrderV2 experiments. Recreate those test orders under the current schema.

### Portable terminal proofs

All replay identities are semantic SHA-256 digests over the fixed V2
canonical message bytes and deployment bindings. Proofs use the single
message-signing scheme described above.

- **FillIntentV2 body**: `orderDigest`, taker ETH and QRL accounts, and
  `releaseCommitment`. Its auth nonce is `requestNonce`; lifetime is at most
  120 seconds and cannot exceed the OrderV2 validity window.
- **FillV2 body**: `orderDigest`, `intentDigest`, both taker accounts,
  `releaseCommitment`, `hashlock`, `initiatorTimeout`, and `responderTimeout`.
  Its proof must derive the OrderV2 maker QRL account. It uses the same V2 message
  scheme as OrderV2. `respondBy` is the
  auth expiry, 60 to 900 seconds after issuance, no later than OrderV2 expiry,
  and more than 600 seconds before T2. T2 is at most 2 h after FillV2 issuance.
  A classic T1 is at most 4 h after issuance and its window is at least twice
  the T2 window.
- **CancelV2 body**: `orderDigest` and an unsigned-byte `reasonCode`. Maker
  authorization derives the same maker QRL account, uses the V2 message
  scheme, and has an auth expiry equal to OrderV2 expiry.
- **ReleaseV2**: a 32-byte preimage, without another wallet prompt. Its
  commitment is SHA-256 over the fixed `QuantaSwap ReleaseV2` prefix plus the
  OrderV2 digest, request nonce, and release secret. Revealing it is terminal
  for that proposal or fill and never reopens OrderV2.

FillV2 embeds the selected intent and proof when published, so a new mirror can
verify the entire chain without trusting another book's local intent state.

### Maker presence

Makers heartbeat their open listings. An order whose maker has not been seen
within the **90 s** presence TTL has `makerSeen: false`: the UI dims it and
take-by-terms matching skips it (it stays takeable by explicit id). Presence is
in-memory only; after a server restart every loaded open order gets one TTL
window of grace to re-heartbeat.

### Private orders

For OTC trades where the two parties already found each other and only need
trustless execution. A private order (`"visibility": "private"` on create):

- never appears in `GET /orders` or the SSE stream, and take-by-terms never
  matches it, even at exact terms;
- is readable and usable by a taker only with its share token. Without a valid
  token, reads, legacy accepts, and signed intent submission answer the same
  `404` as a nonexistent id, so an id alone (which transits URLs and access
  logs) confirms nothing;
- may carry `allowedTakerEth`/`allowedTakerQrl`: both legacy acceptance and
  signed FillIntentV2 verification reject any other taker addresses, so even a
  leaked link cannot be sniped. The maker's client still verifies the taker
  before locking, and the HTLC fixes the recipient at lock time;
- remains origin-local for every lifecycle. Signed intent reads and maker
  terminal mutations also require the origin's maker token. No private order,
  protocol proof, release capability, or presence state enters federation.

### Pre-funded (prelocked) orders

A maker may escrow on-chain at post time with an open-recipient lock (HTLC v2
`lockNativeOpen`/`lockTokenOpen`) and list the order with
`prelock: { hashlock, initiatorTimeout }`. The book then:

- carries `prelocked: true` plus the anchored `hashlock` and
  `initiatorTimeout` while the order is still `open` (for every other order,
  a non-null hashlock implies status `locking`);
- rejects a create whose `initiatorTimeout` is closer than **3 h** or further
  than **72 h** out, or whose hashlock collides with another live order. For a
  signed order this window is measured from signed issuance and OrderV2 expiry
  cannot outlive the prelock;
- stops offering the order (list, take-by-terms, accept all skip or `409`)
  once less than **2 h 30 m** of the fixed T1 remains: below that a fresh 1 h
  responder window plus the clients' claim margin no longer fits;
- requires a legacy hashlock announcement or portable FillV2 to echo the
  stored `hashlock` and `initiatorTimeout` verbatim (`400` on mismatch: a
  desynced maker cannot produce a matching escrow).

The book cannot verify the escrow (it has no RPC on purpose). Clients treat
`prelocked` as a hint and verify the open lock on-chain: status Open, agreed
token and amount, recipient still unset, enough T1 runway. The maker's client
assigns the taker as recipient at match (`assign`), and can reclaim an
untaken escrow at any moment with `release`.

## Rate limits

Per source, fixed one-minute windows, split by class so a burst of one cannot
starve the other (`429 rate limited, slow down`). A source is one IPv4 address,
or one IPv6 /64: a single assignment is a /64 or larger, so counting each IPv6
address separately would hand one holder billions of budgets. Every per-source
budget in this document uses that same key, the SSE connection count and the
fill-intent caps included:

| Class                    | Limit    | Notes                                          |
| ------------------------ | -------- | ---------------------------------------------- |
| Reads (`GET`)            | 1440/min | heartbeats count as reads despite being `POST`; `/registry/*` included |
| Mutations (other `POST`) | 120/min  |                                                |

Take and FillIntent caps, per IP (fairness for shared demo liquidity, not
sybil resistance):

- **4 concurrent actions**: a portable intent occupies a slot until its signed
  expiry, including after release, so one source cannot cycle
  post-and-release to fill an order alone. A legacy take occupies a slot through `accepted` and, once
  `locking`, through the earlier of T1 or two hours after acceptance. Release
  frees the slot.
- **24 actions per rolling 24 h**: portable intents count by mirror receipt
  time and legacy takes by acceptance time. Intent admissions are tracked for
  the full window independently of intent retention; a restart keeps only
  admissions still backed by retained intents. The log tracks at most 10,000
  sources and drops the oldest-tracked one past that bound (fails open, like
  the HTTP rate limiter).

Concurrent mutating requests are bounded across all sources
(`ORDERBOOK_MAX_INFLIGHT_MUTATIONS`, default 32). Past the bound a mutating
request is refused with `503`, `Retry-After: 1` and
`order book has too many requests in flight, retry shortly`: nothing was
applied, so retry after the named delay. A share of the bound
(`ORDERBOOK_RESERVED_MAKER_MUTATIONS`, default 8) is reachable only by a caller
that presents the order's maker token in `X-Maker-Token`, on `/cancel`,
`/cancel/signed`, `/fill`, `/hashlock` and `/lock-sent`, so a taker rush cannot
stop a maker from withdrawing or filling an order.

**Makers: send the token in the header on those five routes.** The book reads
`X-Maker-Token` before it reads the body, so a client that carries its
capability only in the body is admitted through the ordinary lane and can be
refused while the reserved one sits empty. Send it in both places: the header
reaches the lane, and the body is what an order book from before this
reservation authenticates against. Where both are present the header wins. The
browser client and the reference market maker both do this. `POST /orders/signed` carries its
commitment inside the request and cannot be checked that way, so it gets half
that reservation as a sub-reserve. Everything else, the legacy unsigned
`POST /orders` included, uses the bound minus the reservation. Reads, heartbeats, the SSE
stream, `/api/health` and `/api/status` are not gated, so they keep answering
while a rush is shed. A refused request does not spend the source's per-minute
mutation budget.

Request bodies are bounded separately (`ORDERBOOK_MAX_INFLIGHT_BODY_READS`,
default 256, at most 2 per source and 4 on the maker lane, with
`ORDERBOOK_RESERVED_MAKER_BODY_READS` of it held for that lane) and read under
their own deadline (`ORDERBOOK_BODY_READ_TIMEOUT_MS`, default 3 s). Past the
bound a body is refused with
`503 order book has too many request bodies in flight`. A body that arrives too
slowly is refused with `408 request body was too slow` and the connection
closes. Send one request at a time per connection and the whole body promptly
after the headers.

Every refusal the book produced before it verified anything carries
`X-Refusal-Stage: pre-verification`. That covers the two bounds above, the
per-source rate limiter, the shutdown gate and the fill-intent refusals
described below. It is a diagnostic, and a client needs only the status code.
Browsers may read `Retry-After` and `X-Refusal-Stage` on these replies: the
configured-origin CORS policy exposes both. A 503 without the header is the book
reporting a fault of its own, such as storage it cannot write or data it no
longer owns, and repeating the request on a timer does not help.

SSE stream: at most **200 concurrent connections** overall and **4 per IP**;
beyond that the endpoint answers `503` and you should fall back to polling.

Federation feed reads use dedicated fixed one-minute windows. They bypass the
general read counter above, preserving order-view and heartbeat capacity:

| Lane               |          All feed reads |         Reset reads | Concurrent responses |
| ------------------ | ----------------------: | ------------------: | -------------------: |
| Public             | 240/source, 3840 global | 4/source, 64 global |   1/source, 4 global |
| Authenticated peer | 240/source, 3840 global | 4/source, 64 global |  1/source, 16 global |

`source` is the resolved client IP within that lane. A request consumes its
concurrency slot before either rate counter, and a reset consumes both the feed
and reset counters. Excess traffic receives `429`.

The feed remains publicly readable. A mirror may set one 32-byte lowercase-hex
`ORDERBOOK_FEDERATION_READ_TOKEN`; an exact `Authorization: Bearer <token>`
selects the independent authenticated lane. Pulling mirrors put the remote
tokens, aligned one-for-one with `ORDERBOOK_FEDERATION_PEERS`, in
`ORDERBOOK_FEDERATION_PEER_TOKENS`. Setting the outbound variable requires one
entry for every configured peer. An entry is either a 64-character token or
the literal `-` for a public-lane peer. Token comparison is constant time, and
tokens stay out of status, logs, events, and state files.

A peer may be a canonical 56-character v3 onion hostname. Every onion peer
requires an explicit `ORDERBOOK_FEDERATION_ONION_PROXY` using a plain
`socks5h://host:port` URL whose host is the local `tor` sidecar or a literal
loopback address. The puller sends the onion hostname to the SOCKS
proxy as a domain and never falls back to native DNS or direct transport.
Clearnet peers keep the ordinary direct HTTP(S) path. An HTTP onion peer must
use the public feed lane and the `-` token entry, including when disposable-lab
HTTP tokens are enabled. An HTTPS onion peer may use a bearer token under the
ordinary certificate checks. Malformed and legacy v2 onion names fail startup.
Set `ORDERBOOK_FEDERATION_ONION_ONLY=true` in a Tor-confined deployment to
reject every clearnet peer at startup before native DNS or direct transport can
be attempted.

## Endpoints

### `GET /health`

Storage-aware readiness probe. → `200 {"status":"ok"}` while the service is
accepting work and both order and federation state paths are readable and
writable; otherwise `503 {"status":"degraded"}`.

Peer availability deliberately does not change this readiness result. A mirror
can continue serving verified local evidence while one of its pull peers is
offline.

### `GET /status`

Sanitized operator diagnostics. The response uses `200` while local storage,
the feed, and the single-writer lease are all ready, and `503` otherwise. This
is a stricter check than `/health`: a failing feed compaction and an
unverifiable lease both degrade `/status` to `503` while `/health` stays `200`,
because reads keep serving and a container restart would not help:

```jsonc
{
  "schemaVersion": 1,
  "status": "ok",
  "uptimeS": 3600,
  "lease": {
    "ready": true,
    "lost": false,
    "unverifiableSince": null,
  },
  "feed": {
    "ready": true,
    "retainedEvents": 42,
    "oldestSequence": 1,
    "latestSequence": 42,
    "lastEventAt": 1786924800000,
    "compactionFailing": false,
  },
  "federation": {
    "enabled": true,
    "state": "healthy",
    "running": false,
    "configuredPeers": 2,
    "healthyPeers": 2,
    "deferredEvents": 0,
    "lastCompletedAt": 1786924800000,
    "peers": [
      {
        "id": "community-1",
        "state": "healthy",
        "consecutiveFailures": 0,
        "resetStreak": 0,
        "lastAttemptAt": 1786924800000,
        "lastSuccessAt": 1786924800000,
        "nextAttemptAt": null,
      },
    ],
  },
}
```

`lease` reports the single-writer lease that makes one process the only writer
of the service's data files. `ready` is false while writes are being refused:
`lost` is true once another process provably took the data over, and this
service is shutting down; `unverifiableSince` is the Unix millisecond time of
the first refusal caused by a lease file that could not be read, and returns to
`null` once a later check succeeds. Reads keep serving in both cases, and
`/health` is unaffected. `feed.compactionFailing` is true while feed log
compaction keeps failing; appends stay durable and the feed still serves, so
this also degrades `/status` without changing `/health`.

All `*At` fields are Unix milliseconds. Federation-wide state is `disabled`,
`starting`, `healthy`, or `degraded`; a peer is `pending`, `syncing`, `healthy`,
`degraded`, or `stale`. The peer id is the public label at the same position in
`ORDERBOOK_FEDERATION_PEER_IDS`, or `peer-N` when no labels are configured.
Status omits peer URLs, raw cursors, feed ids, errors, file paths, orders,
accounts, and capabilities. The one exception is the optional `registry`
block below: it carries only public chain data (the registry address, block
numbers and hashes) and fixed error text. `GET /status` allows wildcard read
CORS and uses `Cache-Control: no-store`.

`registry` reports the optional OrderRegistry index (`docs/ORDER_REGISTRY.md`,
"Indexing"). It is `{"enabled": false}` unless the operator configured one;
otherwise:

```jsonc
{
  "enabled": true,
  "address": "Qfff5...",
  "confirmations": 3,
  "endpoint": 1,          // position of the RPC endpoint in use, from 1
  "endpoints": 2,
  "head": 3712,           // newest block the endpoint reported
  "confirmedHead": 3709,  // head minus confirmations
  "cursor": { "number": 3709, "hash": "0x..." }, // last block read
  "lag": 0,               // confirmedHead minus cursor
  "lastPollAt": 1797236863000,
  "lastSuccessAt": 1797236863000,
  "lastError": null,      // or { "at": ..., "message": "endpoint 1: ..." }
  "lastSaveError": null,
  "reorgs": 0,
  "resyncs": 0,
  "records": { "orders": 2, "openOrders": 0, "intents": 0, "terminals": 0, "makers": 1 },
  "refused": 1,           // records that failed a reader check
  "capped": 0,            // all retention caps on the latest index rebuild
  "liveCapped": 0,        // live posts omitted during that rebuild
  "historyCapped": 0,     // expired or closed posts omitted
  "lastLiveCapAt": null,  // most recent live omission since startup, in ms
  "unverifiedFills": 0,   // fills that closed an order but failed a payload check
  "withdrawSignedOrders": false,
  "withdrawnSignedOrders": 0
}
```

An RPC failure shows in `lastError` with a fixed message and leaves `status`,
`/health` and the signed book unchanged. The message names the endpoint by its
position in the configured list.

### `GET /registry/orders`: orders indexed from the OrderRegistry

Answers `404 {"error":"registry indexing is not enabled"}` unless the operator
configured the registry index. Otherwise it lists the open, unexpired orders
the index read from confirmed `OrderPosted` logs that passed every reader
check, newest first:

```jsonc
{
  "registry": "Qfff5...",
  "chainId": "32382",
  "head": 3712,
  "confirmedHead": 3709,
  "cursor": { "number": 3709, "hash": "0x..." },
  "orders": [
    {
      "orderId": "0xa20e...",      // bytes32, derived from maker and nonce
      "maker": "Q6153...",
      "orderDigest": "0x...",      // SHA-256 of the payload
      "expiresAt": 1797238000,
      "order": { "direction": "eth->qrl", ... }, // the decoded OrderV2 terms
      "payload": "0x...",          // the canonical OrderV2 bytes, as posted
      "source": {
        "blockNumber": 3683,
        "blockHash": "0x...",
        "blockTimestamp": 1797235072,
        "transactionHash": "0x...",
        "logIndex": 0,
        "confirmations": 29
      }
    }
  ]
}
```

These orders are a separate, read-only view. They never appear in
`GET /orders`, the SSE stream or the federation feed, and this book accepts no
intent or fill for them: the registry and the HTLCs carry those. An order
leaves the list once it expires or a confirmed `OrderCancelled` or
`OrderFilled` for it is read. Wildcard read CORS, `Cache-Control: no-store`.

Use these rows for discovery. A maker can refresh or withdraw its signed
quote while the registry still shows the original order as open. At the
kit's default refresh settings, a maker can replace a quote with under 105
seconds left. Check the current signed order, its digest, remaining lifetime
and maker availability before offering a take.

### `GET /registry/makers`: maker endpoints from the OrderRegistry

Same `404` and envelope as above, with `makers` in place of `orders`: for each
maker, the newest `MakerEndpoint` announcement of the last 3 hours, listed only
while its `expiresAt` is in the future.

```jsonc
{
  "makers": [
    {
      "maker": "Q6153...",
      "endpoint": "https://maker.example/api/quotes", // null if not UTF-8
      "endpointHex": "0x6874...",
      "expiresAt": 1797238913,
      "source": { "blockNumber": 3688, "...": "as above" }
    }
  ]
}
```

The endpoint is the maker's own claim. A client treats it as untrusted input.

### `GET /federation/v2/events`: mirror pull feed

```text
GET /federation/v2/events?cursor=<feedId>:<sequence>&limit=256
```

The cursor belongs only to the serving mirror. A valid cursor returns ordered
content-addressed events after that sequence. A missing, stale, foreign, or
future cursor returns `reset: true` plus an atomic snapshot and a new cursor:

```jsonc
{
  "reset": false,
  "cursor": "<32 lowercase hex>:42",
  "hasMore": false,
  "events": [
    {
      "seq": 42,
      "eventId": "<64 lowercase hex sha256>",
      "event": { "kind": "order-v2", "payload": { "order": {}, "auth": {} } },
    },
  ],
}
```

Kinds are `order-v2`, `fill-intent-v2`, `fill-v2`, `cancel-v2`, and
`release-v2`. Event ids hash canonical JSON, allowing loop-safe relay across
peer topologies. Every receiver verifies protocol proofs before persistence.
The feed excludes unsigned rows, every private row, all bearer tokens, IP
metadata, presence, and other mirror-local state.

Transport is deliberately bounded. One event is at most **64 KiB**, a normal
page contains at most **256 events** and **4 MiB** of serialized response data,
the durable feed ring retains **4096 events**, and one peer sync reads at most
**16 pages**. At most **64 public portable orders** are retained within the
global **256-order** retained-state bound. Per order, three OrderV2 proofs,
eight intent/release pairs, three terminal proofs, and one terminal release
make 23 records. The largest current reset is therefore **1,472 records**.
Receivers retain a separate hard rejection ceiling of 6,144 snapshot records.
Every federation response, including a reset, is capped at **32 MiB** after
decompression and during local serialization. Peer responses must be
`application/json`, and redirects are rejected. The serving mirror reuses
identical serialized pages for five seconds in a 128-entry, 64 MiB response
cache, while every request still consumes its lane limits.

A reset is one atomic page. Incremental pages are applied and their cursor is
checkpointed one page at a time, so a later timeout resumes after the last
completed page. The configured request timeout is one total deadline for all
pages, parsing, and application work for that peer. At most **16 peers** may be
configured, and a two-worker pool keeps slow peers from serializing the whole
sync cycle.

Receivers require exact page, record, and event fields; canonical bounded
cursors; contiguous sequences; event ids matching canonical event content;
and unique event ids within and across pages. Applied event ids are reused
only within the current sync cycle. Every record supplied by a later reset is
revalidated against current store state, allowing valid evidence swept since an
earlier cycle to be reconstructed. The duplicate checks prevent a peer from
replaying the same expensive proof through a different page position in one
sync.

Transport cursors may advance while a child arrives before its prerequisite.
The receiver keeps up to **4096 deferred events** in memory, including missing
dependencies and temporary local capacity refusals, with a **512-event quota
per peer**. It retries them after all peers in as many as **8 causal passes**,
with retry backoff up to **60 seconds**. A quota offender has only its source
claims removed and its cursor forced to reset. Shared events remain queued
through any other peer that supplied them. Encountering the global bound
applies the same offending-source reset.

After **one hour** or **512 attempts**, the follower requests a recovery
snapshot from each associated source on its next eligible sync. It retains the
pending claims while the request runs. A complete reset snapshot processed
without rejections triggers fresh causal retries, including events omitted
from that snapshot. After those passes, an unresolved event omitted by that
source loses only that source's queue claim. This handles historical children
whose prerequisites have left the peer's retained state. Shared claims from
other sources survive. Locally verified orders, terminal proofs, releases, and
conflict evidence retain their normal store lifetimes. Snapshot omission never
authorizes applying an event or deleting verified state.

An expired event still present and unresolved after the recovery snapshot
degrades that source, clears its cursor, and backs it off. Failed, malformed,
rejected, or incompletely processed snapshots provide no basis for early
retirement. The original lifetime bound still expires unresolved claims when
recovery fails or its retry budget is exhausted, with the same cursor reset
and peer backoff. This releases queue capacity held by unavailable sources.
Invalid proofs are rejected immediately. Fetched and deferred rejections share
an **8-record per-peer sync budget**; reaching it degrades and backs off that
peer. A restart discards the in-memory dependency queue and requests reset
snapshots again. This follower behavior uses the existing V2 wire and requires
no serving-peer upgrade or durable schema change.

Peer transport failures and repeated reset churn use independent exponential
backoff from **10 seconds** through **5 minutes**. The first bootstrap reset
and a successful follower-requested recovery reset do not count as churn.
Healthy peers continue through the two-worker pool while an affected peer
waits.

### `GET /orders`

The open book, newest first. → `200 {"orders": [Order, …]}`. Only `open`
**public** orders are listed; fetch other statuses (and private orders, with
their share token) by id.

The reference browser accepts at most **16 mirrors** including its same-origin
primary. Configuration permits 15 additional exact `{id, apiBase}` entries and
rejects duplicate ids or normalized API bases. Each HTTP response is capped at
**4 MiB** before parsing and each snapshot at **200 rows**. Duplicate ids or any
malformed signed row invalidate only that source snapshot. The browser opens
SSE only to its trusted same-origin primary because native `EventSource`
buffers a complete event before application code can enforce a byte bound.
Independent mirrors use bounded HTTP polling with one in-flight request per
source and exponential retry from **10 seconds** through **5 minutes**.

Every signed row is verified locally. Identical signed envelopes share an
expiry-aware verification cache capped at **1,024 entries**. A same-id signed
digest conflict creates a persistent local quarantine, capped at 1,024 ids and
retained for 49 hours, so its disappearance from one later snapshot cannot
silently restore the order. Per-source generations prevent a slow HTTP result
from overwriting a newer primary SSE snapshot.

### `GET /orders/stream`

Server-Sent Events push of the open book. On connect and after every
observable change the server emits:

```
event: book
data: {"orders":[…]}
```

Comment pings (`: ping`) flow roughly every 15 s to hold idle proxies open.
`503` (JSON body) when the connection caps are hit; keep a slow `GET /orders`
poll as fallback. The reference browser's same-origin primary `EventSource`
reconnects on its own.

### `GET /orders/:id`

One order, any status. → `200 {"order": Order}`. `404 order not found` for
unknown/expired ids (legacy ids are 16 lowercase hex; signed OrderV2 ids are
64 lowercase hex; anything else is a 404).

Private orders additionally require the share token in the `X-Share-Token`
header; without a valid token the response is the same `404` as an unknown id.

### `POST /orders`: list an order (maker)

Unsigned compatibility endpoint for legacy origin-local clients. Current
interactive wallets and the reference headless maker use
`POST /orders/signed` below.

```jsonc
{
  "direction": "eth->qrl", // required
  "asset": "USDC", // optional, default ETH
  "fromAmount": "5000000", // required, base units of the maker leg
  "toAmount": "2000000000000000000", // required, base units of the taker leg
  "makerEthAccount": "0x…", // required
  "makerQrlAccount": "Q…", // required
  "visibility": "private", // optional, default public
  "allowedTakerEth": "0x…", // optional, private orders only
  "allowedTakerQrl": "Q…", // optional, private orders only
  "prelock": {
    // optional: pre-funded listing
    "hashlock": "0x<64 lowercase hex>",
    "initiatorTimeout": 1752472800, // unix seconds, now+3h .. now+72h
  },
}
```

→ `201 {"order": Order, "makerToken": "<64 hex>"}`, plus
`"shareToken": "<64 hex>"` when the order is private. Tokens are shown exactly
once. Creation counts as a heartbeat.

Errors: `400` per-field validation (including taker restrictions on a public
order and the prelock window), `409 an order with this hashlock already
exists`, `503 order book is full`.

### `POST /orders/signed`: list a portable signed order (maker)

```jsonc
{
  "order": {
    "direction": "eth->qrl",
    "asset": "ETH",
    "fromAmount": "1000000000000000",
    "toAmount": "2000000000000000000",
    "makerEthAccount": "0x…",
    "makerQrlAccount": "Q…",
    "visibility": "public",
  },
  "auth": {
    "version": "2",
    "scheme": "qrl-sign-message-v2",
    "issuedAt": 1752300000,
    "expiresAt": 1752472800,
    "nonce": "0x<64 lowercase hex>",
    "signature": "0x<9254 lowercase hex>",
    "publicKey": "0x<5184 lowercase hex>",
    "descriptor": "0x<6 lowercase hex>",
    "makerTokenCommitment": "0x<domain-separated makerToken digest>",
    "shareTokenCommitment": "0x0000000000000000000000000000000000000000000000000000000000000000",
  },
  "makerToken": "<64 lowercase hex preimage>",
}
```

The `order` shape is otherwise the same as `POST /orders`, but signed orders
must make `visibility` explicit and use canonical lowercase addresses and
amounts. Lifetime is at most 48 hours; issuance more than five minutes in the
future, expiry with less than one minute remaining, a signer/public-key
mismatch, or any changed term fails closed. Signed order, prelock, intent,
fill, cancel, and auth objects reject unknown or missing fields so every
implementation hashes the same semantic object.

The public request has exactly the outer fields `auth`, `makerToken`, and
`order`. A private request has exactly `auth`, `makerToken`, `order`, and
`shareToken`, with a nonzero signed share commitment matching that raw
preimage. Unknown outer fields fail closed. JSON member order is irrelevant.

The client must generate the raw capabilities first, commit them in OrderV2,
sign, and durably stage the complete outer request before its first POST. The
browser keeps one unresolved stage in local storage; the headless LP persists
the same envelope in its mode-0600 state. Neither creates a different order
until that stage is resolved.

→ `201 {"order": Order, "makerToken": "<same submitted preimage>"}`, plus the
same submitted `shareToken` for a private order. An exact retry after a timeout
or lost response returns the existing authenticated order and echoes the
preimages supplied again in that retry. The server does not recover raw tokens
from storage. Existing-order replay is checked before admission and retained
state capacity, so an exact recovery retry still succeeds when the book fills
after the first write. Preserve the stage until the response reproduces the
expected OrderV2 digest and authentication, then promote it to durable
active-order state.

A same-id request with a different OrderV2 digest returns `409`. Stored
commitments that differ from the retried proof, reuse of either commitment by
another retained signed order, and ordinary capacity limits also fail closed.
Raw preimages that do not match their signed commitments return `401`.

### `POST /orders/:id/intents`: propose a signed fill (taker)

```jsonc
{
  "intent": {
    "orderDigest": "0x<64 lowercase hex>",
    "takerEthAccount": "0x<40 lowercase hex>",
    "takerQrlAccount": "Q<128 lowercase hex>",
    "releaseCommitment": "0x<64 lowercase hex>",
  },
  "auth": {
    "version": "2",
    "scheme": "qrl-sign-message-v2",
    "issuedAt": 1752300000,
    "expiresAt": 1752300120,
    "nonce": "0x<64 lowercase hex>",
    "signature": "0x<lowercase hex>",
    "publicKey": "0x<lowercase hex>",
    "descriptor": "0x<6 lowercase hex>",
  },
}
```

For a private order, send the origin's share capability in `X-Share-Token`
or `shareToken`. → `201 {"intent": {"intentDigest", "intent", "auth",
"receivedAt"}}`. Exact retries are idempotent. The order remains open until
the maker publishes FillV2. At most 8 unexpired intents are held per order;
expired ones never block new proposals. Each taker QRL account, the signed
identity, may hold one unreleased pending intent per order (`409` otherwise;
release it or let it expire). Direct submissions issued more than **30 s** in the future are
refused with `400`: sync the device clock.

**Cheap refusals are answered before signature verification.** The order's
state, its remaining runway, its live-proposal count and the caller's
concurrent and daily source budgets need only the stored order and the request
address, so this route answers them before it verifies the ML-DSA-87 proof.
That keeps a full order from spending a verification on a proposal it cannot
accept, at one visible cost: a request with an invalid signature against a full
or closed order now reads as `429` capacity or `409` state, where it used to
read `401`.
No admission number changed.

Two rules make this safe to rely on. A request whose `auth.nonce` matches a
proposal the order already retains skips the pre-verification gate, so an exact
retry of an admitted proposal is still verified and still answered idempotently
even when the order is full. And every check that reads the signed content
stays behind verification, the one unreleased pending proposal per taker QRL
account in particular: it keys on the signed identity, so an unverified body
could otherwise claim another taker's account and lock it out.

### `GET /orders/:id/intents`: read pending proposals (maker)

→ `200 {"intents": [...]}` in first-come order: lowest
`max(auth.issuedAt, receivedAt)`, then `auth.issuedAt`, then semantic
`intentDigest`. The taker chooses `issuedAt`, so the clamp to this book's
receipt time stops backdated proposals from jumping earlier arrivals; a book
that under-reports `receivedAt` can only fall back to issuance order.
A proposal relayed from another mirror counts as received when this book
pulled it, so it trails local submissions by up to one federation pull
interval (5 s by default); reset snapshots re-import with one shared receipt
time, where ranking falls back to issuance. Proposals issued in the future,
expired proposals, and released proposals are omitted.
Public portable proposals are public data. A private order additionally
requires `X-Maker-Token` and remains origin-local.

### `POST /orders/:id/fill`: terminal match and hashlock (maker)

```jsonc
{
  "fill": {
    "orderDigest": "0x<64 lowercase hex>",
    "intentDigest": "0x<64 lowercase hex>",
    "takerEthAccount": "0x<40 lowercase hex>",
    "takerQrlAccount": "Q<128 lowercase hex>",
    "releaseCommitment": "0x<64 lowercase hex>",
    "hashlock": "0x<64 lowercase hex>",
    "initiatorTimeout": 1752307200,
    "responderTimeout": 1752303600,
  },
  "auth": { "version": "2", "scheme": "qrl-sign-message-v2", "...": "..." },
  "intent": { "...": "the exact selected FillIntentV2 body" },
  "intentAuth": { "...": "the exact selected taker auth" },
}
```

For a private order, also send `X-Maker-Token` or `token`. →
`200 {"order": Order}` with status `locking`. This is the maker's terminal
single-use decision and the hashlock announcement. Clients independently
verify the full proof chain and the on-chain initiator lock before funding.
An exact replay is idempotent. A distinct valid terminal proof quarantines the
order and exposes its digest in `conflictDigests` on an id lookup. The returned
order includes the exact `fill`, `fillAuth`, `fillDigest`, and `selectedIntent`
so clients can authenticate the response without trusting HTTP status alone.
The reference LP durably records its FillV2 acknowledgment only after this
authentication and requires that record before its first on-chain lock.

### `POST /orders/:id/cancel/signed`: terminal cancellation (maker)

```jsonc
{
  "cancel": {
    "orderDigest": "0x<64 lowercase hex>",
    "reasonCode": 1,
  },
  "auth": { "version": "2", "scheme": "qrl-sign-message-v2", "...": "..." },
}
```

For a private order, also send `X-Maker-Token` or `token`. →
`200 {"order": Order}` with status `cancelled`. The proof is a permanent
tombstone through OrderV2 validity and exact retries are idempotent. The
returned order includes `cancelProof`, `cancelAuth`, and `cancelDigest`.

### `POST /orders/:id/lock-sent`: report the broadcast initiator lock (maker)

```jsonc
{
  "leg": "qrl",
  "txHash": "0x<128 lowercase hex>",
}
```

Send `X-Maker-Token`, or `token` in the body; the header wins. The order must
stand at `locking` under a maker-signed FillV2. `leg` is the leg the maker locks
first (`eth` for `eth->qrl`, `qrl` for `qrl->eth`) and `txHash` must fit it:
`0x` and 64 lowercase hex on `eth`, `0x` and 64 or 128 lowercase hex on `qrl`.
→ `200 {"lockSent": {"leg": "qrl", "txHash": "0x...", "sentAt": 1752300000}}`,
where `sentAt` is when the book took the report, in seconds. `404` for an
unknown id, `403` for a missing or wrong maker token, `409` when no maker-signed
fill holds the order in `locking` (an open, cancelled or legacy row), `400` for
the other leg, a hash that does not fit, or any other field.

A QRL block can take a minute, so the maker sends this as soon as its node holds
the lock, and the swap page links the transaction as pending until the chain
shows the lock. The report is display only: the page still reads the chain
before the taker may lock. The book keeps one report per order, in memory only.
A later report replaces the earlier one, the same report again keeps its first
`sentAt`, and a report is dropped after 6 h or once its order leaves `locking`;
at most 512 are held and the oldest goes first. A report never reaches the
orders file, the federation feed, `/status` or any order view, and a restart
forgets it. Mirrors do not receive it, so a taker who reads the order through
another mirror sees no pending link.

### `GET /orders/:id/lock-sent`: the maker's broadcast lock

→ `200 {"lockSent": {"leg", "txHash", "sentAt"}}`, or `200 {"lockSent": null}`
while the book holds no report. Gated exactly like `GET /orders/:id`: a private
order needs `X-Share-Token`, and without a valid one the answer is the same
`404` as an unknown id.

### `POST /orders/take`: take by terms (taker)

Legacy-only endpoint. Atomically fills the **best unsigned** open order
matching the caller's bounds: "I pay
at most `maxPay` (the order's `toAmount`) to receive at least `minReceive`
(the order's `fromAmount`)". Two takers racing for one displayed row both fill
while depth exists, and a stale click can only fill at the terms the taker saw
or better. Matching is asset-scoped, skips offline makers
(`makerSeen: false`) and never matches private orders. Best taker rate wins,
then larger fill, then FIFO.

```jsonc
{
  "direction": "eth->qrl",
  "asset": "ETH", // optional, default ETH
  "maxPay": "2000000000000000000",
  "minReceive": "20000000000000000",
  "takerEthAccount": "0x…",
  "takerQrlAccount": "Q…",
}
```

→ `200 {"order": Order, "takerToken": "<64 hex>"}`.

Errors: `400` validation, `409 no open order matches those terms; the book may
have moved`, `429` take caps.

### `POST /orders/:id/accept`: take by id (taker)

Legacy-only endpoint. Reserves a specific unsigned order, including an
offline-maker order that take-by-terms would skip. New portable rows return
`409 signed orders require a FillIntentV2 request`.

```jsonc
{
  "takerEthAccount": "0x…",
  "takerQrlAccount": "Q…",
  "shareToken": "<64 hex>", // required for private orders
}
```

→ `200 {"order": Order, "takerToken": "<64 hex>"}`.

Errors: `404` (also a private order without a valid `shareToken`),
`403 this order is reserved for a specific taker`,
`409 order is no longer open`,
`409 this pre-funded order has too little time left to swap safely`,
`429` take caps.

### `POST /orders/:id/hashlock`: announce the swap parameters (maker)

Legacy-only endpoint. Called after the maker (always the initiator) has locked
on-chain. Moves the
order `accepted -> locking` and publishes what the taker needs to verify the
lock and respond.

```jsonc
{
  "token": "<makerToken>",
  "hashlock": "0x<64 lowercase hex>", // sha256 of the maker's 32-byte secret
  "initiatorTimeout": 1752307200, // unix seconds, maker leg
  "responderTimeout": 1752303600, // unix seconds, taker leg
}
```

Enforced (mirroring the contract-level invariant; clients still re-verify
on-chain): `responderTimeout > now + 600`, and
`initiatorTimeout - now >= 2 * (responderTimeout - now)`: the initiator's
window must cover the responder's twice over.

On a pre-funded order the maker locked at POST time, not here; `hashlock` and
`initiatorTimeout` must echo the values anchored at create (`400` on
mismatch), and only `responderTimeout` is new.

→ `200 {"order": Order}`.

New portable rows use FillV2 and reject this endpoint. Errors:
`403 invalid maker token`, `409 order is not awaiting a hashlock`,
`400` hashlock/timeout validation.

### `POST /orders/:id/heartbeat`: maker presence ping (maker)

```jsonc
{ "token": "<makerToken>" }
```

→ `200 {"order": Order}`. In-memory only (no disk write), read-class rate
limit: deliberately cheap to call every few seconds. Beat at least once per
90 s per open listing to stay matchable.

Errors: `404`, `403 invalid maker token`.

### `POST /orders/:id/cancel`: pull a listing (maker)

Legacy-only endpoint. Portable rows use `cancel/signed`.

```jsonc
{ "token": "<makerToken>" }
```

→ `200 {"order": Order}` (idempotent). Cancelling only removes the listing;
funds already locked on-chain remain governed by the HTLC claim/refund paths.

Errors: `404`, `403 invalid maker token`.

### `POST /orders/:id/release`: taker walk-away (taker)

Legacy accepted rows use their bearer token:

```jsonc
{ "token": "<takerToken>" }
```

→ `200 {"order": Order}` (idempotent). Semantics depend on phase:

- **Before the maker locks** (`accepted`): the order returns to the book
  untouched, taker fields cleared, and the take stops counting against the
  taker's caps entirely.
- **After the maker locks** (`locking`): the listing stays as-is (chain state
  governs the funds) and the order is flagged `released: true`; the maker
  should not commit further funds. The take stops occupying a concurrency slot,
  but still counts against the daily cap (it already cost the maker gas and a
  lockup).

Book-keeping only, so clients may fire and forget it on abandon/finish.

Portable rows instead reveal the committed release preimage:

```jsonc
{
  "releaseSecret": "0x<64 lowercase hex>",
  "intentDigest": "0x<64 lowercase hex>", // before or racing FillV2
}
```

After observing FillV2, use `fillDigest` instead of `intentDigest`. Exactly one
reference is required. A private order also carries `shareToken` and remains on
its origin. The server verifies the commitment, marks the intent or fill
released, and relays public ReleaseV2. A release racing a matching FillV2 also
marks that selected fill released. OrderV2 never reopens; a maker that still
wants to quote signs a fresh order with a fresh nonce.

The reference LP persists an authenticated `released: true` observation as a
sticky safety fact. It never starts or repeats a lock for that fill afterward.
If an earlier lock attempt may have landed, it retains the record and follows
verified on-chain claim or refund state instead of abandoning recovery.

Errors: `404`, `403 invalid taker token` or release preimage, `409` unknown
signed intent/fill reference.

## Made-to-size quotes and requests

A maker in request mode publishes a signed price quote every few seconds. A
page that trusts that maker's signer turns one typed amount into a request, and
the maker answers with a private order that carries exactly those terms. The
book holds quotes and requests in memory only. Neither reaches the orders file,
the federation feed, `/status` or any peer. A restart empties both tables, and
a maker republishes within one tick.

An older book answers `404` on these four paths. A page then shows no swap
card and a maker logs the answer and idles.

### QuoteV2

A quote is a body plus the standard proof envelope (`auth`, as for
`POST /orders/signed`). The body has these fields, in this order:

| Field               | Type    | Meaning                                                                                                       |
| ------------------- | ------- | ------------------------------------------------------------------------------------------------------------- |
| `makerEthAccount`   | string  | The maker's Ethereum account, bare lower-case `0x` form (the signed message spells it `eip155:<chain>:0x...`) |
| `makerQrlAccount`   | string  | The maker's 64-byte Q account; the signer                                                                     |
| `asset`             | string  | `ETH`, `USDC` or `tUSDT`                                                                                      |
| `buyWeiPerUnit`     | string  | QRL wei the maker pays per whole asset unit when the user gives the asset. `"0"` closes this side             |
| `sellWeiPerUnit`    | string  | QRL wei the maker asks per whole asset unit when the user gives QRL. `"0"` closes this side                   |
| `minAssetUnits`     | string  | Smallest order, in the asset's base units                                                                     |
| `maxBuyAssetUnits`  | string  | Largest order right now when the user gives the asset, in base units. A live limit                            |
| `maxSellAssetUnits` | string  | Largest order right now when the user receives the asset, in base units. A live limit                         |
| `orderLifetimeS`    | integer | Life of a made-to-size order in seconds, 180 to 172800                                                        |
| `sponsoredPayout`   | boolean | The maker sends the taker's payout and pays that fee                                                          |

`auth.issuedAt`, `auth.expiresAt` and `auth.nonce` complete the signed message
(`issuedAt`, `expiresAt`, `nonce`), followed by the four deployment fields the
book fills in. The signed type is `QuoteV2`. The book verifies a quote exactly
as it verifies an order proof, and also requires:

- the signature binds to `makerQrlAccount`;
- `asset` is known, and at least one price is nonzero;
- when both prices are nonzero, `buyWeiPerUnit < sellWeiPerUnit`;
- `minAssetUnits` is at least the asset's protocol minimum;
- `issuedAt < expiresAt <= issuedAt + 120`, `expiresAt` is in the future and
  `issuedAt` is at most 30 s ahead of the book's clock;
- unknown fields are refused.

`quoteDigest` is the semantic digest of the signed message, computed as for an
order digest.

### Price arithmetic

`d` is the asset's decimals. All values are integers and rounding favours the
maker. There is no tolerance in basis points.

| The user                      | `direction` | `fromAmount` | `toAmount`  | Fit check                                        | Size limits                                        |
| ----------------------------- | ----------- | ------------ | ----------- | ------------------------------------------------ | -------------------------------------------------- |
| gives the asset, receives QRL | `qrl->eth`  | QRL wei      | asset units | `fromAmount * 10^d <= toAmount * buyWeiPerUnit`  | `minAssetUnits <= toAmount <= maxBuyAssetUnits`    |
| gives QRL, receives the asset | `eth->qrl`  | asset units  | QRL wei     | `toAmount * 10^d >= fromAmount * sellWeiPerUnit` | `minAssetUnits <= fromAmount <= maxSellAssetUnits` |

A closed side fits nothing. The shared vector file `config/protocol-v2-vectors.json`
carries fit cases (`fitCases`) that the book's tests read. The maker kit's
reference arithmetic reads the same cases when it lands.

### SwapRequest

An unsigned JSON object of at most 4096 bytes, with these fields in this order:
`v` (the number 1), `makerQrlAccount`, `quoteDigest`, `direction`, `asset`,
`fromAmount`, `toAmount`, `takerEthAccount` (bare lower-case `0x`),
`takerQrlAccount`, `payout` (`"sponsored"` or `"self"`), `issuedAt`,
`expiresAt` (`issuedAt + 30`) and `nonce` (bytes32). Unknown fields are refused.

Identifiers (sha256 over UTF-8 bytes; `canonical` is `JSON.stringify` of the
array of the thirteen values in the order above, with `v`, `issuedAt` and
`expiresAt` as JSON integers and everything else as strings):

- `requestDigest = "0x" + hex(sha256("QuantaSwap SwapRequest v1\n" + canonical))`
- `orderNonce = "0x" + hex(sha256("QuantaSwap SwapRequest order nonce v1\n" + requestDigest))`
- `shareToken = hex(sha256("QuantaSwap SwapRequest share token v1\n" + requestDigest))`, 64 characters without a prefix
- `orderId` is the OrderV2 id rule over (`makerQrlAccount`, `orderNonce`)

The order the maker signs for a request: `direction`, `asset`, `fromAmount` and
`toAmount` from the request; the maker accounts from the quote; `visibility`
`private` with `allowedTakerEth` and `allowedTakerQrl` set to the request's
taker accounts; no prelock; `issuedAt` equal to the request's `issuedAt`;
`expiresAt` equal to that plus the quote's `orderLifetimeS`; `nonce` equal to
`orderNonce`; `shareTokenCommitment` equal to the commitment of `shareToken`;
`makerTokenCommitment` chosen by the maker.

For these orders the share token is a public locator. Whoever saw the request
during its 30 seconds can derive it and read the order's terms. The control is
the signed taker restriction, which the book and the maker enforce. This is the
one exception to the rule that a share token is a capability.

### `POST /quotes`: publish a quote (maker)

```jsonc
{ "quote": {/* the ten body fields */}, "auth": {/* ProtocolAuth */} }
```

→ `201 {"result": "stored"}`, or `200 {"result": "unchanged"}` when the same
quote is already held. The newest `issuedAt` wins per (signer, asset). A quote
with an older `issuedAt` than the stored one, or a different quote with the same
`issuedAt`, answers `409`. A quote is dropped at its `expiresAt`.

When a newer quote replaces one, the book keeps the older one until its own
`expiresAt` for request matching only: at most 24 per (signer, asset), oldest
dropped first, body and digest without the proof. `GET /quotes` lists only the
newest. A request that names the older quote is checked against that quote.

Bounds: the table holds 16 signer accounts (`503` beyond that) and one source
may hold 2 of them (`429`). A signer already in the table can always update and
add assets. `ORDERBOOK_QUOTE_RESERVED` (comma-separated lower-case Q accounts, at
most 16) names signers whose quotes skip the 16-signer bound. The per-source
bound still applies to them, so a deployment with a house maker lists it in
`ORDERBOOK_QUOTE_RESERVED` and gives it a source of its own. The body cap is
the signed-protocol cap of 32 KiB. The route is mutation-class for rate limits
and uses the taker admission lane, so a flood of takers can delay a quote but
a quote lives at most 120 s (the reference maker uses 90 s) and a maker
republishes every tick.

Errors: `400` (validation), `401` (bad proof), `409`, `413`, `415`, `429`,
`503`.

### `GET /quotes`: read live quotes

→ `200 {"quotes": [{"quote": ..., "auth": ..., "quoteDigest": "0x..."}]}`,
unexpired quotes only, with the same public CORS as `GET /orders`. A page
trusts a quote only when its own proof check passes and the signer is on the
page's list; the book's answer is a transport.

### `POST /requests`: submit a swap request (taker)

```jsonc
{ "request": {/* the thirteen request fields */} }
```

Clients take `issuedAt` from the maker's clock (the newest quote's `issuedAt`
plus the seconds since the page received it). A device clock that is off by
more than 30 s gets a request refused.

→ `201 {"requestDigest": "0x...", "orderId": "<64 hex>"}`. The book refuses
unless the fields are well formed (`400`), `issuedAt` is within 30 s of the
book's clock (`400`), a live quote of `makerQrlAccount` with that `quoteDigest`
exists (`409`), and the amounts lie inside the protocol amount bounds on both sides, the QRL
side included, and a `"sponsored"` payout is refused when the quote says `sponsoredPayout`
is false, then pass the fit check and the size limits of that quote
(`400`). An identical request that is still pending answers `200` with the
same identifiers and spends no slot.

Per source: 1 pending request, 6 per 10 minutes and 20 per 24 hours (`429`).
The table holds 32 pending requests (`503`). A refused request spends nothing
from any of these budgets. Each request is dropped at its `expiresAt`. The body
cap is 4096 bytes. CORS follows the other mutating routes (a configured origin).

### `GET /requests?maker=Q...`: pending requests for one maker

→ `200 {"requests": [{"request": ..., "requestDigest": "0x..."}]}`, oldest
first. The maker polls it every 3 seconds. The answer is public by design: a
request carries no secret beyond what its order will show.

## Error status summary

| Status | Meaning                                                                |
| ------ | ---------------------------------------------------------------------- |
| 400    | Malformed body or field validation failure                             |
| 401    | Signed proof authentication or signed capability-preimage check failed |
| 403    | Missing/wrong maker or taker token                                     |
| 404    | Unknown, malformed or expired order id / unknown route                 |
| 409    | Wrong state, conflicting replay, reused capability, or no terms match  |
| 413    | Body over 4096 bytes, or signed-protocol body over 32 KiB              |
| 415    | POST content type is not `application/json`                            |
| 429    | Rate limit, take caps, or per-maker/per-source open-order cap          |
| 503    | Book full, SSE cap, shutdown, unavailable storage, or refused write    |
| 500    | Unhandled server error                                                 |
