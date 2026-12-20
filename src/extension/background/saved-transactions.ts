import { blockhash as toBlockhash } from '@solana/kit';
import { Connection, Transaction, VersionedTransaction } from '@solana/web3.js';
import { requestApprovalWithResult } from '@/extension/background/approvals';
import { requireActiveRpc, resolveRpcChain, validateRequestedChain } from '@/extension/background/rpc';
import {
    deserialize,
    recentBlockhash,
    replaceRecentBlockhash,
    reviewTransaction,
    serialize,
    sign,
    simulateTransactionDetails,
    transactionMessageBase64,
    transactionMessageBytes,
} from '@/extension/background/transactions';
import { getKeypair } from '@/extension/background/wallet';
import type { SavedTransactionSummary } from '@/extension/shared/messages';
import {
    attachHardwareSignatures,
    buildHardwareSigningRequest,
    clearSigner,
    getSignerAddress,
    isHardwareWalletSigner,
    type WalletSigner,
} from '@/extension/shared/signer';
import { getActiveKeypair } from '@/extension/storage/keypairs';
import { getActiveRpc } from '@/extension/storage/rpcs';
import {
    claimSavedTransaction,
    completeSavedTransaction,
    listSavedTransactions,
    moveSavedTransactionToTop,
    refreshSavedTransaction,
    releaseSavedTransaction,
    removeSavedTransaction,
    setSavedTransactionPinned,
    type SavedTransaction,
} from '@/extension/storage/saved-transactions';

export async function getActiveSavedTransactionSummaries(): Promise<SavedTransactionSummary[]> {
    const [keypair, rpc] = await Promise.all([getActiveKeypair(), getActiveRpc()]);
    if (!keypair || !rpc?.chain) return [];
    const accountAddress = keypair.address ?? keypair.publicKey;
    const transactions = await listSavedTransactions(accountAddress, rpc.id);
    const connection = new Connection(rpc.url, 'confirmed');
    const validityByBlockhash = new Map<string, Promise<boolean>>();
    return Promise.all(
        transactions.map(async (transaction) => {
            const deserialized = deserialize(transaction.transaction);
            const blockhash = recentBlockhash(deserialized);
            let validity = validityByBlockhash.get(blockhash);
            if (!validity) {
                validity = connection.isBlockhashValid(toBlockhash(blockhash)).then(({ value }) => value);
                validityByBlockhash.set(blockhash, validity);
            }
            return toSavedTransactionSummary(transaction, !(await validity), deserialized);
        })
    );
}

export async function getActiveSavedTransactionSummary(id: string): Promise<SavedTransactionSummary> {
    const [keypair, rpc] = await Promise.all([getActiveKeypair(), getActiveRpc()]);
    if (!keypair || !rpc?.chain) throw new Error('Select a keypair and RPC first');
    const accountAddress = keypair.address ?? keypair.publicKey;
    const savedTransaction = (await listSavedTransactions(accountAddress, rpc.id)).find(
        (transaction) => transaction.id === id
    );
    if (!savedTransaction) throw new Error('Saved transaction not found');

    const transaction = deserialize(savedTransaction.transaction);
    const connection = new Connection(rpc.url, 'confirmed');
    const expiredBlockhash = !(await connection.isBlockhashValid(toBlockhash(recentBlockhash(transaction)))).value;
    if (expiredBlockhash) return toSavedTransactionSummary(savedTransaction, true, transaction);
    const summary = toSavedTransactionSummary(savedTransaction, false, transaction);
    try {
        return { ...summary, ...(await simulateTransactionDetails(connection, transaction)) };
    } catch (error) {
        return {
            ...summary,
            simulationError: error instanceof Error ? error.message : String(error),
        };
    }
}

export async function moveActiveSavedTransactionToTop(id: string): Promise<void> {
    const [keypair, rpc] = await Promise.all([getActiveKeypair(), getActiveRpc()]);
    if (!keypair || !rpc?.chain) throw new Error('Select a keypair and RPC first');
    await moveSavedTransactionToTop(keypair.address ?? keypair.publicKey, rpc.id, id);
}

export async function setActiveSavedTransactionPinned(id: string, pinned: boolean): Promise<void> {
    if (typeof pinned !== 'boolean') throw new Error('Invalid pin state');
    const [keypair, rpc] = await Promise.all([getActiveKeypair(), getActiveRpc()]);
    if (!keypair || !rpc?.chain) throw new Error('Select a keypair and RPC first');
    await setSavedTransactionPinned(keypair.address ?? keypair.publicKey, rpc.id, id, pinned);
}

export async function removeActiveSavedTransaction(id: string): Promise<void> {
    const [keypair, rpc] = await Promise.all([getActiveKeypair(), getActiveRpc()]);
    if (!keypair || !rpc?.chain) throw new Error('Select a keypair and RPC first');
    await removeSavedTransaction(keypair.address ?? keypair.publicKey, rpc.id, id);
}

