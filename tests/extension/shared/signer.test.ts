import { describe, expect, test } from 'bun:test';
import { blockhash } from '@solana/kit';
import {
    Keypair,
    ML_DSA_44,
    MlDsa44Keypair,
    SystemProgram,
    Transaction,
    TransactionMessage,
    VersionedTransaction,
} from '@solana/web3.js';
import nacl from 'tweetnacl';
import { parseKeypairFile } from '@/extension/shared/keypair-file';
import {
    clearSigner,
    isTypedWalletSigner,
    signerFromSecretKey,
    signerFromTypedSeed,
    signMessageBytes,
} from '@/extension/shared/signer';

describe('keypair JSON', () => {
    test('accepts CLI keypairs and scheme-specific typed seeds', async () => {
        const secretKey = Array.from((await Keypair.generate()).secretKey);
        expect(await parseKeypairFile(JSON.stringify(secretKey))).toEqual({ secretKey });
        const typed = { scheme: 'ml-dsa-44', seed: Array(32).fill(7) };
        expect(await parseKeypairFile(JSON.stringify(typed))).toEqual(typed);
        for (const seed of [Array(31).fill(1), Array(32).fill(256), Array(32).fill(1.5)]) {
            await expect(parseKeypairFile(JSON.stringify({ ...typed, seed }))).rejects.toThrow('seed');
        }
        await expect(parseKeypairFile(JSON.stringify({ ...typed, scheme: 'unknown' }))).rejects.toThrow();
    });
});

describe('signerFromSecretKey', () => {
    test('keeps message signatures valid after decrypted bytes are cleared', async () => {
        const original = await Keypair.generate();
        const decrypted = original.secretKey;
        const signer = await signerFromSecretKey(decrypted);
        decrypted.fill(0);
        const message = new TextEncoder().encode('paranoid signing regression');

        const signature = await signMessageBytes(message, signer);

        expect(nacl.sign.detached.verify(message, signature, signer.publicKey.toBytes())).toBe(true);
    });

    test('keeps legacy and versioned transaction signatures valid after decrypted bytes are cleared', async () => {
        const original = await Keypair.generate();
        const decrypted = original.secretKey;
        const signer = await signerFromSecretKey(decrypted);
        decrypted.fill(0);
        const recentBlockhash = blockhash((await Keypair.generate()).publicKey.toBase58());
        const instruction = SystemProgram.transfer({
            fromPubkey: signer.publicKey,
            toPubkey: (await Keypair.generate()).publicKey,
            lamports: 1,
        });

        const legacy = new Transaction({ feePayer: signer.publicKey, recentBlockhash }).add(instruction);
        await legacy.partialSign(signer);

        const message = new TransactionMessage({
            payerKey: signer.publicKey,
            recentBlockhash,
            instructions: [instruction],
        }).compileToV0Message();
        const versioned = new VersionedTransaction(message);
        await versioned.sign([signer]);

        expect(await legacy.verifySignatures()).toBe(true);
        expect(
            nacl.sign.detached.verify(message.serialize(), versioned.signatures[0]!, signer.publicKey.toBytes())
        ).toBe(true);
    });

    test('signerFromTypedSeed isolates seed copy, signs with address context, and clears seed buffer', async () => {
        const generated = await MlDsa44Keypair.generate();
        const decryptedSeed = generated.seed;
        const signer = await signerFromTypedSeed('ml-dsa-44', decryptedSeed);
        decryptedSeed.fill(0);

        expect(isTypedWalletSigner(signer)).toBe(true);
        expect(signer.scheme).toBe('ml-dsa-44');
        expect(signer.address.equals(generated.signerAddress)).toBe(true);
        expect(signer.signerPublicKey).toHaveLength(1312);

        const message = new TextEncoder().encode('post-quantum signing regression');
        const signature = await signMessageBytes(message, signer);
        expect(signature).toHaveLength(2420);
        expect(await ML_DSA_44.verify(signature, message, signer.signerPublicKey, signer.address.toBytes())).toBe(true);

        clearSigner(signer);
        expect(signer.seed.every((byte) => byte === 0)).toBe(true);
    });
});
