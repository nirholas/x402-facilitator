import { privateKeyToAccount } from 'viem/accounts';
import type { Transport } from 'viem';
import { x402Facilitator } from '@x402/core/facilitator';
import { ExactEvmScheme } from '@x402/evm/exact/facilitator';

import type { FacilitatorConfig } from '../config/env.js';
import { SettlementAttester } from './attestation.js';
import { GasMonitor } from './gas-monitor.js';
import { FacilitatorService } from './service.js';
import { createNetworkSigner, rpcTransport, type NetworkSigner } from './signer.js';

export interface BuiltFacilitator {
  service: FacilitatorService;
  gas: GasMonitor;
  address: `0x${string}`;
  signers: Map<string, NetworkSigner>;
  attester?: SettlementAttester;
}

/**
 * Wire one ExactEvmScheme per enabled network (each with its own RPC and
 * signer) into an x402Facilitator, registered for x402Version 2 only.
 *
 * `simulateInSettle` is on: settle re-runs the `transferWithAuthorization`
 * simulation before broadcasting, so a replayed or already-used authorization
 * is refused without spending gas.
 */
export function buildFacilitator(
  config: Pick<FacilitatorConfig, 'privateKey' | 'networks' | 'receiptTimeoutMs' | 'attestationSeed'>,
  options: { transportFor?: (urls: string[], network: string) => Transport; pollingIntervalMs?: number } = {},
): BuiltFacilitator {
  const account = privateKeyToAccount(config.privateKey);
  const facilitator = new x402Facilitator();
  const signers = new Map<string, NetworkSigner>();

  for (const { spec, rpcUrls } of config.networks) {
    const transport = options.transportFor ? options.transportFor(rpcUrls, spec.network) : rpcTransport(rpcUrls);
    const signer = createNetworkSigner({
      spec,
      account,
      transport,
      receiptTimeoutMs: config.receiptTimeoutMs,
      pollingIntervalMs: options.pollingIntervalMs,
    });
    signers.set(spec.network, signer);
    facilitator.register(spec.network, new ExactEvmScheme(signer, { simulateInSettle: true }));
  }

  const gas = new GasMonitor(
    account.address,
    config.networks.map(({ spec, minGasWei }) => ({ network: spec.network, client: signers.get(spec.network)!.publicClient, minGasWei })),
  );
  const attester = config.attestationSeed ? new SettlementAttester(config.attestationSeed) : undefined;

  const service = new FacilitatorService({
    facilitator,
    gas,
    networks: config.networks.map((n) => n.spec),
    address: account.address,
    attester,
  });

  return { service, gas, address: account.address, signers, attester };
}
