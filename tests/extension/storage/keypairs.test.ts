import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { IDBFactory } from 'fake-indexeddb';
import {
    AccountRole,
    address,
    appendTransactionMessageInstruction,
    blockhash,
    compileTransaction,
    createTransactionMessage,
    getTransactionEncoder,
    pipe,
    setTransactionMessageConfig,
    setTransactionMessageFeePayer,
    setTransactionMessageLifetimeUsingBlockhash,
} from '@solana/kit';
import { Keypair, SystemProgram, Transaction, TransactionMessage, VersionedTransaction } from '@solana/web3.js';
import nacl from 'tweetnacl';
import { setupBackground } from '@/extension/background';
import { sign } from '@/extension/background/transactions';
import { getWalletStatus } from '@/extension/background/wallet';
import { isGeneratedWalletSigner, signMessageBytes } from '@/extension/shared/signer';
import {
    isGeneratedKeypair,
    KEYPAIR_STORE,
    openDatabase,
    request,
    type EncryptedStoredKeypair,
    type StoredKeypair,
} from '@/extension/storage/database';
import {
    addKeypair,
    generateKeypair,
    getActiveKeypair,
    getActiveSigner,
    listKeypairs,
    removeKeypair,
    renameKeypair,
    selectKeypair,
} from '@/extension/storage/keypairs';
import { encrypt, keypairAdditionalData, lockVault, requireUnlockedVault, setupVault } from '@/extension/storage/vault';
import { V1Transaction } from '@/lib/transaction-v1';

async function readRawRecord(name: string): Promise<StoredKeypair | undefined> {
    const database = await openDatabase();
    const record = await request<StoredKeypair | undefined>(
        database.transaction(KEYPAIR_STORE).objectStore(KEYPAIR_STORE).get(name)
    );
    database.close();
    return record;
}

