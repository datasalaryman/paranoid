import type { ImportedSource, LocalSource } from '@/extension/shared/signer';
import type { SignerScheme, TypedSignerSchemeId } from '@/lib/typed-signer-schemes';

export const DATABASE_NAME = 'paranoid-wallet';
export const DATABASE_VERSION = 7;

export const KEYPAIR_STORE = 'keypairs';
export const ADDRESS_STORE = 'addresses';
export const RPC_STORE = 'rpcs';
export const SETTINGS_STORE = 'settings';
export const SAVED_TRANSACTIONS_STORE = 'savedTransactions';
export const TRANSACTION_HISTORY_STORE = 'transactionHistories';

export interface EncryptedValue {
    iv: number[];
    ciphertext: number[];
}

export type ImportedKeypairType = ImportedSource;
export type KeypairType = LocalSource;
export type TypedSignerKeyType = LocalSource;

interface StoredKeypairBase {
    name: string;
    label?: string;
    publicKey: string;
    createdAt: number;
}

export interface GeneratedStoredKeypair extends StoredKeypairBase {
    type: 'generated';
    keyPair: CryptoKeyPair;
}

export interface EncryptedStoredKeypair extends StoredKeypairBase {
    type?: ImportedKeypairType;
    encryptedSecretKey: EncryptedValue;
}

export type StoredKeypair = GeneratedStoredKeypair | EncryptedStoredKeypair;

export interface LegacyStoredKeypair extends StoredKeypairBase {
    type?: ImportedKeypairType;
    secretKey: number[];
    encryptedSecretKey?: never;
    keyPair?: never;
}

interface StoredAddressBase {
    name: string;
    label?: string;
    /** 32-byte base58 Solana address (for Ed25519 this equals the public key; for typed signers this is the off-curve PDA). */
    address: string;
    scheme: SignerScheme;
    createdAt: number;
}

export interface Ed25519StoredAddress extends StoredAddressBase {
    scheme: 'ed25519';
    /** Foreign key referencing the Ed25519 keypair in KEYPAIR_STORE. */
    keypairName: string;
}

interface HardwareAddressBase extends StoredAddressBase {
    type: 'hardware-unruggable' | 'hardware-ledger';
    /** Factory eFuse MAC reported by Unruggable V2 GET_INFO, when available. */
    deviceMac?: string;
    /** Board profile reported by Unruggable firmware (e.g. `dual-element-se050`, `esp32-v1`). */
    boardProfile?: string;
    /** BIP32-Ed25519 derivation path for Ledger accounts (e.g. `44'/501'/0'/0'`). */
    derivationPath?: string;
    /** Hardware device model name (e.g. `Ledger Nano X`, `Ledger Stax`). */
    deviceModel?: string;
    /** Last transport used to connect this hardware wallet. */
    transport?: 'usb' | 'ble';
}

interface TypedAddress extends StoredAddressBase {
    scheme: TypedSignerSchemeId;
    /** Canonical System Program PDA bump used to derive `address`. */
    bump: number;
    /** Encoded public key bytes for `scheme`, decoupled from the 32-byte Solana `address`. */
    publicKey: number[];
}

export type HardwareStoredAddress = HardwareAddressBase & ({ scheme: 'ed25519' } | TypedAddress);

export interface TypedSignerStoredAddress extends TypedAddress {
    type: TypedSignerKeyType;
    /** AES-GCM encrypted secret seed used to derive the typed signer keypair under `scheme`. */
    encryptedSeed: EncryptedValue;
}

export type StoredAddress = Ed25519StoredAddress | TypedSignerStoredAddress | HardwareStoredAddress;

export function isLegacyKeypair(stored: StoredKeypair | LegacyStoredKeypair): stored is LegacyStoredKeypair {
    return 'secretKey' in stored;
}

export function isGeneratedKeypair(stored: StoredKeypair | LegacyStoredKeypair): stored is GeneratedStoredKeypair {
    return stored.type === 'generated' && 'keyPair' in stored;
}

export function isTypedSignerAddress(
    stored: StoredAddress
): stored is TypedSignerStoredAddress | (HardwareAddressBase & TypedAddress) {
    return 'bump' in stored;
}

export function isHardwareAddress(stored: StoredAddress): stored is HardwareStoredAddress {
    return 'type' in stored && (stored.type === 'hardware-unruggable' || stored.type === 'hardware-ledger');
}

export function isEd25519Address(stored: StoredAddress): stored is Ed25519StoredAddress {
    return stored.scheme === 'ed25519' && 'keypairName' in stored;
}

export function scopedKey(address: string, rpcId: string): string {
    return `${address}:${rpcId}`;
}

export function openDatabase(): Promise<IDBDatabase> {
    return new Promise((resolve, reject) => {
        const open = indexedDB.open(DATABASE_NAME, DATABASE_VERSION);
        open.onupgradeneeded = (event) => {
            const db = open.result;
            if (!db.objectStoreNames.contains(KEYPAIR_STORE)) {
                db.createObjectStore(KEYPAIR_STORE, { keyPath: 'name' });
            }
            const createdAddressStore = !db.objectStoreNames.contains(ADDRESS_STORE);
            const addressStore = createdAddressStore
                ? db.createObjectStore(ADDRESS_STORE, { keyPath: 'name' })
                : open.transaction!.objectStore(ADDRESS_STORE);
            if (!db.objectStoreNames.contains(RPC_STORE)) {
                db.createObjectStore(RPC_STORE, { keyPath: 'id' });
            }
            if (!db.objectStoreNames.contains(SETTINGS_STORE)) {
                db.createObjectStore(SETTINGS_STORE, { keyPath: 'key' });
            }
            if (!db.objectStoreNames.contains(SAVED_TRANSACTIONS_STORE)) {
                db.createObjectStore(SAVED_TRANSACTIONS_STORE, { keyPath: 'scope' });
            }
            if (!db.objectStoreNames.contains(TRANSACTION_HISTORY_STORE)) {
                db.createObjectStore(TRANSACTION_HISTORY_STORE, { keyPath: 'scope' });
            }

            if (event.oldVersion > 0 && event.oldVersion < 6 && open.transaction) {
                const keypairStore = open.transaction.objectStore(KEYPAIR_STORE);
                const keypairsRequest = keypairStore.getAll();
                keypairsRequest.onsuccess = () => {
                    const existing = keypairsRequest.result as Array<StoredKeypair | LegacyStoredKeypair>;
                    for (const keypair of existing) {
                        const record: Ed25519StoredAddress = {
                            name: keypair.name,
                            ...(keypair.label !== undefined ? { label: keypair.label } : {}),
                            address: keypair.publicKey,
                            scheme: 'ed25519',
                            keypairName: keypair.name,
                            createdAt: keypair.createdAt,
                        };
                        addressStore.put(record);
                    }
                };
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
