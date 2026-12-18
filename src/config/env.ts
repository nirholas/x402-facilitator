import { z } from 'zod';
import type { Hex } from 'viem';

import { NETWORKS, type NetworkSpec } from './networks.js';

/** "true"/"1" → true; anything else (including unset) → false. */
const flag = z
  .string()
  .optional()
  .transform((v) => v !== undefined && ['true', '1', 'yes'].includes(v.trim().toLowerCase()));

const hex32 = z.string().regex(/^0x[0-9a-fA-F]{64}$/, 'must be 0x followed by 64 hex characters');

const rpcList = z
  .string()
  .optional()
  .transform((v) => (v ?? '').split(',').map((s) => s.trim()).filter(Boolean))
  .pipe(z.array(z.string().url()));

const envSchema = z.object({
  FACILITATOR_PRIVATE_KEY: hex32,

  ENABLE_BASE: flag,
  ENABLE_ARBITRUM: flag,
  ENABLE_ETHEREUM: flag,
  ENABLE_BASE_SEPOLIA: flag,
  ENABLE_ARBITRUM_SEPOLIA: flag,

  BASE_RPC_URL: rpcList,
  ARBITRUM_RPC_URL: rpcList,
  ETHEREUM_RPC_URL: rpcList,
  BASE_SEPOLIA_RPC_URL: rpcList,
  ARBITRUM_SEPOLIA_RPC_URL: rpcList,

  /** Optional per-network floor for the gas wallet, in wei. */
  BASE_MIN_GAS_WEI: z.coerce.bigint().optional(),
  ARBITRUM_MIN_GAS_WEI: z.coerce.bigint().optional(),
  ETHEREUM_MIN_GAS_WEI: z.coerce.bigint().optional(),
  BASE_SEPOLIA_MIN_GAS_WEI: z.coerce.bigint().optional(),
  ARBITRUM_SEPOLIA_MIN_GAS_WEI: z.coerce.bigint().optional(),

  RECEIPT_TIMEOUT_MS: z.coerce.number().int().min(1_000).max(600_000).default(60_000),
  GAS_CHECK_INTERVAL_MS: z.coerce.number().int().min(5_000).default(60_000),

  /** 32-byte seed for the optional post-quantum settlement attestation. Off when unset. */
  ATTESTATION_SEED: hex32.optional(),

  PORT: z.coerce.number().int().min(1).max(65535).default(3402),
  HOST: z.string().default('0.0.0.0'),
  RATE_LIMIT_MAX: z.coerce.number().int().positive().default(100),
  RATE_LIMIT_WINDOW_MS: z.coerce.number().int().positive().default(60_000),
  /** Use X-Forwarded-For for rate limiting. Only set behind a proxy that overwrites it. */
  TRUST_PROXY: flag,
  CORS_ORIGINS: z.string().default('*'),
  LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
});

export type Env = z.infer<typeof envSchema>;

export interface EnabledNetwork {
  spec: NetworkSpec;
  rpcUrls: string[];
  minGasWei?: bigint;
}

export interface FacilitatorConfig {
  privateKey: Hex;
  networks: EnabledNetwork[];
  receiptTimeoutMs: number;
  gasCheckIntervalMs: number;
  attestationSeed?: Hex;
  port: number;
  host: string;
  rateLimitMax: number;
  rateLimitWindowMs: number;
  trustProxy: boolean;
  corsOrigins: string[];
  logLevel: Env['LOG_LEVEL'];
}

/**
 * Parse the environment. Nothing is enabled by default: every network must be
 * switched on with `ENABLE_<KEY>=true` and given at least one RPC URL, so a
 * mainnet facilitator never starts by accident.
 */
export function loadConfig(source: NodeJS.ProcessEnv = process.env): FacilitatorConfig {
  const env = envSchema.parse(source);
  const networks: EnabledNetwork[] = [];

  for (const spec of NETWORKS) {
    if (!env[`ENABLE_${spec.key}`]) continue;
    const rpcUrls = env[`${spec.key}_RPC_URL`];
    if (rpcUrls.length === 0) {
      throw new Error(`ENABLE_${spec.key}=true needs ${spec.key}_RPC_URL (one URL or a comma-separated list)`);
    }
    networks.push({ spec, rpcUrls, minGasWei: env[`${spec.key}_MIN_GAS_WEI`] });
  }

  if (networks.length === 0) {
    throw new Error('No network enabled. Set ENABLE_<NETWORK>=true and <NETWORK>_RPC_URL (see .env.example).');
  }

  return {
    privateKey: env.FACILITATOR_PRIVATE_KEY as Hex,
    networks,
    receiptTimeoutMs: env.RECEIPT_TIMEOUT_MS,
    gasCheckIntervalMs: env.GAS_CHECK_INTERVAL_MS,
    attestationSeed: env.ATTESTATION_SEED as Hex | undefined,
    port: env.PORT,
    host: env.HOST,
    rateLimitMax: env.RATE_LIMIT_MAX,
    rateLimitWindowMs: env.RATE_LIMIT_WINDOW_MS,
    trustProxy: env.TRUST_PROXY,
    corsOrigins: env.CORS_ORIGINS.split(',').map((s) => s.trim()).filter(Boolean),
    logLevel: env.LOG_LEVEL,
  };
}
