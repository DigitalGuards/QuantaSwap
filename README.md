# QuantaSwap

Trust-minimized cross-chain swaps between Ethereum and QRL. Domain:
[quantaswap.io](https://quantaswap.io). Isolated development build:
[dev.quantaswap.io](https://dev.quantaswap.io) (testnet staging book with a
small first-party market maker, `noindex`).

Part of the MyQRLWallet ecosystem (MyQRLWallet, QuantaPool, ShorScan, QNS). Open source under GPL-3.0.

## Why

QRL needs exchange options that do not depend on centralized listings. There is standing OTC demand today, and listing status is outside the community's control. QuantaSwap is a standing, self-custodial venue to swap WETH or major stablecoins (USDC, USDT) against QRL directly: no custodian, no wrapped-asset bridge, no operator that can steal funds.

## How it works

Every swap settles through Hashed Timelock Contracts (HTLCs) deployed on both chains. No party ever holds both legs at once: a swap either completes atomically (the same secret unlocks both sides) or both sides refund after their timeouts.

```
Alice (has WETH, wants QRL)                Bob (has QRL, wants WETH)

1. Alice picks secret s, computes h = sha256(s)
2. Alice locks WETH on Ethereum   -> HTLC(h, recipient: Bob,   timeout: T1)
3. Bob   locks QRL on QRL RC1     -> HTLC(h, recipient: Alice, timeout: T2), T2 < T1
4. Alice claims QRL on QRL RC1 by revealing s (s becomes public on-chain)
5. Bob   claims WETH on Ethereum using s, before T1
   (if anything stalls: Bob refunds after T2, Alice refunds after T1)
```

Two modes share the same on-chain core:

| Mode | UX | Trust assumptions | Order |
|---|---|---|---|
| Protocol mode | Order book; both parties sign on both chains | Contracts only, zero operators, zero maintenance | Built first |
| Solver mode | Uniswap-style single-sided swap against solver liquidity | TEE-attested solver (Phala) as counterparty; settlement still HTLC-atomic | Built second |

The WETH in the diagram stands for any supported Ethereum-leg asset: the same `lockToken` path carries WETH, USDC and USDT (asset registry: [`config/tokens.json`](config/tokens.json), including USDT's non-standard ERC-20 behavior and issuer blocklist analysis).

Details, timelock math, and threat analysis: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md). Order book wire reference: [docs/ORDERBOOK_API.md](docs/ORDERBOOK_API.md). Running the maker side yourself: [docs/LIQUIDITY_PROVIDERS.md](docs/LIQUIDITY_PROVIDERS.md). Taking orders from a script, for bots and aggregators: [docs/TAKERS.md](docs/TAKERS.md).

Protocol-mode discovery is portable and mirrorable. Makers sign complete
OrderV2 terms with ML-DSA-87, takers sign short-lived FillIntentV2 proposals,
and each order terminates in one maker-signed FillV2 or CancelV2. Browsers
verify and aggregate configured mirrors locally. Private and unsigned legacy
orders remain on their origin, and every funding decision still depends on
verified HTLC state rather than an orderbook response.

Portable order ids bind the maker QRL account and nonce under a fixed SHA-256
domain, so independent mirrors converge on the same identity without allowing
another signer to claim a copied nonce. Federation is replicated discovery,
not consensus: observed equivocation is quarantined, and HTLC state remains the
authority for funds.

Signed makers generate per-order capabilities before wallet authorization and
commit their domain-separated SHA-256 digests inside OrderV2. The browser and
headless LP stage the exact signed create envelope before its first POST, so an
uncertain result can be retried without changing the order or losing access.
Raw capabilities stay on the origin path and never enter federation events.

## Wallet integration

- **QRL side**: MyQRLWallet web wallet via [`@qrlwallet/connect` 5.0.1](https://github.com/DigitalGuards/myqrlwallet-connect) or MyQRLWallet Extension. Portable V2 signs canonical ordered message bytes through `qrl_signMessage` with ML-DSA-87, binding both chains, HTLC addresses, and the QRL block 0 hash. Every proof derives and verifies the full 64-byte signer address. Typed-data-only wallet providers are unsupported for portable orders. Users keep their own keys; the connected account auto-fills the recipient address.
- **Ethereum side**: any EIP-6963 injected wallet (MetaMask, Rabby, etc.).
- **No generated custodial wallets.** HTLC claims are permissionless with a fixed recipient, so the QRL leg can be claim-sponsored: a WETH-to-QRL swapper does not need a funded QRL gas wallet.

## Repo layout

```
contracts/
  hyperion/    HTLC source (.hyp, compiled into target-bound EVM and QRL artifacts)
  test/        Test-only mock tokens (never deployed)
  testnet/     tUSDT faucet token (Sepolia stand-in for USDT)
config/        tokens.json: Ethereum-leg asset registry (WETH, USDC, USDT)
scripts/       compile, anvil test suite, deploy + live smoke tooling
frontend/      React + Vite swap UI (order book market + both-sides sandbox)
server/        Self-hostable federated signed mirror (coordination only)
marketmaker/   Reproducible self-hosted protocol-mode LP kit and scripted taker CLI
solver/        Solver service for solver mode (Phala TEE target), planned
docs/          Architecture, deployments, order book API, LP and taker guides
```

Contracts are Hyperion-only; [QuantaPool](https://github.com/DigitalGuards/QuantaPool) is the reference for live Hyperion contracts on this stack. One reviewed source bundle produces an EVM-256 artifact for Ethereum and a QRVM-512 artifact for QRL. Target manifests bind compiler and codegen settings while enforcing source and ABI parity. The canonical gate (`npm test`) exercises the EVM artifact on a throwaway anvil, full-width Q128 semantics on QRVM and a [registry round trip](docs/ORDER_REGISTRY.md#tests) through the book reader. Run `npm --prefix server ci` once to install the reader build dependencies. The QRVM host uses a C++20 compiler. Frontend gates mirror QuantaPool: tests plus `build`.

## Status

The current profile targets Sepolia (11155111) and the QRL Foundation's QRL v2.0 RC1 Testnet (32382), with full 64-byte QRL addresses. Its QRL HTLCv3 is compiled with Hyperion 0.4.0 and sits at the same address as on the QRL 2.0 test network with 512-bit hashes (3151910), where the QRL leg ran from 2026-12-08; the September 2026 release ran on the private QRL v3 testnet (3151909). Deployment addresses and runtime hashes: [docs/DEPLOYMENTS.md](docs/DEPLOYMENTS.md). The shared profile is [config/protocol-v2.json](config/protocol-v2.json). Network v3, the HTLC contract interface (currently HTLCv3, with payout credits) and portable signing wire V2 are distinct versions. Previous testnet records stay separate for recovery. This is testnet software; a real-value launch requires separately reviewed mainnet readiness.

| Phase | Scope | Status |
|---|---|---|
| 0 | Repo bootstrap, architecture | done |
| 1 | HTLC on both chains, local test gate, testnet deploys + smokes | done |
| 2 | Protocol UI, signed mirror federation, and self-hosted LP kit | implemented; testnet rollout and independent operator network pending |
| 3 | Solver service + Phala TEE attestation, single-sided UX | planned |
| 4 | Audit pass and mainnet readiness | planned |

## Provenance

The concept follows community work by charlie (QRL Discord, July 2026), who demonstrated a passkey-based WETH/QRL HTLC swap on testnet ("quantumSwap") and intends to open-source it. QuantaSwap adapts the idea to the MyQRLWallet ecosystem: self-custodial wallets through `@qrlwallet/connect` instead of generated passkey wallets, and sponsored claims instead of requiring funded wallets on both chains. If and when charlie's contracts are published, they will be evaluated for adoption or cross-audit.

## License

GPL-3.0. See [LICENSE](LICENSE).
