import {
    address as toAddress,
    signBytes,
    type Address,
    type SignatureBytes,
    type TransactionPartialSigner,
} from '@solana/kit';
import { Keypair, PublicKey } from '@solana/web3.js';
import nacl from 'tweetnacl';
import { base64ToBytes, bytesToBase64 } from '@/extension/hardware/unruggable/protocol';
import { formatHardwareWalletName } from '@/extension/shared/format';
import type {
    HardwareSigningPayload,
    HardwareSigningRequest,
    HardwareWalletKind,
    HardwareWalletMetadata,
} from '@/extension/shared/messages';
import { getTypedSignerScheme, type TypedSignerSchemeId } from '@/lib/typed-signer-schemes';

interface Ed25519Address {
    addressKind: 'ed25519';
    publicKey: PublicKey;
}

interface HardwareSource extends HardwareWalletMetadata {
    source: 'hardware';
    /** Verified signatures keyed by base64(messageBytes). */
    externalSignatures?: Map<string, Uint8Array>;
}

interface TypedAddress {
    addressKind: 'typed';
    scheme: TypedSignerSchemeId;
    wireId: number;
    /** 32-byte off-curve System Program PDA address for this typed signer. */
    address: PublicKey;
    /** Alias equal to `address` for boundaries expecting a 32-byte PublicKey account address. */
    publicKey: PublicKey;
    bump: number;
    signerPublicKey: Uint8Array;
}

export type ImportedSource = 'keypair-file' | 'seed-phrase';
export type LocalSource = 'generated' | ImportedSource;

type LocalTypedSigner<S extends LocalSource = LocalSource> = TypedAddress & {
    source: S;
    seed: Uint8Array;
    signBytes(message: Uint8Array): Promise<Uint8Array>;
};
type ImportedEd25519Signer<S extends ImportedSource = ImportedSource> = Ed25519Address & Keypair & { source: S };
type GeneratedEd25519Signer = Ed25519Address & { source: 'generated'; keyPair: CryptoKeyPair };
export type Ed25519WalletSigner = GeneratedEd25519Signer | ImportedEd25519Signer | (Ed25519Address & HardwareSource);
export type TypedWalletSigner = LocalTypedSigner | (TypedAddress & HardwareSource);
export type WalletSigner = Ed25519WalletSigner | TypedWalletSigner;
export type GeneratedWalletSigner = GeneratedEd25519Signer | LocalTypedSigner<'generated'>;
export type ImportedJsonWalletSigner = ImportedEd25519Signer<'keypair-file'> | LocalTypedSigner<'keypair-file'>;
export type ImportedSeedPhraseWalletSigner = ImportedEd25519Signer<'seed-phrase'> | LocalTypedSigner<'seed-phrase'>;
export type HardwareWalletSigner = HardwareSource & (Ed25519Address | TypedAddress);

export function isGeneratedWalletSigner(signer: WalletSigner): signer is GeneratedWalletSigner {
    return signer.source === 'generated';
}

export function isHardwareWalletSigner(signer: WalletSigner): signer is HardwareWalletSigner {
    return signer.source === 'hardware';
}

export function getHardwareWalletKind(signer: HardwareWalletSigner): HardwareWalletKind {
    return signer.kind;
}

export function buildHardwareSigningRequest(
    signer: WalletSigner,
    payloads: HardwareSigningPayload[]
): HardwareSigningRequest | undefined {
    if (!isHardwareWalletSigner(signer)) return undefined;
    return {
        kind: getHardwareWalletKind(signer),
        address: signer.publicKey.toBase58(),
        ...(isTypedWalletSigner(signer) ? { scheme: signer.scheme } : {}),
        ...(signer.deviceMac !== undefined ? { deviceMac: signer.deviceMac } : {}),
        ...(signer.derivationPath !== undefined ? { derivationPath: signer.derivationPath } : {}),
        ...(signer.deviceModel !== undefined ? { deviceModel: signer.deviceModel } : {}),
        ...(signer.transport !== undefined ? { transport: signer.transport } : {}),
        payloads,
    };
}

export function isTypedWalletSigner(signer: WalletSigner): signer is TypedWalletSigner {
    return signer.addressKind === 'typed';
}

export function verifyEd25519Signature(publicKey: PublicKey, message: Uint8Array, signature: Uint8Array): boolean {
    if (signature.length !== 64) return false;
    return nacl.sign.detached.verify(message, signature, publicKey.toBytes());
}

/**
 * Verifies every hardware-produced signature against the expected public key and message
 * bytes, then attaches them to a cloned `HardwareWalletSigner` so `sign()` and `signMessageBytes()`
 * can apply them without exposing any secret keys to the extension.
 */
