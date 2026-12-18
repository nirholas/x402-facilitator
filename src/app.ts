import { Hono, type Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { cors } from 'hono/cors';
import { secureHeaders } from 'hono/secure-headers';
import { formatEther, formatGwei, type Hex } from 'viem';

import { NETWORKS } from './config/networks.js';
import type { BuiltFacilitator } from './core/build.js';
import { SETTLEMENT_GAS_BUDGET } from './core/gas-monitor.js';
import { ATTESTATION_EXTENSION_KEY } from './core/attestation.js';
import { rateLimit } from './middleware/rate-limit.js';
import { logger } from './utils/logger.js';
import { metrics } from './utils/metrics.js';

export const FACILITATOR_VERSION = '3.0.0';
export const MAX_BODY_BYTES = 16 * 1024;

export interface AppOptions {
  corsOrigins?: string[];
  rateLimitMax?: number;
  rateLimitWindowMs?: number;
  trustProxy?: boolean;
}

const startedAt = Date.now();

async function readJson(c: Context): Promise<unknown> {
  try {
    return await c.req.json();
  } catch {
    return Symbol.for('malformed');
  }
}

export function createApp(built: BuiltFacilitator, opts: AppOptions = {}): Hono {
  const { service, gas, address, signers, attester } = built;
  const app = new Hono();

  app.use('*', secureHeaders());
  const origins = opts.corsOrigins ?? ['*'];
  app.use('*', origins.includes('*') ? cors() : cors({ origin: origins }));

  for (const path of ['/verify', '/settle']) {
    app.use(
      path,
      bodyLimit({
        maxSize: MAX_BODY_BYTES,
        onError: (c) => c.json({ error: 'invalid_payload', message: `request body over ${MAX_BODY_BYTES} bytes` }, 400),
      }),
    );
    app.use(path, rateLimit({ max: opts.rateLimitMax ?? 100, windowMs: opts.rateLimitWindowMs ?? 60_000, trustProxy: opts.trustProxy ?? false }));
  }

  app.post('/verify', async (c) => {
    const body = await readJson(c);
    if (typeof body === 'symbol') {
      return c.json({ isValid: false, invalidReason: 'invalid_payload', invalidMessage: 'body is not valid JSON' }, 400);
    }
    const { status, body: out } = await service.verify(body);
    return c.json(out, status as 200);
  });

  app.post('/settle', async (c) => {
    const body = await readJson(c);
    if (typeof body === 'symbol') {
      return c.json({ success: false, errorReason: 'invalid_payload', errorMessage: 'body is not valid JSON', transaction: '', network: '' }, 400);
    }
    const { status, body: out } = await service.settle(body);
    return c.json(out, status as 200);
  });

  app.get('/supported', (c) => c.json(service.supported()));

  const networkHealth = () => gas.all().map((s) => ({ network: s.network, reachable: s.reachable, funded: s.funded }));

  // Liveness: the process is up. Always 200.
  app.get('/health', (c) => {
    const networks = networkHealth();
    const settling = networks.filter((n) => n.reachable && n.funded).length;
    return c.json({
      status: settling === networks.length ? 'ok' : settling > 0 ? 'degraded' : 'not_settling',
      version: FACILITATOR_VERSION,
      uptime: Math.floor((Date.now() - startedAt) / 1000),
      networks,
    });
  });

  // Readiness: 200 only when at least one network can settle right now.
  app.get('/ready', (c) => {
    const networks = networkHealth();
    const ready = networks.some((n) => n.reachable && n.funded);
    return c.json({ ready, networks }, ready ? 200 : 503);
  });

  app.get('/balances', (c) =>
    c.json({
      facilitatorAddress: address,
      networks: gas.all().map((s) => ({
        network: s.network,
        reachable: s.reachable,
        funded: s.funded,
        balanceEth: s.balanceWei !== undefined ? formatEther(s.balanceWei) : null,
        requiredEth: s.requiredWei !== undefined ? formatEther(s.requiredWei) : null,
        checkedAt: s.checkedAt ? new Date(s.checkedAt).toISOString() : null,
        ...(s.error ? { error: s.error } : {}),
      })),
    }),
  );

  app.get('/fees', (c) =>
    c.json({
      fee: '0',
      note: 'This facilitator charges no fee. The gas wallet pays network gas for each settlement.',
      gasBudgetPerSettlement: SETTLEMENT_GAS_BUDGET.toString(),
      networks: gas.all().map((s) => ({
        network: s.network,
        gasPrice: s.gasPriceWei !== undefined ? `${formatGwei(s.gasPriceWei)} gwei` : null,
        estimatedSettlementCostEth: s.gasPriceWei !== undefined ? formatEther(s.gasPriceWei * SETTLEMENT_GAS_BUDGET) : null,
      })),
    }),
  );

  app.get('/metrics', (c) => c.json({ uptime: Math.floor((Date.now() - startedAt) / 1000), ...metrics.toJSON() }));

  app.get('/status/:txHash', async (c) => {
    const hash = c.req.param('txHash');
    if (!/^0x[0-9a-fA-F]{64}$/.test(hash)) return c.json({ error: 'invalid transaction hash' }, 400);
    for (const [network, signer] of signers) {
      try {
        const receipt = await signer.publicClient.getTransactionReceipt({ hash: hash as Hex });
        const spec = NETWORKS.find((n) => n.network === network);
        return c.json({
          found: true,
          network,
          status: receipt.status,
          blockNumber: receipt.blockNumber.toString(),
          gasUsed: receipt.gasUsed.toString(),
          explorerUrl: spec ? `${spec.explorer}/tx/${hash}` : undefined,
        });
      } catch {
        // not on this network (or RPC error); try the next one
      }
    }
    return c.json({ found: false, txHash: hash }, 404);
  });

  app.get('/info', (c) =>
    c.json({
      name: 'x402 facilitator',
      version: FACILITATOR_VERSION,
      x402Version: 2,
      address,
      schemes: ['exact'],
      assetTransferMethods: ['eip3009'],
      networks: NETWORKS.filter((n) => signers.has(n.network)).map((n) => ({
        network: n.network,
        testnet: n.testnet,
        settling: gas.canSettle(n.network),
        asset: { symbol: 'USDC', address: n.usdc, decimals: 6, eip712: { name: n.usdcName, version: n.usdcVersion } },
      })),
      settlementAttestation: attester
        ? { extensionKey: ATTESTATION_EXTENSION_KEY, algorithms: ['EdDSA', 'ML-DSA-65'], keys: '/.well-known/x402-attestation-keys' }
        : null,
      source: 'https://github.com/nirholas/x402-facilitator',
    }),
  );

  app.get('/.well-known/x402-attestation-keys', (c) => {
    if (!attester) return c.json({ error: 'settlement attestation is not enabled on this facilitator' }, 404);
    return c.json({ ...attester.publicKeys(), policy: 'both the EdDSA and the ML-DSA-65 signature must verify' });
  });

  app.get('/', (c) =>
    c.json({
      name: 'x402 facilitator',
      docs: 'https://github.com/nirholas/x402-facilitator',
      endpoints: ['/verify', '/settle', '/supported', '/health', '/ready', '/info', '/balances', '/fees', '/metrics', '/status/:txHash', '/.well-known/x402-attestation-keys'],
    }),
  );

  app.notFound((c) => c.json({ error: 'not_found' }, 404));
  app.onError((err, c) => {
    logger.error({ error: err.message }, 'unhandled error');
    return c.json({ error: 'internal_error' }, 500);
  });

  return app;
}
