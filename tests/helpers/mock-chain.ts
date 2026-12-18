/**
 * An in-memory JSON-RPC node with one FiatToken-like USDC contract, served
 * through a `fetch` function so the facilitator runs its real viem http
 * transport against it. Only chain reads and broadcasts are simulated; every
 * signature check (EIP-712 recovery in the SDK and here in the "contract")
 * is real.
 *
 * The token enforces what Circle's FiatTokenV2 enforces for
 * `transferWithAuthorization`: the EIP-712 signature over its own domain
 * (`name`, `version`, chainId, its address), `validAfter < now < validBefore`,
 * an unused `(from, nonce)`, and a sufficient balance.
 */
import {
  decodeFunctionData,
  encodeAbiParameters,
  encodeErrorResult,
  encodeEventTopics,
  encodeFunctionResult,
  keccak256,
  numberToHex,
  parseAbi,
  parseTransaction,
  recoverTransactionAddress,
  recoverTypedDataAddress,
  serializeSignature,
  type Address,
  type Hex,
  type TransactionSerialized,
} from 'viem';

export const tokenAbi = parseAbi([
  'function transferWithAuthorization(address from, address to, uint256 value, uint256 validAfter, uint256 validBefore, bytes32 nonce, uint8 v, bytes32 r, bytes32 s)',
  'function transferWithAuthorization(address from, address to, uint256 value, uint256 validAfter, uint256 validBefore, bytes32 nonce, bytes signature)',
  'function authorizationState(address authorizer, bytes32 nonce) view returns (bool)',
  'function balanceOf(address account) view returns (uint256)',
  'function name() view returns (string)',
  'function version() view returns (string)',
  'function decimals() view returns (uint8)',
  'event Transfer(address indexed from, address indexed to, uint256 value)',
]);

const errorAbi = parseAbi(['error Error(string)']);

const authorizationTypes = {
  TransferWithAuthorization: [
    { name: 'from', type: 'address' },
    { name: 'to', type: 'address' },
    { name: 'value', type: 'uint256' },
    { name: 'validAfter', type: 'uint256' },
    { name: 'validBefore', type: 'uint256' },
    { name: 'nonce', type: 'bytes32' },
  ],
} as const;

class Revert extends Error {}

type Receipt = { status: 'success' | 'reverted'; logs: Array<{ address: Address; topics: Hex[]; data: Hex }>; from: Address; to: Address; gasUsed: bigint };

export interface MockChainOptions {
  chainId: number;
  usdc: Address;
  name: string;
  version: string;
  gasWalletWei?: bigint;
  gasPriceWei?: bigint;
}

export class MockChain {
  readonly balances = new Map<string, bigint>();
  readonly used = new Set<string>();
  readonly receipts = new Map<Hex, Receipt>();
  readonly sent: Hex[] = [];
  /** Broadcast while dropReceipts was set; mined by minePending(). */
  readonly mempool: Array<{ hash: Hex; to: Address; data: Hex; from: Address }> = [];
  readonly nonces = new Map<string, number>();
  gasWalletWei: bigint;
  gasPriceWei: bigint;
  block = 1000n;

  /** Broadcasts are accepted but never mined (receipt never appears). */
  dropReceipts = false;
  /** The next N broadcasts are accepted, then the HTTP response fails with 502. */
  failResponseAfterAccept = 0;
  /** Every RPC call fails with a network error. */
  down = false;
  /** Calls seen, by method. */
  readonly calls = new Map<string, number>();

  constructor(readonly opts: MockChainOptions) {
    this.gasWalletWei = opts.gasWalletWei ?? 10n ** 18n;
    this.gasPriceWei = opts.gasPriceWei ?? 10_000_000n; // 0.01 gwei
  }

  mint(address: Address, amount: bigint) {
    this.balances.set(address.toLowerCase(), (this.balances.get(address.toLowerCase()) ?? 0n) + amount);
  }

  /** Mine everything broadcast while receipts were dropped. */
  async minePending(): Promise<void> {
    this.dropReceipts = false;
    for (const t of this.mempool.splice(0)) {
      let status: Receipt['status'] = 'success';
      let logs: Receipt['logs'] = [];
      try {
        logs = (await this.execute(t.to, t.data, true)).logs;
      } catch (error) {
        if (!(error instanceof Revert)) throw error;
        status = 'reverted';
      }
      this.receipts.set(t.hash, { status, logs, from: t.from, to: t.to, gasUsed: 80_000n });
    }
  }

  balanceOf(address: Address): bigint {
    return this.balances.get(address.toLowerCase()) ?? 0n;
  }

  private now(): bigint {
    return BigInt(Math.floor(Date.now() / 1000));
  }

