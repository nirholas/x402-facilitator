import { afterEach, describe, expect, it, vi } from 'vitest';
import { HTTPFacilitatorClient } from '@x402/core/http';

import { ATTESTATION_EXTENSION_KEY, SettlementAttester, verifySettlementAttestation, type GeneralJws } from '../../src/core/attestation.js';
import { loadConfig } from '../../src/config/env.js';
import { BASE, body, buyerPays, createTestEnv, requirementsFor, type TestEnv } from '../helpers/env.js';

const SEED = '0x8f4c1e0b6a2d9c7e5f3a1b0c9d8e7f6a5b4c3d2e1f0a9b8c7d6e5f4a3b2c1d0e' as const;

function routeFetchTo(env: TestEnv) {
  vi.stubGlobal('fetch', (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    return env.app.request(url.pathname + url.search, init);
  });
}

afterEach(() => vi.unstubAllGlobals());

describe('works with the official @x402/core HTTPFacilitatorClient', () => {
  it('getSupported, verify and settle round-trip through the SDK client a seller uses', async () => {
    const env = await createTestEnv();
    routeFetchTo(env);
    const client = new HTTPFacilitatorClient({ url: 'https://facilitator.test' });

    const supported = await client.getSupported();
    expect(supported.kinds.map((k) => k.network)).toEqual(['eip155:8453']);

    const req = requirementsFor(BASE, env.payTo);
    const payload = await buyerPays(env.payer, req);
    const verified = await client.verify(payload, req);
    expect(verified.isValid).toBe(true);
    const settled = await client.settle(payload, req);
    expect(settled.success).toBe(true);
    expect(settled.transaction).toBe(env.chain.sent[0]);
  });

  it('the SDK client sees settlement_pending with the hash, never a bare failure', async () => {
    const env = await createTestEnv({ receiptTimeoutMs: 1_000 });
    routeFetchTo(env);
    const client = new HTTPFacilitatorClient({ url: 'https://facilitator.test' });
    const req = requirementsFor(BASE, env.payTo);
    const payload = await buyerPays(env.payer, req);
    env.chain.dropReceipts = true;
    const settled = await client.settle(payload, req);
    expect(settled).toMatchObject({ success: false, errorReason: 'settlement_pending', network: 'eip155:8453' });
    expect(settled.transaction).toBe(env.chain.sent[0]);
  });
});

describe('post-quantum settlement attestation (optional)', () => {
  it('is absent unless ATTESTATION_SEED is set', async () => {
    const env = await createTestEnv();
    const req = requirementsFor(BASE, env.payTo);
    const s = await env.post('/settle', body(await buyerPays(env.payer, req), req));
    expect(s.json.success).toBe(true);
    expect(s.json.extensions).toBeUndefined();
    expect((await env.get('/.well-known/x402-attestation-keys')).status).toBe(404);
  });

  it('signs what was settled with Ed25519 and ML-DSA-65; both verify against the published keys', async () => {
    const env = await createTestEnv({ attestationSeed: SEED });
    const req = requirementsFor(BASE, env.payTo, '250000');
    const payload = await buyerPays(env.payer, req);
    const s = await env.post('/settle', body(payload, req));
    expect(s.json.success).toBe(true);

    const keys = (await env.get('/.well-known/x402-attestation-keys')).json;
    expect(keys.keys.map((k: { alg: string }) => k.alg)).toEqual(['EdDSA', 'ML-DSA-65']);
    const jws = s.json.extensions[ATTESTATION_EXTENSION_KEY] as GeneralJws;
    const claims = verifySettlementAttestation(jws, keys);
    const auth = (payload.payload as { authorization: { nonce: string } }).authorization;
    expect(claims).toMatchObject({
      v: 1,
      iss: env.built.address,
      network: 'eip155:8453',
      transaction: s.json.transaction,
      payer: env.payer.address,
      payTo: env.payTo,
      asset: BASE.usdc,
      amount: '250000',
      nonce: auth.nonce,
      resource: 'https://seller.example/report',
    });
  });

  it('rejects a tampered payload, a missing ML-DSA signature and a missing Ed25519 signature', () => {
    const attester = new SettlementAttester(SEED);
    const keys = attester.publicKeys();
    const jws = attester.sign({
      v: 1, iss: '0x0', iat: 1, network: 'eip155:8453', transaction: '0xab', payer: '0x1', payTo: '0x2', asset: BASE.usdc, amount: '1', nonce: '0x3',
    });
    const forgedClaims = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(jws.payload, 'base64url').toString()), amount: '1000000' })).toString('base64url');
    expect(() => verifySettlementAttestation({ ...jws, payload: forgedClaims }, keys)).toThrow(/rejected/);
    expect(() => verifySettlementAttestation({ ...jws, signatures: [jws.signatures[0]!] }, keys)).toThrow(/ML-DSA-65 missing/);
    expect(() => verifySettlementAttestation({ ...jws, signatures: [jws.signatures[1]!] }, keys)).toThrow(/EdDSA missing/);
    expect(verifySettlementAttestation(jws, keys).amount).toBe('1');
  });

  it('derives the same keys from the same seed (so the published keys survive a restart)', () => {
    expect(new SettlementAttester(SEED).publicKeys()).toEqual(new SettlementAttester(SEED).publicKeys());
  });
});

describe('configuration', () => {
  const key = `0x${'11'.repeat(32)}`;

  it('enables nothing by default, so mainnet never starts by accident', () => {
    expect(() => loadConfig({ FACILITATOR_PRIVATE_KEY: key })).toThrow(/No network enabled/);
  });

  it('requires an RPC URL for each enabled network and accepts a comma-separated fallback list', () => {
    expect(() => loadConfig({ FACILITATOR_PRIVATE_KEY: key, ENABLE_BASE: 'true' })).toThrow(/BASE_RPC_URL/);
    const config = loadConfig({
      FACILITATOR_PRIVATE_KEY: key,
      ENABLE_BASE: 'true',
      BASE_RPC_URL: 'https://a.example/rpc, https://b.example/rpc',
      ENABLE_ARBITRUM: 'false',
      ARBITRUM_RPC_URL: 'https://c.example',
    });
    expect(config.networks.map((n) => n.spec.network)).toEqual(['eip155:8453']);
    expect(config.networks[0]!.rpcUrls).toEqual(['https://a.example/rpc', 'https://b.example/rpc']);
    expect(config.attestationSeed).toBeUndefined();
  });
});
