import { Connection, PublicKey, VersionedTransaction } from '@solana/web3.js';
import { buildInstructionTree, calculateSolBalanceChanges } from '@/extension/background/transactions';
import type { TransactionHistoryDetails, TransactionHistoryPage } from '@/extension/shared/messages';
import { getActiveKeypair } from '@/extension/storage/keypairs';
import { getActiveRpc } from '@/extension/storage/rpcs';
import {
    hasStoredTransaction,
    listTransactionHistory,
    storeTransactionHistory,
    toTransactionHistoryItem,
} from '@/extension/storage/transaction-history';

export async function getActiveTransactionHistory(before?: string): Promise<TransactionHistoryPage> {
    const pageSize = 10;
    const [keypair, rpc] = await Promise.all([getActiveKeypair(), getActiveRpc()]);
    if (!keypair || !rpc?.chain) return { transactions: [] };

    const cached = await listTransactionHistory(keypair.publicKey, rpc.id, before, pageSize);
    const connection = new Connection(rpc.url, 'confirmed');
    let fetched;
    try {
        fetched = await connection.getSignaturesForAddress(new PublicKey(keypair.publicKey), {
            before,
            limit: pageSize,
        });
    } catch (error) {
        if (!cached.length) throw error;
        return {
            transactions: cached,
            nextBefore: cached.length === pageSize ? cached.at(-1)?.signature : undefined,
        };
    }

    const overlapsCache = await hasStoredTransaction(
        keypair.publicKey,
        rpc.id,
        fetched.map(({ signature }) => signature)
    );
    await storeTransactionHistory(keypair.publicKey, rpc.id, fetched.map(toTransactionHistoryItem), before);

    // A fully new page preloads the next ten signatures. The following scroll can then render the overlap from storage.
    if (!overlapsCache && fetched.length === pageSize) {
        const remainderBefore = fetched.at(-1)!.signature;
        const remainder = await connection
            .getSignaturesForAddress(new PublicKey(keypair.publicKey), {
                before: remainderBefore,
                limit: pageSize,
            })
            .catch(() => []);
        await storeTransactionHistory(
            keypair.publicKey,
            rpc.id,
            remainder.map(toTransactionHistoryItem),
            remainderBefore
        );
    }

    const transactions = await listTransactionHistory(keypair.publicKey, rpc.id, before, pageSize);
    return {
        transactions,
        nextBefore: fetched.length === pageSize ? transactions.at(-1)?.signature : undefined,
    };
}

export async function getActiveTransactionHistoryDetails(signature: string): Promise<TransactionHistoryDetails> {
    if (typeof signature !== 'string' || !signature) throw new Error('Transaction signature is required');
    const rpc = await getActiveRpc();
    if (!rpc?.chain) throw new Error('Select an RPC first');

    const response = await new Connection(rpc.url, 'confirmed').getTransaction(signature, {
        commitment: 'confirmed',
        maxSupportedTransactionVersion: 1,
    });
    if (!response) throw new Error('Transaction not found');
    if (!response.meta) throw new Error('Transaction details are unavailable');

    const message = response.transaction.message;
    const accountKeys = message
        .getAccountKeys({ accountKeysFromLookups: response.meta.loadedAddresses })
        .keySegments()
        .flat();
    const addresses = accountKeys.map((key) => key.toBase58());

    return {
        balanceChanges: calculateSolBalanceChanges(addresses, response.meta.preBalances, response.meta.postBalances),
        instructionTree: buildInstructionTree(
            new VersionedTransaction(message),
            accountKeys,
            response.meta.innerInstructions ?? []
        ),
    };
}
