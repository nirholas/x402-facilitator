/**
 * First real payment through a running facilitator: a buyer signs a 0.01 USDC
 * EIP-3009 authorization with the official @x402/core client, then this
 * script calls /verify and /settle through the official HTTPFacilitatorClient,
 * exactly as an x402 seller would.
 *
 *   FACILITATOR_URL=https://facilitator.example \
 *   NETWORK=eip155:8453 \
 *   BUYER_PRIVATE_KEY=0x... \     # holds >= 0.01 USDC on NETWORK, needs no ETH
 *   PAY_TO=0x... \                # the seller; a fresh address you control
 *   CONFIRM_MAINNET=yes \         # required for a mainnet NETWORK
 *   pnpm tsx scripts/first-payment.ts
 *
 * This moves real USDC on mainnet. It prints the transaction hash; record it.
 */
import { privateKeyToAccount } from 'viem/accounts';
import { x402Client } from '@x402/core/client';
import { HTTPFacilitatorClient } from '@x402/core/http';
import { registerExactEvmScheme } from '@x402/evm/exact/client';
import type { PaymentRequirements } from '@x402/core/types';

import { findNetwork } from '../src/config/networks.js';

const need = (name: string) => {
  const v = process.env[name];
  if (!v) throw new Error(`set ${name}`);
  return v;
};

const spec = findNetwork(need('NETWORK'));
if (!spec) throw new Error('NETWORK must be one of eip155:8453, eip155:42161, eip155:1, eip155:84532, eip155:421614');
if (!spec.testnet && process.env.CONFIRM_MAINNET !== 'yes') throw new Error(`${spec.network} is mainnet: set CONFIRM_MAINNET=yes to move real USDC`);

const buyer = privateKeyToAccount(need('BUYER_PRIVATE_KEY') as `0x${string}`);
const requirements = {
  scheme: 'exact',
  network: spec.network,
  amount: process.env.AMOUNT ?? '10000',
  asset: spec.usdc,
  payTo: need('PAY_TO'),
  maxTimeoutSeconds: 60,
  extra: { name: spec.usdcName, version: spec.usdcVersion },
} as PaymentRequirements;

const facilitator = new HTTPFacilitatorClient({ url: need('FACILITATOR_URL') });
const supported = await facilitator.getSupported();
if (!supported.kinds.some((k) => k.network === spec.network && k.x402Version === 2)) {
  throw new Error(`facilitator does not advertise ${spec.network}; check /balances (gas wallet) and /health`);
}

const client = new x402Client();
registerExactEvmScheme(client, { signer: buyer });
const payload = await client.createPaymentPayload({
  x402Version: 2,
  resource: { url: 'https://example.invalid/first-payment', description: 'first payment test', mimeType: 'text/plain' },
  accepts: [requirements],
});

const verified = await facilitator.verify(payload, requirements);
console.log('verify:', JSON.stringify(verified));
if (!verified.isValid) process.exit(1);

const settled = await facilitator.settle(payload, requirements);
console.log('settle:', JSON.stringify(settled, null, 2));
if (settled.errorReason === 'settlement_pending') {
  console.log(`Pending: do NOT sign again. Check ${spec.explorer}/tx/${settled.transaction}`);
} else if (settled.success) {
  console.log(`Settled: ${spec.explorer}/tx/${settled.transaction}`);
}
