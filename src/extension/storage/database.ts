export const DATABASE_NAME = 'paranoid-wallet';
export const DATABASE_VERSION = 5;

export const KEYPAIR_STORE = 'keypairs';
export const RPC_STORE = 'rpcs';
export const SETTINGS_STORE = 'settings';
export const SAVED_TRANSACTIONS_STORE = 'savedTransactions';
export const TRANSACTION_HISTORY_STORE = 'transactionHistories';

export interface EncryptedValue {
    iv: number[];
    ciphertext: number[];
}

export interface StoredKeypair {
    name: string;
    label?: string;
    publicKey: string;
    encryptedSecretKey: EncryptedValue;
    createdAt: number;
}

export interface LegacyStoredKeypair extends Omit<StoredKeypair, 'encryptedSecretKey'> {
    secretKey: number[];
    encryptedSecretKey?: never;
}

export function isLegacyKeypair(stored: StoredKeypair | LegacyStoredKeypair): stored is LegacyStoredKeypair {
    return 'secretKey' in stored;
}

export function scopedKey(publicKey: string, rpcId: string): string {
    return `${publicKey}:${rpcId}`;
}

export function openDatabase(): Promise<IDBDatabase> {
    return new Promise((resolve, reject) => {
        const open = indexedDB.open(DATABASE_NAME, DATABASE_VERSION);
        open.onupgradeneeded = () => {
            if (!open.result.objectStoreNames.contains(KEYPAIR_STORE)) {
                open.result.createObjectStore(KEYPAIR_STORE, { keyPath: 'name' });
            }
            if (!open.result.objectStoreNames.contains(RPC_STORE)) {
                open.result.createObjectStore(RPC_STORE, { keyPath: 'id' });
            }
            if (!open.result.objectStoreNames.contains(SETTINGS_STORE)) {
                open.result.createObjectStore(SETTINGS_STORE, { keyPath: 'key' });
            }
            if (!open.result.objectStoreNames.contains(SAVED_TRANSACTIONS_STORE)) {
                open.result.createObjectStore(SAVED_TRANSACTIONS_STORE, { keyPath: 'scope' });
            }
            if (!open.result.objectStoreNames.contains(TRANSACTION_HISTORY_STORE)) {
                open.result.createObjectStore(TRANSACTION_HISTORY_STORE, { keyPath: 'scope' });
            }
        };
        open.onsuccess = () => resolve(open.result);
        open.onerror = () => reject(open.error ?? new Error('Could not open wallet storage'));
    });
}

export function request<T>(value: IDBRequest<T>): Promise<T> {
    return new Promise((resolve, reject) => {
        value.onsuccess = () => resolve(value.result);
        value.onerror = () => reject(value.error ?? new Error('Wallet storage request failed'));
    });
}

export function transactionDone(transaction: IDBTransaction): Promise<void> {
    return new Promise((resolve, reject) => {
        transaction.oncomplete = () => resolve();
        transaction.onerror = () => reject(transaction.error ?? new Error('Wallet storage transaction failed'));
        transaction.onabort = () => reject(transaction.error ?? new Error('Wallet storage transaction was aborted'));
    });
}

export async function getSetting<T>(key: string): Promise<T | undefined> {
    const database = await openDatabase();
    const setting = await request<{ key: string; value: T } | undefined>(
        database.transaction(SETTINGS_STORE).objectStore(SETTINGS_STORE).get(key)
    );
    database.close();
    return setting?.value;
}
