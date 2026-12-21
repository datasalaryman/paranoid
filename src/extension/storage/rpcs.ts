import type { SolanaChain } from '@/lib/solana';
import { normalizeRpcUrl } from '@/extension/shared/custom-rpc';
import type { RpcSummary } from '@/extension/shared/messages';
import {
    getSetting,
    openDatabase,
    request,
    RPC_STORE,
    SAVED_TRANSACTIONS_STORE,
    SETTINGS_STORE,
    TRANSACTION_HISTORY_STORE,
    transactionDone,
    type EncryptedValue,
} from '@/extension/storage/database';
import {
    decrypt,
    encrypt,
    requireUnlockedVault,
    restoreVaultSession,
    rpcAdditionalData,
    touchVault,
} from '@/extension/storage/vault';

export type { RpcSummary } from '@/extension/shared/messages';

export interface ActiveRpc extends RpcSummary {
    url: string;
}

interface StoredRpc {
    id: string;
    name: string;
    chain: SolanaChain;
    encryptedUrl: EncryptedValue;
    explorerMainnet?: boolean;
    createdAt: number;
}

const ACTIVE_RPC_KEY = 'activeRpc';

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

const BUILT_IN_RPCS: ActiveRpc[] = [
    {
        id: 'localnet',
        name: 'Localnet',
        kind: 'localnet',
        chain: 'solana:localnet',
        url: 'http://127.0.0.1:8899',
    },
    {
        id: 'edgenet',
        name: 'Edgenet',
        kind: 'edgenet',
        chain: 'solana:edgenet',
        url: 'https://edgenet.solana.com',
    },
    {
        id: 'devnet',
        name: 'Devnet',
        kind: 'devnet',
        chain: 'solana:devnet',
        url: 'https://api.devnet.solana.com',
    },
    {
        id: 'testnet',
        name: 'Testnet',
        kind: 'testnet',
        chain: 'solana:testnet',
        url: 'https://api.testnet.solana.com',
    },
    {
        id: 'sign-only',
        name: 'Sign Only',
        kind: 'sign-only',
        chain: null,
        url: '',
    },
];

function customRpcChain(chain: SolanaChain): SolanaChain {
    // Older custom endpoints with an unknown genesis hash were stored as localnet.
    // Normalize their public label on read; retain stored.chain when decrypting,
    // because it is part of the encrypted URL's authenticated metadata.
    return chain === 'solana:localnet' ? 'solana:mainnet' : chain;
}

export async function listRpcs(): Promise<RpcSummary[]> {
    const custom = await readAllRpcs();
    return [
        ...BUILT_IN_RPCS.map(({ id, name, kind, chain }) => ({ id, name, kind, chain })),
        ...custom.map(({ id, name, chain, explorerMainnet = false }) => ({
            id,
            name,
            kind: 'custom' as const,
            chain: customRpcChain(chain),
            explorerMainnet,
        })),
    ];
}

export async function addRpc(value: string, chain: SolanaChain): Promise<RpcSummary> {
    const key = requireUnlockedVault();
    const url = normalizeRpcUrl(value);
    const existing = await readAllRpcs();
    const id = crypto.randomUUID();
    const name = createRpcName(new Set(existing.map((rpc) => rpc.name)));
    const metadata = { id, name, chain };
    const plaintext = new TextEncoder().encode(url);
    let stored: StoredRpc;
    try {
        stored = {
            ...metadata,
            explorerMainnet: true,
            encryptedUrl: await encrypt(key, plaintext, rpcAdditionalData(metadata)),
            createdAt: Date.now(),
        };
    } finally {
        plaintext.fill(0);
    }

    const database = await openDatabase();
    const transaction = database.transaction([RPC_STORE, SETTINGS_STORE], 'readwrite');
    transaction.objectStore(RPC_STORE).add(stored);
    transaction.objectStore(SETTINGS_STORE).put({ key: ACTIVE_RPC_KEY, value: stored.id });
    await transactionDone(transaction);
    database.close();
    return { id, name, kind: 'custom', chain: customRpcChain(chain), explorerMainnet: true };
}

export async function getRpc(id: string): Promise<ActiveRpc> {
    const database = await openDatabase();
    const stored = await request<StoredRpc | undefined>(database.transaction(RPC_STORE).objectStore(RPC_STORE).get(id));
    database.close();
    if (!stored) throw new Error('Custom RPC not found');

    return decryptStoredRpc(stored);
}

export async function updateRpc(
    id: string,
    value: string,
    urlValue: string,
    chain: SolanaChain,
    explorerMainnet: boolean
): Promise<void> {
    const key = requireUnlockedVault();
    if (typeof explorerMainnet !== 'boolean') throw new Error('Explorer mainnet preference must be a boolean');
    const name = value.trim();
    if (!name) throw new Error('Enter an RPC label');
    if (name.length > 40) throw new Error('RPC labels must be 40 characters or fewer');
    const url = normalizeRpcUrl(urlValue);

    const database = await openDatabase();
    const store = database.transaction(RPC_STORE).objectStore(RPC_STORE);
    const stored = await request<StoredRpc | undefined>(store.get(id));
    if (!stored) {
        database.close();
        throw new Error('Custom RPC not found');
    }

    const metadata = { id: stored.id, name, chain };
    const plaintext = new TextEncoder().encode(url);
    let encryptedUrl: EncryptedValue;
    try {
        encryptedUrl = await encrypt(key, plaintext, rpcAdditionalData(metadata));
    } finally {
        plaintext.fill(0);
    }

    const transaction = database.transaction(RPC_STORE, 'readwrite');
    transaction.objectStore(RPC_STORE).put({ ...stored, ...metadata, encryptedUrl, explorerMainnet });
    await transactionDone(transaction);
    database.close();
}

