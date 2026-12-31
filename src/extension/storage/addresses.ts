import { createSignerFromKeyPair } from '@solana/kit';
import { PublicKey } from '@solana/web3.js';
import { DEFAULT_LEDGER_DERIVATION_PATH, normalizeDerivationPath } from '@/extension/hardware/ledger/protocol';
import type {
    HardwareWalletKind,
    HardwareWalletMetadata,
    SignerScheme,
    TypedSignerSchemeId,
    WalletType,
} from '@/extension/shared/messages';
import { signerFromSecretKey, signerFromTypedSeed, type WalletSigner } from '@/extension/shared/signer';
import {
    ADDRESS_STORE,
    isGeneratedKeypair,
    isHardwareAddress,
    isLegacyKeypair,
    isTypedSignerAddress,
    KEYPAIR_STORE,
    openDatabase,
    request,
    SAVED_TRANSACTIONS_STORE,
    SETTINGS_STORE,
    TRANSACTION_HISTORY_STORE,
    transactionDone,
    type HardwareStoredAddress,
    type LegacyStoredKeypair,
    type StoredAddress,
    type StoredKeypair,
    type TypedSignerKeyType,
    type TypedSignerStoredAddress,
} from '@/extension/storage/database';
import {
    addressAdditionalData,
    decrypt,
    encrypt,
    keypairAdditionalData,
    requireUnlockedVault,
    restoreVaultSession,
    touchVault,
} from '@/extension/storage/vault';
import { getTypedSignerScheme, type TypedSignerKeyMaterial } from '@/lib/typed-signer-schemes';
import { bytesEqual } from '@/lib/util';

export type {
    Ed25519StoredAddress,
    HardwareStoredAddress,
    StoredAddress,
    TypedSignerKeyType,
    TypedSignerStoredAddress,
} from '@/extension/storage/database';

export const ACTIVE_ADDRESS_KEY = 'activeAddress';
export const ACTIVE_KEYPAIR_KEY = 'activeKeypair';

export interface StoredAccount {
    name: string;
    label?: string;
    /** 32-byte base58 Solana account address. */
    address: string;
    /** Kept equal to `address` for compatibility with call sites expecting a 32-byte address string. */
    publicKey: string;
    scheme: SignerScheme;
    type: WalletType;
    createdAt: number;
    bump?: number;
    signerPublicKeyLength?: number;
    hardware?: HardwareWalletMetadata;
}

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

export function createAccountName(existingNames: Set<string>): string {
    const available = COLORS.flatMap((color) => ANIMALS.map((animal) => `${color} ${animal}`)).filter(
        (name) => !existingNames.has(name)
    );
    if (!available.length) throw new Error('No keypair names are available');
    const randomValue = crypto.getRandomValues(new Uint32Array(1))[0] ?? 0;
    return available[randomValue % available.length]!;
}

export async function readAllAccountNames(): Promise<Set<string>> {
    const database = await openDatabase();
    const transaction = database.transaction([ADDRESS_STORE, KEYPAIR_STORE]);
    const [addresses, keypairs] = await Promise.all([
        request<StoredAddress[]>(transaction.objectStore(ADDRESS_STORE).getAll()),
        request<Array<StoredKeypair | LegacyStoredKeypair>>(transaction.objectStore(KEYPAIR_STORE).getAll()),
    ]);
    database.close();
    return new Set([...addresses.map(({ name }) => name), ...keypairs.map(({ name }) => name)]);
}

function toStoredAccountFromKeypair(stored: StoredKeypair, addressRecord?: StoredAddress): StoredAccount {
    return {
        name: stored.name,
        ...((addressRecord?.label ?? stored.label) ? { label: addressRecord?.label ?? stored.label } : {}),
        address: stored.publicKey,
        publicKey: stored.publicKey,
        scheme: 'ed25519',
        type: stored.type ?? 'imported',
        createdAt: stored.createdAt,
    };
}

function toStoredAccountFromTypedSigner(stored: TypedSignerStoredAddress): StoredAccount {
    return {
        name: stored.name,
        ...(stored.label !== undefined ? { label: stored.label } : {}),
        address: stored.address,
        publicKey: stored.address,
        scheme: stored.scheme,
        type: stored.type,
        createdAt: stored.createdAt,
        bump: stored.bump,
        signerPublicKeyLength: stored.publicKey.length,
    };
}

