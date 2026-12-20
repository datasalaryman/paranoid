import { signBytes } from '@solana/kit';
import { Keypair, PublicKey } from '@solana/web3.js';
import nacl from 'tweetnacl';

export type ImportedSource = 'keypair-file' | 'seed-phrase';
export type LocalSource = 'generated' | ImportedSource;

export interface GeneratedWalletSigner {
    source: 'generated';
    addressKind: 'ed25519';
    publicKey: PublicKey;
    keyPair: CryptoKeyPair;
}

type ImportedEd25519Signer = Keypair & { source: ImportedSource; addressKind: 'ed25519' };
export type WalletSigner = ImportedEd25519Signer | GeneratedWalletSigner;

export function isGeneratedWalletSigner(signer: WalletSigner): signer is GeneratedWalletSigner {
    return signer.source === 'generated';
}

export function signerFromSecretKey(secretKey: Uint8Array, source: ImportedSource = 'keypair-file'): ImportedEd25519Signer {
    const keypair = Keypair.fromSecretKey(new Uint8Array(secretKey));
    return Object.assign(keypair, { source, addressKind: 'ed25519' as const });
}

export function clearSigner(signer: WalletSigner | null | undefined): void {
    if (signer && !isGeneratedWalletSigner(signer)) signer.secretKey.fill(0);
}

export async function signMessageBytes(message: Uint8Array, signer: WalletSigner): Promise<Uint8Array> {
    if (isGeneratedWalletSigner(signer)) {
        return new Uint8Array(await signBytes(signer.keyPair.privateKey, message));
    }
    return nacl.sign.detached(message, signer.secretKey);
}
