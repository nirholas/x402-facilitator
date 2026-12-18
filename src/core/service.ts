import { z } from 'zod';
import type { x402Facilitator } from '@x402/core/facilitator';
import type { PaymentPayload, PaymentRequirements, SettleResponse, VerifyResponse } from '@x402/core/types';

import type { NetworkSpec } from '../config/networks.js';
import { logger } from '../utils/logger.js';
import { metrics } from '../utils/metrics.js';
import { redact } from '../utils/redact.js';
import type { GasMonitor } from './gas-monitor.js';
import { ATTESTATION_EXTENSION_KEY, type SettlementAttester } from './attestation.js';

/**
 * Request handling for POST /verify and POST /settle (x402 v2 spec §7.1, §7.2).
 *
 * Payment verification and settlement are done by `@x402/evm`'s ExactEvmScheme
 * through `@x402/core`'s x402Facilitator. This layer adds what a public,
 * self-funded facilitator needs on top:
 *
 * - strict request parsing and x402Version 2 only (`invalid_x402_version`);
 * - an asset allowlist: only Circle USDC on each enabled network, with the
 *   on-chain EIP-712 domain, so nobody can make the gas wallet pay for
 *   transfers of a look-alike or worthless token;
 * - `paymentPayload.accepted` must equal `paymentRequirements`;
 * - networks whose gas wallet is unfunded or whose RPC is down are refused;
 * - one settlement per authorization: a concurrent duplicate is refused while
 *   the first is in flight, and a settled one is refused afterwards;
 * - error messages are stripped of RPC URLs (they carry API keys);
 * - an optional post-quantum settlement attestation on success.
 */

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const UINT = /^\d{1,78}$/;

const requirementsSchema = z.looseObject({
  scheme: z.string(),
  network: z.string(),
  amount: z.string().regex(UINT),
  asset: z.string().regex(ADDRESS),
  payTo: z.string().regex(ADDRESS),
  maxTimeoutSeconds: z.number().int().positive(),
  extra: z.record(z.string(), z.unknown()).optional(),
});

const eip3009Schema = z.object({
  signature: z.string().regex(/^0x[0-9a-fA-F]+$/),
  authorization: z.object({
    from: z.string().regex(ADDRESS),
    to: z.string().regex(ADDRESS),
    value: z.string().regex(UINT),
    validAfter: z.string().regex(UINT),
    validBefore: z.string().regex(UINT),
    nonce: z.string().regex(/^0x[0-9a-fA-F]{64}$/),
  }),
});

const payloadSchema = z.looseObject({
  x402Version: z.literal(2),
  resource: z.looseObject({ url: z.string().optional() }).optional(),
  accepted: requirementsSchema,
  payload: z.record(z.string(), z.unknown()),
  extensions: z.record(z.string(), z.unknown()).optional(),
});

const bodySchema = z.looseObject({
  x402Version: z.literal(2).optional(),
  paymentPayload: payloadSchema,
  paymentRequirements: requirementsSchema,
});

type Parsed = {
  payload: PaymentPayload;
  requirements: PaymentRequirements;
  spec: NetworkSpec;
  authorization: z.infer<typeof eip3009Schema>['authorization'];
};

type Rejection = { status: number; reason: string; message: string; network?: string; payer?: string };

export interface ServiceResult<T> {
  status: number;
  body: T;
}

const SETTLED_TTL_MS = 24 * 60 * 60 * 1000;
const SETTLED_MAX = 100_000;

export class FacilitatorService {
  private readonly inflight = new Set<string>();
  private readonly settled = new Map<string, number>();

  constructor(
    private readonly opts: {
      facilitator: x402Facilitator;
      gas: GasMonitor;
      networks: NetworkSpec[];
      address: string;
      attester?: SettlementAttester;
    },
  ) {}

  /** GET /supported: only networks the gas wallet can settle on right now. */
  supported() {
    const all = this.opts.facilitator.getSupported();
    return {
      kinds: all.kinds.filter((k) => k.x402Version === 2 && this.opts.gas.canSettle(k.network)),
      extensions: all.extensions,
      signers: { 'eip155:*': [this.opts.address] },
    };
  }