  /** Execute a token call. Throws Revert on failure; mutates state only when `commit`. */
  private async execute(to: Address | undefined, data: Hex, commit: boolean): Promise<{ result: Hex; logs: Receipt['logs'] }> {
    if (!to || to.toLowerCase() !== this.opts.usdc.toLowerCase()) return { result: '0x', logs: [] };
    const call = decodeFunctionData({ abi: tokenAbi, data });
    switch (call.functionName) {
      case 'name':
        return { result: encodeFunctionResult({ abi: tokenAbi, functionName: 'name', result: this.opts.name }), logs: [] };
      case 'version':
        return { result: encodeFunctionResult({ abi: tokenAbi, functionName: 'version', result: this.opts.version }), logs: [] };
      case 'decimals':
        return { result: encodeFunctionResult({ abi: tokenAbi, functionName: 'decimals', result: 6 }), logs: [] };
      case 'balanceOf':
        return { result: encodeFunctionResult({ abi: tokenAbi, functionName: 'balanceOf', result: this.balanceOf(call.args[0]) }), logs: [] };
      case 'authorizationState': {
        const used = this.used.has(`${call.args[0].toLowerCase()}|${call.args[1].toLowerCase()}`);
        return { result: encodeFunctionResult({ abi: tokenAbi, functionName: 'authorizationState', result: used }), logs: [] };
      }
      case 'transferWithAuthorization': {
        const [from, to2, value, validAfter, validBefore, nonce] = call.args;
        const signature =
          call.args.length === 9
            ? serializeSignature({ r: call.args[7] as Hex, s: call.args[8] as Hex, v: BigInt(call.args[6] as number) })
            : (call.args[6] as Hex);
        const now = this.now();
        if (!(now > validAfter)) throw new Revert('FiatTokenV2: authorization is not yet valid');
        if (!(now < validBefore)) throw new Revert('FiatTokenV2: authorization is expired');
        const key = `${from.toLowerCase()}|${nonce.toLowerCase()}`;
        if (this.used.has(key)) throw new Revert('FiatTokenV2: authorization is used or canceled');
        const signer = await recoverTypedDataAddress({
          domain: { name: this.opts.name, version: this.opts.version, chainId: this.opts.chainId, verifyingContract: this.opts.usdc },
          types: authorizationTypes,
          primaryType: 'TransferWithAuthorization',
          message: { from, to: to2, value, validAfter, validBefore, nonce },
          signature,
        }).catch(() => '0x0000000000000000000000000000000000000000' as Address);
        if (signer.toLowerCase() !== from.toLowerCase()) throw new Revert('FiatTokenV2: invalid signature');
        if (this.balanceOf(from) < value) throw new Revert('ERC20: transfer amount exceeds balance');
        const logs: Receipt['logs'] = [
          {
            address: this.opts.usdc,
            topics: encodeEventTopics({ abi: tokenAbi, eventName: 'Transfer', args: { from, to: to2 } }) as Hex[],
            data: encodeAbiParameters([{ type: 'uint256' }], [value]),
          },
        ];
        if (commit) {
          this.used.add(key);
          this.balances.set(from.toLowerCase(), this.balanceOf(from) - value);
          this.mint(to2, value);
        }
        return { result: '0x', logs };
      }
    }
    return { result: '0x', logs: [] };
  }

