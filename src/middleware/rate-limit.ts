import type { MiddlewareHandler } from 'hono';
import { getConnInfo } from '@hono/node-server/conninfo';

import { logger } from '../utils/logger.js';

/**
 * Fixed-window, in-memory rate limit per client IP.
 *
 * The client IP is the TCP peer address. `X-Forwarded-For` is used only when
 * `trustProxy` is set, because any client can send that header and would
 * otherwise get a fresh limit per request.
 */
export function rateLimit(opts: { max: number; windowMs: number; trustProxy: boolean }): MiddlewareHandler {
  const store = new Map<string, { count: number; resetAt: number }>();
  let lastSweep = Date.now();

  return async (c, next) => {
    let ip: string | undefined;
    if (opts.trustProxy) {
      ip = c.req.header('x-forwarded-for')?.split(',')[0]?.trim() || c.req.header('x-real-ip') || undefined;
    }
    if (!ip) {
      try {
        ip = getConnInfo(c).remote.address;
      } catch {
        ip = undefined;
      }
    }
    const key = ip ?? 'unknown';
    const now = Date.now();

    if (now - lastSweep > opts.windowMs) {
      for (const [k, v] of store) if (v.resetAt <= now) store.delete(k);
      lastSweep = now;
    }

    const entry = store.get(key);
    if (!entry || entry.resetAt <= now) {
      store.set(key, { count: 1, resetAt: now + opts.windowMs });
    } else if (++entry.count > opts.max) {
      logger.warn({ ip: key }, 'rate limit exceeded');
      c.header('Retry-After', String(Math.ceil((entry.resetAt - now) / 1000)));
      return c.json({ error: 'too_many_requests' }, 429);
    }
    await next();
  };
}