export async function attachHardwareSignatures(
    signer: HardwareWalletSigner,
    messages: Uint8Array[],
    signaturesBase64: string[] | undefined
): Promise<HardwareWalletSigner> {
    const hardwareName = formatHardwareWalletName(getHardwareWalletKind(signer));
    if (!signaturesBase64 || signaturesBase64.length !== messages.length) {
        throw new Error(
            `Expected ${messages.length} hardware signature(s) from ${hardwareName}, received ${signaturesBase64?.length ?? 0}`
        );
    }
    const map = new Map<string, Uint8Array>();
    for (let index = 0; index < messages.length; index += 1) {
        const message = messages[index]!;
        const signature = base64ToBytes(signaturesBase64[index]!);
        if (!(await verifyHardwareSignature(signer, message, signature))) {
            throw new Error(
                `${hardwareName} returned an invalid ${isTypedWalletSigner(signer) ? signer.scheme : 'Ed25519'} signature for payload ${index + 1} of ${messages.length}`
            );
        }
        map.set(bytesToBase64(message), signature);
    }
    return {
        ...signer,
        externalSignatures: map,
    };
}

async function verifyHardwareSignature(signer: HardwareWalletSigner, message: Uint8Array, signature: Uint8Array) {
    if (!isTypedWalletSigner(signer)) return verifyEd25519Signature(signer.publicKey, message, signature);
    return getTypedSignerScheme(signer.scheme).verify(signature, message, signer.signerPublicKey, signer.address);
}

export function createExternalEd25519KitSigner(
    publicKey: PublicKey,
    signature: Uint8Array
): TransactionPartialSigner<Address> {
    const signerAddress = toAddress(publicKey.toBase58());
    return {
        address: signerAddress,
        async signTransactions(transactions) {
            return transactions.map((transaction) => {
                if (!verifyEd25519Signature(publicKey, new Uint8Array(transaction.messageBytes), signature)) {
                    throw new Error('Hardware signature does not match transaction message bytes');
                }
                return Object.freeze({ [signerAddress]: new Uint8Array(signature) as SignatureBytes });
            });
        },
    };
}

export function getSignerAddress(signer: WalletSigner): PublicKey {
    return isTypedWalletSigner(signer) ? signer.address : signer.publicKey;
}

export async function signerFromSecretKey(
    secretKey: Uint8Array,
    source: ImportedSource = 'keypair-file'
): Promise<ImportedEd25519Signer> {
    const keypair = await Keypair.fromSecretKey(new Uint8Array(secretKey));
    return Object.assign(keypair, { source, addressKind: 'ed25519' as const });
}

export async function signerFromTypedSeed(
    scheme: TypedSignerSchemeId,
    seed: Uint8Array,
    source: LocalSource = 'seed-phrase'
): Promise<LocalTypedSigner> {
    const descriptor = getTypedSignerScheme(scheme);
    const material = await descriptor.fromSeed(seed);
    return {
        source,
        addressKind: 'typed',
        scheme: material.scheme,
        wireId: material.wireId,
        address: material.address,
        publicKey: material.address,
        bump: material.bump,
        signerPublicKey: material.publicKey,
        seed: material.seed,
        signBytes: (message: Uint8Array) => material.sign(message),
    };
}

export function clearSigner(signer: WalletSigner | null | undefined): void {
    if (!signer) return;
    if (isHardwareWalletSigner(signer)) {
        signer.externalSignatures?.clear();
        return;
    }
    if (isTypedWalletSigner(signer)) {
        signer.seed.fill(0);
        return;
    }
    if (!isGeneratedWalletSigner(signer)) {
        try {
            signer.secretKey.fill(0);
        } catch {
            // Ignore read-only secret key getters
        }
    }
}

export async function signMessageBytes(message: Uint8Array, signer: WalletSigner): Promise<Uint8Array> {
    if (isHardwareWalletSigner(signer)) {
        const signature = signer.externalSignatures?.get(bytesToBase64(message));
        if (!signature || !(await verifyHardwareSignature(signer, message, signature))) {
            throw new Error(
                `Missing verified hardware signature from ${formatHardwareWalletName(getHardwareWalletKind(signer))}`
            );
        }
        return new Uint8Array(signature);
    }
    if (isTypedWalletSigner(signer)) {
        return new Uint8Array(await signer.signBytes(message));
    }
    if (isGeneratedWalletSigner(signer)) {
        return new Uint8Array(await signBytes(signer.keyPair.privateKey, message));
    }
    return new Uint8Array(await signer.signBytes(message));
}