function hardwareMetadata(stored: HardwareStoredAddress): HardwareWalletMetadata {
    return {
        kind: stored.type === 'hardware-ledger' ? 'ledger' : 'unruggable',
        ...(stored.deviceMac !== undefined ? { deviceMac: stored.deviceMac } : {}),
        ...(stored.boardProfile !== undefined ? { boardProfile: stored.boardProfile } : {}),
        ...(stored.derivationPath !== undefined ? { derivationPath: stored.derivationPath } : {}),
        ...(stored.deviceModel !== undefined ? { deviceModel: stored.deviceModel } : {}),
        ...(stored.transport !== undefined ? { transport: stored.transport } : {}),
    };
}

function toStoredAccountFromHardware(stored: HardwareStoredAddress): StoredAccount {
    return {
        name: stored.name,
        ...(stored.label !== undefined ? { label: stored.label } : {}),
        address: stored.address,
        publicKey: stored.address,
        scheme: stored.scheme,
        ...(isTypedSignerAddress(stored) ? { bump: stored.bump, signerPublicKeyLength: stored.publicKey.length } : {}),
        type: stored.type,
        createdAt: stored.createdAt,
        hardware: hardwareMetadata(stored),
    };
}

export async function listAddresses(): Promise<StoredAccount[]> {
    const database = await openDatabase();
    const transaction = database.transaction([ADDRESS_STORE, KEYPAIR_STORE]);
    const [addresses, keypairs] = await Promise.all([
        request<StoredAddress[]>(transaction.objectStore(ADDRESS_STORE).getAll()),
        request<Array<StoredKeypair | LegacyStoredKeypair>>(transaction.objectStore(KEYPAIR_STORE).getAll()),
    ]);
    database.close();

    const keypairsByName = new Map(keypairs.map((keypair) => [keypair.name, keypair]));
    const accounts: StoredAccount[] = [];
    const seen = new Set<string>();

    for (const stored of addresses) {
        if (isHardwareAddress(stored)) {
            accounts.push(toStoredAccountFromHardware(stored));
            seen.add(stored.name);
            continue;
        }
        if (isTypedSignerAddress(stored)) {
            accounts.push(toStoredAccountFromTypedSigner(stored));
            seen.add(stored.name);
            continue;
        }
        const keypair = keypairsByName.get(stored.keypairName);
        if (!keypair || isLegacyKeypair(keypair)) continue;
        accounts.push(toStoredAccountFromKeypair(keypair, stored));
        seen.add(keypair.name);
    }

    for (const keypair of keypairs) {
        if (seen.has(keypair.name) || isLegacyKeypair(keypair)) continue;
        accounts.push(toStoredAccountFromKeypair(keypair));
    }

    return accounts.sort((left, right) => left.createdAt - right.createdAt);
}

async function hardwareAddressDetails(address: PublicKey, scheme: SignerScheme, publicKey?: number[]) {
    if (scheme === 'ed25519') return { scheme: 'ed25519' as const };
    const descriptor = getTypedSignerScheme(scheme);
    if (
        !Array.isArray(publicKey) ||
        publicKey.length !== descriptor.publicKeyLength ||
        !publicKey.every((byte) => Number.isInteger(byte) && byte >= 0 && byte <= 255)
    ) {
        throw new Error('Invalid typed hardware signer public key');
    }
    const bytes = new Uint8Array(publicKey);
    const [derived, bump] = await descriptor.deriveAddress(bytes);
    if (!derived.equals(address)) throw new Error('Hardware signer address mismatch');
    return { scheme, bump, publicKey: Array.from(bytes) };
}

