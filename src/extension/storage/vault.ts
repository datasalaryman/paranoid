import { Keypair } from '@solana/web3.js';
import type { SignerScheme } from '@/extension/shared/messages';
import type { SolanaChain } from '@/lib/solana';
import {
    ADDRESS_STORE,
    getSetting,
    isLegacyKeypair,
    KEYPAIR_STORE,
    openDatabase,
    request,
    SETTINGS_STORE,
    transactionDone,
    type Ed25519StoredAddress,
    type EncryptedValue,
    type LegacyStoredKeypair,
    type StoredKeypair,
} from '@/extension/storage/database';

interface VaultSettings {
    version: 1;
    salt: number[];
    iterations: number;
    verifier: EncryptedValue;
}

const VAULT_KEY = 'vault';
const VAULT_SESSION_KEY = 'vaultSessionKey';
const VAULT_SESSION_LAST_USED_KEY = 'vaultSessionLastUsedAt';
const PBKDF2_ITERATIONS = 600_000;
const VAULT_IDLE_TIMEOUT_MS = 5 * 60 * 1000;
const VAULT_VERIFIER = new TextEncoder().encode('paranoid-wallet-vault-v1');

let unlockedVaultKey: CryptoKey | null = null;
let vaultLockTimer: ReturnType<typeof setTimeout> | null = null;
let vaultLastUsedAt = 0;
let vaultSessionRestoration: Promise<void> | null = null;

export async function getVaultStatus(): Promise<{ configured: boolean; unlocked: boolean }> {
    await restoreVaultSession();
    lockVaultIfIdle();
    const settings = await getSetting<VaultSettings>(VAULT_KEY);
    return { configured: Boolean(settings), unlocked: Boolean(settings && unlockedVaultKey) };
}

export async function setupVault(password: string): Promise<void> {
    await restoreVaultSession();
    if (typeof password !== 'string' || password.length < 8) throw new Error('Password must be at least 8 characters');
    if (await getSetting<VaultSettings>(VAULT_KEY)) throw new Error('A password has already been set');

    const salt = crypto.getRandomValues(new Uint8Array(16));
    const key = await deriveVaultKey(password, salt, PBKDF2_ITERATIONS);
    const verifier = await encrypt(key, VAULT_VERIFIER, verifierAdditionalData());
    const existing = await readRawKeypairs();
    const migrated = await Promise.all(
        existing.map(async (stored): Promise<StoredKeypair> => {
            if (!isLegacyKeypair(stored)) return stored;
            const secretKey = new Uint8Array(stored.secretKey);
            try {
                await Keypair.fromSecretKey(secretKey);
                return {
                    name: stored.name,
                    ...(stored.label !== undefined ? { label: stored.label } : {}),
                    publicKey: stored.publicKey,
                    ...(stored.type ? { type: stored.type } : {}),
                    encryptedSecretKey: await encrypt(key, secretKey, keypairAdditionalData(stored)),
                    createdAt: stored.createdAt,
                };
            } finally {
                secretKey.fill(0);
            }
        })
    );

    const database = await openDatabase();
    const transaction = database.transaction([KEYPAIR_STORE, ADDRESS_STORE, SETTINGS_STORE], 'readwrite');
    const keypairs = transaction.objectStore(KEYPAIR_STORE);
    const addresses = transaction.objectStore(ADDRESS_STORE);
    migrated.forEach((stored) => {
        keypairs.put(stored);
        const addressRecord: Ed25519StoredAddress = {
            name: stored.name,
            ...(stored.label !== undefined ? { label: stored.label } : {}),
            address: stored.publicKey,
            scheme: 'ed25519',
            keypairName: stored.name,
            createdAt: stored.createdAt,
        };
        addresses.put(addressRecord);
    });
    transaction.objectStore(SETTINGS_STORE).add({
        key: VAULT_KEY,
        value: {
            version: 1,
            salt: Array.from(salt),
            iterations: PBKDF2_ITERATIONS,
            verifier,
        } satisfies VaultSettings,
    });
    await transactionDone(transaction);
    database.close();
    unlockedVaultKey = key;
    await persistVaultSessionKey(key);
    touchVault();
}

