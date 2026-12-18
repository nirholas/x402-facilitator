/**
 * Settlement against a local fork of Base mainnet: the real USDC contract at
 * 0x8335…2913, real "USD Coin"/"2" domain, real gas.
 *
 * Runs only when FORK_RPC_URL points at an anvil fork, for example:
 *   anvil --fork-url https://base-rpc.publicnode.com --port 8545
 *   FORK_RPC_URL=http://127.0.0.1:8545 pnpm test tests/fork
 *
 * Uses fresh random keys for the gas wallet, buyer and seller (anvil's default
 * accounts carry EIP-7702 sweeper code on mainnet and must not be payees).
 */
import { describe, expect, it } from 'vitest';
import { createPublicClient, encodeAbiParameters, http, keccak256, parseAbi, toHex, type Address } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { base } from 'viem/chains';

import { buildFacilitator } from '../../src/core/build.js';
import { createApp } from '../../src/app.js';
import { BASE, body, buyerPays, requirementsFor } from '../helpers/env.js';

const FORK = process.env.FORK_RPC_URL;
const usdcAbi = parseAbi(['function balanceOf(address) view returns (uint256)', 'function authorizationState(address,bytes32) view returns (bool)']);

describe.skipIf(!FORK)('Base mainnet fork', () => {
  it('settles a real EIP-3009 payment, refuses its replay, and the chain agrees', async () => {
    const rpc = createPublicClient({ chain: base, transport: http(FORK) });
    const gasKey = generatePrivateKey();
    const gasWallet = privateKeyToAccount(gasKey).address;
    const buyer = privateKeyToAccount(generatePrivateKey());
    const seller = privateKeyToAccount(generatePrivateKey()).address as Address;

    await rpc.request({ method: 'anvil_setBalance' as never, params: [gasWallet, toHex(10n ** 17n)] as never });
    // FiatToken keeps balances in mapping slot 9.
    const slot = keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], [buyer.address, 9n]));
    await rpc.request({ method: 'anvil_setStorageAt' as never, params: [BASE.usdc, slot, toHex(1_000_000n, { size: 32 })] as never });

    const built = buildFacilitator({
      privateKey: gasKey,
      networks: [{ spec: BASE, rpcUrls: [FORK!] }],
      receiptTimeoutMs: 30_000,
    }, { pollingIntervalMs: 200 });
    await built.gas.refresh();
    const app = createApp(built);
    const post = async (path: string, b: unknown) => {
      const res = await app.request(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) });
      return res.json() as Promise<Record<string, unknown>>;
    };

    const req = requirementsFor(BASE, seller, '10000');
    const payload = await buyerPays(buyer, req);
    expect(await post('/verify', body(payload, req))).toMatchObject({ isValid: true });
    const settled = await post('/settle', body(payload, req));
    expect(settled).toMatchObject({ success: true, network: 'eip155:8453' });

    expect(await rpc.readContract({ address: BASE.usdc, abi: usdcAbi, functionName: 'balanceOf', args: [seller] })).toBe(10_000n);
    const nonce = (payload.payload as { authorization: { nonce: `0x${string}` } }).authorization.nonce;
    expect(await rpc.readContract({ address: BASE.usdc, abi: usdcAbi, functionName: 'authorizationState', args: [buyer.address, nonce] })).toBe(true);

    const receipt = await rpc.getTransactionReceipt({ hash: settled.transaction as `0x${string}` });
    console.log(`fork settlement gasUsed=${receipt.gasUsed}`);

    expect((await post('/settle', body(payload, req))).success).toBe(false);
    expect(await rpc.readContract({ address: BASE.usdc, abi: usdcAbi, functionName: 'balanceOf', args: [seller] })).toBe(10_000n);
  }, 120_000);
});