export async function addHardwareAddress(input: {
    kind?: HardwareWalletKind;
    address: string;
    scheme?: SignerScheme;
    signerPublicKey?: number[];
    label?: string;
    deviceMac?: string;
    boardProfile?: string;
    derivationPath?: string;
    deviceModel?: string;
    transport?: 'usb' | 'ble';
}): Promise<HardwareStoredAddress> {
    requireUnlockedVault();
    const kind: HardwareWalletKind = input.kind === 'ledger' ? 'ledger' : 'unruggable';
    const hardwareType: HardwareStoredAddress['type'] = kind === 'ledger' ? 'hardware-ledger' : 'hardware-unruggable';
    const parsedKey = new PublicKey(input.address.trim());
    const normalizedAddress = parsedKey.toBase58();
    const details = await hardwareAddressDetails(parsedKey, input.scheme ?? 'ed25519', input.signerPublicKey);
    const trimmedLabel = input.label?.trim();
    if (trimmedLabel && trimmedLabel.length > 40) {
        throw new Error('Keypair labels must be 40 characters or fewer');
    }
    const normalizedDerivationPath =
        kind === 'ledger'
            ? normalizeDerivationPath(input.derivationPath?.trim() || DEFAULT_LEDGER_DERIVATION_PATH)
            : undefined;
    const trimmedDeviceModel = input.deviceModel?.trim() || undefined;

    const database = await openDatabase();
    try {
        const transaction = database.transaction([ADDRESS_STORE, KEYPAIR_STORE, SETTINGS_STORE], 'readwrite');
        const addressStore = transaction.objectStore(ADDRESS_STORE);
        const keypairStore = transaction.objectStore(KEYPAIR_STORE);
        const settings = transaction.objectStore(SETTINGS_STORE);
        const [allAddresses, allKeypairs] = await Promise.all([
            request<StoredAddress[]>(addressStore.getAll()),
            request<Array<StoredKeypair | LegacyStoredKeypair>>(keypairStore.getAll()),
        ]);

        const existingHardware = allAddresses.find(
            (record): record is HardwareStoredAddress =>
                isHardwareAddress(record) && record.address === normalizedAddress && record.type === hardwareType
        );

        let stored: HardwareStoredAddress;
        if (existingHardware) {
            if (existingHardware.scheme !== details.scheme) throw new Error('Hardware signer scheme mismatch');
            stored = {
                ...existingHardware,
                ...(trimmedLabel ? { label: trimmedLabel } : {}),
                ...(input.deviceMac ? { deviceMac: input.deviceMac } : {}),
                ...(input.boardProfile ? { boardProfile: input.boardProfile } : {}),
                ...(normalizedDerivationPath ? { derivationPath: normalizedDerivationPath } : {}),
                ...(trimmedDeviceModel ? { deviceModel: trimmedDeviceModel } : {}),
                ...(input.transport ? { transport: input.transport } : {}),
            };
            addressStore.put(stored);
        } else {
            const existingNames = new Set([
                ...allAddresses.map(({ name }) => name),
                ...allKeypairs.map(({ name }) => name),
            ]);
            stored = {
                name: createAccountName(existingNames),
                label: trimmedLabel || (kind === 'ledger' ? 'Ledger' : 'Unruggable'),
                address: normalizedAddress,
                ...details,
                type: hardwareType,
                createdAt: Date.now(),
                ...(input.deviceMac ? { deviceMac: input.deviceMac } : {}),
                ...(input.boardProfile ? { boardProfile: input.boardProfile } : {}),
                ...(normalizedDerivationPath ? { derivationPath: normalizedDerivationPath } : {}),
                ...(trimmedDeviceModel ? { deviceModel: trimmedDeviceModel } : {}),
                ...(input.transport ? { transport: input.transport } : {}),
            };
            addressStore.add(stored);
        }
        settings.put({ key: ACTIVE_ADDRESS_KEY, value: stored.name });
        settings.put({ key: ACTIVE_KEYPAIR_KEY, value: stored.name });
        await transactionDone(transaction);
        return stored;
    } finally {
        database.close();
    }
}

export async function generateTypedSignerAddress(scheme: TypedSignerSchemeId): Promise<TypedSignerStoredAddress> {
    const key = requireUnlockedVault();
    const descriptor = getTypedSignerScheme(scheme);
    const material = await descriptor.generate();
    try {
        return await storeTypedSignerMaterial(key, material, 'generated');
    } finally {
        material.seed.fill(0);
    }
}

