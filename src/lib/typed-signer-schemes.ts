import {
    address as toAddress,
    ED25519_SIGNATURE_SCHEME,
    ML_DSA_44_SIGNATURE_SCHEME,
    type Address,
    type ReadonlyUint8Array,
    type Transaction as KitTransaction,
    type TransactionPartialSigner,
    type TypedSignatureBytes,
} from '@solana/kit';
import {
    ED25519,
    ML_DSA_44,
    MlDsa44Keypair,
    PublicKey,
    SystemProgram,
    type SignatureScheme as Web3SignatureScheme,
} from '@solana/web3.js';

export const ED25519_SCHEME_ID = 'ed25519' as const;
export const ED25519_WIRE_SCHEME = ED25519_SIGNATURE_SCHEME;
export const ED25519_SIGNATURE_LENGTH = 64;
export const ED25519_TYPED_SIGNATURE_LENGTH = 1 + ED25519_SIGNATURE_LENGTH;

export type BuiltInTypedSignerSchemeId = 'ml-dsa-44';
export type TypedSignerSchemeId = BuiltInTypedSignerSchemeId | (string & {});
export type SignerScheme = typeof ED25519_SCHEME_ID | TypedSignerSchemeId;

export interface TypedSignerKeyMaterial {
    readonly scheme: TypedSignerSchemeId;
    readonly wireId: number;
    /** 32-byte off-curve System Program PDA address. */
    readonly address: PublicKey;
    /** Canonical PDA bump. */
    readonly bump: number;
    /** Encoded public key bytes (decoupled from the 32-byte Solana `address`). */
    readonly publicKey: Uint8Array;
    /** Secret seed bytes for deterministic restoration via `fromSeed`. */
    readonly seed: Uint8Array;
    /** Signs v2 message bytes with `address` bound as the signing context. */
    sign(message: Uint8Array): Promise<Uint8Array>;
}

export interface TypedSignerSchemeDescriptor {
    readonly id: TypedSignerSchemeId;
    /** 1-byte SIMD-0759 wire scheme identifier (0x01..0xff). */
    readonly wireId: number;
    readonly label: string;
    readonly shortLabel: string;
    readonly standard: string;
    readonly postQuantum: boolean;
    readonly seedLength: number;
    readonly bumpLength: number;
    readonly publicKeyLength: number;
    readonly signatureLength: number;
    readonly typedSignatureLength: number;
    generate(): Promise<TypedSignerKeyMaterial>;
    fromSeed(seed: Uint8Array): Promise<TypedSignerKeyMaterial>;
    verify(
        signature: Uint8Array,
        message: Uint8Array,
        publicKey: Uint8Array,
        signerAddress: PublicKey
    ): Promise<boolean>;
    deriveAddress(publicKey: Uint8Array): Promise<[PublicKey, number]>;
}

export interface CreateSchemeDescriptorOptions {
    id: TypedSignerSchemeId;
    wireId: number;
    label: string;
    shortLabel: string;
    standard: string;
    postQuantum: boolean;
    /** Domain separation prefix for SIMD-0759 seed derivation (`sha256(prefix || seed)`). */
    derivationPrefix: string;
    scheme: Web3SignatureScheme;
    bumpLength?: number;
}

const TYPED_SIGNER_SEED = new TextEncoder().encode('typed-signer');

async function sha256(bytes: Uint8Array): Promise<Uint8Array> {
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    return new Uint8Array(await crypto.subtle.digest('SHA-256', copy.buffer));
}

export async function deriveTypedSignerAddress(wireId: number, publicKey: Uint8Array): Promise<[PublicKey, number]> {
    if (!Number.isInteger(wireId) || wireId < 1 || wireId > 255) {
        throw new Error(`Invalid typed signer wire scheme: ${wireId}`);
    }
    const publicKeyHash = await sha256(publicKey);
    return PublicKey.findProgramAddress(
        [TYPED_SIGNER_SEED, Uint8Array.of(wireId), publicKeyHash],
        SystemProgram.programId
    );
}