export async function unlockVault(password: string): Promise<void> {
    await restoreVaultSession();
    if (typeof password !== 'string') throw new Error('Incorrect password');
    unlockedVaultKey = null;
    vaultLastUsedAt = 0;
    if (vaultLockTimer) clearTimeout(vaultLockTimer);
    vaultLockTimer = null;
    await chrome.storage.session.remove([VAULT_SESSION_KEY, VAULT_SESSION_LAST_USED_KEY]);
    const settings = await getSetting<VaultSettings>(VAULT_KEY);
    if (!settings) throw new Error('Create a password before unlocking the wallet');
    if (settings.version !== 1) throw new Error('This wallet uses an unsupported encryption version');

    const key = await deriveVaultKey(password, new Uint8Array(settings.salt), settings.iterations);
    try {
        const verifier = await decrypt(key, settings.verifier, verifierAdditionalData());
        const valid =
            verifier.length === VAULT_VERIFIER.length &&
            verifier.every((byte, index) => byte === VAULT_VERIFIER[index]);
        verifier.fill(0);
        if (!valid) throw new Error('Incorrect password');
    } catch {
        throw new Error('Incorrect password');
    }
    unlockedVaultKey = key;
    await persistVaultSessionKey(key);
    touchVault();
}

export function requireUnlockedVault(): CryptoKey {
    lockVaultIfIdle();
    if (!unlockedVaultKey) throw new Error('Wallet is locked. Open Paranoid to unlock it');
    touchVault();
    return unlockedVaultKey;
}

export function touchVault(): void {
    lockVaultIfIdle();
    if (!unlockedVaultKey) throw new Error('Wallet is locked. Open Paranoid to unlock it');
    vaultLastUsedAt = Date.now();
    void chrome.storage.session.set({ [VAULT_SESSION_LAST_USED_KEY]: vaultLastUsedAt }).catch(() => undefined);
    if (vaultLockTimer) clearTimeout(vaultLockTimer);
    vaultLockTimer = setTimeout(lockVault, VAULT_IDLE_TIMEOUT_MS);
}

export async function refreshVaultSession(): Promise<void> {
    await restoreVaultSession();
    touchVault();
}

export function restoreVaultSession(): Promise<void> {
    if (vaultSessionRestoration) return vaultSessionRestoration;
    vaultSessionRestoration = (async () => {
        const stored = await chrome.storage.session.get([VAULT_SESSION_KEY, VAULT_SESSION_LAST_USED_KEY]);
        const key = stored[VAULT_SESSION_KEY] as unknown;
        const lastUsedAt = stored[VAULT_SESSION_LAST_USED_KEY] as unknown;
        if (
            !Array.isArray(key) ||
            key.length !== 32 ||
            !key.every((byte) => Number.isInteger(byte) && byte >= 0 && byte <= 255) ||
            typeof lastUsedAt !== 'number' ||
            lastUsedAt > Date.now() ||
            Date.now() - lastUsedAt >= VAULT_IDLE_TIMEOUT_MS
        ) {
            await chrome.storage.session.remove([VAULT_SESSION_KEY, VAULT_SESSION_LAST_USED_KEY]);
            return;
        }

        const rawKey = new Uint8Array(key);
        try {
            unlockedVaultKey = await crypto.subtle.importKey('raw', rawKey, 'AES-GCM', false, ['encrypt', 'decrypt']);
            vaultLastUsedAt = lastUsedAt;
            vaultLockTimer = setTimeout(lockVault, VAULT_IDLE_TIMEOUT_MS - (Date.now() - vaultLastUsedAt));
        } finally {
            rawKey.fill(0);
        }
    })();
    return vaultSessionRestoration;
}

