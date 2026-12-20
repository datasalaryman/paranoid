import { describe, expect, test } from 'bun:test';
import { MlDsa44Keypair, PublicKey } from '@solana/web3.js';
import { keypairFromMnemonic, seedFromMnemonic, typedSignerFromMnemonic } from '@/extension/shared/mnemonic';

describe('keypairFromMnemonic', () => {
    const mnemonic = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';

    test('matches the default solana-keygen derivation', async () => {
        expect((await keypairFromMnemonic(mnemonic)).publicKey.toBase58()).toBe(
            'EHqmfkN89RJ7Y33CXM6uCzhVeuywHoJXZZLszBHHZy7o'
        );
    });

    test('derives deterministic SIMD-0759 typed signers from mnemonic seed via scheme registry', async () => {
        const derived = await typedSignerFromMnemonic('ml-dsa-44', mnemonic);
        const seed = seedFromMnemonic(mnemonic);
        const expected = await MlDsa44Keypair.fromSeed(seed);
        seed.fill(0);

        expect(derived.scheme).toBe('ml-dsa-44');
        expect(derived.address.toBase58()).toBe(expected.signerAddress.toBase58());
        expect(derived.bump).toBe(expected.bump);
        expect(derived.publicKey).toEqual(expected.mlDsaPublicKey);
        expect(derived.publicKey).toHaveLength(1312);
        expect(PublicKey.isOnCurve(derived.address.toBytes())).toBe(false);
    });
});
