import { serve } from '@hono/node-server';

import { createApp } from './app.js';
import { loadConfig } from './config/env.js';
import { buildFacilitator } from './core/build.js';
import { logger, setLogLevel } from './utils/logger.js';

const config = loadConfig();
setLogLevel(config.logLevel);

const built = buildFacilitator(config);

// Check gas and RPCs before accepting traffic, so /supported never advertises
// a network the wallet cannot pay for.
await built.gas.refresh();
built.gas.start(config.gasCheckIntervalMs);

const app = createApp(built, {
  corsOrigins: config.corsOrigins,
  rateLimitMax: config.rateLimitMax,
  rateLimitWindowMs: config.rateLimitWindowMs,
  trustProxy: config.trustProxy,
});

serve({ fetch: app.fetch, port: config.port, hostname: config.host });

logger.info(
  {
    address: built.address,
    networks: built.gas.all().map((s) => ({ network: s.network, settling: s.reachable && s.funded })),
    attestation: Boolean(built.attester),
  },
  `x402 facilitator listening on http://${config.host}:${config.port}`,
);
