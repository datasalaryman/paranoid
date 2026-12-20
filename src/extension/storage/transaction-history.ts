import type { ConfirmedSignatureInfo } from '@solana/web3.js';
import type { TransactionHistoryItem } from '@/extension/shared/messages';
import {
    openDatabase,
    request,
    scopedKey,
    TRANSACTION_HISTORY_STORE,
    transactionDone,
} from '@/extension/storage/database';

export type { TransactionHistoryItem } from '@/extension/shared/messages';

interface StoredTransactionHistory {
    scope: string;
    transactions: TransactionHistoryItem[];
}

export async function listTransactionHistory(
    publicKey: string,
    rpcId: string,
    before?: string,
    limit = 10
): Promise<TransactionHistoryItem[]> {
    const transactions = await readTransactionHistory(publicKey, rpcId);
    const start = before ? transactions.findIndex(({ signature }) => signature === before) + 1 : 0;
    if (before && start === 0) return [];
    return transactions.slice(start, start + limit);
}

export async function hasStoredTransaction(publicKey: string, rpcId: string, signatures: string[]): Promise<boolean> {
    const stored = new Set((await readTransactionHistory(publicKey, rpcId)).map(({ signature }) => signature));
    return signatures.some((signature) => stored.has(signature));
}

export async function storeTransactionHistory(
    publicKey: string,
    rpcId: string,
    transactions: TransactionHistoryItem[],
    before?: string
): Promise<void> {
    if (!transactions.length) return;
    const database = await openDatabase();
    const transaction = database.transaction(TRANSACTION_HISTORY_STORE, 'readwrite');
    const store = transaction.objectStore(TRANSACTION_HISTORY_STORE);
    const historyScope = scopedKey(publicKey, rpcId);
    const stored = await request<StoredTransactionHistory | undefined>(store.get(historyScope));
    store.put({
        scope: historyScope,
        transactions: mergeTransactionHistory(stored?.transactions ?? [], transactions, before),
    } satisfies StoredTransactionHistory);
    await transactionDone(transaction);
    database.close();
}

export function mergeTransactionHistory(
    stored: TransactionHistoryItem[],
    incoming: TransactionHistoryItem[],
    before?: string
): TransactionHistoryItem[] {
    const incomingSignatures = new Set(incoming.map(({ signature }) => signature));
    const existing = stored.filter(({ signature }) => !incomingSignatures.has(signature));
    const insertionIndex = before ? existing.findIndex(({ signature }) => signature === before) + 1 : 0;
    return insertionIndex > 0
        ? [...existing.slice(0, insertionIndex), ...incoming, ...existing.slice(insertionIndex)]
        : [...incoming, ...existing];
}

export function toTransactionHistoryItem(transaction: ConfirmedSignatureInfo): TransactionHistoryItem {
    return {
        signature: transaction.signature,
        slot: Number(transaction.slot),
        blockTime: transaction.blockTime != null ? Number(transaction.blockTime) : null,
        confirmationStatus: transaction.confirmationStatus,
        memo: transaction.memo,
        failed: transaction.err !== null,
    };
}

async function readTransactionHistory(publicKey: string, rpcId: string): Promise<TransactionHistoryItem[]> {
    const database = await openDatabase();
    const stored = await request<StoredTransactionHistory | undefined>(
        database
            .transaction(TRANSACTION_HISTORY_STORE)
            .objectStore(TRANSACTION_HISTORY_STORE)
            .get(scopedKey(publicKey, rpcId))
    );
    database.close();
    return stored?.transactions ?? [];
}
