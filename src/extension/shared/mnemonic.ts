import { Keypair } from '@solana/web3.js';
import { mnemonicToSeedSync } from '@scure/bip39';
import {
    getTypedSignerScheme,
    type TypedSignerKeyMaterial,
    type TypedSignerSchemeId,
} from '@/lib/typed-signer-schemes';

export function seedFromMnemonic(mnemonic: string, length = 32): Uint8Array {
    const seed = mnemonicToSeedSync(mnemonic);
    try {
        if (length <= 0 || length > seed.length) {
            throw new Error(`Unsupported seed length: ${length}`);
        }
        return new Uint8Array(seed.slice(0, length));
    } finally {
        seed.fill(0);
    }
}

export async function keypairFromMnemonic(mnemonic: string): Promise<Keypair> {
    const seed = seedFromMnemonic(mnemonic, 32);
    try {
        return await Keypair.fromSeed(seed);
    } finally {
        seed.fill(0);
    }
}

export async function typedSignerFromMnemonic(
    scheme: TypedSignerSchemeId,
    mnemonic: string
): Promise<TypedSignerKeyMaterial> {
    const descriptor = getTypedSignerScheme(scheme);
    const seed = seedFromMnemonic(mnemonic, descriptor.seedLength);
    try {
        return await descriptor.fromSeed(seed);
    } finally {
        seed.fill(0);
    }
}
