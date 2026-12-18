# x402 Facilitator

x402-facilitator is a self-hosted [x402](https://github.com/coinbase/x402) v2 facilitator (TypeScript, Hono, Node.js). A seller that answers `402 Payment Required` sends the buyer's signed payment here; the facilitator checks it and submits the USDC transfer on chain from its own gas wallet, so the buyer pays no gas and the seller runs no chain code.

It settles one thing: **Circle USDC through EIP-3009 `transferWithAuthorization`** (x402 scheme `exact`), on Base, Arbitrum and Ethereum mainnet plus the Base Sepolia and Arbitrum Sepolia testnets. It charges no fee. It is EVM-only.

Verification and settlement are not hand-written: they are [`@x402/evm`](https://www.npmjs.com/package/@x402/evm)'s `ExactEvmScheme` driven by [`@x402/core`](https://www.npmjs.com/package/@x402/core)'s `x402Facilitator` (both 2.34.0). This repository adds what a public, self-funded facilitator needs around them; see [What this adds to the SDK](#what-this-adds-to-the-sdk).

Operated by [three.ws](https://three.ws/pay). Going live is described in [MAINNET.md](MAINNET.md).

## Quick start (Base Sepolia)

Requires Node.js `^22.20.0` or `>=24.5.0` and pnpm 10.

```bash
git clone https://github.com/nirholas/x402-facilitator
cd x402-facilitator
cp .env.example .env
# set FACILITATOR_PRIVATE_KEY (a fresh key), ENABLE_BASE_SEPOLIA=true,
# and fund that address with a little Base Sepolia ETH
pnpm install
pnpm dev                        # http://localhost:3402
curl http://localhost:3402/supported
```

Nothing is enabled by default. Each network needs `ENABLE_<NETWORK>=true` and an RPC URL. A network appears in `/supported` only while the gas wallet can pay for at least 5 settlements there and its RPC answers.

## Networks and asset

| Network | CAIP-2 | USDC address | EIP-712 domain (`extra`) |
|---|---|---|---|
| Base | `eip155:8453` | `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913` | `"USD Coin"`, `"2"` |
| Arbitrum One | `eip155:42161` | `0xaf88d065e77c8cC2239327C5EDb3A432268e5831` | `"USD Coin"`, `"2"` |
| Ethereum | `eip155:1` | `0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48` | `"USD Coin"`, `"2"` |
| Base Sepolia | `eip155:84532` | `0x036CbD53842c5426634e7929541eC2318f3dCF7e` | `"USDC"`, `"2"` |
| Arbitrum Sepolia | `eip155:421614` | `0x75faf114eafb1BDbe2F0316DF893fd58CE46AA4d` | `"USD Coin"`, `"2"` |

The domains were read from each contract's `name()` and `version()` on 2026-12-18. A seller must put exactly these in `paymentRequirements.extra`; a requirement with another asset or another domain name is refused before any chain call.

Not supported: other tokens, Permit2 payloads (refused with `unsupported_payload_type`), x402 v1 payloads (refused with `invalid_x402_version`), Solana.

## API

The three protocol endpoints follow the x402 v2 specification ([coinbase/x402 `specs/x402-specification-v2.md`](https://github.com/coinbase/x402/blob/main/specs/x402-specification-v2.md) §7). Spec coverage: §5.3/§5.4 response shapes, §7.1–§7.3 endpoints, §9 error codes including `settlement_pending`, and `schemes/exact/scheme_exact_evm.md` §1 (EIP-3009) through `@x402/evm`. Not implemented: §8 discovery (bazaar), Permit2 (§2 of the EVM scheme), other schemes. Any `@x402/*` seller can use this facilitator through `HTTPFacilitatorClient({ url })`; the test suite does exactly that.

| Method | Path | |
|---|---|---|
| POST | `/verify` | §7.1. Body `{ x402Version: 2, paymentPayload, paymentRequirements }`. Read-only. |
| POST | `/settle` | §7.2. Same body. Verifies again, simulates, broadcasts, waits for the receipt. |
| GET | `/supported` | §7.3. `kinds` (only networks that can settle now), `extensions`, `signers`. |
| GET | `/health` | Liveness, always 200, with per-network `reachable` / `funded`. |
| GET | `/ready` | 200 when at least one network can settle, else 503. |
| GET | `/info` | Address, networks, asset and domain, attestation status. |
| GET | `/balances` | Gas wallet balance and required floor per network. |
| GET | `/fees` | Fee (always 0) and the gas cost of one settlement at the current price. |
| GET | `/metrics` | Verify and settle counts and latency. |
| GET | `/status/:txHash` | Receipt lookup across enabled networks. |
| GET | `/.well-known/x402-attestation-keys` | Public keys of the optional attestation (404 when off). |

Responses: a well-formed request gets 200 with `isValid` / `success` true or false and a spec error code; a malformed body (bad JSON, wrong shape, over 16 KB) gets 400; an unexpected internal error gets 503. `/verify` and `/settle` are rate limited per client IP.

### Settlement outcomes

| `success` | `errorReason` | `transaction` | Meaning for the seller |
|---|---|---|---|
| `true` | | hash | Confirmed on chain with a matching `Transfer` event. Serve the content. |
| `false` | `settlement_pending` | hash | Broadcast, receipt not seen in `RECEIPT_TIMEOUT_MS`. Do not ask the buyer to sign again. Retry `/settle` with the same payload (it reconciles against the same hash, no second broadcast) or check `authorizationState(from, nonce)` on chain. |
| `false` | any other | `""` | Nothing was broadcast. The authorization is unspent; the buyer may sign again. |
| `false` | any other | hash | Mined but reverted, or the receipt lacked the expected `Transfer`. Check the hash before retrying. |

## What this adds to the SDK

`@x402/evm` does the protocol work: EIP-712 recovery over the token's domain (ERC-1271 and ERC-6492 for smart wallets), `to == payTo`, `value == amount` exactly, the `validAfter`/`validBefore` window, balance and nonce through a `transferWithAuthorization` simulation, the transfer event check on the receipt, and `settlement_pending` on a failed receipt wait. Around it this service adds:

- **x402 v2 only**, strict body parsing, and `paymentPayload.accepted` must equal `paymentRequirements` (scheme, network, amount, asset, payTo).
- **USDC allowlist with the real domain.** Otherwise anyone could make the gas wallet pay for transfers of a token they deployed.
- **No lost transaction hashes.** Each settlement is signed locally, so its hash is known before it is sent. If sending fails at the transport level (timeout, 5xx, reset) the hash is kept and the receipt wait decides; only an explicit JSON-RPC rejection counts as "not sent". Upstream returns a final failure with an empty hash in that case, which makes the buyer sign and pay again.
- **One settlement per authorization.** A duplicate `/settle` for the same `(network, from, nonce)` is refused while the first is in flight and for 24 hours after it succeeds; after a restart the on-chain simulation refuses it, spending no gas.
- **Sends serialized per network** with a local nonce, so concurrent settlements never collide.
- **Honest `/supported`.** A network is advertised, and accepted by `/verify` and `/settle`, only while the gas wallet holds enough for 5 settlements and the RPC answers; rechecked every `GAS_CHECK_INTERVAL_MS`.
- **RPC fallback.** Each `*_RPC_URL` takes a comma-separated list (viem `fallback`).
- **No secrets in responses.** RPC URLs (which carry API keys) are stripped from every error message returned or logged.
- **Rate limit on the TCP peer**, not on a client-supplied `X-Forwarded-For` unless `TRUST_PROXY=true`.

## Post-quantum: what is and is not covered

- **Not post-quantum:** the payment. USDC checks a secp256k1 ECDSA signature (EIP-3009). Nothing a facilitator does changes that.
- **Optional, post-quantum:** a *settlement attestation*. Set `ATTESTATION_SEED` (32 random bytes, hex) and every successful settle response carries `extensions["settlement-attestation"]`: a JWS in General JSON Serialization over `{ iss, iat, network, transaction, payer, payTo, asset, amount, nonce, resource }`, signed with **both** Ed25519 (`EdDSA`) and **ML-DSA-65** (FIPS 204, `@noble/post-quantum` 0.8.0). Keys are published at `/.well-known/x402-attestation-keys`; a verifier must require both signatures (`verifySettlementAttestation` in `src/core/attestation.ts`). The seller passes the settle response to the buyer in `PAYMENT-RESPONSE`, so the buyer keeps a receipt that stays unforgeable if Ed25519 or secp256k1 is broken. It attests what this facilitator saw; the chain remains the source of truth.
- **Transport:** run behind TLS that offers `X25519MLKEM768` (Cloudflare does by default; Node 24+ with OpenSSL 3.5 does too).

## Configuration

See [.env.example](.env.example) for every variable.

| Variable | Default | |
|---|---|---|
| `FACILITATOR_PRIVATE_KEY` | required | Gas wallet key. Holds no customer funds. Nothing else may send from it. |
| `ENABLE_BASE`, `ENABLE_ARBITRUM`, `ENABLE_ETHEREUM`, `ENABLE_BASE_SEPOLIA`, `ENABLE_ARBITRUM_SEPOLIA` | `false` | Turn a network on. |
| `<NETWORK>_RPC_URL` | none | Required when enabled. Comma-separated list = fallbacks. |
| `<NETWORK>_MIN_GAS_WEI` | dynamic | Optional higher floor for the gas wallet. |
| `RECEIPT_TIMEOUT_MS` | `60000` | Receipt wait before `settlement_pending`. |
| `GAS_CHECK_INTERVAL_MS` | `60000` | Gas and RPC recheck interval. |
| `ATTESTATION_SEED` | unset | Enables the attestation. |
| `PORT`, `HOST` | `3402`, `0.0.0.0` | |
| `RATE_LIMIT_MAX`, `RATE_LIMIT_WINDOW_MS` | `100`, `60000` | Per IP on `/verify` and `/settle`. |
| `TRUST_PROXY` | `false` | Use `X-Forwarded-For` for the rate limit. |
| `CORS_ORIGINS`, `LOG_LEVEL` | `*`, `info` | |

## Deployment

`docker compose up` builds the `Dockerfile` (pnpm 10, non-root, `node dist/index.js`) with your `.env`. State (in-flight set, settled set, pending settlements) is in memory, so run **one instance per gas wallet**. Hosting notes, gas budgets and the first-payment checklist are in [MAINNET.md](MAINNET.md).

## Tests

`pnpm test` runs 32 tests. They sign with real keys over the mainnet USDC domains (`"USD Coin"`/`"2"` at the real Base and Arbitrum addresses), build buyer payloads with the official `@x402/core` client, and call the app through the official `HTTPFacilitatorClient`. Only the chain is simulated: an in-memory JSON-RPC node with a FiatToken-like USDC that itself checks the EIP-712 signature, validity window, nonce and balance. They cover the attack table A1–A14 of [nirholas/agenti `docs/x402-correctness.md`](https://github.com/nirholas/agenti/blob/main/docs/x402-correctness.md) §6, a broadcast without a receipt, a broadcast whose HTTP response fails, a rejected broadcast, a dead RPC, an empty gas wallet and the attestation. `tests/fork/base-fork.test.ts` settles against a local anvil fork of Base mainnet when `FORK_RPC_URL` is set and is skipped otherwise; it has not been run yet (see MAINNET.md). `pnpm tsx scripts/measure-gas.ts` measures settlement gas on the three mainnets, read-only.

## License

Proprietary, all rights reserved; see [LICENSE](LICENSE).

<!-- three.ws:growth -->
## Support the project

If x402-facilitator saves you time, **[star it on GitHub](https://github.com/nirholas/x402-facilitator)**. Stars are how other developers and AI agents find the repositories worth trusting, and they cost you one click.

Know someone who would use it? [Post on X](https://twitter.com/intent/tweet?text=x402-facilitator%3A%20x402%20payment%20facilitator%3A%20verifies%20and%20settles%20EIP-3009%20micropayments%20multichain&url=https%3A%2F%2Fgithub.com%2Fnirholas%2Fx402-facilitator) · [Share on Bluesky](https://bsky.app/intent/compose?text=x402-facilitator%3A%20x402%20payment%20facilitator%3A%20verifies%20and%20settles%20EIP-3009%20micropayments%20multichain%20https%3A%2F%2Fgithub.com%2Fnirholas%2Fx402-facilitator) · [Share on LinkedIn](https://www.linkedin.com/sharing/share-offsite/?url=https%3A%2F%2Fgithub.com%2Fnirholas%2Fx402-facilitator) · [Submit to Hacker News](https://news.ycombinator.com/submitlink?u=https%3A%2F%2Fgithub.com%2Fnirholas%2Fx402-facilitator&t=x402-facilitator%3A%20x402%20payment%20facilitator%3A%20verifies%20and%20settles%20EIP-3009%20micropayments%20multichain) · [Share on Reddit](https://www.reddit.com/submit?url=https%3A%2F%2Fgithub.com%2Fnirholas%2Fx402-facilitator&title=x402-facilitator%3A%20x402%20payment%20facilitator%3A%20verifies%20and%20settles%20EIP-3009%20micropayments%20multichain)

## Built for AI agents too

Coding agents and LLM tooling can read this repo directly: [AGENTS.md](./AGENTS.md), [llms.txt](./llms.txt), [llms-full.txt](./llms-full.txt). Point an agent at `https://github.com/nirholas/x402-facilitator` and it has the context it needs.

## More from the same author

- [All repositories by nirholas](https://github.com/nirholas/nirholas#readme): the full catalog, grouped by topic
- [three.ws](https://three.ws): the platform for 3D AI agents with Solana wallets, a skill marketplace and x402 payments
- Questions or ideas: [open an issue](https://github.com/nirholas/x402-facilitator/issues) or [start a discussion](https://github.com/nirholas/x402-facilitator/discussions)

## Contributors

[![Contributors](https://contrib.rocks/image?repo=nirholas/x402-facilitator)](https://github.com/nirholas/x402-facilitator/graphs/contributors)

<!-- /three.ws:growth -->