export async function createTypedSignerAddressWithBump(
    wireId: number,
    publicKey: Uint8Array,
    bump: number
): Promise<PublicKey | null> {
    if (!Number.isInteger(wireId) || wireId < 1 || wireId > 255) return null;
    if (!Number.isInteger(bump) || bump < 0 || bump > 255) return null;
    const publicKeyHash = await sha256(publicKey);
    try {
        return await PublicKey.createProgramAddress(
            [TYPED_SIGNER_SEED, Uint8Array.of(wireId), publicKeyHash, Uint8Array.of(bump)],
            SystemProgram.programId
        );
    } catch {
        return null;
    }
}

export function createSchemeDescriptor(options: CreateSchemeDescriptorOptions): TypedSignerSchemeDescriptor {
    const { id, wireId, label, shortLabel, standard, postQuantum, derivationPrefix, scheme } = options;
    const bumpLength = options.bumpLength ?? 1;
    if (!Number.isInteger(wireId) || wireId < 1 || wireId > 255) {
        throw new Error(`Typed signer wire scheme must be in 1..255, got ${wireId}`);
    }
    const prefixBytes = new TextEncoder().encode(derivationPrefix);
    const typedSignatureLength = 1 + bumpLength + scheme.publicKeyLength + scheme.signatureLength;

    const deriveFromSeed = async (seed: Uint8Array): Promise<TypedSignerKeyMaterial> => {
        if (seed.length !== scheme.seedLength) {
            throw new Error(`${label} seed must be ${scheme.seedLength} bytes`);
        }
        const seedCopy = new Uint8Array(seed);
        const derivedInput = new Uint8Array(prefixBytes.length + seedCopy.length);
        derivedInput.set(prefixBytes, 0);
        derivedInput.set(seedCopy, prefixBytes.length);
        let derivedSeed: Uint8Array;
        if (scheme.seedLength === 32) {
            derivedSeed = await sha256(derivedInput);
        } else {
            // Expand deterministically via counter-mode SHA-256 when a future scheme requires != 32 seed bytes.
            derivedSeed = new Uint8Array(scheme.seedLength);
            let offset = 0;
            let counter = 0;
            while (offset < derivedSeed.length) {
                const blockInput = new Uint8Array(derivedInput.length + 1);
                blockInput.set(derivedInput, 0);
                blockInput[derivedInput.length] = counter++;
                const digest = await sha256(blockInput);
                const take = Math.min(digest.length, derivedSeed.length - offset);
                derivedSeed.set(digest.subarray(0, take), offset);
                offset += take;
            }
        }
        derivedInput.fill(0);
        const { publicKey, secretKey } = await scheme.generateKeyPair(derivedSeed);
        derivedSeed.fill(0);
        const [signerAddress, bump] = await deriveTypedSignerAddress(wireId, publicKey);
        const addressBytes = signerAddress.toBytes();
        const context = scheme.maxContextLength >= addressBytes.length ? addressBytes : undefined;
        return {
            scheme: id,
            wireId,
            address: signerAddress,
            bump,
            publicKey: new Uint8Array(publicKey),
            seed: seedCopy,
            sign: async (message: Uint8Array) => new Uint8Array(await scheme.sign(message, secretKey, context)),
        };
    };

    return Object.freeze({
        id,
        wireId,
        label,
        shortLabel,
        standard,
        postQuantum,
        seedLength: scheme.seedLength,
        bumpLength,
        publicKeyLength: scheme.publicKeyLength,
        signatureLength: scheme.signatureLength,
        typedSignatureLength,
        async generate() {
            const seed = new Uint8Array(scheme.seedLength);
            globalThis.crypto.getRandomValues(seed);
            return deriveFromSeed(seed);
        },
        fromSeed: deriveFromSeed,
        async verify(signature: Uint8Array, message: Uint8Array, publicKey: Uint8Array, signerAddress: PublicKey) {
            if (signature.length !== scheme.signatureLength || publicKey.length !== scheme.publicKeyLength) {
                return false;
            }
            const addressBytes = signerAddress.toBytes();
            const context = scheme.maxContextLength >= addressBytes.length ? addressBytes : undefined;
            return scheme.verify(signature, message, publicKey, context);
        },
        deriveAddress: (publicKey: Uint8Array) => deriveTypedSignerAddress(wireId, publicKey),
    });
}

