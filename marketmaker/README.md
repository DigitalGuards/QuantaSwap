# QuantaSwap self-hosted LP kit

This package runs the reference QuantaSwap protocol-mode market maker with
operator-owned wallets and inventory. It uses the same public order-book and
HTLC protocol as the browser maker. It does not grant an operator any protocol
privilege, custody user funds, or share keys with another LP.

It also ships the scripted taker (`npm run taker`), the other seat at the same
protocol: it verifies maker orders locally, proposes signed fills, and settles
swaps end to end without a browser. Full guide:
[`../docs/TAKERS.md`](../docs/TAKERS.md); configuration reference:
[`.env.taker.example`](.env.taker.example).

**Testnet only.** QuantaSwap has not completed a real-value deployment review.
Use only Sepolia ETH/tokens and QRL v2.0 RC1 Testnet Quanta until that milestone is
explicitly closed in the project release notes.

## Quote admission and retained proofs

New quotes expire after five minutes by default. Enabling registry posting
raises the default to ten minutes or longer, depending on confirmation and
refresh settings. `MM_ORDER_LIFETIME_S` takes an integer from 180 through
1800 seconds. Existing signed records keep their original expiry.
The maker durably accounts for each quote through the book's cancellation grace
and for filled orders through their recovery retention horizon. A local budget
of 60 retained records leaves headroom below the book's unchanged 64-record
public, maker, and source limits. Fast price moves can temporarily thin quoted
depth until retained records expire. Cancellation, claim, and refund handling
continue throughout admission pressure.

A fill needs at least 60 s of signed order life, so the ladder replaces a rung
before its expiry. Once a rung has less than `MM_ORDER_REFRESH_LEAD_S` seconds
plus one tick (`MM_TICK_MS`) of signed life left and no taker proposal is
waiting, the maker publishes a signed cancellation for it, and the refill of
the same tick reposts the level under its usual checks, as after a reprice. A
proposal already on the book is served first, and a rung with a selected
proposal or a fill is never replaced. The extra tick covers a tick that is
skipped while the previous one still runs. The lead defaults to 90 and must be
an integer from 60 plus one tick (75 at the default 15 s tick) through
`MM_ORDER_LIFETIME_S` minus 60 minus one tick, so a take served two ticks after
the last check still finds 60 s. A cancelled rung stays retained until its
signed expiry plus the 300 s grace, and its replacement is one more retained
record: at the defaults a listing holds up to four retained records at a time.
The maker refuses to start when this turnover alone could fill the budget of
60: the number of listings (both directions, `MM_ORDERS_PER_LEVEL` times the
orders per direction of each asset) times
`floor((lifetime + 300) / (lifetime - lead - tick + 1)) + 1` must stay at or
below 60. Fills and reprices add records beyond that and wait on the budget as
before.

Rate limits and unavailable create responses use a shared bounded retry delay.
Retries reuse the exact persisted order proof and capability. `/health` includes
sanitized `quoteAdmission` state; upstream admission backoff reports degraded
health, while a normal local retention wait is visible as `waiting-retention`.
The ledger is part of the atomic state file and survives restarts and terminal
order cleanup. Preserve it with the rest of the recovery state. Upgrading an
existing state file cannot erase already retained book artifacts or shorten
their signed validity. A saturated existing identity may need to wait for its
previous proofs to expire.

The maker reads existing version-1 state and writes version 2 with its admission
ledger on the next normal save. Older binaries refuse version 2. Preserve a
pre-upgrade backup and settle any newer swaps before a deliberate rollback;
never strip the ledger or relabel recovery state to make a downgrade load.

## What the kit provides

- a multi-stage image built from a digest-pinned Node base and `npm ci` lockfile;
- a non-root, read-only runtime with all Linux capabilities dropped;
- independent ETH and QRL wallet generation without printing either secret;
- read-only secret mounts, with no secrets baked into the image;
- a persistent, deployment-bound state volume for swap recovery;
- portable OrderV2 listings plus deterministic verification and selection of
  short-lived taker FillIntentV2 proofs;
- crash-safe persistence of the exact FillV2 or CancelV2 terminal proof before
  publication, with no order reopening after either decision;
- exact authentication of create, fill, cancel, and recovery responses before
  funding or deleting state, plus a durable FillV2 acknowledgment and sticky
  release observation;
- an exclusive process lease bound to the state path, deployment fingerprint,
  and operator accounts;
- automatic collection of HTLCv3 payout credits, and a permissionless push of a
  credited taker payout under the sponsor policy, both behind the same decision
  core, persisted send markers and retry spacing as claim and refund;
- a localhost-only health endpoint that reports progress without addresses,
  balances, endpoint URLs, order ids, raw errors, or key material.

The portable coordination layer changes no pricing, reserve, confirmation, or
on-chain swap decision behavior. It replaces mirror-local accept tokens for new
listings with independently verifiable ML-DSA-87 protocol messages.
The headless kit publishes public signed orders only. It creates each raw maker
capability before signing, commits its domain-separated SHA-256 digest inside
OrderV2, and persists the raw capability with the proof before the first POST.
An uncertain create can retry the exact request without minting a new order or
losing administrative access. The ladder maker signs public orders only. The
private, taker-restricted orders of the request mode below are the one other
kind the kit signs.

For raw maker token `m`, serialized as 64 lowercase hex characters without
`0x`, the signed field is:

```text
makerTokenCommitment = sha256(
  UTF8("QuantaSwap Maker capability V2\0") || m as 32 raw bytes
)
```

The kit signs the public-order zero value for `shareTokenCommitment`. It writes
the complete `{order, auth, makerToken}` create envelope to mode-0600 state
before transport. An exact retry receives the existing authenticated OrderV2
and the same raw maker token it supplied again. The mirror keeps only the signed
commitment. The raw token never enters federation or kit logs.

## HTLCv3 payout credits