export async function encrypt(
    key: CryptoKey,
    plaintext: Uint8Array,
    additionalData: Uint8Array
): Promise<EncryptedValue> {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ciphertext = await crypto.subtle.encrypt(
        { name: 'AES-GCM', iv, additionalData: asArrayBuffer(additionalData) },
        key,
        asArrayBuffer(plaintext)
    );
    return { iv: Array.from(iv), ciphertext: Array.from(new Uint8Array(ciphertext)) };
}

export async function decrypt(
    key: CryptoKey,
    encrypted: EncryptedValue,
    additionalData: Uint8Array
): Promise<Uint8Array> {
    const plaintext = await crypto.subtle.decrypt(
        {
            name: 'AES-GCM',
            iv: new Uint8Array(encrypted.iv),
            additionalData: asArrayBuffer(additionalData),
        },
        key,
        asArrayBuffer(new Uint8Array(encrypted.ciphertext))
    );
    return new Uint8Array(plaintext);
}

export function keypairAdditionalData(stored: { name: string; publicKey: string }): Uint8Array {
    return new TextEncoder().encode(`paranoid-wallet:keypair:${stored.name}:${stored.publicKey}:v1`);
}

export function addressAdditionalData(stored: { name: string; address: string; scheme: SignerScheme }): Uint8Array {
    return new TextEncoder().encode(`paranoid-wallet:address:${stored.scheme}:${stored.name}:${stored.address}:v1`);
}

export function rpcAdditionalData(stored: { id: string; name: string; chain: SolanaChain }): Uint8Array {
    return new TextEncoder().encode(`paranoid-wallet:rpc:${stored.id}:${stored.name}:${stored.chain}:v1`);
}

function verifierAdditionalData(): Uint8Array {
    return new TextEncoder().encode('paranoid-wallet:verifier:v1');
}

function lockVaultIfIdle(): void {
    if (unlockedVaultKey && vaultLastUsedAt > 0 && Date.now() - vaultLastUsedAt >= VAULT_IDLE_TIMEOUT_MS) lockVault();
}

export function lockVault(): void {
    unlockedVaultKey = null;
    vaultLastUsedAt = 0;
    void chrome.storage.session.remove([VAULT_SESSION_KEY, VAULT_SESSION_LAST_USED_KEY]).catch(() => undefined);
    if (vaultLockTimer) clearTimeout(vaultLockTimer);
    vaultLockTimer = null;
}

async function persistVaultSessionKey(key: CryptoKey): Promise<void> {
    const rawKey = new Uint8Array(await crypto.subtle.exportKey('raw', key));
    try {
        await chrome.storage.session.set({
            [VAULT_SESSION_KEY]: Array.from(rawKey),
            [VAULT_SESSION_LAST_USED_KEY]: Date.now(),
        });
    } finally {
        rawKey.fill(0);
    }
}

async function deriveVaultKey(password: string, salt: Uint8Array, iterations: number): Promise<CryptoKey> {
    const passwordBytes = new TextEncoder().encode(password);
    try {
        const material = await crypto.subtle.importKey('raw', passwordBytes, 'PBKDF2', false, ['deriveKey']);
        return crypto.subtle.deriveKey(
            { name: 'PBKDF2', hash: 'SHA-256', salt: asArrayBuffer(salt), iterations },
            material,
            { name: 'AES-GCM', length: 256 },
            true,
            ['encrypt', 'decrypt']
        );
    } finally {
        passwordBytes.fill(0);
    }
}

function asArrayBuffer(bytes: Uint8Array): ArrayBuffer {
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    return copy.buffer;
}

async function readRawKeypairs(): Promise<Array<StoredKeypair | LegacyStoredKeypair>> {
    const database = await openDatabase();
    const keypairs = await request<Array<StoredKeypair | LegacyStoredKeypair>>(
        database.transaction(KEYPAIR_STORE).objectStore(KEYPAIR_STORE).getAll()
    );
    database.close();
    return keypairs.sort((left, right) => left.createdAt - right.createdAt);
}
