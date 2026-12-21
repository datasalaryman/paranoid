import { createSignerFromKeyPair, generateKeyPairSigner } from '@solana/kit';
import { Keypair, PublicKey } from '@solana/web3.js';
import { signerFromSecretKey, type WalletSigner } from '@/extension/shared/signer';
import {
    isGeneratedKeypair,
    isLegacyKeypair,
    KEYPAIR_STORE,
    openDatabase,
    request,
    SAVED_TRANSACTIONS_STORE,
    SETTINGS_STORE,
    TRANSACTION_HISTORY_STORE,
    transactionDone,
    type EncryptedStoredKeypair,
    type GeneratedStoredKeypair,
    type ImportedKeypairType,
    type LegacyStoredKeypair,
    type StoredKeypair,
} from '@/extension/storage/database';
import {
    decrypt,
    encrypt,
    keypairAdditionalData,
    requireUnlockedVault,
    restoreVaultSession,
    touchVault,
} from '@/extension/storage/vault';

export type {
    EncryptedStoredKeypair,
    GeneratedStoredKeypair,
    ImportedKeypairType,
    KeypairType,
    StoredKeypair,
} from '@/extension/storage/database';

const ACTIVE_KEY = 'activeKeypair';

const COLORS = [
    'Amber',
    'Blue',
    'Coral',
    'Gold',
    'Green',
    'Indigo',
    'Ivory',
    'Orange',
    'Pink',
    'Purple',
    'Red',
    'Silver',
    'Teal',
    'Violet',
];

const ANIMALS = [
    'Badger',
    'Bear',
    'Crane',
    'Dolphin',
    'Falcon',
    'Fox',
    'Gecko',
    'Horse',
    'Koala',
    'Otter',
    'Panda',
    'Raven',
    'Tiger',
    'Wolf',
];

export async function listKeypairs(): Promise<StoredKeypair[]> {
    const keypairs = await readAllKeypairs();
    return keypairs.filter((stored): stored is StoredKeypair => !isLegacyKeypair(stored));
}

export async function addKeypair(secretKey: Uint8Array, type: ImportedKeypairType): Promise<EncryptedStoredKeypair> {
    const key = requireUnlockedVault();
    if (type !== 'seed-phrase' && type !== 'keypair-file') {
        throw new Error('Unsupported keypair import type');
    }
    const keypair = Keypair.fromSecretKey(secretKey);
    const existingNames = new Set((await readAllKeypairs()).map(({ name }) => name));
    const metadata = {
        name: createKeypairName(existingNames),
        publicKey: keypair.publicKey.toBase58(),
        createdAt: Date.now(),
    };
    const stored: EncryptedStoredKeypair = {
        ...metadata,
        type,
        encryptedSecretKey: await encrypt(key, keypair.secretKey, keypairAdditionalData(metadata)),
    };
    await saveStoredKeypair(stored);
    return stored;
}

export async function generateKeypair(): Promise<GeneratedStoredKeypair> {
    requireUnlockedVault();
    const signer = await generateKeyPairSigner();
    const existingNames = new Set((await readAllKeypairs()).map(({ name }) => name));
    const stored: GeneratedStoredKeypair = {
        name: createKeypairName(existingNames),
        publicKey: signer.address,
        type: 'generated',
        keyPair: signer.keyPair,
        createdAt: Date.now(),
    };
    await saveStoredKeypair(stored);
    return stored;
}

export async function getActiveKeypair(): Promise<StoredKeypair | null> {
    const database = await openDatabase();
    const transaction = database.transaction([KEYPAIR_STORE, SETTINGS_STORE]);
    const keypairs = transaction.objectStore(KEYPAIR_STORE);
    const setting = await request<{ key: string; value: string } | undefined>(
        transaction.objectStore(SETTINGS_STORE).get(ACTIVE_KEY)
    );
    const active = setting
        ? await request<StoredKeypair | LegacyStoredKeypair | undefined>(keypairs.get(setting.value))
        : undefined;
    const fallback =
        active ?? (await request<Array<StoredKeypair | LegacyStoredKeypair>>(keypairs.getAll()))[0] ?? null;
    database.close();
    if (fallback && isLegacyKeypair(fallback)) throw new Error('Create a password to encrypt existing keypairs');
    return fallback;
}

export async function getActiveSigner(): Promise<WalletSigner | null> {
    await restoreVaultSession();
    const stored = await getActiveKeypair();
    if (!stored) return null;
    const key = requireUnlockedVault();
    if (isGeneratedKeypair(stored)) {
        const signer = await createSignerFromKeyPair(stored.keyPair);
        if (signer.address !== stored.publicKey) throw new Error('Stored keypair public key mismatch');
        return {
            source: 'generated',
            addressKind: 'ed25519',
            publicKey: new PublicKey(signer.address),
            keyPair: signer.keyPair,
        };
    }
    const plaintext = await decrypt(key, stored.encryptedSecretKey, keypairAdditionalData(stored));
    try {
        return signerFromSecretKey(plaintext, stored.type);
    } finally {
        plaintext.fill(0);
    }
}

