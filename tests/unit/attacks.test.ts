/**
 * The attack table from nirholas/agenti docs/x402-correctness.md §6, run
 * against this facilitator's HTTP API with real EIP-712 signatures over the
 * mainnet USDC domains ("USD Coin" / "2" at the real Base and Arbitrum
 * addresses). Only the chain (reads and broadcasts) is simulated.
 */
import { describe, expect, it } from 'vitest';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import type { PaymentPayload } from '@x402/core/types';

import {
  ARBITRUM,
  BASE,
  BASE_SEPOLIA,
  body,
  buyerPays,
  createTestEnv,
  nowSec,
  requirementsFor,
  signAuthorization,
} from '../helpers/env.js';

describe('happy path', () => {
  it('verifies, then settles exactly the signed amount to payTo on Base mainnet USDC', async () => {
    const env = await createTestEnv();
    const req = requirementsFor(BASE, env.payTo, '10000');
    const payload = await buyerPays(env.payer, req);

    const supported = await env.get('/supported');
    expect(supported.json.kinds).toEqual([{ x402Version: 2, scheme: 'exact', network: 'eip155:8453' }]);
    expect(supported.json.signers['eip155:*']).toEqual([env.built.address]);

    const v = await env.post('/verify', body(payload, req));
    expect(v.status).toBe(200);
    expect(v.json).toMatchObject({ isValid: true, payer: env.payer.address });
    expect(env.chain.sent).toHaveLength(0); // verify is read-only

    const s = await env.post('/settle', body(payload, req));
    expect(s.status).toBe(200);
    expect(s.json).toMatchObject({ success: true, network: 'eip155:8453', payer: env.payer.address });
    expect(s.json.transaction).toBe(env.chain.sent[0]);
    expect(env.chain.balanceOf(env.payTo)).toBe(10_000n);
    expect(env.chain.balanceOf(env.payer.address)).toBe(100_000_000n - 10_000n);
  });

  it('routes each network to its own chain and signer (Base and Arbitrum enabled together)', async () => {
    const env = await createTestEnv({ networks: [BASE, ARBITRUM] });
    const req = requirementsFor(ARBITRUM, env.payTo);
    const payload = await buyerPays(env.payer, req);
    const s = await env.post('/settle', body(payload, req));
    expect(s.json).toMatchObject({ success: true, network: 'eip155:42161' });
    expect(env.chains.get('eip155:42161')!.sent).toHaveLength(1);
    expect(env.chains.get('eip155:8453')!.sent).toHaveLength(0);
  });
});

