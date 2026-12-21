import { generateKeyPairSigner } from '@solana/kit';
import { Keypair } from '@solana/web3.js';
import type { WalletSigner } from '@/extension/shared/signer';
import {
    ACTIVE_ADDRESS_KEY,
    ACTIVE_KEYPAIR_KEY,
    createAccountName,
    getActiveAddress,
    getActiveWalletSigner,
    readAllAccountNames,
    removeAddress,
    renameAddress,
    selectAddress,
    type StoredAccount,
} from '@/extension/storage/addresses';
import {
    ADDRESS_STORE,
    isLegacyKeypair,
    KEYPAIR_STORE,
    openDatabase,
    request,
    SETTINGS_STORE,
    transactionDone,
    type Ed25519StoredAddress,
    type EncryptedStoredKeypair,
    type GeneratedStoredKeypair,
    type ImportedKeypairType,
    type LegacyStoredKeypair,
    type StoredKeypair,
} from '@/extension/storage/database';
import { encrypt, keypairAdditionalData, requireUnlockedVault } from '@/extension/storage/vault';

export type {
    EncryptedStoredKeypair,
    GeneratedStoredKeypair,
    ImportedKeypairType,
    KeypairType,
    StoredKeypair,
} from '@/extension/storage/database';
export type { StoredAccount } from '@/extension/storage/addresses';

export async function listKeypairs(): Promise<StoredKeypair[]> {
    const keypairs = await readAllKeypairs();
    return keypairs.filter((stored): stored is StoredKeypair => !isLegacyKeypair(stored));
}

export async function addKeypair(secretKey: Uint8Array, type: ImportedKeypairType): Promise<EncryptedStoredKeypair> {
    const key = requireUnlockedVault();
    if (type !== 'seed-phrase' && type !== 'keypair-file') {
        throw new Error('Unsupported keypair import type');
    }
    const keypair = await Keypair.fromSecretKey(secretKey);
    const existingNames = await readAllAccountNames();
    const metadata = {
        name: createAccountName(existingNames),
        publicKey: keypair.publicKey.toBase58(),
        createdAt: Date.now(),
    };
    const rawSecret = keypair.secretKey;
    try {
        const stored: EncryptedStoredKeypair = {
            ...metadata,
            type,
            encryptedSecretKey: await encrypt(key, rawSecret, keypairAdditionalData(metadata)),
        };
        await saveStoredKeypair(stored);
        return stored;
    } finally {
        rawSecret.fill(0);
    }
}

export async function generateKeypair(): Promise<GeneratedStoredKeypair> {
    requireUnlockedVault();
    const signer = await generateKeyPairSigner();
    const existingNames = await readAllAccountNames();
    const stored: GeneratedStoredKeypair = {
        name: createAccountName(existingNames),
        publicKey: signer.address,
        type: 'generated',
        keyPair: signer.keyPair,
        createdAt: Date.now(),
    };
    await saveStoredKeypair(stored);
    return stored;
}

export async function getActiveKeypair(): Promise<StoredAccount | null> {
    return getActiveAddress();
}

export async function getActiveSigner(): Promise<WalletSigner | null> {
    return getActiveWalletSigner();
}

export async function selectKeypair(name: string): Promise<void> {
    return selectAddress(name);
}

export async function renameKeypair(name: string, value: string): Promise<void> {
    return renameAddress(name, value);
}

export async function removeKeypair(name: string): Promise<void> {
    return removeAddress(name);
}

async function saveStoredKeypair(stored: StoredKeypair): Promise<void> {
    const database = await openDatabase();
    const transaction = database.transaction([KEYPAIR_STORE, ADDRESS_STORE, SETTINGS_STORE], 'readwrite');
    transaction.objectStore(KEYPAIR_STORE).add(stored);
    const addressRecord: Ed25519StoredAddress = {
        name: stored.name,
        ...(stored.label !== undefined ? { label: stored.label } : {}),
        address: stored.publicKey,
        scheme: 'ed25519',
        keypairName: stored.name,
        createdAt: stored.createdAt,
    };
    transaction.objectStore(ADDRESS_STORE).put(addressRecord);
    const settings = transaction.objectStore(SETTINGS_STORE);
    settings.put({ key: ACTIVE_ADDRESS_KEY, value: stored.name });
    settings.put({ key: ACTIVE_KEYPAIR_KEY, value: stored.name });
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