  private parse(body: unknown): Parsed | Rejection {
    if (typeof body !== 'object' || body === null) {
      return { status: 400, reason: 'invalid_payload', message: 'body must be a JSON object' };
    }
    const raw = body as Record<string, unknown>;
    const pp = raw.paymentPayload as Record<string, unknown> | undefined;
    const version = pp && typeof pp === 'object' ? pp.x402Version : undefined;
    if ((raw.x402Version !== undefined && raw.x402Version !== 2) || (version !== undefined && version !== 2)) {
      return { status: 200, reason: 'invalid_x402_version', message: 'this facilitator speaks x402Version 2 only' };
    }

    const parsed = bodySchema.safeParse(body);
    if (!parsed.success) {
      const first = parsed.error.issues[0];
      const where = first?.path.join('.') ?? '';
      const reason = where.startsWith('paymentRequirements') ? 'invalid_payment_requirements' : 'invalid_payload';
      return { status: 400, reason, message: `${where}: ${first?.message ?? 'invalid'}` };
    }
    const { paymentPayload, paymentRequirements: req } = parsed.data;
    const acc = paymentPayload.accepted;

    if (req.scheme !== 'exact' || acc.scheme !== 'exact') {
      return { status: 200, reason: 'unsupported_scheme', message: 'only the exact scheme is supported', network: req.network };
    }
    const spec = this.opts.networks.find((n) => n.network === req.network);
    if (!spec) {
      return { status: 200, reason: 'invalid_network', message: `network ${req.network} is not enabled on this facilitator`, network: req.network };
    }

    if (
      acc.network !== req.network ||
      acc.amount !== req.amount ||
      acc.asset.toLowerCase() !== req.asset.toLowerCase() ||
      acc.payTo.toLowerCase() !== req.payTo.toLowerCase()
    ) {
      return { status: 200, reason: 'invalid_payload', message: 'paymentPayload.accepted does not match paymentRequirements', network: req.network };
    }

    if (req.asset.toLowerCase() !== spec.usdc.toLowerCase()) {
      return {
        status: 200,
        reason: 'invalid_payment_requirements',
        message: `asset ${req.asset} is not settled here; on ${spec.network} only USDC ${spec.usdc} is`,
        network: req.network,
      };
    }
    const extra = req.extra ?? {};
    if (extra.name !== spec.usdcName) {
      return {
        status: 200,
        reason: 'invalid_exact_evm_token_name_mismatch',
        message: `extra.name must be "${spec.usdcName}" (the token's EIP-712 domain name on ${spec.network})`,
        network: req.network,
      };
    }
    if (extra.version !== spec.usdcVersion) {
      return {
        status: 200,
        reason: 'invalid_exact_evm_token_version_mismatch',
        message: `extra.version must be "${spec.usdcVersion}"`,
        network: req.network,
      };
    }
    if (BigInt(req.amount) === 0n) {
      return { status: 200, reason: 'invalid_payment_requirements', message: 'amount must be greater than zero', network: req.network };
    }

    const eip3009 = eip3009Schema.safeParse(paymentPayload.payload);
    if (!eip3009.success) {
      const isPermit2 = 'permit2Authorization' in paymentPayload.payload;
      return {
        status: isPermit2 ? 200 : 400,
        reason: isPermit2 ? 'unsupported_payload_type' : 'invalid_payload',
        message: isPermit2
          ? 'Permit2 payloads are not enabled on this facilitator; sign an EIP-3009 authorization'
          : 'payload must be an EIP-3009 { signature, authorization }',
        network: req.network,
      };
    }

    if (!this.opts.gas.canSettle(spec.network)) {
      return {
        status: 200,
        reason: 'invalid_network',
        message: `this facilitator cannot settle on ${spec.network} right now (gas wallet below its floor or RPC unreachable)`,
        network: req.network,
        payer: eip3009.data.authorization.from,
      };
    }

    return {
      payload: paymentPayload as unknown as PaymentPayload,
      requirements: req as unknown as PaymentRequirements,
      spec,
      authorization: eip3009.data.authorization,
    };
  }

  private authKey(p: Parsed): string {
    return `${p.spec.network}|${p.spec.usdc.toLowerCase()}|${p.authorization.from.toLowerCase()}|${p.authorization.nonce.toLowerCase()}`;
  }

  private isSettled(key: string): boolean {
    const until = this.settled.get(key);
    if (until === undefined) return false;
    if (until < Date.now()) {
      this.settled.delete(key);
      return false;
    }
    return true;
  }

  private markSettled(key: string): void {
    this.settled.set(key, Date.now() + SETTLED_TTL_MS);
    if (this.settled.size > SETTLED_MAX) {
      const oldest = this.settled.keys().next().value;
      if (oldest !== undefined) this.settled.delete(oldest);
    }
  }

