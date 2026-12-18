---
name: run-x402-facilitator
description: Run the three.ws x402 facilitator and call its HTTP API to verify and settle x402 v2 EIP-3009 USDC payments on EVM chains. Use when a paid endpoint needs a facilitator to check a buyer's signed payment and settle it on-chain.
---

# Run and call the x402 facilitator

This plugin is a skill only. There is no MCP server and no published package. The service is a Hono app in this repo (TypeScript, run with `tsx`). It verifies EIP-3009 `transferWithAuthorization` signatures off-chain and settles them on-chain with its own gas wallet. It settles USDC only, on Base (`eip155:8453`), Arbitrum (`eip155:42161`) and Ethereum (`eip155:1`), plus the Base Sepolia and Arbitrum Sepolia testnets, using `@x402/evm` 2.34.0.

## Run it from a clone

```
git clone https://github.com/nirholas/x402-facilitator
cd x402-facilitator
cp .env.example .env
pnpm install
pnpm dev           # tsx watch, reads .env; pnpm start runs it once
```

Settings in `.env` (see `.env.example`):

- `FACILITATOR_PRIVATE_KEY` (required): a 32-byte `0x` hex key for a dedicated gas wallet. It pays gas, so it needs native balance on each enabled chain. The user creates and funds it. Never ask for it in chat, never print it, never commit `.env`.
- Nothing is enabled by default. Each network needs `ENABLE_<NETWORK>=true` (`BASE`, `ARBITRUM`, `ETHEREUM`, `BASE_SEPOLIA`, `ARBITRUM_SEPOLIA`) and `<NETWORK>_RPC_URL` (comma-separated list for fallbacks).
- Optional: `ATTESTATION_SEED` (Ed25519 + ML-DSA-65 settlement attestation), `RECEIPT_TIMEOUT_MS`, `PORT` (3402), `RATE_LIMIT_MAX`, `TRUST_PROXY`, `CORS_ORIGINS`, `LOG_LEVEL`.

Other scripts: `pnpm test` (vitest), `pnpm run lint`, `pnpm run typecheck`, `pnpm run build`. A `Dockerfile` and `docker-compose.yml` are in the repo root. Going live: `MAINNET.md`.

## HTTP API (x402 v2, spec section 7)

| Method | Path | Purpose |
| --- | --- | --- |
| `POST` | `/verify` | Verify a signed payment, read-only |
| `POST` | `/settle` | Verify, simulate, broadcast, wait for the receipt |
| `GET` | `/supported` | `{ kinds, extensions, signers }`, only networks the gas wallet can pay for now |
| `GET` | `/health`, `/ready` | Liveness; readiness (503 until a network can settle) |
| `GET` | `/info`, `/balances`, `/fees`, `/metrics`, `/status/:txHash` | Metadata, gas wallet, cost, counters, receipt lookup |
| `GET` | `/.well-known/x402-attestation-keys` | Attestation public keys (404 when off) |

Body for `/verify` and `/settle`: `{ "x402Version": 2, "paymentPayload": <PaymentPayload>, "paymentRequirements": <PaymentRequirements> }` exactly as in the x402 v2 spec. `paymentRequirements` is `{ scheme: "exact", network: "eip155:8453", amount: "10000", asset: <USDC>, payTo, maxTimeoutSeconds, extra: { name: "USD Coin", version: "2" } }` (Base Sepolia USDC uses `"USDC"`). Easiest: use `HTTPFacilitatorClient({ url })` from `@x402/core/http` in a seller built with `@x402/express`, `@x402/hono` or `@x402/next`.

Well-formed requests get 200 with `isValid`/`success` true or false and a spec error code; malformed ones get 400.

## Procedure for a paid endpoint

1. `GET /supported` to confirm the network you plan to advertise is listed.
2. On each paid request, `POST /verify`. Do the work only when `isValid` is true.
3. `POST /settle`. Release the content only when `success` is true. On `settlement_pending` (has a transaction hash) do not release yet and do not ask the buyer to sign again; retry `/settle` with the same payload or check the hash.

Settlement moves real funds. Before pointing a production service at a facilitator, tell the user which instance it is and which chains are enabled.