export async function selectKeypair(name: string): Promise<void> {
    touchVault();
    const database = await openDatabase();
    const transaction = database.transaction([KEYPAIR_STORE, SETTINGS_STORE], 'readwrite');
    const exists = await request<StoredKeypair | undefined>(transaction.objectStore(KEYPAIR_STORE).get(name));
    if (!exists) throw new Error('Keypair not found');
    transaction.objectStore(SETTINGS_STORE).put({ key: ACTIVE_KEY, value: name });
    await transactionDone(transaction);
    database.close();
}

export async function renameKeypair(name: string, value: string): Promise<void> {
    touchVault();
    const label = value.trim();
    if (!label) throw new Error('Enter a keypair label');
    if (label.length > 40) throw new Error('Keypair labels must be 40 characters or fewer');

    const database = await openDatabase();
    const transaction = database.transaction(KEYPAIR_STORE, 'readwrite');
    const store = transaction.objectStore(KEYPAIR_STORE);
    const stored = await request<StoredKeypair | undefined>(store.get(name));
    if (!stored) {
        database.close();
        throw new Error('Keypair not found');
    }
    store.put({ ...stored, label });
    await transactionDone(transaction);
    database.close();
}

export async function removeKeypair(name: string): Promise<void> {
    touchVault();
    const database = await openDatabase();
    const transaction = database.transaction(
        [KEYPAIR_STORE, SETTINGS_STORE, SAVED_TRANSACTIONS_STORE, TRANSACTION_HISTORY_STORE],
        'readwrite'
    );
    const keypairs = transaction.objectStore(KEYPAIR_STORE);
    const settings = transaction.objectStore(SETTINGS_STORE);
    const savedTransactions = transaction.objectStore(SAVED_TRANSACTIONS_STORE);
    const histories = transaction.objectStore(TRANSACTION_HISTORY_STORE);
    const [stored, allKeypairs, activeSetting, savedTransactionKeys, historyKeys] = await Promise.all([
        request<StoredKeypair | undefined>(keypairs.get(name)),
        request<StoredKeypair[]>(keypairs.getAll()),
        request<{ key: string; value: string } | undefined>(settings.get(ACTIVE_KEY)),
        request<IDBValidKey[]>(savedTransactions.getAllKeys()),
        request<IDBValidKey[]>(histories.getAllKeys()),
    ]);
    if (!stored) {
        database.close();
        throw new Error('Keypair not found');
    }

    const remaining = allKeypairs
        .filter((keypair) => keypair.name !== name)
        .sort((left, right) => left.createdAt - right.createdAt);
    keypairs.delete(name);
    if (activeSetting?.value === name) {
        const next = remaining[0];
        if (next) settings.put({ key: ACTIVE_KEY, value: next.name });
        else settings.delete(ACTIVE_KEY);
    }
    if (!remaining.some((keypair) => keypair.publicKey === stored.publicKey)) {
        const scopePrefix = `${stored.publicKey}:`;
        savedTransactionKeys.forEach((key) => {
            if (typeof key === 'string' && key.startsWith(scopePrefix)) savedTransactions.delete(key);
        });
        historyKeys.forEach((key) => {
            if (typeof key === 'string' && key.startsWith(scopePrefix)) histories.delete(key);
        });
    }

    await transactionDone(transaction);
    database.close();
}

async function saveStoredKeypair(stored: StoredKeypair): Promise<void> {
    const database = await openDatabase();
    const transaction = database.transaction([KEYPAIR_STORE, SETTINGS_STORE], 'readwrite');
    const store = transaction.objectStore(KEYPAIR_STORE);
    store.add(stored);
    transaction.objectStore(SETTINGS_STORE).put({ key: ACTIVE_KEY, value: stored.name });
    await transactionDone(transaction);
    database.close();
}

async function readAllKeypairs(): Promise<Array<StoredKeypair | LegacyStoredKeypair>> {
    const database = await openDatabase();
    const keypairs = await request<Array<StoredKeypair | LegacyStoredKeypair>>(
        database.transaction(KEYPAIR_STORE).objectStore(KEYPAIR_STORE).getAll()
    );
    database.close();
    return keypairs.sort((left, right) => left.createdAt - right.createdAt);
}

function createKeypairName(existingNames: Set<string>): string {
    const available = COLORS.flatMap((color) => ANIMALS.map((animal) => `${color} ${animal}`)).filter(
        (name) => !existingNames.has(name)
    );
    if (!available.length) throw new Error('No keypair names are available');
    const randomValue = crypto.getRandomValues(new Uint32Array(1))[0] ?? 0;
    return available[randomValue % available.length]!;
}