  async verify(body: unknown): Promise<ServiceResult<VerifyResponse>> {
    const start = Date.now();
    const p = this.parse(body);
    if ('reason' in p) {
      metrics.verifyRequests.inc({ valid: 'false' });
      return { status: p.status, body: { isValid: false, invalidReason: p.reason, invalidMessage: p.message, ...(p.payer ? { payer: p.payer } : {}) } };
    }
    if (this.isSettled(this.authKey(p))) {
      metrics.verifyRequests.inc({ valid: 'false' });
      return {
        status: 200,
        body: { isValid: false, invalidReason: 'invalid_exact_evm_nonce_already_used', invalidMessage: 'this authorization was already settled', payer: p.authorization.from },
      };
    }
    try {
      const result = await this.opts.facilitator.verify(p.payload, p.requirements);
      metrics.verifyRequests.inc({ valid: String(result.isValid) });
      metrics.verifyLatency.observe(Date.now() - start);
      return { status: 200, body: { ...result, invalidMessage: redact(result.invalidMessage) } };
    } catch (error) {
      metrics.verifyErrors.inc();
      const message = redact(error instanceof Error ? error.message : String(error));
      logger.error({ error: message }, 'verify threw');
      return { status: 503, body: { isValid: false, invalidReason: 'unexpected_verify_error', invalidMessage: message, payer: p.authorization.from } };
    }
  }

  async settle(body: unknown): Promise<ServiceResult<SettleResponse>> {
    const start = Date.now();
    const p = this.parse(body);
    if ('reason' in p) {
      metrics.settleRejected.inc();
      return {
        status: p.status,
        body: { success: false, errorReason: p.reason, errorMessage: p.message, transaction: '', network: (p.network ?? '') as SettleResponse['network'], ...(p.payer ? { payer: p.payer } : {}) },
      };
    }
    const network = p.spec.network as SettleResponse['network'];
    const payer = p.authorization.from;
    const key = this.authKey(p);

    if (this.isSettled(key)) {
      metrics.settleRejected.inc();
      return {
        status: 200,
        body: { success: false, errorReason: 'invalid_exact_evm_nonce_already_used', errorMessage: 'this authorization was already settled', transaction: '', network, payer },
      };
    }
    if (this.inflight.has(key)) {
      metrics.settleRejected.inc();
      return {
        status: 200,
        body: {
          success: false,
          errorReason: 'invalid_transaction_state',
          errorMessage: 'a settlement for this authorization is already in progress; do not sign again, wait and check the nonce on chain',
          transaction: '',
          network,
          payer,
        },
      };
    }

    this.inflight.add(key);
    try {
      const result = await this.opts.facilitator.settle(p.payload, p.requirements);
      const cleaned: SettleResponse = { ...result, errorMessage: redact(result.errorMessage) };
      if (!cleaned.errorMessage) delete cleaned.errorMessage;

      if (result.success) {
        this.markSettled(key);
        metrics.settleSuccess.inc({ network });
        metrics.settleLatency.observe(Date.now() - start);
        if (this.opts.attester) {
          const jws = this.opts.attester.sign({
            v: 1,
            iss: this.opts.address,
            iat: Math.floor(Date.now() / 1000),
            network,
            transaction: result.transaction,
            payer: result.payer ?? payer,
            payTo: p.requirements.payTo,
            asset: p.requirements.asset,
            amount: p.requirements.amount,
            nonce: p.authorization.nonce,
            ...(p.payload.resource?.url ? { resource: p.payload.resource.url } : {}),
          });
          cleaned.extensions = { ...(cleaned.extensions ?? {}), [ATTESTATION_EXTENSION_KEY]: jws };
        }
      } else {
        metrics.settleFailed.inc({ network, reason: result.errorReason ?? 'unknown' });
        logger.warn({ network, reason: result.errorReason, transaction: result.transaction, message: cleaned.errorMessage }, 'settle did not succeed');
      }
      return { status: 200, body: cleaned };
    } catch (error) {
      // The SDK returns rather than throws once a transaction is broadcast, so
      // a throw here means nothing was sent.
      metrics.settleFailed.inc({ network, reason: 'unexpected_settle_error' });
      const message = redact(error instanceof Error ? error.message : String(error));
      logger.error({ error: message }, 'settle threw');
      return { status: 503, body: { success: false, errorReason: 'unexpected_settle_error', errorMessage: message, transaction: '', network, payer } };
    } finally {
      this.inflight.delete(key);
    }
  }
}
