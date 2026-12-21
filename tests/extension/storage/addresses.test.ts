import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { IDBFactory } from 'fake-indexeddb';
import { getTypedSignerAddress, ML_DSA_44_SIGNATURE_SCHEME } from '@solana/kit';
import { FALCON_512, Keypair, ML_DSA_44, MlDsa44Keypair, PublicKey } from '@solana/web3.js';
import { setupBackground } from '@/extension/background';
import { getWalletStatus } from '@/extension/background/wallet';
import {
    attachHardwareSignatures,
    clearSigner,
    isGeneratedWalletSigner,
    isHardwareWalletSigner,
    isTypedWalletSigner,
    signMessageBytes,
} from '@/extension/shared/signer';
import { bytesToBase64 } from '@/extension/hardware/unruggable/protocol';
import {
    addHardwareAddress,
    addTypedSignerAddressFromSeed,
    generateTypedSignerAddress,
    getActiveAddress,
    getActiveWalletSigner,
    listAddresses,
    removeAddress,
    renameAddress,
    selectAddress,
} from '@/extension/storage/addresses';
import {
    ADDRESS_STORE,
    DATABASE_NAME,
    isTypedSignerAddress,
    KEYPAIR_STORE,
    openDatabase,
    request,
    type StoredAddress,
    type StoredKeypair,
} from '@/extension/storage/database';
import { addKeypair, generateKeypair, listKeypairs } from '@/extension/storage/keypairs';
import { listSavedTransactions, saveTransaction } from '@/extension/storage/saved-transactions';
import { lockVault, setupVault } from '@/extension/storage/vault';
import { createSchemeDescriptor, registerTypedSignerScheme } from '@/lib/typed-signer-schemes';

async function readRawAddress(name: string): Promise<StoredAddress | undefined> {
    const database = await openDatabase();
    const record = await request<StoredAddress | undefined>(
        database.transaction(ADDRESS_STORE).objectStore(ADDRESS_STORE).get(name)
    );
    database.close();
    return record;
}

async function readAllRawKeypairs(): Promise<StoredKeypair[]> {
    const database = await openDatabase();
    const records = await request<StoredKeypair[]>(
        database.transaction(KEYPAIR_STORE).objectStore(KEYPAIR_STORE).getAll()
    );
    database.close();
    return records;
}