The deployment this kit settles against is HTLCv3 (issue #47). A settlement
whose delivery cannot go through stays terminal and leaves the amount as a
credit owned by the payee, so `Claimed` no longer means the recipient holds the
funds. What that changes for an operator:

- **Nothing to run by hand.** Every tick reads `creditOf` for the maker on the
  leg that pays it and for the taker on the leg it funded. Its own credit is
  withdrawn to its own address; a credited taker payout is pushed to the taker
  with `pushCredit`, which takes no destination and can pay nobody else. An
  order is never retired while a credit it is responsible for is outstanding,
  and a credit read that failed is not treated as a zero balance.
- **`MM_SPONSOR_CLAIMS` covers the credit path too.** With sponsorship off, the
  maker collects only its own credits and leaves the taker's to the taker.
- **Every settlement carries the published gas buffer**
  (`estimateGas + 250000`, from `deliveryGasPolicy()`), because a bare estimate
  lands on the cheaper credit path and defers a payout that would have gone
  through. The daemon reads that policy on both legs at startup and refuses to
  run against a contract publishing anything else, which also means a
  configuration pointing at the wrong HTLC generation fails at boot.
- **A token can still immobilise its own credit.** A gas-burning or
  permanently blocking token leaves the credit conserved and accounted but
  undeliverable. See `docs/audit/HTLCV3_SCOPE.md` A16.

### Moving this maker to a new HTLC deployment

The state file records which deployment its records settle on, and the daemon
refuses to start against one from another deployment, empty or not. The
procedure, in order:

1. `MM_DRAIN=true` and restart. Wait for `managedOrders` to read 0 and
   `strandedCredits` to read 0 in the health snapshot. A parked credit is a
   payout the maker gave up moving: collect it under the current configuration
   first, because the new profile will not see that record.
2. Stop the maker.
3. Move the state file aside, or point `MM_STATE_FILE` at a new path. Keep the
   old file: it is the recovery material if something turns out unfinished.
4. Deploy the new profile and start. The boot check reads
   `deliveryGasPolicy()` on both legs and refuses to run against a contract
   that publishes anything else, so a clean boot confirms the addresses.

Existing locks always settle on their original contracts. Nothing migrates.

### Clearing a parked payout credit

A credit the contract has refused five times, over at least a day, is parked:
the maker stops trying, the order retires so it stops holding a listing slot,
and the entry is written into the state file, where it outlives that order. Both
kinds are listed by name in the log at every start and re-read once an hour with
no sends. The two kinds are not the same problem:

| Owner | What it is | Health field | Gates a drain |
|---|---|---|---|
| `maker` | this maker's own payout | `strandedCredits` | yes |
| `counterparty` | a courtesy push to a taker's address that refused the payout | `parkedCounterpartyCredits` | no |

**A maker-owned credit is collected.** Read the log line: it names the order,
the leg, the amount at parking time and when it was parked. Then move the
balance from the credited account with `withdrawAll(token, to)`, choosing any
destination that can be paid. Within the hour the entry drops itself, because
its balance reads zero, and `strandedCredits` falls with it. Nothing else has to
be edited.

**A counterparty-owned credit may never clear.** `pushCredit` can only ever pay
the address that owns the credit, so if that address cannot receive, no action by
this maker or by its operator moves it. The taker can still collect it
themselves at any time. It is reported and it never gates a drain; dismiss it
when you want it to stop being reported:

```bash
# with the maker stopped: this takes the same exclusive state lease
npm run credits -- list
npm run credits -- dismiss <key from the list>
```

`dismiss` refuses a maker-owned credit, because forgetting that one would erase
the only local record of where this maker's own money is. It prints exactly what
it removed, and the funds stay in the HTLC ledger for their owner.

A parked credit is conserved the whole time. It is off the maker's hands, and it
is not lost.

## QRL network compatibility gate

The QRL v2.0 RC1 Testnet uses chain ID `32382`, 64-byte Q-prefixed addresses,
64-byte Keccak-512 block and transaction hashes, and `@theqrl/web3` 6.0.0. Its
exact block 0 hash and the HTLC addresses are pinned in
`config/protocol-v2.json`. RPC reads and signing verify the network identity.
Balances from the previous test network do not carry over: fund the maker's
addresses on chain 32382 with testnet inventory. The HTLCv3 address on RC1 is the
same as on chain 3151910, so `MM_QRL_HTLC` needs no change, but the state file
still belongs to the previous network by its chain id and block 0: move it as
in "Moving this maker to a new HTLC deployment" above. An `MM_QRL_CHAIN_ID` or
`MM_QRL_RPC_URL` that still names chain 3151910 stops the daemon at boot.

**Updating from 0.5.0 to 0.6.0.** LP kit 0.6.0 serves the QRL v2.0 RC1 Testnet
(chain 32382), and 0.5.0 serves the QRL 2.0 test network with 512-bit hashes
(chain 3151910). A 0.5.0 state volume belongs to the 512-bit network, and 0.6.0
refuses it at boot. Drain the 0.5.0 maker with `MM_DRAIN=true` until its health
shows `managedOrders` 0 and `strandedCredits` 0, and collect any parked payout
credit under the 0.5.0 config first (see "Moving this maker to a new HTLC
deployment" above): the 0.6.0 profile will not see it. Keep the old volume as
the recovery copy, and start
0.6.0 on fresh state: set `LP_STATE_VOLUME` to a new name. In `.env`, point
`MM_QRL_RPC_URL` at a chain 32382 endpoint (the default is
`https://qrlwallet.com/api/qrl-rpc/rc1`) and remove any `MM_QRL_CHAIN_ID`
override that names 3151910. The same keys give the same addresses, but their
RC1 balances start at zero: fund them on RC1 before the maker can quote.

Portable V2 uses canonical, deployment-bound message bytes through SDK 5 message
signing. Legacy V1 proofs and deployment-bound recovery state are rejected.
Drain an old maker and preserve its original recovery environment before starting
with fresh state. Existing locks must settle on their original contracts.
If your environment pins `MM_ETH_HTLC` / `MM_QRL_HTLC`, point them at the new
contracts (or remove them) before starting the new profile; a pin naming another
contract stops the daemon at boot.
Build the container from the repository root context through the provided Compose
file; both Node packages require the sibling `config/protocol-v2.json` at runtime.

## Prerequisites

- Docker Engine with Compose 2.24 or newer;
- Node.js 22.22 or newer for the one-time key bootstrap;
- reachable order-book, Ethereum RPC, and QRL RPC endpoints;
- independent testnet capital for both legs and gas (see "Funding" below);
- for release verification: cosign 3.0 or newer and GitHub CLI 2.49 or newer.

Use RPC endpoints you trust. Claim simulation necessarily discloses a preimage
to the configured RPC immediately before broadcast. The order book remains a
coordination service and must never be trusted as proof of on-chain state.

### Funding

With the defaults (ETH pair only, two rungs per direction, 0.02 ETH rung-0
size, rung n sized n+1 times), quoting the full ladder in both directions needs
about 0.11 Sepolia ETH (0.06 listed plus the 0.05 gas reserve) and the QRL
value of 0.06 ETH plus the 5 Quanta reserve (roughly 60 Quanta at 900 QRL/ETH,
the December 2026 rate). A
smaller trial profile such as `MM_ORDERS_PER_DIRECTION=1` with
`MM_ETH_ORDER_WEI=5000000000000000` (0.005 ETH) needs about 0.055 ETH and
10 Quanta. The maker logs one line per pair and direction when inventory or gas
keeps a rung unlisted, and another when quoting resumes.

Testnet sources: QRL v2.0 RC1 Testnet Quanta from the
[ShorScan faucet](https://shorscan.com/faucet), Sepolia ETH from any public
Sepolia faucet, and Sepolia USDC from [faucet.circle.com](https://faucet.circle.com).
RC1 test Quanta is scarce: the faucet gives 1 Quanta per claim, once per
address and per IP every 24 hours, so the trial profile (about 10 Quanta) takes
about ten days from one faucet and the default ladder far longer. Start with
the trial profile, and ask in the QRL Discord's testnet channel if you need
more for a maker.

## Verified image releases

Maintainers publish `linux/amd64` and `linux/arm64` images to
`ghcr.io/digitalguards/quantaswap-marketmaker` from exact
`marketmaker-vMAJOR.MINOR.PATCH` tags. The tag must match the version in
`package.json`, and its commit must already be reachable from `dev`. The release
workflow reruns the locked tests and dependency audit before publishing. It
attaches an SBOM and maximum-mode build provenance, creates a GitHub artifact
attestation, and signs the immutable image digest with Sigstore keyless signing.

Each release tag `marketmaker-vX.Y.Z` is also published as the image tag
`X.Y.Z`. Resolve it to a digest once, then verify that digest against the exact
release tag you chose. Pinning the full tag identity rejects a validly signed
older release presented under a newer name. Releases are signed with cosign 3
and carry OCI 1.1 referrer bundles: cosign 2.x reports `no signatures found`,
and `gh attestation` needs GitHub CLI 2.49 or newer.

```bash
release=0.6.0
image=ghcr.io/digitalguards/quantaswap-marketmaker
identity="https://github.com/DigitalGuards/QuantaSwap/.github/workflows/marketmaker-release.yml@refs/tags/marketmaker-v${release}"
issuer=https://token.actions.githubusercontent.com
docker pull "$image:$release"
digest=$(docker image inspect "$image:$release" \
  --format '{{index .RepoDigests 0}}' | cut -d@ -f2)
cosign verify --certificate-identity "$identity" \
  --certificate-oidc-issuer "$issuer" "$image@$digest" >/dev/null
gh attestation verify "oci://$image@$digest" --repo DigitalGuards/QuantaSwap
echo "$image@$digest"
```

Use the printed `ghcr.io/digitalguards/quantaswap-marketmaker@sha256:<digest>`
reference wherever this guide asks for the digest.

The local Compose file builds from source by default. After reviewing the
release digest, signature identity, attestation, SBOM, and migration notes,
run the published image with the release overlay, which drops the local build:

```bash
LP_IMAGE=ghcr.io/digitalguards/quantaswap-marketmaker@sha256:<digest> \
  docker compose -f compose.yaml -f compose.release.yaml up -d
```

### Compose variables

| Variable | Default | Purpose |
|---|---|---|
| `LP_IMAGE` | (required by `compose.release.yaml`) | Verified release image, pinned by digest |
| `LP_KIT_VERSION` | `local` | Tag for a locally built image |
| `LP_COMPOSE_PROJECT` | `quantaswap-lp` | Compose project name; set per instance |
| `LP_STATE_VOLUME` | `quantaswap-lp-state` | Named volume holding recovery state; one per instance |
| `LP_HEALTH_PORT` | `8092` | Host loopback port for `/health` |

## First boot

Run these commands from `marketmaker/` at a reviewed release tag or commit:

```bash
npm ci
npm run init:keys -- ./secrets
cp .env.example .env
```

The initializer prints the two public funding addresses and writes only these
untracked files:

- `secrets/eth-private-key`, mode `0600`;
- `secrets/qrl-hexseed`, mode `0600`.

It refuses to overwrite either file. Back them up before funding the addresses.
A QRL seed written by hand, in the file or in `MM_QRL_HEXSEED`, may use the bare
102-digit hex or a `0x` or `0X` prefix; the maker signs with the lowercase `0x`
spelling that `@theqrl/web3` requires.
Edit `.env` and review every endpoint, chain id, HTLC address, asset, reserve,
order size, price source, and timeout. The example points to the current public
testnet services, but an independent operator should use RPC infrastructure it
controls or independently trusts. `MM_ORDERBOOK_URL` defaults to the public
book at `https://quantaswap.io/api`; for a dry run, point it at the staging book
`https://dev.quantaswap.io/api` first.

Fund the printed addresses with testnet inventory and gas, then start:

```bash
docker compose build --pull
docker compose up -d
docker compose ps
curl --fail http://127.0.0.1:8092/health
docker compose logs --tail=100 marketmaker
```

The endpoint returns `503` while starting or degraded and `200` after chain-id
verification and a clean completed tick. With registry posting on, it is also
degraded while the order book does not answer (`bookUnavailable: true`); the
tick error counts keep their meaning. Docker marks the container unhealthy
after repeated failed checks, but Compose does not restart it merely for being
unhealthy. Inspect the logs and recovery state before intervening.

### Single active process

Run one active process for each state volume and wallet pair. The maker creates
a mode-0600 `state.json.lock` lease before it reads recovery state. It records
the deployment and account identity digest, Linux boot id, PID, process start
time, PID namespace, and a random lease id. A live holder makes a second process
fail closed; a stale main lease from a crash or reboot is atomically replaced
while a separate recovery guard is held. A recovery guard whose creator is
provably gone is taken over the same way, so a kill during acquisition cannot
block every later start. Shutdown removes only the lease id it acquired, so it
cannot delete a newer holder's file. Use distinct volumes and keys for
distinct LP instances.

A holder in another PID namespace, which is what a second container on the same
state volume looks like, is judged by the lease heartbeat alone. Its PID and
process start time carry no meaning outside its own namespace. The running maker
refreshes the lease file's timestamp every 10 s, and every observer treats the
lease as live for 90 s after the last refresh. That gives three properties:

- a second container on one state volume fails closed while the first one runs,
  with a refusal that names the situation;
- after a container crashes, is killed, or the host reboots, its replacement
  waits for the heartbeat to expire and then takes the lease over
  automatically. Startup refuses during that window, so keep a restart policy on
  the container or supervisor. With Compose `restart: unless-stopped`, the
  restart backoff adds to the 90 s heartbeat lifetime, so unattended recovery
  takes up to roughly two minutes;
- a maker that loses the lease refuses every further state write, logs which
  case occurred, and exits non-zero so its supervisor restarts it. It also stops
  writing when a beat cannot read or stamp the lease file for long enough that a
  peer would see its heartbeat expire. A single unreadable moment only defers
  the one write it blocked, and the next tick retries it.

One consequence of exiting on a lock file that stayed unreadable: shutdown
cannot prove the file is still its own, so it leaves the file in place. The
restart then waits out the 90 s heartbeat lifetime before it can take the lease
over. Fix the underlying storage problem, or remove the file by hand after
confirming no maker runs on that volume.

This covers containers on **one host**, which share a clock and a kernel boot id.
A state volume shared between machines is not supported: the heartbeat comparison
is only as good as the two clocks agreeing, and no part of this design
coordinates across hosts. Give each machine its own volume and keys.

A lease record written before this change carries no PID namespace and keeps the
original PID-based semantics, which is correct for a single-host deployment.
Restart such a maker once so it writes the current record format.

**Recovery guards.** `state.json.lock.recovery` exists for milliseconds while a
starter replaces a stale lease. A hard kill in that window leaves it behind, and
the next start takes it over by itself once its creator is provably gone. Two
thresholds decide that, because only one of the two cases can read a process id:
a guard from this host and PID namespace is judged by its creator's process id
and a dead creator is taken over at once, and a guard from another PID namespace,
which is another container, is judged by its age with a 10 minute threshold. A
guard covers a handful of file operations and is never refreshed, so no live
starter produces one that old. Startup refuses with
`state lease ... remained contended` only while a guard keeps looking live, which
means a genuinely running starter, a guard from another container younger than 10
minutes, or a half-written guard record. Confirm no market maker process runs on
that state volume (`docker compose ps`, and check any other supervisor sharing
the volume), then remove `state.json.lock.recovery` by hand, leave
`state.json.lock` in place, and start the maker again. Orphaned
`state.json.lock.next.*` staging files are swept automatically once they are
older than the heartbeat lifetime.

**Accepted residual: a guard taken over twice.** Installing a taken-over lease is
a rename followed by a read that confirms the record, and those are two
operations. POSIX offers no compare-and-delete on a file, and `flock` needs a
native addon this kit deliberately does not carry, so the confirming read narrows
this window without closing it. Two starters in different containers can
therefore both return from acquisition if, and only if, one of them stalls inside
the guard window for longer than the 10 minute guard threshold and the other
interleaves its own rename and confirmation exactly inside that stall. The
consequence is bounded: every state write verifies ownership again, and each
holder refreshes a heartbeat the other reads, so the loser exits non-zero at or
before its first write and the winner keeps the state. The 10 minute threshold
puts the precondition at the level of a machine fault, far past ordinary
scheduling latency.

## State and recovery

The named volume `quantaswap-lp-state` contains `state.json`. That file can hold
live origin capability preimages, unrevealed swap preimages, selected taker
proofs, and the exact maker-signed OrderV2, FillV2, or CancelV2 artifacts needed
for safe retry. Treat it as a secret. Every record is bound to both chain ids
and both HTLC addresses. Protocol proofs are cryptographically reverified during
hydration, and a mismatch is refused without modifying the file.
If an atomic state rename succeeds and the following directory sync fails, the
state object becomes permanently poisoned and the process exits. This prevents
the running process from rolling memory back after the new file may have become
durable.

Order-book responses are also authenticated against this state. The maker
requires the exact OrderV2, selected FillIntentV2, FillV2 or CancelV2, semantic
digests, expected terminal status, and no equivocation evidence. A malformed or
contradictory success response blocks funding and leaves recovery state intact.

For portable fills, the kit persists `fillAcknowledged` only after authenticating
the exact locking response. The state write completes before the live decision
object changes, and its first on-chain lock requires that acknowledgment. An
unacknowledged local FillV2 proof does not grant funding authority. An
authenticated release observation is persisted as a sticky fact and
permanently blocks a new or repeated lock for that fill.

If the book becomes unavailable, the kit proceeds with chain settlement only
after a durable fill acknowledgment, a persisted lock attempt, or observed
exposure on either HTLC leg. Claim and refund remain driven by verified chain
state. Once a lock send has been attempted, the record is never automatically
abandoned because the current read says `None` or a timeout passed. A release
after possible exposure prevents re-locking while preserving claim and refund
recovery.

Never delete the volume, replace `state.json`, regenerate wallets, or change the
chain/HTLC identity while an order may be open, locked, claimable, or refundable.
To update the image safely:

1. set `MM_DRAIN=true` in `.env` and apply it with `docker compose up -d`;
2. keep the service online until `/health` reports `"draining":true` and
   `"managedOrders":0`; this cancels unfunded listings while continuing every
   accepted or locking swap through settlement or refund;
3. stop the service with `docker compose stop marketmaker`;
4. back up the wallet secret files and the state volume to encrypted storage;
5. build the reviewed new tag, run its tests, and start it with the same secrets,
   state volume, and deployment identity;
6. confirm `/health`, logs, balances, and open orders, then set `MM_DRAIN=false`
   when the operator deliberately wants to quote again.

For a state snapshot while stopped:

```bash
mkdir -p ./backups
docker compose cp marketmaker:/var/lib/quantaswap-marketmaker/state.json ./backups/state.json
```

Encrypt that snapshot and `secrets/` to your own GPG recipient in a private
backup location. Do not commit the encrypted artifacts to this source repository
unless repository access, key rotation, retention, and recovery have been
deliberately designed for that purpose. Test a restore with testnet-only funds
before relying on the backup.

## Request mode (made-to-size swaps)

`MM_REQUEST_MODE=true` turns an instance into a request maker. It posts no
ladder. Each tick it signs a quote per asset (its price on both sides and live
size limits, valid for 90 seconds) and posts it to the order book. A page that
lists this instance's QRL account among its trusted quote signers turns one
typed amount into a request. Every 3 seconds the maker reads the requests
addressed to it, runs each through the pure policy in `src/request-policy.ts`,
and for an accepted one signs a private order that carries exactly the amounts
of the request and names the requester's two accounts. From there the order runs
through the same lifecycle as a ladder order: fill, lock, depth-verified claim,
sponsored payout, refund. Every irreversible action still flows through
`decide()`; request mode adds no way to move funds.

What the policy checks before it signs (each refusal has its own reason code,
which the log and the health endpoint report, with no account or order id):

- the request's quote is one this process published, unexpired or expired less
  than 30 seconds ago, and the amounts fit that quote's price and limits;
- swaps in flight and unanswered orders are under their caps, the hour and day
  budgets hold, the retained rows are under the bound;
- inventory above the floors covers the order and the fee reserves are intact;
- the requester's pay balance covers what it pays and a fee balance is left (a
  failed read means no order);
- the requester's QRL account is outside the cooldown list and has no swap in
  flight with this maker;
- a sponsored payout is answered only with sponsoring on and the fee reserve
  covering lock, collect and push.

Safety properties:

- **One body per id.** The order id derives from the request, so a request
  whose id is stored or still retained is never answered again. The signed order
  and both capabilities reach the state file before the first publish, and a
  restart republishes the same bytes.
- **Fill gate.** A proposal is selected only while swaps in flight are under
  `MM_REQUEST_MAX_INFLIGHT`, the order has at least 300 seconds left, and the
  fill keeps the hour and day budgets. Otherwise the order is cancelled with a
  signed cancel. The gate runs before the selection is written, so a declined
  proposal leaves nothing selected. Funds move only after a fill, so idle
  capital never exceeds the per-order maximum times the in-flight cap, whatever
  the number of unanswered orders.
- **Only the named takers.** A proposal is selected only if its Ethereum and QRL
  accounts are exactly the two the order names.
- **Sponsor marker.** Whether the maker sends the taker's payout is decided when
  the order is signed and stored with it. The settlement steps honour the
  marker even if `MM_SPONSOR_CLAIMS` changes later.
- **Cooldown.** A taker whose proposal was filled and who never locked their
  leg is refused for a while: for `MM_REQUEST_COOLDOWN_S` (default 24 hours)
  when the maker locked and the taker's window passed, and for
  `MM_REQUEST_EARLY_RELEASE_COOLDOWN_S` (default 10 minutes) when the taker
  released the take before the maker locked. Such an early release also gives
  back the fill's place in the hour and day budgets. A fill whose response window ran out with no lock of the maker and no
  release writes no cooldown. The list is persisted and bounded.
- **Budgets survive restarts.** Each fill is recorded in the same write as its
  proof, and the log outlives the order.
- **Own key and state.** Run it with its own key pair and wallet. A state file
  written by a request maker refuses to open under a ladder maker and the other
  way round, and the settings refuse to start without a state path of their own.
  The loader cannot see which keys another instance uses, so that stays the
  operator's rule.
- **Older book.** A book that answers 404 on the quote and request routes gets
  one log line per ten minutes while the maker idles.

Request orders are not repriced: their terms are the request's. Every setting is
documented in `.env.example`, among them the per-asset limits for ETH, USDC and
tUSDT (`MM_REQUEST_<ASSET>_MIN`, `_MAX`, `_HOUR_BUDGET`, `_FLOOR`; tUSDT shares
the USDC defaults but has no price feed, so it cannot be listed in `MM_ASSETS`
and its settings have no effect). Request settings take positive whole numbers.
The fill gate also declines a proposal from an account that already has a swap
in flight with this maker, and the cooldown for a release counts only a release
seen before the fill's response window ended.

## Publishing to the OrderRegistry (optional)

The kit can also publish its public orders to the on-chain OrderRegistry
(`docs/ORDER_REGISTRY.md`), so readers find them without the order book
server. It is off by default and a second transport only: quoting, fills,
locks, claims and refunds run exactly as before, and a registry or RPC failure
is logged, counted and retried with backoff while the maker keeps working.

| Setting | Default | Meaning |
|---|---|---|
| `MM_REGISTRY_ADDRESS` | empty (off) | The OrderRegistry on the QRL network of this deployment. RC1: see `docs/DEPLOYMENTS.md`. |
| `MM_REGISTRY_POST` | `false` | Post each public order and cancel it on chain when the maker withdraws it. |
| `MM_REGISTRY_FILL` | `false` | Record each fill the maker accepts. Needs `MM_REGISTRY_POST=true`. |
| `MM_REGISTRY_INTENTS` | `false` | Answer fill requests takers post on chain (`intent`), so a swap can finish while the order book does not answer. Needs `MM_REGISTRY_POST=true` and `MM_REGISTRY_FILL=true`. |
| `MM_REGISTRY_MAX_GAS_PER_HOUR` | `20000000` | Spend guard: posts wait while the last hour's registry gas would pass it. Minimum 250000. |
| `MM_REGISTRY_CONFIRMATIONS` | `3` | Blocks above the inclusion block (1 to 64, subject to the lifetime limit). |
| `MM_REGISTRY_BATCH_MAX` | `1` | Orders per `postMany` or `cancelMany` transaction (1 to 32). `1` sends one transaction per action. |
| `MM_REGISTRY_BATCH_MAX_BYTES` | `16384` | Calldata bytes per batch (4096 to 120000). The default keeps each request under 50 KB. Through the public wallet RPC route or a node of your own, 100000 fits. |
| `MM_REFILL_BATCH` | `off` | `on` or `off`. With the registry on, the ladder signs all of a pair's missing listings in one tick, so they go out in one `postMany`, and a new listing takes the latest expiry of its pair's idle listings while that leaves the publisher time to batch it. A listing a taker took still comes back one per pair and direction per tick. Without `MM_REGISTRY_ADDRESS` it has no effect; the boot log says whether it is active. |

The maker refuses to start when the settings disagree: a switch without an
address, an address with both switches off, fills without posts, requests
without posts and fills, an address
that is not a 64-byte QRL address, a request-mode maker with a registry (its
private orders are never published), or a guard below the minimum. At boot it
checks the chain id and block 0 of the QRL endpoint and that the address holds
the OrderRegistry runtime this kit knows; anything else stops the start.

Set the confirmation depth to match the reader. A post needs more than
`(2 + confirmations) * 60 + 15 + 60 + refresh lead + tick` seconds of life.
That allows two slots for inclusion, the reader's confirmation depth, its
default 15-second poll, a minute to respond and the maker's refresh window.
The default settings need more than 480 seconds. With publishing enabled,
the default lifetime is the larger of 600 seconds and this minimum plus
60 seconds. The maker rejects a shorter or equal lifetime at startup and
skips delayed posts that have lost this margin. If the reader polls less
often, allow extra time. Inclusion delays and repricing can still retire a
quote before discovery. Check the current signed order with its maker before
taking it.

The maker publishes from its own QRL account.

With `MM_REGISTRY_BATCH_MAX` above 1 and a registry that has the batch calls
(the boot log says "registry batches on"), the posts that go out in the same
pass share one `postMany(orderIds, expiresAts, orders)` transaction, and the
cancels one `cancelMany(orderIds)`. A batch pays the 21,000 base gas once and
takes one place in the account's transaction queue: on RC1 a typical post
used 88,687 gas alone and 68,763 inside a batch of 20, a cancel 29,050 alone
and 8,861. Only actions never sent before join a batch, each with more than
7 minutes left before its deadline, and a cancel only once its post is on
chain; fills always go alone, ahead of the batches. A batch is followed like
one action (fee raises, replacement of a stuck nonce). When it reverts, is
dropped or is replaced, each order's record on chain decides: an action
already there counts as done, the rest go out one by one and never in a
batch again. A batch over the spend guard's room shrinks to what fits; one
the endpoint refuses (a node error, or the RPC route refusing the request as
too large or rate limited) goes out as single actions. To go back to a
kit without batches, first set `MM_REGISTRY_BATCH_MAX=1` and wait until the
registry part of `/health` shows nothing pending: an older kit does not
follow a batch from the journal.

Batches hold what one pass finds queued. The ladder refills one listing per
pair and direction per tick, so a renewal of a whole ladder trickles out a
few orders per pass. With `MM_REFILL_BATCH=on` a tick signs and stores every
missing listing of a pair at once, with one clock reading, and the next pass
posts them together. A new listing takes the latest expiry among its pair's
idle listings when that leaves more than the post minimum above plus the
7 minutes a batch needs (and one tick), else a full `MM_ORDER_LIFETIME_S`:
a ladder whose expiries are spread lines up within one round, and its later
rounds are due, withdrawn and posted together. A listing a taker took comes
back at the paced rate, one per pair and direction per tick; the state file
keeps that mark, written with the fill, until the replacement is stored, so
a restart keeps the pace. Turning it off again needs only a restart.

- `post(orderId, expiresAt, order)` for each public ladder order with enough
  life remaining. `order` is the unsigned canonical OrderV2
  message, the same bytes the maker signed for the book, with the same order
  id and expiry. Prelocked and private orders are never published.
- `cancel(orderId)` when the maker withdraws an order it posted on chain
  (reprice, drain, decline) and the order still has more than 3 minutes of
  life. A refresh near expiry and expiry itself need no transaction.
- `fill(orderId, intentId, taker, hashlock, fillData)` with
  `MM_REGISTRY_FILL=true`, for an order the kit posted, as soon as it has
  signed the FillV2 (within a few seconds), while the fill's response window
  has more than 2 minutes left. `fillData` is the unsigned FillV2 message.
  The lock does not wait for this transaction. A filled order is never cancelled on chain.
  A fill that answers a request posted on chain is the exception: see
  "Requests posted on chain" below.

Before it sends a payload the kit runs it through the same reader checks as
the book server (`src/registry-payload.ts`); a payload that would fail them is
not sent. A fill that answers a request posted on chain is also checked
against that request, as its taker checks it. Every QRL transaction of the
maker account, the HTLC sends included, takes its nonce from one shared,
serialized lane while the registry is on. Sent transactions, their hashes, blocks and states are journalled next
to the state file (`<MM_STATE_FILE>.registry`), so a restart neither posts an
order twice nor forgets a cancel. A transaction the node dropped is signed
again, one stuck in the pool for 5 minutes is replaced with a 25% higher fee
(at most 4 times), and after a revert the record's on-chain status decides
whether the action already happened. A broadcast whose answer was lost is
followed as sent, and a withdrawn order whose post was ever broadcast gets a
cancel once its post is on chain. A fill also waits for its post.

The publisher checks deadlines and maker decisions before signing and
broadcasting. When the original action is no longer useful or has exhausted
its fee increases, the maker journals the nonce and original hashes before
preparing a zero-value replacement to its own account. It follows both sets
of hashes through restart and shallow reorgs. Only a receipt with the required
number of blocks above it counts as confirmed. `observed` counts actions
identified through a latest-state lookup.

Registry transactions have a 50 gwei tip ceiling and a 100 gwei maximum
fee per gas. The gas limit is at most 250,000 for calls and 100,000 for
recovery, bounding the respective offers at 0.025 and 0.01 Quanta. At the
limit the maker continues to watch the nonce and retries within those bounds:
a recovery raise stops at a ceiling while the ceiling still beats the pending
copy by the node's 10% replacement rule, and each retry starts from the
current fees. A nonce taken by a transaction whose receipt never appears is
given up ten slots after that is first seen and logged with `ATTENTION`.
While a recovery is pending inclusion, the publisher holds new registry
submissions. Settlement uses the shared nonce lane independently. An earlier
unresolved nonce can delay mining of later settlement sends. Check
`oldestUnresolvedNonce`, `recoveryLimited` and `lastError` when this occurs.
A settlement send that times out keeps its nonce reserved.

The hourly guard counts receipt gas once and reserves the larger of the
pending call and recovery gas limits at a shared nonce. A post waits for
room or expires. Cancels, fills and recovery sends bypass the hourly guard
and still contribute to the total.

Costs on the QRL v2.0 RC1 Testnet. The kit signs registry transactions with
the same fee policy as its HTLC sends (a 2.5 gwei tip at least). The base fee
there is a few wei.

| Call | Gas | Quanta at 2.5 gwei |
|---|---|---|
| `post` (1,627-byte OrderV2) | 88,586 | 0.000221 |
| `cancel` | 28,992 | 0.000072 |
| `fill` (1,628-byte FillV2) | 74,627 | 0.000187 |

A ladder of 28 orders refreshed every 10 minutes posts 168 orders an hour:
14.9 million gas, about 0.037 Quanta an hour or 0.89 a day. A cancel for
every refresh would add 4.9 million gas an hour (0.012 Quanta), but refreshes
near expiry need none. The default guard of 20 million gas an hour leaves room
for repricing and fills on top of that ladder.

### Requests posted on chain (`MM_REGISTRY_INTENTS=true`)

A taker that cannot reach the order book can ask for a fill on chain. It
sends `intent(maker, orderId, intentId, expiresAt, intentData)`, where
`intentData` is the unsigned canonical FillIntentV2 message and `intentId` its
SHA-256 digest. With this setting the kit answers such requests for the
orders it posted:

- **Reading.** Every 5 seconds the kit reads the `IntentPosted` logs that name
  its own QRL account as maker, at the head of the chain: a request lives at
  most 120 seconds and blocks come every 60 seconds, so it cannot wait for
  confirmations. It rereads the last 3 blocks on every pass and drops a
  request a reorg removed. The read position and the live requests are kept
  in `<MM_STATE_FILE>.registry-intents`; after a restart it resumes from
  there, at most 10 blocks back.
- **Checks.** A request must pass the registry reader checks against the
  order bytes the kit posted (`verifyIntentPosted`), then the acceptance
  checks of a proposal on the book: it names this order, its window lies
  inside the order's, it lives at most 120 seconds and it was issued no later
  than now. A request that fails is logged once and ignored.
- **One fill per order.** The earliest valid request by block and log index
  wins and the rest are ignored. While the book answers, a valid proposal on
  the book goes first; a book that cannot list the proposals holds up no
  request. The kit answers only while the order has more than
  135 seconds of life left (two slots and a tick).
- **Answer.** The FillV2 is built exactly as for a book proposal: a fresh
  secret, the same timeouts, a response window of 300 seconds capped at the
  order's expiry. The selection and the signed fill reach the state file
  before anything is sent. The publisher then sends
  `fill(orderId, intentId, taker, hashlock, fillData)` through the registry
  lane, with its nonce lane, gas cap, fee limits and recovery. The book is
  not told of the fill: the taker reads it from the chain.
- **Lock.** The kit locks its HTLC leg to that taker once its `fill`
  transaction is mined with success, without waiting for confirmations, and
  the swap settles as one taken on the book.
- **A fill that fails.** A `fill` that reverts (the record is already final,
  or expired) or cannot be sent before its deadline is not sent again. The
  kit drops the order without a lock. While more than 3 minutes of its life
  are left, the publisher cancels its record on chain through the registry
  lane, so takers stop posting requests for it; otherwise the record expires
  on chain.
- **Restarts.** The selection, the fill and the lock are on disk before they
  are acted on, and the publisher's journal holds the `fill` transaction, so a
  restart neither fills nor locks twice.

Timing. The kit sends the fill about 5 to 10 seconds after its node has the
request's block: one read every 5 seconds, then an immediate pass of the
engine and the publisher (a request read during a pass gets another pass
right after it). Three things add to this:

- A book that hangs costs one book timeout (`MM_NET_TIMEOUT_MS`, 20 seconds)
  in the pass that is running, so the fill goes out within about 30 seconds.
- Each swap taken on the book that is still in progress adds one more book
  timeout to that pass, since such a swap keeps reading the book.
- When eight registry transactions already wait to be mined, or a stuck
  nonce is being cleared, the fill waits for a block. Fills go first in the
  queue.

The fill then lands in the next block or the one after. A taker should sign
its request right before sending it, with the full 120-second life, and pick
orders with more than about 4 minutes of life left.

Risks to the maker. Requests are read at depth 0, so a reorg can remove a
request the kit already answered. A fill counts as final once mined, so a
reorg can undo it after the kit locked. Either way the exposure is the
maker's own lock, which refunds at its timeout (t1); the taker locks only
after its own confirmation-depth check of the fill.

The book row. Once the kit selects a request, it withdraws the order's book
listing with a signed cancellation, best effort and without waiting for the
book: the fill goes out either way, and the cancellation stays out of the
order's state and off the chain. A row this does not reach (the book was
down) stays open until the order expires, unless the book closes it from the
registry (`ORDERBOOK_REGISTRY_WITHDRAW_SIGNED_ORDERS`, once the fill has its
confirmations). A proposal sent to the book for it meanwhile gets no answer.

### With the order book down

With posting on, the registry side of the ladder goes on by itself while the
order book does not answer. This holds for every maker with
`MM_REGISTRY_POST=true`, with `MM_REGISTRY_INTENTS` on or off. It also holds
while the book defers new listings: after a create fails with a transport
error, an HTTP 5xx or an HTTP 429 (rate or capacity limit), the admission
backoff (15 seconds, doubling to 5 minutes) holds new listings, and new
quotes are posted on chain alone until it ends. Without posting, the ladder
signs no new quotes during that backoff, as before.

- What continues: quotes are signed on schedule and posted on chain. A
  reprice or a drain withdraws a quote with a signed cancellation, and the
  publisher cancels it on chain while it has more than 3 minutes to live. A
  rung near its expiry is refreshed and its replacement posted. With
  `MM_REGISTRY_INTENTS=true`, requests posted on chain are answered and their
  swaps settle. Swaps already under way settle as before.
- What stops: listings on the book, heartbeats and book proposals. Once the
  book answers again it gets the quotes still live (after its admission
  backoff, at most 5 minutes) and the signed cancellations of those it
  listed. A withdrawn quote the book never listed leaves the state at its
  signed expiry.
- Each tick asks the book once for its quotes while the book is down, so a
  book that hangs costs one timeout a tick. The other quotes skip their read
  and count as book errors in `/health`, as before. Swaps taken on the book
  that are still in progress read it each tick, as before.
- `/health` reports `bookUnavailable: true` and the status `degraded` for as
  long as the book does not answer, also in a tick whose quotes all went on
  without it.

With posting off, the kit behaves as before: quotes wait for the book and
leave at their signed expiry.

`/health` carries a `registry` block: `enabled`, `posting`, `recordingFills`,
`posted`, `cancelled`, `filled` (confirmed counts since start), `failures`, `cleared`,
`observed`, `queued`, `pending`, `recovering`, `recoveryLimited`,
`oldestUnresolvedNonce`, `gasReserved`, `gasSpentLastHour`, `weiSpentLastHour`,
`gasLimitPerHour`, `guardTripped`, `lastError` (a short code) and
`lastErrorAt`. It never changes the health status.

## Operator independence

Each LP should use its own keys, host, RPC trust choices, capital, policy, logs,
monitoring, and encrypted backups. Sharing this image is useful. Sharing the
original operator's `.env`, state volume, wallet files, server access, or market
making account is not decentralization.

## Scripted taker

The taker entry point is `dist/taker-cli.js` (`npm run taker -- <command>`),
with `list`, `quote`, `take`, `resume`, `status`, `withdraw` and `release`. It reuses this
package's chain senders, ML-DSA-87 signing, protocol verification and process
lease, and keeps its own `TAKER_*` configuration, key files and state file, so
a taker and a maker never share a state path or a lease.

- `list`, `quote` and `status` are read-only and take no state lease, so
  `status` works while a take is running; `list` and `quote` need no keys.
- `take` refuses to fund unless the maker escrow verifies at the configured
  confirmation depth on every field, its timeout outlives the taker's deadline
  by the configured claim margin, and an authenticated FillV2 acknowledgment is
  already durable.
- Recovery material, including the walk-away release secret, is persisted
  before each network send, so `resume` continues an interrupted swap without
  repeating a transaction. `resume` drives every unsettled take to an outcome,
  with `--once` for a single cron-style pass. An escrow already claimed by a
  sponsoring maker counts as a completed payout when it paid the agreed
  recipient.
- A transient failure is logged and retried after the poll interval; only a
  long run of consecutive failures stops a command, leaving the record for a
  supervised `resume`, which reports an unfinished take with its own status
  code and works through takes by nearest deadline first. Settled takes stay
  in a local history that `status` prints, with outcomes and transaction
  hashes and no secrets.
- `status` also lists any deferred payout the contract holds for this taker or
  for the maker, and `withdraw` moves it: our own credit to `--to` or to our own
  address, a credit owed to the maker to the maker itself. `resume` collects our
  own credits without being asked.
- `--dry-run` prints the action each step would take and sends, signs and
  writes nothing.

The published image carries the taker as a second command in the same image,
so `docker run ... node dist/taker-cli.js list` needs no separate build or
release. Configuration, funding and the safety flags are documented in
[`../docs/TAKERS.md`](../docs/TAKERS.md).

The complete policy and endpoint reference is in [`.env.example`](.env.example)
for the maker and [`.env.taker.example`](.env.taker.example) for the taker.
Protocol invariants and API details live in
[`../docs/LIQUIDITY_PROVIDERS.md`](../docs/LIQUIDITY_PROVIDERS.md),
[`../docs/TAKERS.md`](../docs/TAKERS.md) and
[`../docs/ORDERBOOK_API.md`](../docs/ORDERBOOK_API.md).