export async function addTypedSignerAddressFromSeed(
    scheme: TypedSignerSchemeId,
    seed: Uint8Array,
    type: TypedSignerKeyType = 'seed-phrase'
): Promise<TypedSignerStoredAddress> {
    const key = requireUnlockedVault();
    if (type !== 'generated' && type !== 'seed-phrase' && type !== 'keypair-file') {
        throw new Error('Unsupported typed signer key type');
    }
    const descriptor = getTypedSignerScheme(scheme);
    if (seed.length !== descriptor.seedLength) {
        throw new Error(`${descriptor.label} seed must be ${descriptor.seedLength} bytes`);
    }
    const material = await descriptor.fromSeed(seed);
    try {
        return await storeTypedSignerMaterial(key, material, type);
    } finally {
        material.seed.fill(0);
    }
}

async function storeTypedSignerMaterial(
    vaultKey: CryptoKey,
    material: TypedSignerKeyMaterial,
    type: TypedSignerKeyType
): Promise<TypedSignerStoredAddress> {
    const existingNames = await readAllAccountNames();
    const address = material.address.toBase58();
    const metadata = {
        name: createAccountName(existingNames),
        address,
        scheme: material.scheme,
        createdAt: Date.now(),
    };
    const stored: TypedSignerStoredAddress = {
        ...metadata,
        type,
        bump: material.bump,
        publicKey: Array.from(material.publicKey),
        encryptedSeed: await encrypt(vaultKey, material.seed, addressAdditionalData(metadata)),
    };
    const database = await openDatabase();
    const transaction = database.transaction([ADDRESS_STORE, SETTINGS_STORE], 'readwrite');
    transaction.objectStore(ADDRESS_STORE).add(stored);
    const settings = transaction.objectStore(SETTINGS_STORE);
    settings.put({ key: ACTIVE_ADDRESS_KEY, value: stored.name });
    settings.put({ key: ACTIVE_KEYPAIR_KEY, value: stored.name });
    await transactionDone(transaction);
    database.close();
    return stored;
}

export async function getActiveAddress(): Promise<StoredAccount | null> {
    const resolved = await resolveActiveRecord();
    if (!resolved) return null;
    if (resolved.kind === 'typed-signer') return toStoredAccountFromTypedSigner(resolved.addressRecord);
    if (resolved.kind === 'hardware') return toStoredAccountFromHardware(resolved.addressRecord);
    return toStoredAccountFromKeypair(resolved.keypair, resolved.addressRecord);
}

export async function getActiveWalletSigner(): Promise<WalletSigner | null> {
    await restoreVaultSession();
    const resolved = await resolveActiveRecord();
    if (!resolved) return null;
    const key = requireUnlockedVault();

    if (resolved.kind === 'hardware') {
        const stored = resolved.addressRecord;
        const address = new PublicKey(stored.address);
        const hardware = {
            source: 'hardware' as const,
            publicKey: address,
            ...hardwareMetadata(stored),
        };
        if (!isTypedSignerAddress(stored)) return { ...hardware, addressKind: 'ed25519' };
        const details = await hardwareAddressDetails(address, stored.scheme, stored.publicKey);
        if (details.bump !== stored.bump) throw new Error('Hardware signer bump mismatch');
        return {
            ...hardware,
            addressKind: 'typed',
            address,
            scheme: stored.scheme,
            bump: stored.bump,
            wireId: getTypedSignerScheme(stored.scheme).wireId,
            signerPublicKey: new Uint8Array(stored.publicKey),
        };
    }

    if (resolved.kind === 'typed-signer') {
        const stored = resolved.addressRecord;
        const plaintext = await decrypt(key, stored.encryptedSeed, addressAdditionalData(stored));
        try {
            const signer = await signerFromTypedSeed(stored.scheme, plaintext, stored.type);
            if (
                signer.address.toBase58() !== stored.address ||
                signer.bump !== stored.bump ||
                !bytesEqual(signer.signerPublicKey, new Uint8Array(stored.publicKey))
            ) {
                signer.seed.fill(0);
                throw new Error('Stored typed signer address mismatch');
            }
            return signer;
        } finally {
            plaintext.fill(0);
        }
    }

    const stored = resolved.keypair;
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
        return await signerFromSecretKey(plaintext, stored.type);
    } finally {
        plaintext.fill(0);
    }
}

