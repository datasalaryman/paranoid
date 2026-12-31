import { signBytes } from '@solana/kit';
import { Keypair, PublicKey } from '@solana/web3.js';
import { getTypedSignerScheme, type TypedSignerSchemeId } from '@/lib/typed-signer-schemes';

interface Ed25519Address {
    addressKind: 'ed25519';
    publicKey: PublicKey;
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
export type Ed25519WalletSigner = GeneratedEd25519Signer | ImportedEd25519Signer;
export type TypedWalletSigner = LocalTypedSigner;
export type WalletSigner = Ed25519WalletSigner | TypedWalletSigner;
export type GeneratedWalletSigner = GeneratedEd25519Signer | LocalTypedSigner<'generated'>;
export type ImportedJsonWalletSigner = ImportedEd25519Signer<'keypair-file'> | LocalTypedSigner<'keypair-file'>;
export type ImportedSeedPhraseWalletSigner = ImportedEd25519Signer<'seed-phrase'> | LocalTypedSigner<'seed-phrase'>;


export function isGeneratedWalletSigner(signer: WalletSigner): signer is GeneratedWalletSigner {
    return signer.source === 'generated';
}

export function isTypedWalletSigner(signer: WalletSigner): signer is TypedWalletSigner {
    return signer.addressKind === 'typed';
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
    if (isTypedWalletSigner(signer)) {
        return new Uint8Array(await signer.signBytes(message));
    }
    if (isGeneratedWalletSigner(signer)) {
        return new Uint8Array(await signBytes(signer.keyPair.privateKey, message));
    }
    return new Uint8Array(await signer.signBytes(message));
}