export async function setRpcExplorerMainnet(id: string, enabled: boolean): Promise<void> {
    requireUnlockedVault();
    if (typeof enabled !== 'boolean') throw new Error('Explorer mainnet preference must be a boolean');
    const database = await openDatabase();
    const transaction = database.transaction(RPC_STORE, 'readwrite');
    const store = transaction.objectStore(RPC_STORE);
    const stored = await request<StoredRpc | undefined>(store.get(id));
    if (!stored) {
        database.close();
        throw new Error('Custom RPC not found');
    }
    store.put({ ...stored, explorerMainnet: enabled });
    await transactionDone(transaction);
    database.close();
}

export async function removeRpc(id: string): Promise<void> {
    touchVault();
    const database = await openDatabase();
    const transaction = database.transaction(
        [RPC_STORE, SETTINGS_STORE, SAVED_TRANSACTIONS_STORE, TRANSACTION_HISTORY_STORE],
        'readwrite'
    );
    const rpcs = transaction.objectStore(RPC_STORE);
    const settings = transaction.objectStore(SETTINGS_STORE);
    const savedTransactions = transaction.objectStore(SAVED_TRANSACTIONS_STORE);
    const histories = transaction.objectStore(TRANSACTION_HISTORY_STORE);
    const [stored, activeSetting, savedTransactionKeys, historyKeys] = await Promise.all([
        request<StoredRpc | undefined>(rpcs.get(id)),
        request<{ key: string; value: string } | undefined>(settings.get(ACTIVE_RPC_KEY)),
        request<IDBValidKey[]>(savedTransactions.getAllKeys()),
        request<IDBValidKey[]>(histories.getAllKeys()),
    ]);
    if (!stored) {
        database.close();
        throw new Error('Custom RPC not found');
    }

    rpcs.delete(id);
    if (activeSetting?.value === id) settings.put({ key: ACTIVE_RPC_KEY, value: BUILT_IN_RPCS[0]!.id });
    savedTransactionKeys.forEach((key) => {
        if (typeof key === 'string' && key.endsWith(`:${id}`)) savedTransactions.delete(key);
    });
    historyKeys.forEach((key) => {
        if (typeof key === 'string' && key.endsWith(`:${id}`)) histories.delete(key);
    });

    await transactionDone(transaction);
    database.close();
}

export async function selectRpc(id: string): Promise<void> {
    touchVault();
    const builtIn = BUILT_IN_RPCS.some((rpc) => rpc.id === id);
    const database = await openDatabase();
    const transaction = database.transaction([RPC_STORE, SETTINGS_STORE], 'readwrite');
    const custom = builtIn
        ? undefined
        : await request<StoredRpc | undefined>(transaction.objectStore(RPC_STORE).get(id));
    if (!builtIn && !custom) {
        database.close();
        throw new Error('RPC not found');
    }
    transaction.objectStore(SETTINGS_STORE).put({ key: ACTIVE_RPC_KEY, value: id });
    await transactionDone(transaction);
    database.close();
}

export async function getActiveRpc(): Promise<ActiveRpc | null> {
    await restoreVaultSession();
    const id = await getSetting<string>(ACTIVE_RPC_KEY);
    if (!id) return null;
    const builtIn = BUILT_IN_RPCS.find((rpc) => rpc.id === id);
    if (builtIn) return builtIn;

    const database = await openDatabase();
    const stored = await request<StoredRpc | undefined>(database.transaction(RPC_STORE).objectStore(RPC_STORE).get(id));
    database.close();
    if (!stored) return null;
    return decryptStoredRpc(stored);
}

async function decryptStoredRpc(stored: StoredRpc): Promise<ActiveRpc> {
    const plaintext = await decrypt(requireUnlockedVault(), stored.encryptedUrl, rpcAdditionalData(stored));
    try {
        return {
            id: stored.id,
            name: stored.name,
            kind: 'custom',
            chain: customRpcChain(stored.chain),
            explorerMainnet: stored.explorerMainnet ?? false,
            url: new TextDecoder().decode(plaintext),
        };
    } finally {
        plaintext.fill(0);
    }
}

async function readAllRpcs(): Promise<StoredRpc[]> {
    const database = await openDatabase();
    const rpcs = await request<StoredRpc[]>(database.transaction(RPC_STORE).objectStore(RPC_STORE).getAll());
    database.close();
    return rpcs.sort((left, right) => left.createdAt - right.createdAt);
}

function createRpcName(existingNames: Set<string>): string {
    const available = ANIMALS.map((animal) => `${animal}net`).filter((name) => !existingNames.has(name));
    if (!available.length) throw new Error('No RPC names are available');
    const randomValue = crypto.getRandomValues(new Uint32Array(1))[0] ?? 0;
    return available[randomValue % available.length]!;
}