describe('attack table', () => {
  it('A1 (facilitator form): a request without a payment payload is a 400, not a crash', async () => {
    const env = await createTestEnv();
    const r = await env.post('/verify', { x402Version: 2, paymentRequirements: requirementsFor(BASE, env.payTo) });
    expect(r.status).toBe(400);
    expect(r.json).toMatchObject({ isValid: false, invalidReason: 'invalid_payload' });
  });

  it('A2: malformed JSON, a non-object, garbage fields and an oversized body get 400', async () => {
    const env = await createTestEnv();
    expect((await env.post('/settle', '{not json')).status).toBe(400);
    expect((await env.post('/settle', '"eyJhIjoxfQ=="')).status).toBe(400);
    const req = requirementsFor(BASE, env.payTo);
    const payload = await buyerPays(env.payer, req);
    const broken = { ...payload, payload: { signature: 'nothex', authorization: { from: 'x' } } };
    const r = await env.post('/settle', body(broken as PaymentPayload, req));
    expect(r.status).toBe(400);
    expect(r.json.success).toBe(false);
    const huge = await env.post('/settle', { ...body(payload, req), pad: 'a'.repeat(20_000) });
    expect(huge.status).toBe(400);
    expect(env.chain.sent).toHaveLength(0);
  });

  it('A3: an authorization one atomic unit below (or above) the price is rejected; value must equal amount', async () => {
    const env = await createTestEnv();
    const req = requirementsFor(BASE, env.payTo, '10000');
    for (const value of [9_999n, 10_001n]) {
      const signed = await signAuthorization(env.payer, BASE, {
        from: env.payer.address, to: env.payTo, value, validAfter: nowSec() - 60n, validBefore: nowSec() + 60n,
      });
      const payload = { x402Version: 2, accepted: req, payload: signed } as unknown as PaymentPayload;
      const v = await env.post('/verify', body(payload, req));
      expect(v.json).toMatchObject({ isValid: false, invalidReason: 'invalid_exact_evm_payload_authorization_value_mismatch' });
      const s = await env.post('/settle', body(payload, req));
      expect(s.json.success).toBe(false);
    }
    // accepted.amount lowered to match a cheaper authorization, requirements unchanged
    const cheap = await buyerPays(env.payer, requirementsFor(BASE, env.payTo, '9999'));
    const s = await env.post('/settle', body(cheap, req));
    expect(s.json).toMatchObject({ success: false, errorReason: 'invalid_payload' });
    expect(env.chain.sent).toHaveLength(0);
  });

  it('A4: an authorization paying someone other than payTo is rejected, and so is rewriting payTo to the attacker', async () => {
    const env = await createTestEnv();
    const attacker = privateKeyToAccount(generatePrivateKey()).address;
    const req = requirementsFor(BASE, env.payTo);
    const signed = await signAuthorization(env.payer, BASE, {
      from: env.payer.address, to: attacker, value: 10_000n, validAfter: nowSec() - 60n, validBefore: nowSec() + 60n,
    });
    const toAttacker = { x402Version: 2, accepted: req, payload: signed } as unknown as PaymentPayload;
    expect((await env.post('/verify', body(toAttacker, req))).json).toMatchObject({
      isValid: false,
      invalidReason: 'invalid_exact_evm_payload_recipient_mismatch',
    });

    // Someone who intercepted a valid payment tries to settle it with payTo rewritten.
    const honest = await buyerPays(env.payer, req);
    const rewritten = requirementsFor(BASE, attacker);
    const s = await env.post('/settle', body({ ...honest, accepted: rewritten }, rewritten));
    expect(s.json).toMatchObject({ success: false, errorReason: 'invalid_exact_evm_payload_recipient_mismatch' });
    expect(env.chain.sent).toHaveLength(0);
    expect(env.chain.balanceOf(attacker)).toBe(0n);
  });

  it('A5: a look-alike token, and the testnet domain name "USDC" on mainnet, are refused before any chain call', async () => {
    const env = await createTestEnv();
    // (The SDK buyer refuses to sign for a non-default asset, so sign by hand.)
    const lookAlike = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02914' as const;
    const fake = { ...requirementsFor(BASE, env.payTo), asset: lookAlike };
    const signed = await signAuthorization(
      env.payer, BASE,
      { from: env.payer.address, to: env.payTo, value: 10_000n, validAfter: nowSec() - 60n, validBefore: nowSec() + 60n },
      { verifyingContract: lookAlike },
    );
    const payload = { x402Version: 2, accepted: fake, payload: signed } as unknown as PaymentPayload;
    const s = await env.post('/settle', body(payload, fake));
    expect(s.json).toMatchObject({ success: false, errorReason: 'invalid_payment_requirements' });

    const wrongName = { ...requirementsFor(BASE, env.payTo), extra: { name: 'USDC', version: '2' } };
    const p2 = await buyerPays(env.payer, wrongName);
    const v = await env.post('/verify', body(p2, wrongName));
    expect(v.json).toMatchObject({ isValid: false, invalidReason: 'invalid_exact_evm_token_name_mismatch' });
    expect(env.chain.sent).toHaveLength(0);
  });

  it('A6: a testnet payment sent to a mainnet-only facilitator, or signed for another chainId, is rejected', async () => {
    const env = await createTestEnv();
    const testnetReq = requirementsFor(BASE_SEPOLIA, env.payTo);
    const testnet = await buyerPays(env.payer, testnetReq);
    expect((await env.post('/settle', body(testnet, testnetReq))).json).toMatchObject({ success: false, errorReason: 'invalid_network' });

    // Signed over the Base Sepolia chainId but presented as a Base mainnet payment.
    const req = requirementsFor(BASE, env.payTo);
    const signed = await signAuthorization(
      env.payer, BASE,
      { from: env.payer.address, to: env.payTo, value: 10_000n, validAfter: nowSec() - 60n, validBefore: nowSec() + 60n },
      { chainId: 84532 },
    );
    const cross = { x402Version: 2, accepted: req, payload: signed } as unknown as PaymentPayload;
    expect((await env.post('/verify', body(cross, req))).json).toMatchObject({ isValid: false, invalidReason: 'invalid_exact_evm_signature' });

    // accepted names a different network than the requirements
    const mixed = await buyerPays(env.payer, req);
    const r = await env.post('/verify', body({ ...mixed, accepted: { ...mixed.accepted, network: 'eip155:42161' } }, req));
    expect(r.json.isValid).toBe(false);
    expect(env.chain.sent).toHaveLength(0);
  });

  it('A7: a signature by a key other than authorization.from is rejected', async () => {
    const env = await createTestEnv();
    const other = privateKeyToAccount(generatePrivateKey());
    const req = requirementsFor(BASE, env.payTo);
    const signed = await signAuthorization(other, BASE, {
      from: env.payer.address, to: env.payTo, value: 10_000n, validAfter: nowSec() - 60n, validBefore: nowSec() + 60n,
    });
    const forged = { x402Version: 2, accepted: req, payload: signed } as unknown as PaymentPayload;
    expect((await env.post('/verify', body(forged, req))).json).toMatchObject({ isValid: false, invalidReason: 'invalid_exact_evm_signature' });
    expect((await env.post('/settle', body(forged, req))).json.success).toBe(false);
    expect(env.chain.sent).toHaveLength(0);
  });

  it('A8: an expired validBefore and a future validAfter are rejected', async () => {
    const env = await createTestEnv();
    const req = requirementsFor(BASE, env.payTo);
    const expired = await signAuthorization(env.payer, BASE, {
      from: env.payer.address, to: env.payTo, value: 10_000n, validAfter: nowSec() - 600n, validBefore: nowSec() - 1n,
    });
    const future = await signAuthorization(env.payer, BASE, {
      from: env.payer.address, to: env.payTo, value: 10_000n, validAfter: nowSec() + 600n, validBefore: nowSec() + 900n,
    });
    const r1 = await env.post('/settle', body({ x402Version: 2, accepted: req, payload: expired } as unknown as PaymentPayload, req));
    expect(r1.json).toMatchObject({ success: false, errorReason: 'invalid_exact_evm_payload_authorization_valid_before' });
    const r2 = await env.post('/settle', body({ x402Version: 2, accepted: req, payload: future } as unknown as PaymentPayload, req));
    expect(r2.json).toMatchObject({ success: false, errorReason: 'invalid_exact_evm_payload_authorization_valid_after' });
    expect(env.chain.sent).toHaveLength(0);
  });

  it('A9: the same payload replayed after success is refused without a second broadcast', async () => {
    const env = await createTestEnv();
    const req = requirementsFor(BASE, env.payTo);
    const payload = await buyerPays(env.payer, req);
    expect((await env.post('/settle', body(payload, req))).json.success).toBe(true);

    const again = await env.post('/settle', body(payload, req));
    expect(again.json).toMatchObject({ success: false, errorReason: 'invalid_exact_evm_nonce_already_used' });
    const verifyAgain = await env.post('/verify', body(payload, req));
    expect(verifyAgain.json.isValid).toBe(false);
    expect(env.chain.sent).toHaveLength(1);
    expect(env.chain.balanceOf(env.payTo)).toBe(10_000n);
  });

  it('A9 after a restart: a fresh facilitator instance refuses the used nonce by simulation, spending no gas', async () => {
    const env = await createTestEnv();
    const req = requirementsFor(BASE, env.payTo);
    const payload = await buyerPays(env.payer, req);
    // The nonce was already used on chain (by this or another facilitator).
    const auth = (payload.payload as { authorization: { from: string; nonce: string } }).authorization;
    env.chain.used.add(`${auth.from.toLowerCase()}|${auth.nonce.toLowerCase()}`);
    const s = await env.post('/settle', body(payload, req));
    expect(s.json.success).toBe(false);
    expect(s.json.transaction).toBe('');
    expect(env.chain.sent).toHaveLength(0);
  });

  it('A10: five concurrent settles of one payload give exactly one success and one broadcast', async () => {
    const env = await createTestEnv();
    const req = requirementsFor(BASE, env.payTo);
    const payload = await buyerPays(env.payer, req);
    const results = await Promise.all(Array.from({ length: 5 }, () => env.post('/settle', body(payload, req))));
    expect(results.filter((r) => r.json.success === true)).toHaveLength(1);
    expect(env.chain.sent).toHaveLength(1);
    expect(env.chain.balanceOf(env.payTo)).toBe(10_000n);
  });

  it('A11: a payment made for route A (one price and payee) does not settle against route B', async () => {
    const env = await createTestEnv();
    const routeA = requirementsFor(BASE, env.payTo, '10000');
    const routeB = requirementsFor(BASE, env.payTo, '500000');
    const paidForA = await buyerPays(env.payer, routeA, 'https://seller.example/cheap');
    const r = await env.post('/settle', body(paidForA, routeB));
    expect(r.json.success).toBe(false);
    const forged = await env.post('/settle', body({ ...paidForA, accepted: routeB }, routeB));
    expect(forged.json).toMatchObject({ success: false, errorReason: 'invalid_exact_evm_payload_authorization_value_mismatch' });
    expect(env.chain.sent).toHaveLength(0);
  });

  it('A12: a broadcast with no receipt is settlement_pending WITH the hash; the retry reconciles without a second broadcast', async () => {
    const env = await createTestEnv({ receiptTimeoutMs: 1_000 });
    const req = requirementsFor(BASE, env.payTo);
    const payload = await buyerPays(env.payer, req);
    env.chain.dropReceipts = true;

    const first = await env.post('/settle', body(payload, req));
    expect(first.json).toMatchObject({ success: false, errorReason: 'settlement_pending', network: 'eip155:8453' });
    expect(first.json.transaction).toMatch(/^0x[0-9a-f]{64}$/);
    expect(first.json.transaction).toBe(env.chain.sent[0]);

    await env.chain.minePending();
    const retry = await env.post('/settle', body(payload, req));
    expect(retry.json).toMatchObject({ success: true, transaction: first.json.transaction });
    expect(env.chain.sent).toHaveLength(1);
    expect(env.chain.balanceOf(env.payTo)).toBe(10_000n);
  });

  it('A12: when the node accepts the transaction but the HTTP response fails, the hash is kept and the result is the real one', async () => {
    const env = await createTestEnv();
    const req = requirementsFor(BASE, env.payTo);
    const payload = await buyerPays(env.payer, req);
    env.chain.failResponseAfterAccept = 5; // every send attempt (including viem's retry) answers 502
    const s = await env.post('/settle', body(payload, req));
    expect(s.json).toMatchObject({ success: true });
    expect(s.json.transaction).toBe(env.chain.sent[0]);
    expect(env.chain.sent).toHaveLength(1);
  });

  it('A12: a definitive broadcast rejection (insufficient gas) is a final failure with no hash, and the nonce is not burned', async () => {
    const env = await createTestEnv();
    const req = requirementsFor(BASE, env.payTo);
    env.chain.gasWalletWei = 1n; // monitor last saw it funded; the node now refuses
    const payload = await buyerPays(env.payer, req);
    const s = await env.post('/settle', body(payload, req));
    expect(s.json).toMatchObject({ success: false, transaction: '' });
    expect(s.json.errorReason).not.toBe('settlement_pending');
    expect(env.chain.sent).toHaveLength(0);

    env.chain.gasWalletWei = 10n ** 18n;
    const again = await env.post('/settle', body(payload, req));
    expect(again.json.success).toBe(true);
  });

  it('A12: RPC down means no network is advertised and payments are refused, not approved', async () => {
    const env = await createTestEnv();
    env.chain.down = true;
    await env.built.gas.refresh();
    expect((await env.get('/supported')).json.kinds).toEqual([]);
    const req = requirementsFor(BASE, env.payTo);
    const payload = await buyerPays(env.payer, req);
    expect((await env.post('/verify', body(payload, req))).json).toMatchObject({ isValid: false, invalidReason: 'invalid_network' });
    expect((await env.post('/settle', body(payload, req))).json).toMatchObject({ success: false, errorReason: 'invalid_network' });
    const balances = await env.get('/balances');
    expect(JSON.stringify(balances.json)).not.toContain('rpc.invalid'); // RPC URLs (API keys) are redacted
    expect((await env.get('/ready')).status).toBe(503);
    expect((await env.get('/health')).json.status).toBe('not_settling');
  });

  it('A13: an x402Version 1 payload is rejected with invalid_x402_version', async () => {
    const env = await createTestEnv();
    const req = requirementsFor(BASE, env.payTo);
    const payload = await buyerPays(env.payer, req);
    const v1 = await env.post('/verify', { x402Version: 1, paymentPayload: { ...payload, x402Version: 1 }, paymentRequirements: req });
    expect(v1.json).toMatchObject({ isValid: false, invalidReason: 'invalid_x402_version' });
    const legacy = await env.post('/settle', {
      x402Version: 1,
      paymentPayload: { x402Version: 1, scheme: 'exact', network: 'base', payload: payload.payload },
      paymentRequirements: { scheme: 'exact', network: 'base', maxAmountRequired: '10000', asset: BASE.usdc, payTo: env.payTo },
    });
    expect(legacy.json).toMatchObject({ success: false, errorReason: 'invalid_x402_version' });
    expect(env.chain.sent).toHaveLength(0);
  });

  it('A14: price parameters in the query string or body are ignored; only paymentRequirements.amount counts', async () => {
    const env = await createTestEnv();
    const req = requirementsFor(BASE, env.payTo, '10000');
    const payload = await buyerPays(env.payer, req);
    const s = await env.post('/settle?amount=1&price=0', { ...body(payload, req), amount: '1', price: '0' });
    expect(s.json.success).toBe(true);
    expect(env.chain.balanceOf(env.payTo)).toBe(10_000n);
  });
});