export const ML_DSA_44_SCHEME = createSchemeDescriptor({
    id: 'ml-dsa-44',
    wireId: ML_DSA_44_SIGNATURE_SCHEME,
    label: 'ML-DSA-44',
    shortLabel: 'ML-DSA-44 (PQ)',
    standard: 'FIPS 204',
    postQuantum: true,
    derivationPrefix: 'solana-ml-dsa-44-key-derive-v1',
    scheme: ML_DSA_44,
});

const schemesById = new Map<string, TypedSignerSchemeDescriptor>([[ML_DSA_44_SCHEME.id, ML_DSA_44_SCHEME]]);
const schemesByWireId = new Map<number, TypedSignerSchemeDescriptor>([[ML_DSA_44_SCHEME.wireId, ML_DSA_44_SCHEME]]);

/** Register an additional v2 typed signature scheme (returns an unregister callback). */
export function registerTypedSignerScheme(descriptor: TypedSignerSchemeDescriptor): () => void {
    if (descriptor.wireId === ED25519_WIRE_SCHEME) {
        throw new Error('Wire scheme 0x00 is reserved for Ed25519');
    }
    if (schemesById.has(descriptor.id)) {
        throw new Error(`Typed signer scheme "${descriptor.id}" is already registered`);
    }
    if (schemesByWireId.has(descriptor.wireId)) {
        throw new Error(`Typed signer wire scheme 0x${descriptor.wireId.toString(16)} is already registered`);
    }
    schemesById.set(descriptor.id, descriptor);
    schemesByWireId.set(descriptor.wireId, descriptor);
    return () => {
        if (schemesById.get(descriptor.id) === descriptor) schemesById.delete(descriptor.id);
        if (schemesByWireId.get(descriptor.wireId) === descriptor) schemesByWireId.delete(descriptor.wireId);
    };
}

export function listTypedSignerSchemes(): readonly TypedSignerSchemeDescriptor[] {
    return [...schemesById.values()];
}

export function isTypedSignerSchemeId(value: unknown): value is TypedSignerSchemeId {
    return typeof value === 'string' && schemesById.has(value);
}

export function getTypedSignerScheme(id: string): TypedSignerSchemeDescriptor {
    const descriptor = schemesById.get(id);
    if (!descriptor) throw new Error(`Unsupported typed signer scheme: ${id}`);
    return descriptor;
}

export function getTypedSignerSchemeByWireId(wireId: number): TypedSignerSchemeDescriptor | undefined {
    return schemesByWireId.get(wireId);
}

export function getWireTypedSignatureLength(wireId: number): number {
    if (wireId === ED25519_WIRE_SCHEME) return ED25519_TYPED_SIGNATURE_LENGTH;
    const descriptor = schemesByWireId.get(wireId);
    if (!descriptor) {
        throw new Error(`Unsupported typed signature wire scheme: 0x${wireId.toString(16).padStart(2, '0')}`);
    }
    return descriptor.typedSignatureLength;
}

export function encodeTypedSignatureEntry(input: {
    wireId: number;
    bump: number;
    publicKey: Uint8Array;
    signature: Uint8Array;
}): TypedSignatureBytes {
    const descriptor = schemesByWireId.get(input.wireId);
    if (!descriptor) {
        throw new Error(`Unsupported typed signature wire scheme: 0x${input.wireId.toString(16).padStart(2, '0')}`);
    }
    if (
        descriptor.bumpLength !== 1 ||
        input.publicKey.length !== descriptor.publicKeyLength ||
        input.signature.length !== descriptor.signatureLength
    ) {
        throw new Error(`Invalid typed signature length for scheme ${descriptor.label}`);
    }
    const bytes = new Uint8Array(descriptor.typedSignatureLength);
    bytes[0] = input.wireId;
    bytes[1] = input.bump;
    bytes.set(input.publicKey, 2);
    bytes.set(input.signature, 2 + descriptor.publicKeyLength);
    return bytes as unknown as TypedSignatureBytes;
}

