# AGENTS.md

Operating notes for AI coding agents (Claude Code, Codex, Cursor, Copilot and others) working in this repository. Everything here is derived from the files actually in the tree, so trust it over guesses, and update it when the facts change.

## What this repository is

A self-hosted x402 v2 facilitator (Hono on Node.js, TypeScript). `/verify`, `/settle` and `/supported` follow the x402 v2 spec section 7; verification and settlement are `@x402/evm`'s `ExactEvmScheme` inside `@x402/core`'s `x402Facilitator` (2.34.0). It settles USDC through EIP-3009 from its own gas wallet on Base, Arbitrum and Ethereum. Do not reintroduce hand-written signature verification: extend `src/core/service.ts` (request checks) or `src/core/signer.ts` (broadcasting) instead. The correctness checklist is nirholas/agenti `docs/x402-correctness.md`; `tests/unit/attacks.test.ts` covers its attack table.

- Source: https://github.com/nirholas/x402-facilitator
- Primary language: TypeScript
- License: proprietary, all rights reserved (see the LICENSE file). Do not relicense or add license headers.

## Repository layout

- `src/index.ts`: entry (env, gas check, serve)
- `src/app.ts`: Hono routes
- `src/core/service.ts`: request parsing, allowlist, duplicate guard, attestation
- `src/core/signer.ts`: per-network signer that signs locally and never loses a broadcast hash
- `src/core/gas-monitor.ts`: which networks the gas wallet can pay for
- `src/core/attestation.ts`: optional Ed25519 + ML-DSA-65 settlement attestation
- `src/config/`: env parsing and the network/USDC table
- `tests/unit/`: vitest suites against an in-memory JSON-RPC node (`tests/helpers/mock-chain.ts`)
- `tests/fork/`: Base mainnet fork test, runs when `FORK_RPC_URL` is set
- `scripts/`: `measure-gas.ts` (read-only) and `first-payment.ts` (moves real USDC)
- `docs/`: the flow diagram
- `MAINNET.md`: go-live checklist
- `plugins/`: a Claude Code skill that explains how to run and call the service
- `README.md`
- `LICENSE`
- `package.json`
- `Dockerfile`

Tests live in `tests/`. Add or update a test next to the code you change.

## Setup

```bash
pnpm install
```

## Commands

| Task | Command |
|---|---|
| dev | `pnpm run dev` |
| start | `pnpm start` |
| build | `pnpm run build` |
| test | `pnpm test` |
| lint | `pnpm run lint` |
| typecheck | `pnpm run typecheck` |
| run with Docker | `docker compose up` |
| build image | `docker build .` |

Run the test and lint commands above before you consider a change finished. If a command fails on code you did not touch, say so in your report instead of silently skipping it.

## Notes

- `FACILITATOR_PRIVATE_KEY` is required. `pnpm dev` and `pnpm start` read `.env` automatically. Never print or commit the key.
- A network is active only when `ENABLE_<NETWORK>` is true and its RPC URL is set. Nothing is enabled by default.
- `pnpm run typecheck`, `pnpm run lint` and `pnpm test` are clean; keep them that way.
- Never broadcast through anything but `createNetworkSigner`, and never return a settle failure with an empty `transaction` after a broadcast.

## Conventions

- TypeScript runs in strict mode; do not loosen `tsconfig.json` to make an error go away.
- `.env` files are gitignored; never commit credentials, and read configuration from environment variables.
- Read the surrounding code before adding to it, and match its naming, file organisation and error-handling style.
- Keep `README.md` accurate: if a change alters behaviour, commands or configuration, update the docs in the same commit.
- Do not leave TODO comments, stub functions, placeholder data or commented-out code behind. Finish what you start or leave it out.
- Small, focused commits with a subject line that describes the change, not the act of committing.

## Where to raise things

- Bugs and feature requests: https://github.com/nirholas/x402-facilitator/issues
- Questions and ideas: https://github.com/nirholas/x402-facilitator/discussions
- Security issues: report privately at https://github.com/nirholas/x402-facilitator/security/advisories/new, never in a public issue.
