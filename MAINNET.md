# Going live on mainnet

Nothing here has been done yet. Each step that spends money or deploys needs the owner's OK, and the first real payment's transaction hash should be recorded at the bottom of this file.

## 1. Roles and wallets

| Role | What it is | Funds it needs |
|---|---|---|
| Gas wallet (`FACILITATOR_PRIVATE_KEY`) | Submits every `transferWithAuthorization`. Never holds customer funds: USDC moves straight from buyer to seller. | Native ETH on each enabled network (table below). |
| Attestation seed (`ATTESTATION_SEED`, optional) | Derives the Ed25519 and ML-DSA-65 keys that sign settlement attestations. | None. Back it up; changing it changes the published keys. |
| Test buyer (first payment only) | Any EOA with a little USDC. Needs no ETH. | 0.01 USDC on the network under test. |
| Test seller (`PAY_TO`) | A fresh address you control. Never an anvil default account (those carry EIP-7702 sweeper code on mainnet). | None. |

Use a **new, dedicated** gas wallet. Nothing else may send transactions from it: the facilitator keeps its own nonce sequence, and an outside transaction makes the next settlement fail until it resyncs. In particular, do not reuse the Sperax facilitator's signer.

## 2. Gas per network

Measured on 2026-12-18 with `pnpm tsx scripts/measure-gas.ts` (read-only `eth_estimateGas` with a real signature and a state override; nothing sent):

| Network | Gas, payee already holds USDC | Gas, new payee | Gas price that day | 1,000 settlements at the 120k budget | Suggested starting balance |
|---|---|---|---|---|---|
| Base | 86,691 | 104,860 | 0.0105 gwei | ≈ 0.0013 ETH | 0.005 ETH |
| Arbitrum One | 86,746 | 104,932 | 0.0203 gwei | ≈ 0.0024 ETH | 0.005 ETH |
| Ethereum | 86,777 | 104,949 | 0.319 gwei | ≈ 0.038 ETH | 0.1 ETH (gas spikes 10x) |

Assumptions: the service budgets 120,000 gas per settlement (`SETTLEMENT_GAS_BUDGET`). Base also charges an L1 data fee outside `gasUsed`; it is small (a USDC transfer's calldata is about 300 bytes) but rises with Ethereum blob prices, which the suggested balance covers. Re-run the script before funding; prices move.

A network is advertised in `/supported` only while the wallet holds at least 5 settlements' worth at the current price (or `<NETWORK>_MIN_GAS_WEI`, if higher). Watch `GET /balances`; when a wallet runs low the network disappears from `/supported` instead of failing payments.

## 3. Environment

```
FACILITATOR_PRIVATE_KEY=0x<new key>
ENABLE_BASE=true
BASE_RPC_URL=https://<keyed provider>,https://base-rpc.publicnode.com
ENABLE_ARBITRUM=true
ARBITRUM_RPC_URL=https://<keyed provider>,https://arbitrum-one-rpc.publicnode.com
# ENABLE_ETHEREUM=true / ETHEREUM_RPC_URL=... only if Ethereum mainnet is wanted
ATTESTATION_SEED=0x<32 random bytes>     # optional
TRUST_PROXY=true                          # only behind a proxy that overwrites X-Forwarded-For
```

Public endpoints (`mainnet.base.org`, `arb1.arbitrum.io`) return 429 under load; put a keyed provider (Alchemy, QuickNode, dRPC, Tenderly) first and a public one second. Error messages never echo RPC URLs, so keys in URLs stay private.

## 4. Hosting

- **Oracle VM (recommended).** `docker compose up -d` with the `.env` above. One container per gas wallet: in-flight and pending-settlement state is in memory, so two replicas sharing a wallet could both broadcast or clash on nonces. Put Cloudflare in front (proxied DNS or a Tunnel) for TLS; Cloudflare offers `X25519MLKEM768` to clients by default. Health checks: `/health` (liveness) and `/ready` (503 until a network can settle).
- **Cloudflare Workers: not as-is.** The service uses `@hono/node-server` and per-process state. A Workers port would need the nonce queue, in-flight set and pending store in one Durable Object (the way Sperax/USDs-x402-facilitator does it). Not done.
- **Railway** still works via `railway.json` (same Dockerfile).

## 5. First real payment

1. Deploy, then check `GET /info`, `GET /balances` and `GET /supported` (the network must be listed).
2. Fund a test buyer with 0.01 USDC on that network.
3. Run:

```bash
FACILITATOR_URL=https://<host> NETWORK=eip155:8453 \
BUYER_PRIVATE_KEY=0x<test buyer> PAY_TO=0x<fresh seller address> \
CONFIRM_MAINNET=yes pnpm tsx scripts/first-payment.ts
```

4. Confirm on the explorer that 10000 atomic units (0.01 USDC) moved from buyer to seller and that the transaction came from the gas wallet. If the script prints `settlement_pending`, do not run it again with a new signature; wait and check the hash.
5. Record the result below.

## 6. Not yet done

- The fork test `tests/fork/base-fork.test.ts` (real Base USDC through `anvil --fork-url`) is written but has not been run: anvil is not installed where this was built. Run it with `FORK_RPC_URL=http://127.0.0.1:8545 pnpm test tests/fork` before going live. The tests use an in-memory node whose USDC checks real signatures over the mainnet domains, and `scripts/measure-gas.ts` checks the real contracts read-only.
- No mainnet transaction has been sent by this code.

## First payment record

| Date | Network | Transaction | Amount | By |
|---|---|---|---|---|
| | | | | |