export async function selectAddress(name: string): Promise<void> {
    touchVault();
    const database = await openDatabase();
    const transaction = database.transaction([ADDRESS_STORE, KEYPAIR_STORE, SETTINGS_STORE], 'readwrite');
    const [addressRecord, keypairRecord] = await Promise.all([
        request<StoredAddress | undefined>(transaction.objectStore(ADDRESS_STORE).get(name)),
        request<StoredKeypair | LegacyStoredKeypair | undefined>(transaction.objectStore(KEYPAIR_STORE).get(name)),
    ]);
    if (!addressRecord && !keypairRecord) {
        database.close();
        throw new Error('Keypair not found');
    }
    const settings = transaction.objectStore(SETTINGS_STORE);
    settings.put({ key: ACTIVE_ADDRESS_KEY, value: name });
    settings.put({ key: ACTIVE_KEYPAIR_KEY, value: name });
    await transactionDone(transaction);
    database.close();
}

export async function renameAddress(name: string, value: string): Promise<void> {
    touchVault();
    const label = value.trim();
    if (!label) throw new Error('Enter a keypair label');
    if (label.length > 40) throw new Error('Keypair labels must be 40 characters or fewer');

    const database = await openDatabase();
    const transaction = database.transaction([ADDRESS_STORE, KEYPAIR_STORE], 'readwrite');
    const addressStore = transaction.objectStore(ADDRESS_STORE);
    const keypairStore = transaction.objectStore(KEYPAIR_STORE);
    const [addressRecord, keypairRecord] = await Promise.all([
        request<StoredAddress | undefined>(addressStore.get(name)),
        request<StoredKeypair | undefined>(keypairStore.get(name)),
    ]);
    if (!addressRecord && !keypairRecord) {
        database.close();
        throw new Error('Keypair not found');
    }
    if (addressRecord) {
        addressStore.put({ ...addressRecord, label });
    }
    if (keypairRecord) {
        keypairStore.put({ ...keypairRecord, label });
    }
    await transactionDone(transaction);
    database.close();
}