export function decodeTypedSignatureParts(bytes: Uint8Array):
    | { scheme: typeof ED25519_SCHEME_ID; wireId: typeof ED25519_WIRE_SCHEME; signature: Uint8Array }
    | {
          scheme: TypedSignerSchemeId;
          wireId: number;
          bump: number;
          publicKey: Uint8Array;
          signature: Uint8Array;
      } {
    if (bytes.length === ED25519_SIGNATURE_LENGTH) {
        return { scheme: ED25519_SCHEME_ID, wireId: ED25519_WIRE_SCHEME, signature: bytes };
    }
    const wireId = bytes[0];
    if (wireId === undefined) throw new Error('Empty typed signature');
    if (wireId === ED25519_WIRE_SCHEME) {
        if (bytes.length !== ED25519_TYPED_SIGNATURE_LENGTH) {
            throw new Error(`Invalid Ed25519 typed signature length: ${bytes.length}`);
        }
        return { scheme: ED25519_SCHEME_ID, wireId: ED25519_WIRE_SCHEME, signature: bytes.subarray(1) };
    }
    const descriptor = schemesByWireId.get(wireId);
    if (!descriptor) {
        throw new Error(`Unsupported typed signature wire scheme: 0x${wireId.toString(16).padStart(2, '0')}`);
    }
    if (bytes.length !== descriptor.typedSignatureLength) {
        throw new Error(
            `Expected ${descriptor.typedSignatureLength}-byte typed signature for ${descriptor.label}, got ${bytes.length}`
        );
    }
    const bump = bytes[1]!;
    const publicKeyStart = 1 + descriptor.bumpLength;
    const signatureStart = publicKeyStart + descriptor.publicKeyLength;
    return {
        scheme: descriptor.id,
        wireId,
        bump,
        publicKey: bytes.subarray(publicKeyStart, signatureStart),
        signature: bytes.subarray(signatureStart),
    };
}

export async function verifyTypedSignatureEntry(
    signatureBytes: Uint8Array,
    messageBytes: ReadonlyUint8Array,
    signerAddress: PublicKey
): Promise<boolean> {
    const parts = decodeTypedSignatureParts(signatureBytes);
    const message = new Uint8Array(messageBytes);
    if (!('publicKey' in parts)) {
        if (parts.signature.every((byte) => byte === 0)) return false;
        return ED25519.verify(parts.signature, message, signerAddress.toBytes());
    }
    const descriptor = schemesById.get(parts.scheme);
    if (!descriptor) return false;
    const derived = await createTypedSignerAddressWithBump(parts.wireId, parts.publicKey, parts.bump);
    if (!derived || !derived.equals(signerAddress) || PublicKey.isOnCurve(derived.toBytes())) {
        return false;
    }
    return descriptor.verify(parts.signature, message, parts.publicKey, signerAddress);
}

/**
 * Adapts any `TypedSignerKeyMaterial` (or web3.js `MlDsa44Keypair`) into a Kit `TransactionPartialSigner`
 * that signs v2 transactions (`0x82`) with its scheme's wire typed signature encoding.
 */
type TypedSigningMaterial = Pick<TypedSignerKeyMaterial, 'wireId' | 'address' | 'bump' | 'publicKey' | 'sign'>;

export function createTypedTransactionSigner(
    signer: TypedSigningMaterial | MlDsa44Keypair
): TransactionPartialSigner<Address> {
    const material: TypedSigningMaterial =
        signer instanceof MlDsa44Keypair
            ? {
                  wireId: ML_DSA_44_SCHEME.wireId,
                  address: signer.signerAddress,
                  bump: signer.bump,
                  publicKey: signer.mlDsaPublicKey,
                  sign: (message: Uint8Array) => signer.signBytes(message),
              }
            : signer;
    const signerAddress = toAddress(material.address.toBase58());
    return Object.freeze({
        address: signerAddress,
        signTransactions: (transactions: readonly KitTransaction[]) =>
            Promise.all(
                transactions.map(async (transaction) => {
                    if (transaction.messageBytes[0] !== 0x82) {
                        throw new Error(`Typed signer ${signerAddress} can only sign v2 transactions`);
                    }
                    const rawSignature = await material.sign(new Uint8Array(transaction.messageBytes));
                    const typedSignature = encodeTypedSignatureEntry({
                        wireId: material.wireId,
                        bump: material.bump,
                        publicKey: material.publicKey,
                        signature: rawSignature,
                    });
                    return Object.freeze({ [signerAddress]: typedSignature });
                })
            ),
    }) as unknown as TransactionPartialSigner<Address>;
}
