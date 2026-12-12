# OrderRegistry

`contracts/hyperion/OrderRegistry.hyp` is an ownerless publication layer for
portable QuantaSwap orders. It takes over the parts of the order book server
that decide which orders exist: publishing, cancelling, and allowing one fill
per order. It does nothing else. The HTLCs stay the only settlement authority.
The registry holds no funds, calls no other contract and cannot move value.

Status: stage 1 of moving discovery off the book server. The contract, its
tests and a live smoke exist. Clients do not read it yet. Its only deployment is
on chain 3151910, the network before the QRL v2.0 RC1 Testnet. RC1 has none yet.

## Model

- **Namespaces.** Every record is keyed by `(maker, orderId)`, where `maker` is
  the caller. Nobody can post, cancel or fill inside another maker's namespace,
  so an order id cannot be taken over.
- **Opaque payloads.** `order`, `intent` and `fill` are the canonical OrderV2,
  FillIntentV2 and FillV2 bytes. They are stored only in event logs. Clients
  decode and verify them the way the book server does, and ignore a record
  whose payload names a maker account other than the poster, or whose derived
  id differs from `orderId`.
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
| `intent(maker, orderId, intentId, expiresAt, intent)` | taker | no state change; requires an Open, unexpired order; `IntentPosted` |
| `fill(orderId, intentId, taker, hashlock, fill)` | maker | None or unexpired Open -> Filled; `OrderFilled` names the taker and binds the hashlock |
| `announce(expiresAt, endpoint)` | maker | `MakerEndpoint`: where the maker answers quote requests; the newest per maker wins |
| `statusOf(maker, orderId)`, `isLive(maker, orderId)` | anyone | views |

An intent is a proposal only, and intent ids are not unique: anyone can post
an intent with any id. The maker accepts by calling `fill`, which names the
taker, and then locking its HTLC leg to that taker; the taker locks only after
it sees both. `fill` does not require an on-chain intent (intents may reach the
maker off-chain), so readers take the counterparty from the fill's `taker`.
For an order id never posted here the contract cannot check expiry; readers
check it from the signed order. The maker
re-checks its price at fill time, so a resting order that is a block or two
old gives takers no free option.

## Gas (QRL test network, chain 3151910)

From `scripts/smoke-registry-qrl.js`: post with an 800-byte order 68,574;
intent with 600 bytes 46,479; fill with 700 bytes 51,843; cancel 28,992;
announce 26,469; deployment 570,196.

## Tests

- `npm run test:registry`: the EVM artifact on a throwaway anvil (status
  machine, namespaces, expiry, payload bounds, events, no value accepted).
- `scripts/abi-guards.js` pins the registry's address-taking functions for the
  QRL target.
- `QRL_RPC_URL=<url> node scripts/smoke-registry-qrl.js [<address>] --seed-file <path>`:
  deploys (when no address is given) and drives every call on the QRL network,
  finding each event by its 64-byte topics. It also reads the record through
  accounts that share only the poster's low 20, low 32 or high 32 bytes, which
  must see nothing (no truncated 64-byte keys).
