import { generatePrivateKey, privateKeyToAccount, type PrivateKeyAccount } from 'viem/accounts';
import { toHex, type Address, type Hex } from 'viem';
import { randomBytes } from 'node:crypto';
import { x402Client } from '@x402/core/client';
import { registerExactEvmScheme } from '@x402/evm/exact/client';
import type { PaymentPayload, PaymentRequirements } from '@x402/core/types';

import { NETWORKS, type NetworkSpec } from '../../src/config/networks.js';
import { buildFacilitator, type BuiltFacilitator } from '../../src/core/build.js';
import { rpcTransport } from '../../src/core/signer.js';
import { createApp } from '../../src/app.js';
import { MockChain } from './mock-chain.js';

export const BASE = NETWORKS.find((n) => n.network === 'eip155:8453')!;
export const ARBITRUM = NETWORKS.find((n) => n.network === 'eip155:42161')!;
export const BASE_SEPOLIA = NETWORKS.find((n) => n.network === 'eip155:84532')!;

export interface TestEnv {
  app: ReturnType<typeof createApp>;
  built: BuiltFacilitator;
  chains: Map<string, MockChain>;
  chain: MockChain;
  payer: PrivateKeyAccount;
  /** A fresh random payee; never an anvil default account. */
  payTo: Address;
  post: (path: string, body: unknown, headers?: Record<string, string>) => Promise<{ status: number; json: any }>;
  get: (path: string) => Promise<{ status: number; json: any }>;
}

export async function createTestEnv(opts: {
  networks?: NetworkSpec[];
  gasWalletWei?: bigint;
  attestationSeed?: Hex;
  receiptTimeoutMs?: number;
  payerUsdc?: bigint;
} = {}): Promise<TestEnv> {
  const networks = opts.networks ?? [BASE];
  const chains = new Map<string, MockChain>();
  for (const spec of networks) {
    chains.set(
      spec.network,
      new MockChain({ chainId: spec.chainId, usdc: spec.usdc, name: spec.usdcName, version: spec.usdcVersion, gasWalletWei: opts.gasWalletWei }),
    );
  }
  const built = buildFacilitator(
    {
      privateKey: generatePrivateKey(),
      networks: networks.map((spec) => ({ spec, rpcUrls: [`https://rpc.invalid/${spec.chainId}`] })),
      receiptTimeoutMs: opts.receiptTimeoutMs ?? 2_000,
      attestationSeed: opts.attestationSeed,
    },
    { transportFor: (urls, network) => rpcTransport(urls, { fetchFn: chains.get(network)!.fetch }), pollingIntervalMs: 25 },
  );
  await built.gas.refresh();
  const app = createApp(built, { rateLimitMax: 10_000 });
  const payer = privateKeyToAccount(generatePrivateKey());
  for (const c of chains.values()) c.mint(payer.address, opts.payerUsdc ?? 100_000_000n);

  const post = async (path: string, body: unknown, headers: Record<string, string> = {}) => {
    const res = await app.request(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    });
    const text = await res.text();
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      json = text;
    }
    return { status: res.status, json };
  };
  const get = async (path: string) => {
    const res = await app.request(path);
    return { status: res.status, json: await res.json() };
  };

  return {
    app,
    built,
    chains,
    chain: chains.get(networks[0]!.network)!,
    payer,
    payTo: privateKeyToAccount(generatePrivateKey()).address,
    post,
    get,
  };
}

/** Requirements as a seller using @x402/core would build them: mainnet USDC, "USD Coin"/"2". */
export function requirementsFor(spec: NetworkSpec, payTo: Address, amount = '10000'): PaymentRequirements {
  return {
    scheme: 'exact',
    network: spec.network,
    amount,
    asset: spec.usdc,
    payTo,
    maxTimeoutSeconds: 60,
    extra: { name: spec.usdcName, version: spec.usdcVersion },
  } as PaymentRequirements;
}

/** Sign a payment the way a real buyer does: @x402/core x402Client + @x402/evm ExactEvmScheme. */
export async function buyerPays(payer: PrivateKeyAccount, requirements: PaymentRequirements, resourceUrl = 'https://seller.example/report'): Promise<PaymentPayload> {
  const client = new x402Client();
  registerExactEvmScheme(client, { signer: payer });
  return client.createPaymentPayload({
    x402Version: 2,
    resource: { url: resourceUrl, description: 'test', mimeType: 'application/json' },
    accepts: [requirements],
  });
}

/** Sign an EIP-3009 authorization by hand, for attacks the SDK client would never produce. */
export async function signAuthorization(
  signer: PrivateKeyAccount,
  spec: NetworkSpec,
  auth: { from: Address; to: Address; value: bigint; validAfter: bigint; validBefore: bigint; nonce?: Hex },
  domain: { name?: string; version?: string; chainId?: number; verifyingContract?: Address } = {},
) {
  const nonce = auth.nonce ?? toHex(randomBytes(32));
  const signature = await signer.signTypedData({
    domain: {
      name: domain.name ?? spec.usdcName,
      version: domain.version ?? spec.usdcVersion,
      chainId: domain.chainId ?? spec.chainId,
      verifyingContract: domain.verifyingContract ?? spec.usdc,
    },
    types: {
      TransferWithAuthorization: [
        { name: 'from', type: 'address' },
        { name: 'to', type: 'address' },
        { name: 'value', type: 'uint256' },
        { name: 'validAfter', type: 'uint256' },
        { name: 'validBefore', type: 'uint256' },
        { name: 'nonce', type: 'bytes32' },
      ],
    },
    primaryType: 'TransferWithAuthorization',
    message: { ...auth, nonce },
  });
  return {
    signature,
    authorization: {
      from: auth.from,
      to: auth.to,
      value: auth.value.toString(),
      validAfter: auth.validAfter.toString(),
      validBefore: auth.validBefore.toString(),
      nonce,
    },
  };
}

export function body(payload: PaymentPayload, requirements: PaymentRequirements) {
  return { x402Version: 2, paymentPayload: payload, paymentRequirements: requirements };
}

export const nowSec = () => BigInt(Math.floor(Date.now() / 1000));