describe('gas wallet and payload types', () => {
  it('a network whose gas wallet holds 0 ETH is not advertised and refuses payments', async () => {
    const env = await createTestEnv({ gasWalletWei: 0n });
    expect((await env.get('/supported')).json.kinds).toEqual([]);
    const req = requirementsFor(BASE, env.payTo);
    const payload = await buyerPays(env.payer, req);
    const s = await env.post('/settle', body(payload, req));
    expect(s.json).toMatchObject({ success: false, errorReason: 'invalid_network' });
    expect(env.chain.sent).toHaveLength(0);
  });

  it('Permit2 payloads are refused as unsupported (this facilitator settles EIP-3009 only)', async () => {
    const env = await createTestEnv();
    const req = requirementsFor(BASE, env.payTo);
    const payload = { x402Version: 2, accepted: req, payload: { signature: '0x00', permit2Authorization: {} } } as unknown as PaymentPayload;
    expect((await env.post('/verify', body(payload, req))).json).toMatchObject({ isValid: false, invalidReason: 'unsupported_payload_type' });
  });

  it('a zero-amount requirement is refused so nobody can make the wallet pay gas for nothing', async () => {
    const env = await createTestEnv();
    const req = requirementsFor(BASE, env.payTo, '0');
    const payload = await buyerPays(env.payer, req);
    expect((await env.post('/settle', body(payload, req))).json).toMatchObject({ success: false, errorReason: 'invalid_payment_requirements' });
  });

  it('settlements from many payers at once get distinct nonces and all land', async () => {
    const env = await createTestEnv();
    const payers = Array.from({ length: 6 }, () => privateKeyToAccount(generatePrivateKey()));
    for (const p of payers) env.chain.mint(p.address, 1_000_000n);
    const req = requirementsFor(BASE, env.payTo);
    const payloads = await Promise.all(payers.map((p) => buyerPays(p, req)));
    const results = await Promise.all(payloads.map((p) => env.post('/settle', body(p, req))));
    expect(results.every((r) => r.json.success === true)).toBe(true);
    expect(env.chain.sent).toHaveLength(6);
    expect(env.chain.balanceOf(env.payTo)).toBe(60_000n);
  });
});
