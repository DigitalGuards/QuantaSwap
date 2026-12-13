# Taking orders on QuantaSwap without a browser

Anyone can be a taker in protocol mode. A taker reads the coordination-only
order book, proposes a signed fill, and settles the swap through the on-chain
HTLCs, which have no owner, no pause and no upgrade path. The browser at
[quantaswap.io](https://quantaswap.io) does this interactively. This guide
covers the scripted taker in `marketmaker/`, for bots, aggregators and
arbitrage traders.

Wire-level details for every endpoint used here:
[ORDERBOOK_API.md](ORDERBOOK_API.md). Protocol background:
[ARCHITECTURE.md](ARCHITECTURE.md). The maker side:
[LIQUIDITY_PROVIDERS.md](LIQUIDITY_PROVIDERS.md).

**Testnet only.** QuantaSwap has not completed a real-value deployment review.
Use Sepolia assets and QRL v2.0 RC1 Testnet Quanta until that milestone is
explicitly closed in the project release notes.

## The taker lifecycle

The maker is always the initiator. A taker is always the responder, which is
the safer seat: you fund only after the maker's escrow exists on chain and
verifies against terms the maker signed, and your own escrow refunds to you if
the maker then walks away.

1. **Verify the order locally.** Every open row carries the maker's OrderV2
   proof. The client reconstructs the signed economic body from the row,
   recomputes the digest and the deterministic order id, and checks the
   ML-DSA-87 signature against the maker's full 64-byte QRL account. A row the
   book altered fails this, so nothing downstream trusts the book.
2. **Propose.** Generate a 32-byte release secret, commit it under the
   ReleaseV2 domain, and sign a FillIntentV2 valid for at most 120 seconds.
   The proposal and its secret reach disk before the book sees them, so the
   walk-away path survives a crash. `POST /orders/:id/intents`.
3. **Wait for the maker's terminal FillV2.** The maker selects one proposal
   first-come and publishes a single terminal fill carrying the hashlock and
   both timeouts. The client re-reads the order, authenticates the FillV2 proof
   chain against its own saved proposal, and persists that acknowledgment
   before it will fund anything. A proposal that expires unfilled is replaced
   by a fresh one.
4. **Verify the maker escrow on chain.** Read at the configured confirmation
   depth, the escrow must hold the agreed asset (resolved from the local
   registry this client compiles in), pay your account, hold the exact amount,
   and carry a timeout that outlives your own deadline by at least
   `TAKER_CLAIM_SAFETY_S`. A shallow escrow at the head stays unverified until
   it reaches that depth, and any mismatch ends the take with nothing funded.
5. **Fund your leg.** Escrow the amount you agreed to pay, with the maker as
   recipient and the signed responder timeout. A token leg approves the exact
   amount first, resetting a stale allowance when the asset needs it.
6. **Claim.** The maker's claim of your escrow publishes the preimage. The
   client then claims the maker escrow, which is your payout. A claim that
   lost the race because the maker sponsored it already paid you, so an
   escrow found `Claimed` counts as success.
7. **Or refund.** If the maker never claims, your escrow refunds to you after
   its own on-chain timeout. Walking away costs only gas.
8. **Collect a deferred payout, if there is one.** HTLCv3 keeps a settled swap
   terminal even when the payout cannot be handed over, for example because an
   issuer blocklisted the payee or a recipient contract refuses the transfer.
   The amount is then held as a credit for the address it was owed to, and only
   that address can redirect it. The client detects one after a claim or a
   refund, collects it, and will not report the take settled while value is
   still inside the contract. `status` lists any credit and `withdraw` moves
   it.

   On Sepolia the first USDC payout to an address arrives this way. The
   contract gives the token transfer a gas budget of 100,000. A USDC transfer
   to an address that has never held USDC needs about 132,000, so the claim
   credits the amount and the client collects it by itself. Once the address
   holds USDC a transfer needs about 33,000 and the payout is delivered inside
   the claim. Finding which swap left a credit means walking `eth_getLogs` in
   chunks of `TAKER_LOG_CHUNK_BLOCKS` blocks (default 5000), so the Ethereum
   RPC must answer log queries of at least that many blocks.

Every irreversible step runs through one pure decision function
(`marketmaker/src/taker-policy.ts`) and every piece of recovery material is
written to disk before the send that needs it, so `resume` continues an
interrupted swap without repeating a transaction.

## Install

The taker ships inside the LP kit package, so it shares the chain clients,
signing and state lease with the maker.

```bash
cd marketmaker
npm ci
npm run build
node dist/taker-cli.js --help
```

`npm run taker -- <command>` builds first and forwards the arguments, which is
convenient during development.

## Keys and funding

```bash
npm run init:keys -- ./secrets
```

This prints two public funding addresses and writes only
`secrets/eth-private-key` and `secrets/qrl-hexseed`, both mode `0600`. It
refuses to overwrite either file. Back them up before funding.

Use a dedicated taker key pair. Reusing a maker's keys works, but then one
compromise costs both roles and the two processes compete for the same
nonces.

```bash
cp .env.taker.example .env.taker
# review every endpoint, chain id, HTLC address and safety window
set -a; . ./.env.taker; set +a
```

Fund both printed addresses:

- the leg you pay from needs the amount you intend to escrow, plus native gas
  for the lock and the claim;
- the leg you receive on needs only gas, and often not even that: makers that
  sponsor claims submit your payout claim themselves. Keep a small balance
  anyway so you can always claim and refund on your own.

Testnet sources: QRL v2.0 RC1 Testnet Quanta from the
[ShorScan faucet](https://shorscan.com/faucet) (1 Quanta per claim, once per address and per IP every
24 hours; RC1 test Quanta is scarce, so size trial swaps to match), Sepolia ETH from any public
Sepolia faucet, Sepolia USDC from [faucet.circle.com](https://faucet.circle.com).

## Commands

### `list`

```bash
node dist/taker-cli.js list
node dist/taker-cli.js list --json
```

Open public orders whose maker proof verifies locally. Each line shows the
pair and direction, what you would lock, what you would receive, the price,
the order proof's expiry, the maker account, and whether the maker is present.
Rows without a valid portable proof are counted and skipped, and the summary
reports how many. No keys are needed.

### `quote <orderId>`

```bash
node dist/taker-cli.js quote <orderId> --max-in 250
```

Fetches one order, verifies the maker signature and terms, and prints exactly
what the taker would lock and receive, the price, the maker accounts, the
proof expiry, and the safety windows this client will enforce on the maker's
timeouts. With `--max-in` or `--min-out` it also reports whether the order
sits inside those limits. Read only: it signs nothing and sends nothing, and
needs no keys. Exit status is 1 when the order cannot be taken.

### `take <orderId>`

```bash
node dist/taker-cli.js take <orderId> --max-in 250 --min-out 0.02 --yes
```

Runs the whole swap. It verifies the order, pins the exact terms you were
shown by digest, checks the limits and your funding balances, records the
take, proposes, waits for the maker's FillV2, verifies the maker escrow at
depth, funds your leg, claims when the preimage appears, and refunds if the
maker abandons the swap. It keeps going across passes until the swap reaches
an outcome, so leave it running.

Exit status:

| Code | Meaning |
|---|---|
| 0 | claimed: the swap completed and you were paid |
| 1 | ended without funding, and nothing was sent (a bound, a refusal, a cancellation, an abort) |
| 2 | uneven settlement: one leg claimed and the other refunded, needs an operator |
| 3 | still in flight: an unfinished take, including a run cut short by a failure after something was sent |
| 4 | refunded: your escrow came back to you |
| 5 | released: you walked away before funding |

A transient failure never ends a run: the pass is logged and retried after the
poll interval, and only a long run of consecutive failures stops the command,
with the record left intact for `resume`. Run `resume` under a supervisor as
the backstop.

When a run does stop on an error, the status is 3 for any take that has sent
something or already holds an authenticated fill, so an open escrow is never
reported with the status that means nothing was sent. `resume` follows the same
rule: it returns 3 while any take is still unsettled.

Limits are whole units of the asset on that leg, scaled by that leg's own
decimals: `--max-in 250` means at most 250 QRL when you pay the QRL leg, and
`--min-out 0.02` means at least 0.02 ETH when you receive the Ethereum leg.
A limit at or below zero is refused, since it would remove the bound it was
meant to add.

### `resume` and `status`

```bash
node dist/taker-cli.js status
node dist/taker-cli.js resume
```

`status` lists every take in flight with its phase, hashlock and deadline,
then the settled ones from the local history (outcome, amounts, transaction
hashes, when they settled), then any deferred payout the contract is still
holding for you or for the maker. It takes no lease and writes nothing, so it
works while a take is running. The credit lines are a chain read, so a failure
there is reported without hiding the rest of the report.

`resume` drives every unsettled take to an outcome, which is what a supervisor
should run after a crash. It works through takes by their nearest on-chain
deadline, closest first, and re-sorts once a round has spent a transaction
wait, so one slow book or chain call cannot eat another take's claim window.
`resume --once` makes a single pass over each take instead, for cron-style
operation. Both read the same durable state file the swap loop writes.

A settled take appears once, under the settled list. An uneven settlement is
flagged there for attention and keeps its record. Any entry this build cannot
read is reported as a warning with its order id, and the rest keep working: a
reporting session never lets one unreadable record hide the others, while every
session that can write still refuses the file outright.

### `withdraw`

```bash
node dist/taker-cli.js withdraw
node dist/taker-cli.js withdraw <orderId> --to 0x...
```

Moves a deferred payout. `status` shows one whenever a settlement could not
hand over the funds: the swap is final either way, the credit is fully backed,
and nobody else can redirect it.

- Your own credit goes to `--to`, or to your own address when that is left out.
  This is the recovery path when it is your own address the payout cannot
  reach: name one that can be paid. The two legs use different address
  formats, so one `--to` applies only to the leg that can encode it; a credit
  on the other leg is reported and left in place, ready for a second run. Only
  the wallet that holds a credit can name a destination for it, because
  `withdraw` reads `msg.sender`.
- A credit owed to the maker on the leg you funded is delivered to the maker
  itself. That call takes no destination, so it can pay nobody else, and it
  costs you only gas.

With no order id it works through every recorded take. One credit that will not
move is reported and the rest still go, and the command exits nonzero when
anything was left behind. `--dry-run` prints what it would move and sends
nothing.

The swap loop also does this on its own: `resume` collects your credits without
being asked, and `withdraw` exists for the case where you want another
destination, or where you want to finish the maker's payout for them.

### `release <orderId>`

```bash
node dist/taker-cli.js release <orderId>
```

Reveals the committed release secret so the maker stops waiting and can quote
again. Only meaningful before you funded anything; after that the chain
governs, and the refund path applies.

## Safety flags

| Flag | Effect |
|---|---|
| `--dry-run` | Prints the action each step would take and sends nothing, signs nothing and writes no state. It also takes no lease, so it leaves no lock file behind. Available on `take`, `resume` and `release`. |
| `--yes` | Skips the interactive confirmation before the first funding decision. Required for non-interactive runs, which otherwise refuse to start. |
| `--max-in <amount>` | Refuses the take when the order asks for more than this on the leg you pay. |
| `--min-out <amount>` | Refuses the take when the order pays less than this on the leg you receive. |
| `--once` | A single pass, for cron-style operation. |
| `--json` | Machine-readable output for `list`, `quote` and `status`. |

If your own escrow ends up on chain with terms that do not match the swap, for
example after a partial failure, the take is kept: the funds are yours, and the
record waits for that escrow's timeout so it can refund them.

Independent of any flag, this client refuses to fund when the maker escrow
mismatches in any field, when its timeout leaves less than
`TAKER_CLAIM_SAFETY_S` beyond your own deadline, when the escrow is only
visible at the head before reaching `TAKER_CONFIRMATIONS` depth, when your own
deadline is within `TAKER_LOCK_RUNWAY_S`, and when the order, the proposal or
the fill was released, cancelled or contradicted by conflicting maker
messages.

Two configuration rules follow from that. `TAKER_CLAIM_SAFETY_S` must exceed
`TAKER_TX_TIMEOUT_MS / 1000` plus 60 seconds, which is the margin where a
claim can no longer be expected to mine; the taker refuses to start otherwise,
because a verified escrow would leave no window it could claim in.
`TAKER_MIN_ORDER_RUNWAY_S` bounds how fresh an order proof must be before this
client proposes against it, and the default is arithmetic. A maker answers with
a FillV2 whose response window is at least 60 seconds, and that window has to
end inside the order proof's own validity. So a proposal is answerable only
while `expiresAt - now >= 60 + (the maker's own latency)`. The staging maker
ticks about every 5 seconds, so the 90 second default leaves 60 seconds for the
window and about 30 seconds of maker latency. Below roughly 70 seconds this
client would sign proposals no maker could legally answer; above the live proof
lifetime, which is 300 seconds on the first-party staging book, it refuses the
whole book.

One leftover to know about on a token leg: a take approves the exact escrow
amount before locking. If the take is then refused or aborted between the
approval and the escrow, that allowance stays on the token contract. Only the
HTLC can spend it, and only for an escrow you fund, so nothing is lost; set it
to zero yourself if you want a clean allowance.

## State, recovery and single ownership

`TAKER_STATE_FILE` (default `./data/taker-state.json`) holds release secrets
and the exact signed proofs a retry needs. It is written `0600` and atomically,
and it must be treated as a secret. Every record is bound to both chain ids
and both HTLC addresses, and every proof is cryptographically re-verified when
the file is read: a record this build cannot authenticate stops the run, and
nothing on disk is reinterpreted.

One active process per state file. The taker takes the same exclusive lease the
maker uses (`<state file>.lock`), so a second process on the same file fails
closed while the first one runs. A record is also bound to the accounts that
created it, so a process holding different keys refuses the file outright and
never funds a swap that pays someone else. Give each instance its own file and
keys.

Never delete the state file, replace it, or change the chain and HTLC identity
while a take may be open, locked, claimable or refundable. Settle first, with
`status` reporting nothing unsettled.

## Moving to a new HTLC deployment

The state file records the chains and HTLC addresses its takes settle on, and
every writing command refuses to run against a file from another deployment.
So, in order: run `resume` until `status` reports nothing in flight, run
`withdraw` until it reports no deferred payouts, then move the state file aside
(or point `TAKER_STATE_FILE` at a new path) before running against the new
profile. Keep the old file as recovery material. Every signing session reads
`deliveryGasPolicy()` on both legs before it can send, so a command that starts
cleanly has already confirmed the addresses.

A take that was started before a cutover settles under the release that created
it, because that is the configuration that knows its contracts.

## Container use

The published LP image carries the taker as a second entry point, so no extra
image or release workflow is involved:

```bash
docker run --rm \
  -e TAKER_ORDERBOOK_URL=https://dev.quantaswap.io/api \
  ghcr.io/digitalguards/quantaswap-marketmaker@sha256:<digest> \
  node dist/taker-cli.js list
```

A real `take` additionally needs the two secret files mounted read-only and a
persistent volume for `TAKER_STATE_FILE`, exactly like the maker's state
volume. Verify the image digest, signature and attestation first
([marketmaker/README.md](../marketmaker/README.md)).

## Writing your own taker

The API is small and the client modules are compact references:

- `marketmaker/src/taker-proofs.ts`: parse and authenticate an untrusted row,
  a maker FillV2 and a maker CancelV2.
- `marketmaker/src/taker-policy.ts`: the pure decision core, including the
  escrow verification rules and the funding refusals.
- `marketmaker/src/taker-orderbook.ts`: the three taker routes over the shared
  transport.
- `frontend/src/components/signedOrderFlow.ts` and
  `frontend/src/lib/swapMachine.ts`: the browser taker's equivalents.

The rules that matter, whatever you build: verify the maker proof yourself,
resolve asset symbols against your own registry, read counterparty escrow at a
confirmation depth you chose, gate every claim on the escrow's own on-chain
timeout, and persist recovery material before each
send.