describe('decoupled IndexedDB addresses schema and scheme-agnostic typed signers', () => {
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

    test('stores typed signers in addresses store decoupled from Ed25519 keypairs', async () => {
        const ed25519 = await generateKeypair();
        const pq = await generateTypedSignerAddress('ml-dsa-44');

        // Typed signer record lives in `addresses`, NOT in `keypairs`.
        const rawPq = await readRawAddress(pq.name);
        expect(rawPq).toBeDefined();
        expect(isTypedSignerAddress(rawPq!)).toBe(true);
        if (!rawPq || !isTypedSignerAddress(rawPq)) throw new Error('Expected typed signer stored address');

        expect(rawPq.scheme).toBe('ml-dsa-44');
        expect(rawPq.publicKey).toHaveLength(1312);
        expect(rawPq.address).toBe(pq.address);
        expect(PublicKey.isOnCurve(new PublicKey(rawPq.address).toBytes())).toBe(false);

        // Verify PDA derivation matches @solana/kit experimental `getTypedSignerAddress`.
        const [derivedAddress, derivedBump] = await getTypedSignerAddress({
            publicKey: new Uint8Array(rawPq.publicKey),
            scheme: ML_DSA_44_SIGNATURE_SCHEME,
        });
        expect(rawPq.address).toBe(derivedAddress);
        expect(rawPq.bump).toBe(derivedBump);

        // Ed25519 keypairs store stays strictly Ed25519.
        const rawKeypairs = await readAllRawKeypairs();
        expect(rawKeypairs.map(({ name }) => name)).toEqual([ed25519.name]);
        expect(await listKeypairs()).toHaveLength(1);

        // Unified address listing includes both Ed25519 and typed signer accounts.
        const addresses = await listAddresses();
        expect(addresses).toHaveLength(2);
        expect(addresses[0]).toMatchObject({ name: ed25519.name, scheme: 'ed25519', address: ed25519.publicKey });
        expect(addresses[1]).toMatchObject({
            name: pq.name,
            scheme: 'ml-dsa-44',
            address: pq.address,
            publicKey: pq.address,
            type: 'generated',
            bump: pq.bump,
            signerPublicKeyLength: 1312,
        });

        const active = await getActiveAddress();
        expect(active?.name).toBe(pq.name);
        expect(active?.scheme).toBe('ml-dsa-44');

        const status = await getWalletStatus();
        expect(status.active).toMatchObject({
            name: pq.name,
            address: pq.address,
            publicKey: pq.address,
            scheme: 'ml-dsa-44',
            type: 'generated',
            bump: pq.bump,
            signerPublicKeyLength: 1312,
        });
        expect(status.wallets).toHaveLength(2);

        const signer = await getActiveWalletSigner();
        expect(signer).not.toBeNull();
        expect(isTypedWalletSigner(signer!)).toBe(true);
        expect(isGeneratedWalletSigner(signer!)).toBe(true);
        if (!signer || !isTypedWalletSigner(signer) || signer.source !== 'generated')
            throw new Error('Expected generated typed wallet signer');

        const message = new TextEncoder().encode('post-quantum vault check');
        const sig = await signMessageBytes(message, signer);
        expect(sig).toHaveLength(2420);
        expect(await ML_DSA_44.verify(sig, message, signer.signerPublicKey, signer.address.toBytes())).toBe(true);
        clearSigner(signer);
        expect(signer.seed.every((byte) => byte === 0)).toBe(true);

        // Vault lock enforces protection on generation, import, and signing.
        lockVault();
        await expect(generateTypedSignerAddress('ml-dsa-44')).rejects.toThrow('Wallet is locked');
        await expect(addTypedSignerAddressFromSeed('ml-dsa-44', new Uint8Array(32))).rejects.toThrow(
            'Wallet is locked'
        );
        await expect(getActiveWalletSigner()).rejects.toThrow('Wallet is locked');
    });

    for (const source of ['seed-phrase', 'keypair-file'] as const) {
        test(`preserves ${source} for both address kinds`, async () => {
            await addKeypair((await Keypair.generate()).secretKey, source);
            expect(await getActiveWalletSigner()).toMatchObject({ source, addressKind: 'ed25519' });
            await addTypedSignerAddressFromSeed('ml-dsa-44', new Uint8Array(32), source);
            expect(await getActiveWalletSigner()).toMatchObject({ source, addressKind: 'typed' });
        });
    }

    test('hardware signers verify typed signatures without storing a seed', async () => {
        const device = await MlDsa44Keypair.generate();
        const address = device.signerAddress.toBase58();
        const input = { address, scheme: 'ml-dsa-44', signerPublicKey: Array.from(device.mlDsaPublicKey) };
        await expect(
            addHardwareAddress({ ...input, address: (await Keypair.generate()).publicKey.toBase58() })
        ).rejects.toThrow('address mismatch');
        const stored = await addHardwareAddress(input);
        expect(stored).not.toHaveProperty('encryptedSeed');
        expect(await getActiveAddress()).toMatchObject({ address, scheme: input.scheme, type: 'hardware-unruggable' });
        const signer = await getActiveWalletSigner();
        if (!signer || !isHardwareWalletSigner(signer) || !isTypedWalletSigner(signer))
            throw new Error('Expected typed hardware signer');
        expect(signer).not.toHaveProperty('seed');
        const message = new Uint8Array([4, 5]);
        const signature = await device.signBytes(message);
        const signatures = [bytesToBase64(signature)];
        await expect(attachHardwareSignatures(signer, [new Uint8Array([6])], signatures)).rejects.toThrow('invalid');
        const signed = await attachHardwareSignatures(signer, [message], signatures);
        expect(await signMessageBytes(message, signed)).toEqual(signature);
        clearSigner(signed);
        await expect(signMessageBytes(message, signed)).rejects.toThrow('Missing verified');
    });

    test('supports additional registered signature schemes in IndexedDB without storage changes', async () => {
        const unregister = registerTypedSignerScheme(
            createSchemeDescriptor({
                id: 'falcon-512',
                wireId: 0x02,
                label: 'Falcon-512',
                shortLabel: 'Falcon-512 (PQ)',
                standard: 'NIST Round 3',
                postQuantum: true,
                derivationPrefix: 'solana-falcon-512-key-derive-v1',
                scheme: FALCON_512,
            })
        );
        try {
            const stored = await generateTypedSignerAddress('falcon-512');
            expect(stored.scheme).toBe('falcon-512');
            expect(stored.publicKey).toHaveLength(FALCON_512.publicKeyLength);
            expect(PublicKey.isOnCurve(new PublicKey(stored.address).toBytes())).toBe(false);

            const signer = await getActiveWalletSigner();
            expect(signer).not.toBeNull();
            expect(isTypedWalletSigner(signer!)).toBe(true);
            if (!signer || !isTypedWalletSigner(signer)) throw new Error('Expected Falcon-512 typed signer');
            expect(signer.scheme).toBe('falcon-512');
            expect(signer.wireId).toBe(0x02);

            const message = new TextEncoder().encode('future scheme signing');
            const signature = await signMessageBytes(message, signer);
            expect(signature).toHaveLength(FALCON_512.signatureLength);
            expect(await FALCON_512.verify(signature, message, signer.signerPublicKey)).toBe(true);
            clearSigner(signer);
        } finally {
            unregister();
        }
    });

    test('imports deterministic typed signer from seed and supports select/rename/remove', async () => {
        const seed = new Uint8Array(32).fill(7);
        const expected = await MlDsa44Keypair.fromSeed(seed);
        const stored = await addTypedSignerAddressFromSeed('ml-dsa-44', seed, 'seed-phrase');

        expect(stored.address).toBe(expected.signerAddress.toBase58());
        expect(stored.bump).toBe(expected.bump);
        expect(new Uint8Array(stored.publicKey)).toEqual(expected.mlDsaPublicKey);
        expect(stored.type).toBe('seed-phrase');

        await expect(addTypedSignerAddressFromSeed('ml-dsa-44', new Uint8Array(16))).rejects.toThrow('32 bytes');

        await renameAddress(stored.name, 'PQ Vault');
        expect((await getActiveAddress())?.label).toBe('PQ Vault');

        await saveTransaction(stored.address, 'devnet', {
            origin: 'https://dapp.example',
            title: 'Sign v2',
            lines: [],
            transaction: [0x82],
            method: 'signTransaction',
        });
        expect(await listSavedTransactions(stored.address, 'devnet')).toHaveLength(1);

        const ed = await addKeypair((await Keypair.generate()).secretKey, 'keypair-file');
        await selectAddress(stored.name);
        expect((await getActiveAddress())?.name).toBe(stored.name);

        await removeAddress(stored.name);
        expect((await getActiveAddress())?.name).toBe(ed.name);
        expect(await readRawAddress(stored.name)).toBeUndefined();
        expect(await listSavedTransactions(stored.address, 'devnet')).toEqual([]);
    });

    test('backfills existing v5 keypairs into the v6 addresses store on IndexedDB upgrade', async () => {
        Object.defineProperty(globalThis, 'indexedDB', { configurable: true, value: new IDBFactory() });
        const legacyKeypair = await Keypair.generate();
        await new Promise<void>((resolve, reject) => {
            const open = indexedDB.open(DATABASE_NAME, 5);
            open.onupgradeneeded = () => {
                const db = open.result;
                db.createObjectStore(KEYPAIR_STORE, { keyPath: 'name' });
                db.createObjectStore('rpcs', { keyPath: 'id' });
                db.createObjectStore('settings', { keyPath: 'key' });
                db.createObjectStore('savedTransactions', { keyPath: 'scope' });
                db.createObjectStore('transactionHistories', { keyPath: 'scope' });
            };
            open.onsuccess = () => {
                const db = open.result;
                const tx = db.transaction(KEYPAIR_STORE, 'readwrite');
                tx.objectStore(KEYPAIR_STORE).add({
                    name: 'Silver Crane',
                    label: 'My Legacy Key',
                    publicKey: legacyKeypair.publicKey.toBase58(),
                    type: 'keypair-file',
                    encryptedSecretKey: { iv: [1], ciphertext: [2] },
                    createdAt: 12345,
                });
                tx.oncomplete = () => {
                    db.close();
                    resolve();
                };
                tx.onerror = () => reject(tx.error);
            };
            open.onerror = () => reject(open.error);
        });

        const backfilled = await readRawAddress('Silver Crane');
        expect(backfilled).toEqual({
            name: 'Silver Crane',
            label: 'My Legacy Key',
            address: legacyKeypair.publicKey.toBase58(),
            scheme: 'ed25519',
            keypairName: 'Silver Crane',
            createdAt: 12345,
        });
    });

    test('background router handles generic wallet:generate-typed-signer and wallet:import-typed-signer', async () => {
        setupBackground();
        const popup = { id: 'paranoid', url: 'chrome-extension://paranoid/popup.html' };
        const tab = { ...popup, tab: {} as chrome.tabs.Tab };
        const send = (message: unknown, from: chrome.runtime.MessageSender = popup) =>
            new Promise<any>((resolve) => listener(message, from, resolve));

        expect((await send({ type: 'wallet:generate-typed-signer', scheme: 'ml-dsa-44' }, tab)).__error).toContain(
            'only available from Paranoid'
        );
        expect(
            (await send({ type: 'wallet:import-typed-signer', scheme: 'ml-dsa-44', seed: Array(32).fill(1) }, tab))
                .__error
        ).toContain('only available from Paranoid');
        expect((await send({ type: 'wallet:generate-typed-signer', scheme: 'unknown-scheme' })).__error).toContain(
            'Unsupported typed signer scheme'
        );

        const generated = await send({ type: 'wallet:generate-typed-signer', scheme: 'ml-dsa-44' });
        expect(generated).toMatchObject({
            scheme: 'ml-dsa-44',
            type: 'generated',
            signerPublicKeyLength: 1312,
        });
        expect(generated.address).toBe(generated.publicKey);
        expect(PublicKey.isOnCurve(new PublicKey(generated.address).toBytes())).toBe(false);

        const seed = Array.from({ length: 32 }, (_, index) => index + 1);
        const expected = await MlDsa44Keypair.fromSeed(new Uint8Array(seed));
        const imported = await send({
            type: 'wallet:import-typed-signer',
            scheme: 'ml-dsa-44',
            seed,
            keypairType: 'seed-phrase',
        });
        expect(imported).toMatchObject({
            address: expected.signerAddress.toBase58(),
            publicKey: expected.signerAddress.toBase58(),
            scheme: 'ml-dsa-44',
            type: 'seed-phrase',
            bump: expected.bump,
            signerPublicKeyLength: 1312,
        });
    });
});
