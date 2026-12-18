/**
 * Measure the gas of one USDC `transferWithAuthorization` settlement on each
 * mainnet, read-only: `eth_estimateGas` with a state override that gives a
 * throwaway payer some USDC, and a real EIP-712 signature over the real
 * domain. Nothing is signed by a funded key and nothing is broadcast.
 *
 *   pnpm tsx scripts/measure-gas.ts
 *
 * Override RPCs with BASE_RPC_URL / ARBITRUM_RPC_URL / ETHEREUM_RPC_URL (first URL used).
 */
import { createPublicClient, encodeFunctionData, encodeAbiParameters, formatEther, http, keccak256, parseSignature, toHex, type Address } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { randomBytes } from 'node:crypto';
import { eip3009ABI } from '@x402/evm';

import { NETWORKS } from '../src/config/networks.js';

const DEFAULT_RPC: Record<string, string> = {
  'eip155:8453': 'https://base-rpc.publicnode.com',
  'eip155:42161': 'https://arbitrum-one-rpc.publicnode.com',
  'eip155:1': 'https://ethereum-rpc.publicnode.com',
};

// FiatToken stores balances (v2.2: balanceAndBlacklistStates) in mapping slot 9.
const BALANCE_SLOT = 9n;

async function measure(network: string, recipientHolds: boolean) {
  const spec = NETWORKS.find((n) => n.network === network)!;
  const rpc = (process.env[`${spec.key}_RPC_URL`] ?? DEFAULT_RPC[network]!).split(',')[0]!.trim();
  const client = createPublicClient({ chain: spec.chain, transport: http(rpc) });
  const payer = privateKeyToAccount(generatePrivateKey());
  const facilitator = privateKeyToAccount(generatePrivateKey());
  const payTo = privateKeyToAccount(generatePrivateKey()).address as Address;
  const now = BigInt(Math.floor(Date.now() / 1000));
  const message = { from: payer.address, to: payTo, value: 10_000n, validAfter: now - 600n, validBefore: now + 600n, nonce: toHex(randomBytes(32)) };
  const signature = await payer.signTypedData({
    domain: { name: spec.usdcName, version: spec.usdcVersion, chainId: spec.chainId, verifyingContract: spec.usdc },
    types: {
      TransferWithAuthorization: [
        { name: 'from', type: 'address' }, { name: 'to', type: 'address' }, { name: 'value', type: 'uint256' },
        { name: 'validAfter', type: 'uint256' }, { name: 'validBefore', type: 'uint256' }, { name: 'nonce', type: 'bytes32' },
      ],
    },
    primaryType: 'TransferWithAuthorization',
    message,
  });
  const { r, s, v, yParity } = parseSignature(signature);
  const data = encodeFunctionData({
    abi: eip3009ABI,
    functionName: 'transferWithAuthorization',
    args: [message.from, message.to, message.value, message.validAfter, message.validBefore, message.nonce, Number(v ?? BigInt(yParity + 27)), r, s],
  });
  const slot = (a: Address) => keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], [a, BALANCE_SLOT]));
  const stateDiff = [{ slot: slot(payer.address), value: toHex(1_000_000n, { size: 32 }) }];
  if (recipientHolds) stateDiff.push({ slot: slot(payTo), value: toHex(5_000_000n, { size: 32 }) });
  const gas = await client.estimateGas({
    account: facilitator.address,
    to: spec.usdc,
    data,
    stateOverride: [{ address: spec.usdc, stateDiff }],
  });
  const gasPrice = await client.getGasPrice();
  return { gas, gasPrice };
}

for (const network of ['eip155:8453', 'eip155:42161', 'eip155:1']) {
  try {
    const cold = await measure(network, false);
    const warm = await measure(network, true);
    const per1000 = cold.gas * cold.gasPrice * 1000n;
    console.log(
      `${network}: new recipient ${cold.gas} gas, existing holder ${warm.gas} gas; gas price ${cold.gasPrice} wei; ` +
        `1,000 settlements at the new-recipient figure ≈ ${formatEther(per1000)} ETH at today's price`,
    );
  } catch (error) {
    console.log(`${network}: ${(error as Error).message.split('\n')[0]}`);
  }
}
