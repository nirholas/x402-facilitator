import {
  BaseError,
  RpcRequestError,
  createPublicClient,
  createWalletClient,
  encodeFunctionData,
  fallback,
  http,
  keccak256,
  type Abi,
  type Hex,
  type LocalAccount,
  type PublicClient,
  type Transport,
} from 'viem';
import type { FacilitatorEvmSigner } from '@x402/evm';

import type { NetworkSpec } from '../config/networks.js';
import { logger } from '../utils/logger.js';
import { redact } from '../utils/redact.js';

/**
 * RPC transport for a list of URLs: viem `fallback` over `http` transports, so
 * a rate-limited public endpoint (mainnet.base.org, arb1.arbitrum.io answer
 * 429 under load) does not take the network down when a second URL is set.
 */
export function rpcTransport(
  urls: string[],
  opts: { fetchFn?: (input: string | URL | Request, init?: RequestInit) => Promise<Response> } = {},
): Transport {
  const transports = urls.map((url) => http(url, { timeout: 10_000, retryCount: 1, ...(opts.fetchFn ? { fetchFn: opts.fetchFn } : {}) }));
  return transports.length === 1 ? transports[0]! : fallback(transports, { retryCount: 1 });
}

export interface NetworkSigner extends FacilitatorEvmSigner {
  publicClient: PublicClient;
}

/**
 * JSON-RPC errors that mean the node refused the raw transaction, so it was
 * not broadcast and the payer's authorization is untouched.
 */
function isDefinitiveRejection(error: unknown): boolean {
  if (!(error instanceof BaseError)) return false;
  const rpc = error.walk((e) => e instanceof RpcRequestError);
  return rpc instanceof RpcRequestError;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * A FacilitatorEvmSigner for one network that never loses a broadcast hash.
 *
 * `@x402/evm` reports a settle as `settlement_pending` with the hash when the
 * receipt wait fails, but if `writeContract` itself throws after the node took
 * the transaction it reports a final failure with an empty hash, and the payer
 * signs again. Here every transaction is signed locally first, so its hash is
 * known before it leaves the process. A transport error (timeout, 5xx, reset)
 * while sending returns that hash, and the receipt wait decides: mined, or
 * `settlement_pending` with the hash. Only an explicit JSON-RPC rejection
 * (insufficient funds, underpriced, reverted estimate) is reported as "not
 * sent".
 *
 * Sends are serialized per network with a local nonce, so concurrent
 * settlements never race for the same nonce.
 */
export function createNetworkSigner(params: {
  spec: NetworkSpec;
  account: LocalAccount;
  transport: Transport;
  receiptTimeoutMs: number;
  pollingIntervalMs?: number;
}): NetworkSigner {
  const { spec, account, transport, receiptTimeoutMs, pollingIntervalMs } = params;
  const publicClient = createPublicClient({
    chain: spec.chain,
    transport,
    ...(pollingIntervalMs ? { pollingInterval: pollingIntervalMs } : {}),
  }) as PublicClient;
  const walletClient = createWalletClient({ account, chain: spec.chain, transport });

  let queue: Promise<unknown> = Promise.resolve();
  let nextNonce: number | undefined;

  async function send(to: Hex, data: Hex, gas?: bigint): Promise<Hex> {
    const run = async (): Promise<Hex> => {
      const pending = await publicClient.getTransactionCount({ address: account.address, blockTag: 'pending' });
      const nonce = nextNonce === undefined ? pending : Math.max(nextNonce, pending);
      // prepareTransactionRequest estimates gas, so a transfer that would revert
      // fails here, before anything is signed or sent.
      const request = await walletClient.prepareTransactionRequest({
        account,
        chain: spec.chain,
        to,
        data,
        nonce,
        ...(gas ? { gas } : {}),
      });
      const serializedTransaction = await walletClient.signTransaction(request);
      const hash = keccak256(serializedTransaction);
      try {
        await walletClient.sendRawTransaction({ serializedTransaction });
        nextNonce = nonce + 1;
        return hash;
      } catch (error) {
        const message = messageOf(error);
        if (/already known|known transaction/i.test(message)) {
          nextNonce = nonce + 1;
          return hash;
        }
        if (/nonce too low/i.test(message)) {
          // Either an earlier attempt of this same transaction was accepted
          // (fallback transport retried it) or something else spent the nonce.
          // Hand back the hash and let the receipt wait decide; resync nonces.
          nextNonce = undefined;
          logger.warn({ network: spec.network, hash, error: redact(message) }, 'nonce too low on broadcast; waiting on hash');
          return hash;
        }
        if (isDefinitiveRejection(error)) {
          throw error;
        }
        nextNonce = nonce + 1;
        logger.warn(
          { network: spec.network, hash, error: redact(message) },
          'broadcast outcome unknown; returning the signed hash so settlement can be reconciled',
        );
        return hash;
      }
    };
    const result = queue.then(run, run);
    queue = result.catch(() => undefined);
    return result;
  }

  return {
    publicClient,
    getAddresses: () => [account.address],
    readContract: (args) =>
      publicClient.readContract({
        address: args.address,
        abi: args.abi as Abi,
        functionName: args.functionName,
        args: args.args as unknown[] | undefined,
        ...(args.account ? { account: args.account } : {}),
      }),
    verifyTypedData: (args) =>
      publicClient.verifyTypedData(args as Parameters<PublicClient['verifyTypedData']>[0]),
    writeContract: (args) => {
      const data = encodeFunctionData({
        abi: args.abi as Abi,
        functionName: args.functionName,
        args: args.args as unknown[],
      });
      const withSuffix = args.dataSuffix ? (`${data}${args.dataSuffix.slice(2)}` as Hex) : data;
      return send(args.address, withSuffix, args.gas);
    },
    sendTransaction: (args) => send(args.to, args.data),
    waitForTransactionReceipt: (args) =>
      publicClient.waitForTransactionReceipt({ hash: args.hash, timeout: args.timeout ?? receiptTimeoutMs }),
    getCode: (args) => publicClient.getCode({ address: args.address }),
  };
}
