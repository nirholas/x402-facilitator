import { createHash, createPrivateKey, createPublicKey, hkdfSync, sign, verify } from 'node:crypto';
import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';

/**
 * Optional signed settlement attestation, hybrid Ed25519 + ML-DSA-65 (FIPS 204).
 *
 * After a settlement is confirmed on chain, the facilitator signs a statement
 * of what it settled (network, transaction hash, payer, payee, asset, amount,
 * EIP-3009 nonce, time) and returns it in the SettleResponse `extensions`
 * object under "settlement-attestation". The resource server forwards the
 * SettleResponse to the buyer in PAYMENT-RESPONSE, so the buyer can keep it.
 *
 * Format: JWS JSON General Serialization (RFC 7515 §7.2.1) with two
 * signatures over the same payload, one `EdDSA` and one `ML-DSA-65`. A
 * verifier must require both. The ML-DSA signature keeps the statement
 * unforgeable if Ed25519 is broken by a quantum computer; the Ed25519 one
 * covers an implementation flaw in the newer scheme.
 *
 * What this is not: the USDC payment itself is an ECDSA (secp256k1)
 * authorization checked by the token contract and is not post-quantum. The
 * attestation only proves what this facilitator saw and did.
 */

export const ATTESTATION_EXTENSION_KEY = 'settlement-attestation';
export const ATTESTATION_TYP = 'x402-settlement-attestation+jws';

export interface SettlementClaims {
  v: 1;
  iss: string;
  iat: number;
  network: string;
  transaction: string;
  payer: string;
  payTo: string;
  asset: string;
  amount: string;
  nonce: string;
  resource?: string;
}

export interface GeneralJws {
  payload: string;
  signatures: Array<{ protected: string; signature: string }>;
}

export interface PublicAttestationKeys {
  keys: [
    { kty: 'OKP'; crv: 'Ed25519'; alg: 'EdDSA'; kid: string; x: string },
    { kty: 'AKP'; alg: 'ML-DSA-65'; kid: string; pub: string },
  ];
}

const ED25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');

const b64u = (bytes: Uint8Array | Buffer | string) => Buffer.from(bytes).toString('base64url');
const unb64u = (s: string) => new Uint8Array(Buffer.from(s, 'base64url'));
const kidOf = (pub: Uint8Array) => b64u(createHash('sha256').update(pub).digest()).slice(0, 22);

export class SettlementAttester {
  private readonly edPrivate;
  private readonly edPublicRaw: Uint8Array;
  private readonly pqSecret: Uint8Array;
  private readonly pqPublic: Uint8Array;
  readonly edKid: string;
  readonly pqKid: string;

  /**
   * @param seedHex - 32-byte hex seed (ATTESTATION_SEED). Both keys are derived
   *   from it with HKDF-SHA256 under separate labels, so one secret backs up both.
   */
  constructor(seedHex: string) {
    const seed = Buffer.from(seedHex.replace(/^0x/, ''), 'hex');
    if (seed.length !== 32) throw new Error('ATTESTATION_SEED must be 32 bytes');
    const edSeed = Buffer.from(hkdfSync('sha256', seed, Buffer.alloc(0), 'x402-facilitator attestation ed25519 v1', 32));
    const pqSeed = new Uint8Array(hkdfSync('sha256', seed, Buffer.alloc(0), 'x402-facilitator attestation ml-dsa-65 v1', 32));

    this.edPrivate = createPrivateKey({ key: Buffer.concat([ED25519_PKCS8_PREFIX, edSeed]), format: 'der', type: 'pkcs8' });
    const jwk = createPublicKey(this.edPrivate).export({ format: 'jwk' });
    this.edPublicRaw = unb64u(jwk.x as string);

    const { publicKey, secretKey } = ml_dsa65.keygen(pqSeed);
    this.pqPublic = publicKey;
    this.pqSecret = secretKey;

    this.edKid = kidOf(this.edPublicRaw);
    this.pqKid = kidOf(this.pqPublic);
  }

  publicKeys(): PublicAttestationKeys {
    return {
      keys: [
        { kty: 'OKP', crv: 'Ed25519', alg: 'EdDSA', kid: this.edKid, x: b64u(this.edPublicRaw) },
        { kty: 'AKP', alg: 'ML-DSA-65', kid: this.pqKid, pub: b64u(this.pqPublic) },
      ],
    };
  }

  sign(claims: SettlementClaims): GeneralJws {
    const payload = b64u(JSON.stringify(claims));
    const edProtected = b64u(JSON.stringify({ alg: 'EdDSA', kid: this.edKid, typ: ATTESTATION_TYP }));
    const pqProtected = b64u(JSON.stringify({ alg: 'ML-DSA-65', kid: this.pqKid, typ: ATTESTATION_TYP }));
    const edSig = sign(null, Buffer.from(`${edProtected}.${payload}`, 'ascii'), this.edPrivate);
    const pqSig = ml_dsa65.sign(new TextEncoder().encode(`${pqProtected}.${payload}`), this.pqSecret);
    return {
      payload,
      signatures: [
        { protected: edProtected, signature: b64u(edSig) },
        { protected: pqProtected, signature: b64u(pqSig) },
      ],
    };
  }
}

/**
 * Verify a settlement attestation against published keys. Both the EdDSA and
 * the ML-DSA-65 signature must be present, use a published kid, and verify.
 * Returns the claims, or throws.
 */
export function verifySettlementAttestation(jws: GeneralJws, keys: PublicAttestationKeys): SettlementClaims {
  const [edKey, pqKey] = keys.keys;
  let edOk = false;
  let pqOk = false;
  for (const entry of jws.signatures) {
    const header = JSON.parse(Buffer.from(entry.protected, 'base64url').toString('utf8')) as { alg?: string; kid?: string; typ?: string };
    if (header.typ !== ATTESTATION_TYP) throw new Error('wrong typ');
    const input = Buffer.from(`${entry.protected}.${jws.payload}`, 'ascii');
    const sig = unb64u(entry.signature);
    if (header.alg === 'EdDSA' && header.kid === edKey.kid) {
      const pub = createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: edKey.x }, format: 'jwk' });
      edOk = verify(null, input, pub, sig);
    } else if (header.alg === 'ML-DSA-65' && header.kid === pqKey.kid) {
      pqOk = ml_dsa65.verify(sig, new Uint8Array(input), unb64u(pqKey.pub));
    }
  }
  if (!edOk || !pqOk) throw new Error(`attestation rejected: EdDSA ${edOk ? 'ok' : 'missing or invalid'}, ML-DSA-65 ${pqOk ? 'ok' : 'missing or invalid'}`);
  return JSON.parse(Buffer.from(jws.payload, 'base64url').toString('utf8')) as SettlementClaims;
}