export async function removeAddress(name: string): Promise<void> {
    touchVault();
    const database = await openDatabase();
    const transaction = database.transaction(
        [ADDRESS_STORE, KEYPAIR_STORE, SETTINGS_STORE, SAVED_TRANSACTIONS_STORE, TRANSACTION_HISTORY_STORE],
        'readwrite'
    );
    const addressStore = transaction.objectStore(ADDRESS_STORE);
    const keypairStore = transaction.objectStore(KEYPAIR_STORE);
    const settings = transaction.objectStore(SETTINGS_STORE);
    const savedTransactions = transaction.objectStore(SAVED_TRANSACTIONS_STORE);
    const histories = transaction.objectStore(TRANSACTION_HISTORY_STORE);

    const [
        addressRecord,
        keypairRecord,
        allAddresses,
        allKeypairs,
        activeAddressSetting,
        activeKeypairSetting,
        savedTransactionKeys,
        historyKeys,
    ] = await Promise.all([
        request<StoredAddress | undefined>(addressStore.get(name)),
        request<StoredKeypair | undefined>(keypairStore.get(name)),
        request<StoredAddress[]>(addressStore.getAll()),
        request<StoredKeypair[]>(keypairStore.getAll()),
        request<{ key: string; value: string } | undefined>(settings.get(ACTIVE_ADDRESS_KEY)),
        request<{ key: string; value: string } | undefined>(settings.get(ACTIVE_KEYPAIR_KEY)),
        request<IDBValidKey[]>(savedTransactions.getAllKeys()),
        request<IDBValidKey[]>(histories.getAllKeys()),
    ]);

    if (!addressRecord && !keypairRecord) {
        database.close();
        throw new Error('Keypair not found');
    }

    const removedAddress = addressRecord?.address ?? keypairRecord!.publicKey;
    if (addressRecord) addressStore.delete(name);
    if (keypairRecord) keypairStore.delete(name);
    if (
        addressRecord &&
        !isTypedSignerAddress(addressRecord) &&
        !isHardwareAddress(addressRecord) &&
        addressRecord.keypairName !== name
    ) {
        keypairStore.delete(addressRecord.keypairName);
    }

    const remainingByName = new Map<string, { name: string; address: string; createdAt: number }>();
    for (const item of allAddresses) {
        if (item.name === name) continue;
        remainingByName.set(item.name, { name: item.name, address: item.address, createdAt: item.createdAt });
    }
    for (const item of allKeypairs) {
        if (item.name === name || remainingByName.has(item.name)) continue;
        remainingByName.set(item.name, { name: item.name, address: item.publicKey, createdAt: item.createdAt });
    }
    const remaining = [...remainingByName.values()].sort((left, right) => left.createdAt - right.createdAt);

    if (activeAddressSetting?.value === name || activeKeypairSetting?.value === name) {
        const next = remaining[0];
        if (next) {
            settings.put({ key: ACTIVE_ADDRESS_KEY, value: next.name });
            settings.put({ key: ACTIVE_KEYPAIR_KEY, value: next.name });
        } else {
            settings.delete(ACTIVE_ADDRESS_KEY);
            settings.delete(ACTIVE_KEYPAIR_KEY);
        }
    }

    if (!remaining.some((account) => account.address === removedAddress)) {
        const scopePrefix = `${removedAddress}:`;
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

type ResolvedActiveRecord =
    | { kind: 'typed-signer'; addressRecord: TypedSignerStoredAddress }
    | { kind: 'hardware'; addressRecord: HardwareStoredAddress }
    | { kind: 'ed25519'; keypair: StoredKeypair; addressRecord?: StoredAddress };

async function resolveActiveRecord(): Promise<ResolvedActiveRecord | null> {
    const database = await openDatabase();
    const transaction = database.transaction([ADDRESS_STORE, KEYPAIR_STORE, SETTINGS_STORE]);
    const addressStore = transaction.objectStore(ADDRESS_STORE);
    const keypairStore = transaction.objectStore(KEYPAIR_STORE);
    const settingsStore = transaction.objectStore(SETTINGS_STORE);

    const [activeAddressSetting, activeKeypairSetting, allAddresses, allKeypairs] = await Promise.all([
        request<{ key: string; value: string } | undefined>(settingsStore.get(ACTIVE_ADDRESS_KEY)),
        request<{ key: string; value: string } | undefined>(settingsStore.get(ACTIVE_KEYPAIR_KEY)),
        request<StoredAddress[]>(addressStore.getAll()),
        request<Array<StoredKeypair | LegacyStoredKeypair>>(keypairStore.getAll()),
    ]);
    database.close();

    const addressesByName = new Map(allAddresses.map((record) => [record.name, record]));
    const keypairsByName = new Map(allKeypairs.map((record) => [record.name, record]));

    const resolveByName = (name: string | undefined): ResolvedActiveRecord | null => {
        if (!name) return null;
        const addressRecord = addressesByName.get(name);
        if (addressRecord) {
            if (isHardwareAddress(addressRecord)) {
                return { kind: 'hardware', addressRecord };
            }
            if (isTypedSignerAddress(addressRecord)) {
                return { kind: 'typed-signer', addressRecord };
            }
            const keypair = keypairsByName.get(addressRecord.keypairName);
            if (keypair) {
                if (isLegacyKeypair(keypair)) throw new Error('Create a password to encrypt existing keypairs');
                return { kind: 'ed25519', keypair, addressRecord };
            }
        }
        const keypair = keypairsByName.get(name);
        if (keypair) {
            if (isLegacyKeypair(keypair)) throw new Error('Create a password to encrypt existing keypairs');
            return { kind: 'ed25519', keypair };
        }
        return null;
    };

    const selected = resolveByName(activeAddressSetting?.value) ?? resolveByName(activeKeypairSetting?.value);
    if (selected) return selected;

    const candidates: Array<{ createdAt: number; name: string }> = [
        ...allAddresses.map(({ name, createdAt }) => ({ name, createdAt })),
        ...allKeypairs
            .filter(({ name }) => !addressesByName.has(name))
            .map(({ name, createdAt }) => ({ name, createdAt })),
    ].sort((left, right) => left.createdAt - right.createdAt);

    for (const candidate of candidates) {
        const resolved = resolveByName(candidate.name);
        if (resolved) return resolved;
    }

    return null;
}
