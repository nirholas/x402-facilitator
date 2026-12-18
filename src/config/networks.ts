import type { Address, Chain } from 'viem';
import { arbitrum, arbitrumSepolia, base, baseSepolia, mainnet } from 'viem/chains';

/**
 * One EVM network this facilitator can settle on, with the only asset it
 * settles there: Circle USDC through EIP-3009 `transferWithAuthorization`.
 *
 * `usdcName` / `usdcVersion` are the token's EIP-712 domain. They were read
 * from each contract's `name()` and `version()` on 2026-12-18. Base Sepolia
 * USDC is "USDC", every other one is "USD Coin"; a payment signed with the
 * wrong name recovers to a different address and fails.
 */
export interface NetworkSpec {
  /** Short key used in env var names (`ENABLE_<KEY>`, `<KEY>_RPC_URL`). */
  key: 'BASE' | 'BASE_SEPOLIA' | 'ARBITRUM' | 'ARBITRUM_SEPOLIA' | 'ETHEREUM';
  /** CAIP-2 network id, the only network form x402 v2 uses. */
  network: `eip155:${number}`;
  chainId: number;
  chain: Chain;
  testnet: boolean;
  usdc: Address;
  usdcName: string;
  usdcVersion: string;
  explorer: string;
}

export const NETWORKS: readonly NetworkSpec[] = [
  {
    key: 'BASE',
    network: 'eip155:8453',
    chainId: 8453,
    chain: base,
    testnet: false,
    usdc: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
    usdcName: 'USD Coin',
    usdcVersion: '2',
    explorer: 'https://basescan.org',
  },
  {
    key: 'ARBITRUM',
    network: 'eip155:42161',
    chainId: 42161,
    chain: arbitrum,
    testnet: false,
    usdc: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831',
    usdcName: 'USD Coin',
    usdcVersion: '2',
    explorer: 'https://arbiscan.io',
  },
  {
    key: 'ETHEREUM',
    network: 'eip155:1',
    chainId: 1,
    chain: mainnet,
    testnet: false,
    usdc: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48',
    usdcName: 'USD Coin',
    usdcVersion: '2',
    explorer: 'https://etherscan.io',
  },
  {
    key: 'BASE_SEPOLIA',
    network: 'eip155:84532',
    chainId: 84532,
    chain: baseSepolia,
    testnet: true,
    usdc: '0x036CbD53842c5426634e7929541eC2318f3dCF7e',
    usdcName: 'USDC',
    usdcVersion: '2',
    explorer: 'https://sepolia.basescan.org',
  },
  {
    key: 'ARBITRUM_SEPOLIA',
    network: 'eip155:421614',
    chainId: 421614,
    chain: arbitrumSepolia,
    testnet: true,
    usdc: '0x75faf114eafb1BDbe2F0316DF893fd58CE46AA4d',
    usdcName: 'USD Coin',
    usdcVersion: '2',
    explorer: 'https://sepolia.arbiscan.io',
  },
];

export function findNetwork(network: string): NetworkSpec | undefined {
  return NETWORKS.find((n) => n.network === network);
}