export async function refreshActiveSavedTransactionBlockhash(id: string): Promise<void> {
    const [keypair, rpc] = await Promise.all([getActiveKeypair(), requireActiveRpc()]);
    if (!rpc.chain) throw new Error('Blockhash refresh is unavailable in Sign Only mode');
    if (!keypair) throw new Error('Select a keypair first');
    const accountAddress = keypair.address ?? keypair.publicKey;
    const transactions = await listSavedTransactions(accountAddress, rpc.id);
    const savedTransaction = transactions.find((transaction) => transaction.id === id);
    if (!savedTransaction) throw new Error('Saved transaction not found');

    const connection = new Connection(rpc.url, 'confirmed');
    const transaction = deserialize(savedTransaction.transaction);
    const { blockhash } = await connection.getLatestBlockhash('confirmed');
    replaceRecentBlockhash(transaction, blockhash);
    await refreshSavedTransaction(accountAddress, rpc.id, id, [...(await serialize(transaction))]);
}

export async function signSavedTransaction(id: string): Promise<{ signature: string }> {
    const [storedKeypair, rpc] = await Promise.all([getActiveKeypair(), requireActiveRpc()]);
    if (!rpc.chain) throw new Error('Saved transactions are unavailable in Sign Only mode');
    if (!storedKeypair) throw new Error('Select a keypair first');
    const accountAddress = storedKeypair.address ?? storedKeypair.publicKey;
    const savedTransaction = await claimSavedTransaction(accountAddress, rpc.id, id);

    let keypair: WalletSigner | null = null;
    try {
        validateRequestedChain({ channel: 'paranoid:page', id, method: savedTransaction.method }, rpc.chain);
        keypair = await getKeypair();
        if (getSignerAddress(keypair).toBase58() !== accountAddress) {
            throw new Error('The active keypair changed before signing');
        }
        const currentRpc = await getActiveRpc();
        if (currentRpc?.id !== rpc.id || currentRpc.url !== rpc.url || currentRpc.chain !== rpc.chain) {
            throw new Error('The active RPC changed before signing');
        }
        const transaction = deserialize(savedTransaction.transaction);
        if ((await resolveRpcChain(rpc.url, rpc.kind)) !== rpc.chain) {
            throw new Error('The active RPC changed clusters after it was added');
        }
        const connection = new Connection(rpc.url, 'confirmed');
        if (isHardwareWalletSigner(keypair)) {
            const hardwareKeypair = keypair;
            const review = await reviewTransaction(transaction, rpc, connection);
            const { decision, signatures } = await requestApprovalWithResult(
                {
                    origin: savedTransaction.origin,
                    title: savedTransaction.title,
                    lines: review.lines,
                    transaction: true,
                    canSaveForLater: false,
                    canRefreshBlockhash: review.requiredSignerCount === 1,
                    balanceChanges: review.balanceChanges,
                    instructionTree: review.instructionTree,
                    transactionMessage: review.transactionMessage,
                    requiredSignerCount: review.requiredSignerCount,
                    hardwareSigner: buildHardwareSigningRequest(hardwareKeypair, [
                        {
                            label: savedTransaction.title,
                            messageBase64: review.transactionMessage,
                            payloadType: 'transaction',
                        },
                    ]),
                },
                review.requiredSignerCount === 1
                    ? async () => {
                          const refreshed = deserialize([...(await serialize(transaction))]);
                          const { blockhash } = await connection.getLatestBlockhash('confirmed');
                          replaceRecentBlockhash(refreshed, blockhash);
                          const refreshedReview = await reviewTransaction(refreshed, rpc, connection);
                          replaceRecentBlockhash(transaction, blockhash);
                          return {
                              ...refreshedReview,
                              hardwareSigner: buildHardwareSigningRequest(hardwareKeypair, [
                                  {
                                      label: savedTransaction.title,
                                      messageBase64: refreshedReview.transactionMessage,
                                      payloadType: 'transaction',
                                  },
                              ]),
                          };
                      }
                    : undefined
            );
            if (decision !== 'approve') throw new Error('User cancelled the request');
            keypair = await attachHardwareSignatures(hardwareKeypair, [transactionMessageBytes(transaction)], signatures);
        }
        await sign(transaction, keypair);
        // Saving ends the original dapp request. The saved action owns submission,
        // including requests originally made through signTransaction/signAllTransactions.
        const serialized = await serialize(transaction);
        const simulationTransaction =
            'version' in transaction ? transaction : VersionedTransaction.deserialize(serialized);
        const simulation = await connection.simulateTransaction(simulationTransaction, {
            commitment: 'confirmed',
            sigVerify: true,
        });
        if (simulation.value.err) throw new Error(`Simulation failed: ${JSON.stringify(simulation.value.err)}`);
        const signature = await connection.sendRawTransaction(serialized, savedTransaction.options);
        await completeSavedTransaction(accountAddress, rpc.id, id);
        return { signature };
    } catch (error) {
        await releaseSavedTransaction(accountAddress, rpc.id, id).catch(() => undefined);
        throw error;
    } finally {
        clearSigner(keypair);
    }
}

function toSavedTransactionSummary(
    transaction: SavedTransaction,
    expiredBlockhash: boolean,
    deserialized: Transaction | VersionedTransaction
): SavedTransactionSummary {
    const { id, origin, title, lines, method, createdAt, balanceChanges, instructionTree } = transaction;
    return {
        id,
        origin,
        title,
        lines,
        method,
        createdAt,
        expiredBlockhash,
        pinned: Boolean(transaction.pinned),
        balanceChanges,
        instructionTree,
        transactionMessage: transactionMessageBase64(deserialized),
    };
}