describe('keypair storage flags and Kit-generated Ed25519 signers', () => {
    let originalIndexedDB: PropertyDescriptor | undefined;
    let originalChrome: typeof chrome;
    let sessionStore: Record<string, unknown>;
    let listener: Parameters<typeof chrome.runtime.onMessage.addListener>[0];

    beforeEach(async () => {
        originalIndexedDB = Object.getOwnPropertyDescriptor(globalThis, 'indexedDB');
        originalChrome = globalThis.chrome;
        Object.defineProperty(globalThis, 'indexedDB', { configurable: true, value: new IDBFactory() });
        sessionStore = {};
        globalThis.chrome = {
            storage: {
                session: {
                    async get(keys: string[]) {
                        const result: Record<string, unknown> = {};
                        for (const key of keys) {
                            if (key in sessionStore) result[key] = sessionStore[key];
                        }
                        return result;
                    },
                    async set(values: Record<string, unknown>) {
                        Object.assign(sessionStore, values);
                    },
                    async remove(keys: string[]) {
                        for (const key of keys) delete sessionStore[key];
                    },
                },
                local: {
                    async get() {
                        return { trustedOrigins: ['https://dapp.example'] };
                    },
                },
            },
            runtime: {
                id: 'paranoid',
                getURL: (path: string) => `chrome-extension://paranoid/${path}`,
                onMessage: {
                    addListener(value: typeof listener) {
                        listener = value;
                    },
                },
            },
            windows: {
                onRemoved: { addListener() {} },
            },
        } as unknown as typeof chrome;
        await setupVault('test-password-123');
    });

    afterEach(() => {
        lockVault();
        globalThis.chrome = originalChrome;
        if (originalIndexedDB) Object.defineProperty(globalThis, 'indexedDB', originalIndexedDB);
        else Reflect.deleteProperty(globalThis, 'indexedDB');
    });

    test('flags generated, seed-phrase, and keypair-file wallets in IndexedDB and preserves legacy fallback', async () => {
        const generated = await generateKeypair();
        const seedKeypair = await Keypair.generate();
        const fileKeypair = await Keypair.generate();

        const fromSeed = await addKeypair(seedKeypair.secretKey, 'seed-phrase');
        expect(await getActiveSigner()).toMatchObject({ source: 'seed-phrase', addressKind: 'ed25519' });
        const fromFile = await addKeypair(fileKeypair.secretKey, 'keypair-file');
        expect(await getActiveSigner()).toMatchObject({ source: 'keypair-file', addressKind: 'ed25519' });

        // Also insert a pre-existing encrypted record without a `type` field.
        const legacyImported = await Keypair.generate();
        const legacyMetadata = {
            name: 'Legacy Otter',
            publicKey: legacyImported.publicKey.toBase58(),
            createdAt: Date.now() + 1000,
        };
        const legacyRecord: EncryptedStoredKeypair = {
            ...legacyMetadata,
            encryptedSecretKey: await encrypt(
                requireUnlockedVault(),
                legacyImported.secretKey,
                keypairAdditionalData(legacyMetadata)
            ),
        };
        const db = await openDatabase();
        const tx = db.transaction(KEYPAIR_STORE, 'readwrite');
        tx.objectStore(KEYPAIR_STORE).add(legacyRecord);
        await new Promise<void>((resolve, reject) => {
            tx.oncomplete = () => resolve();
            tx.onerror = () => reject(tx.error);
        });
        db.close();

        const rawGenerated = await readRawRecord(generated.name);
        const rawSeed = await readRawRecord(fromSeed.name);
        const rawFile = await readRawRecord(fromFile.name);

        expect(rawGenerated?.type).toBe('generated');
        expect(isGeneratedKeypair(rawGenerated!)).toBe(true);
        expect('encryptedSecretKey' in rawGenerated!).toBe(false);
        expect(rawGenerated && isGeneratedKeypair(rawGenerated) && rawGenerated.keyPair.privateKey.extractable).toBe(
            false
        );
        if (!rawGenerated || !isGeneratedKeypair(rawGenerated)) throw new Error('Expected generated keypair');
        await expect(crypto.subtle.exportKey('pkcs8', rawGenerated.keyPair.privateKey)).rejects.toThrow();

        expect(rawSeed?.type).toBe('seed-phrase');
        expect(isGeneratedKeypair(rawSeed!)).toBe(false);
        expect(rawFile?.type).toBe('keypair-file');
        expect(isGeneratedKeypair(rawFile!)).toBe(false);

        await expect(addKeypair((await Keypair.generate()).secretKey, 'generated' as never)).rejects.toThrow(
            'Unsupported keypair import type'
        );

        const listed = await listKeypairs();
        expect(new Map(listed.map(({ name, type }) => [name, type]))).toEqual(
            new Map<string, StoredKeypair['type']>([
                [generated.name, 'generated'],
                [fromSeed.name, 'seed-phrase'],
                [fromFile.name, 'keypair-file'],
                [legacyRecord.name, undefined],
            ])
        );

        await selectKeypair(generated.name);
        const status = await getWalletStatus();
        expect(status.active).toMatchObject({ name: generated.name, type: 'generated' });
        expect(new Map(status.wallets.map(({ name, type }) => [name, type]))).toEqual(
            new Map([
                [generated.name, 'generated'],
                [fromSeed.name, 'seed-phrase'],
                [fromFile.name, 'keypair-file'],
                [legacyRecord.name, 'imported'],
            ])
        );

        // Generated keypairs still require an unlocked vault to generate or sign.
        lockVault();
        await expect(generateKeypair()).rejects.toThrow('Wallet is locked');
        await expect(getActiveSigner()).rejects.toThrow('Wallet is locked');
    });

    test('signs messages, legacy, V0, and V1 transactions with a Kit-generated non-extractable signer', async () => {
        const stored = await generateKeypair();
        await renameKeypair(stored.name, 'Generated Dev Key');
        expect((await getActiveKeypair())?.type).toBe('generated');

        const signer = await getActiveSigner();
        expect(signer).not.toBeNull();
        expect(isGeneratedWalletSigner(signer!)).toBe(true);
        if (!signer || !isGeneratedWalletSigner(signer) || signer.addressKind !== 'ed25519')
            throw new Error('Expected generated Ed25519 signer');
        expect(signer.publicKey.toBase58()).toBe(stored.publicKey);
        expect(signer.keyPair.privateKey.extractable).toBe(false);

        // Message signing
        const message = new TextEncoder().encode('hello generated paranoid wallet');
        const messageSignature = await signMessageBytes(message, signer);
        expect(nacl.sign.detached.verify(message, messageSignature, signer.publicKey.toBytes())).toBe(true);

        const recipient = (await Keypair.generate()).publicKey;
        const cosigner = await Keypair.generate();
        const recentBlockhash = blockhash((await Keypair.generate()).publicKey.toBase58());

        // Legacy transaction
        const legacy = new Transaction({ feePayer: signer.publicKey, recentBlockhash }).add(
            SystemProgram.transfer({ fromPubkey: signer.publicKey, toPubkey: recipient, lamports: 1 })
        );
        await sign(legacy, signer);
        expect(await legacy.verifySignatures()).toBe(true);

        // V0 transaction
        const v0Message = new TransactionMessage({
            payerKey: signer.publicKey,
            recentBlockhash,
            instructions: [SystemProgram.transfer({ fromPubkey: signer.publicKey, toPubkey: recipient, lamports: 2 })],
        }).compileToV0Message();
        const v0 = new VersionedTransaction(v0Message);
        await sign(v0, signer);
        expect(nacl.sign.detached.verify(v0Message.serialize(), v0.signatures[0]!, signer.publicKey.toBytes())).toBe(
            true
        );

        // V1 transaction with preserved co-signature
        const v1Bytes = new Uint8Array(
            getTransactionEncoder().encode(
                compileTransaction(
                    pipe(
                        createTransactionMessage({ version: 1 }),
                        (tx) => setTransactionMessageFeePayer(address(signer.publicKey.toBase58()), tx),
                        (tx) =>
                            setTransactionMessageLifetimeUsingBlockhash(
                                { blockhash: blockhash(recentBlockhash), lastValidBlockHeight: 100n },
                                tx
                            ),
                        (tx) => setTransactionMessageConfig({ computeUnitLimit: 30000, priorityFeeLamports: 100n }, tx),
                        (tx) =>
                            appendTransactionMessageInstruction(
                                {
                                    programAddress: address('MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr'),
                                    accounts: [
                                        {
                                            address: address(cosigner.publicKey.toBase58()),
                                            role: AccountRole.READONLY_SIGNER,
                                        },
                                    ],
                                    data: new Uint8Array([1, 2, 3]),
                                },
                                tx
                            )
                    )
                )
            )
        );
        const v1 = new V1Transaction(v1Bytes);
        await v1.sign([cosigner]);
        const cosig = v1.signatures[1]!.slice();
        await sign(v1, signer);
        expect(v1.signatures[1]).toEqual(cosig);
        expect(nacl.sign.detached.verify(v1.messageBytes, v1.signatures[0]!, signer.publicKey.toBytes())).toBe(true);

        // Removing the generated keypair removes it from IndexedDB
        await removeKeypair(stored.name);
        expect(await getActiveKeypair()).toBeNull();
    });

    test('background router handles wallet:generate and validates sender and import types', async () => {
        setupBackground();
        const popup = { id: 'paranoid', url: 'chrome-extension://paranoid/popup.html' };
        const tab = { ...popup, tab: {} as chrome.tabs.Tab };
        const send = (message: unknown, from: chrome.runtime.MessageSender = popup) =>
            new Promise<any>((resolve) => listener(message, from, resolve));

        expect((await send({ type: 'wallet:generate' }, tab)).__error).toContain('only available from Paranoid');

        const generated = await send({ type: 'wallet:generate' });
        expect(generated).toMatchObject({ type: 'generated' });
        expect(generated.name).toBeString();
        expect(generated.publicKey).toBeString();

        const keypair = await Keypair.generate();
        expect((await send({ type: 'wallet:import', secretKey: Array.from(keypair.secretKey) })).__error).toContain(
            'Unsupported keypair import type'
        );

        const importedSeed = await send({
            type: 'wallet:import',
            secretKey: Array.from(keypair.secretKey),
            keypairType: 'seed-phrase',
        });
        expect(importedSeed).toMatchObject({ publicKey: keypair.publicKey.toBase58(), type: 'seed-phrase' });

        const importedFile = await send({
            type: 'wallet:import',
            secretKey: Array.from((await Keypair.generate()).secretKey),
            keypairType: 'keypair-file',
        });
        expect(importedFile).toMatchObject({ type: 'keypair-file' });
    });
});
