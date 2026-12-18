import type { Address, PublicClient } from 'viem';

import { logger } from '../utils/logger.js';
import { redact } from '../utils/redact.js';

/**
 * Gas a USDC `transferWithAuthorization` settlement is budgeted at. Measured on
 * Base, Arbitrum and Ethereum mainnet on 2026-12-18 with scripts/measure-gas.ts:
 * about 86.7k when the payee already holds USDC and 104.9k when it does not
 * (whole transaction, including the 21k base cost). 120k leaves headroom.
 */
export const SETTLEMENT_GAS_BUDGET = 120_000n;

/** Settlements the wallet must be able to pay for before a network is advertised. */
export const MIN_SETTLEMENTS_FUNDED = 5n;

export interface GasStatus {
  network: string;
  reachable: boolean;
  balanceWei?: bigint;
  gasPriceWei?: bigint;
  requiredWei?: bigint;
  funded: boolean;
  checkedAt?: number;
  error?: string;
}

/**
 * Tracks whether the gas wallet can pay for settlements on each network.
 * `/supported` advertises, and `/verify` and `/settle` accept, only networks
 * whose last check succeeded and whose balance covers at least
 * MIN_SETTLEMENTS_FUNDED settlements at the current gas price (or the
 * operator's `<KEY>_MIN_GAS_WEI` floor, whichever is higher).
 */
export class GasMonitor {
  private readonly status = new Map<string, GasStatus>();
  private timer: ReturnType<typeof setInterval> | undefined;

  constructor(
    private readonly address: Address,
    private readonly networks: Array<{ network: string; client: PublicClient; minGasWei?: bigint }>,
  ) {
    for (const n of networks) this.status.set(n.network, { network: n.network, reachable: false, funded: false });
  }

  async refresh(): Promise<void> {
    await Promise.all(
      this.networks.map(async ({ network, client, minGasWei }) => {
        try {
          const [balanceWei, gasPriceWei] = await Promise.all([
            client.getBalance({ address: this.address }),
            client.getGasPrice(),
          ]);
          const dynamic = gasPriceWei * SETTLEMENT_GAS_BUDGET * MIN_SETTLEMENTS_FUNDED;
          const requiredWei = minGasWei !== undefined && minGasWei > dynamic ? minGasWei : dynamic;
          const funded = balanceWei >= requiredWei;
          const prev = this.status.get(network);
          if (prev?.checkedAt !== undefined && prev.funded !== funded) {
            logger.warn({ network, balanceWei: balanceWei.toString(), requiredWei: requiredWei.toString() },
              funded ? 'gas wallet funded; network advertised again' : 'gas wallet below floor; network withdrawn from /supported');
          }
          this.status.set(network, { network, reachable: true, balanceWei, gasPriceWei, requiredWei, funded, checkedAt: Date.now() });
        } catch (error) {
          const message = redact(error instanceof Error ? error.message : String(error));
          logger.warn({ network, error: message }, 'gas check failed; network withdrawn until the RPC answers');
          this.status.set(network, { network, reachable: false, funded: false, checkedAt: Date.now(), error: message });
        }
      }),
    );
  }

  start(intervalMs: number): void {
    this.stop();
    this.timer = setInterval(() => void this.refresh(), intervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  canSettle(network: string): boolean {
    const s = this.status.get(network);
    return !!s && s.reachable && s.funded;
  }

  get(network: string): GasStatus | undefined {
    return this.status.get(network);
  }

  all(): GasStatus[] {
    return [...this.status.values()];
  }
}