  private async handle(method: string, params: unknown[]): Promise<unknown> {
    this.calls.set(method, (this.calls.get(method) ?? 0) + 1);
    switch (method) {
      case 'eth_chainId':
        return numberToHex(this.opts.chainId);
      case 'eth_blockNumber':
        this.block += 1n;
        return numberToHex(this.block);
      case 'eth_getBlockByNumber':
        return {
          number: numberToHex(this.block),
          hash: keccak256(numberToHex(this.block)),
          parentHash: keccak256(numberToHex(this.block - 1n)),
          timestamp: numberToHex(this.now()),
          baseFeePerGas: numberToHex(this.gasPriceWei),
          gasLimit: '0x1c9c380',
          gasUsed: '0x0',
          miner: '0x0000000000000000000000000000000000000000',
          difficulty: '0x0',
          extraData: '0x',
          logsBloom: `0x${'00'.repeat(256)}`,
          nonce: '0x0000000000000000',
          receiptsRoot: keccak256('0x01'),
          sha3Uncles: keccak256('0x02'),
          size: '0x100',
          stateRoot: keccak256('0x03'),
          transactionsRoot: keccak256('0x04'),
          transactions: [],
          uncles: [],
        };
      case 'eth_gasPrice':
        return numberToHex(this.gasPriceWei);
      case 'eth_maxPriorityFeePerGas':
        return '0x0';
      case 'eth_getBalance':
        return numberToHex(this.gasWalletWei);
      case 'eth_getCode': {
        const [address] = params as [Address];
        return address.toLowerCase() === this.opts.usdc.toLowerCase() ? '0x6080604052' : '0x';
      }
      case 'eth_getTransactionCount': {
        const [address] = params as [Address];
        return numberToHex(this.nonces.get(address.toLowerCase()) ?? 0);
      }
      case 'eth_call': {
        const [tx] = params as [{ to?: Address; data?: Hex; input?: Hex }];
        return (await this.execute(tx.to, (tx.data ?? tx.input ?? '0x') as Hex, false)).result;
      }
      case 'eth_estimateGas': {
        const [tx] = params as [{ to?: Address; data?: Hex; input?: Hex }];
        await this.execute(tx.to, (tx.data ?? tx.input ?? '0x') as Hex, false);
        return numberToHex(80_000);
      }
      case 'eth_sendRawTransaction': {
        const [raw] = params as [TransactionSerialized];
        const hash = keccak256(raw);
        if (this.sent.includes(hash)) {
          throw Object.assign(new Error('already known'), { rpc: { code: -32000, message: 'already known' } });
        }
        const tx = parseTransaction(raw);
        const from = await recoverTransactionAddress({ serializedTransaction: raw });
        const expected = this.nonces.get(from.toLowerCase()) ?? 0;
        if (tx.nonce !== expected) {
          throw Object.assign(new Error('nonce'), { rpc: { code: -32000, message: tx.nonce! < expected ? 'nonce too low' : 'nonce too high' } });
        }
        const cost = (tx.gas ?? 0n) * (tx.maxFeePerGas ?? tx.gasPrice ?? 0n);
        if (this.gasWalletWei < cost) {
          throw Object.assign(new Error('funds'), { rpc: { code: -32000, message: 'insufficient funds for gas * price + value' } });
        }
        this.sent.push(hash);
        this.nonces.set(from.toLowerCase(), expected + 1);
        if (this.dropReceipts) {
          this.mempool.push({ hash, to: tx.to!, data: (tx.data ?? '0x') as Hex, from });
        } else {
          let status: Receipt['status'] = 'success';
          let logs: Receipt['logs'] = [];
          try {
            logs = (await this.execute(tx.to ?? undefined, (tx.data ?? '0x') as Hex, true)).logs;
          } catch (error) {
            if (!(error instanceof Revert)) throw error;
            status = 'reverted';
          }
          this.receipts.set(hash, { status, logs, from, to: tx.to!, gasUsed: 80_000n });
        }
        if (this.failResponseAfterAccept > 0) {
          this.failResponseAfterAccept -= 1;
          throw Object.assign(new Error('bad gateway'), { http: 502 });
        }
        return hash;
      }
      case 'eth_getTransactionReceipt': {
        const [hash] = params as [Hex];
        const r = this.receipts.get(hash);
        if (!r) return null;
        return {
          transactionHash: hash,
          transactionIndex: '0x0',
          blockHash: keccak256(numberToHex(this.block)),
          blockNumber: numberToHex(this.block),
          from: r.from,
          to: r.to,
          cumulativeGasUsed: numberToHex(r.gasUsed),
          gasUsed: numberToHex(r.gasUsed),
          effectiveGasPrice: numberToHex(this.gasPriceWei),
          contractAddress: null,
          logs: r.logs.map((l, i) => ({
            ...l,
            blockHash: keccak256(numberToHex(this.block)),
            blockNumber: numberToHex(this.block),
            transactionHash: hash,
            transactionIndex: '0x0',
            logIndex: numberToHex(i),
            removed: false,
          })),
          logsBloom: `0x${'00'.repeat(256)}`,
          status: r.status === 'success' ? '0x1' : '0x0',
          type: '0x2',
        };
      }
      case 'eth_getTransactionByHash':
        return null;
      default:
        throw Object.assign(new Error(`unsupported ${method}`), { rpc: { code: -32601, message: `method ${method} not supported by mock` } });
    }
  }

  /** A `fetch` that speaks JSON-RPC over HTTP like a real node. */
  readonly fetch = async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    if (this.down) throw new TypeError('fetch failed');
    const body = JSON.parse(String(init?.body ?? '{}')) as { id: number; method: string; params?: unknown[] } | Array<{ id: number; method: string; params?: unknown[] }>;
    const one = async (req: { id: number; method: string; params?: unknown[] }) => {
      try {
        return { jsonrpc: '2.0', id: req.id, result: await this.handle(req.method, req.params ?? []) };
      } catch (error) {
        if (error instanceof Revert) {
          return {
            jsonrpc: '2.0',
            id: req.id,
            error: { code: 3, message: `execution reverted: ${error.message}`, data: encodeErrorResult({ abi: errorAbi, errorName: 'Error', args: [error.message] }) },
          };
        }
        const e = error as { rpc?: { code: number; message: string }; http?: number };
        if (e.http) throw e;
        if (e.rpc) return { jsonrpc: '2.0', id: req.id, error: e.rpc };
        throw error;
      }
    };
    try {
      const out = Array.isArray(body) ? await Promise.all(body.map(one)) : await one(body);
      return new Response(JSON.stringify(out), { status: 200, headers: { 'content-type': 'application/json' } });
    } catch (error) {
      const e = error as { http?: number };
      if (e.http) return new Response('bad gateway', { status: e.http });
      throw error;
    }
  };
}
