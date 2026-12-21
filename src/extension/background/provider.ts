import { Connection, Transaction, VersionedTransaction, type SendOptions } from '@solana/web3.js';
import { requestApproval, requireApproval } from '@/extension/background/approvals';
import { requireActiveRpc, resolveRpcChain, validateRequestedChain } from '@/extension/background/rpc';
import {
    deserialize,
    replaceRecentBlockhash,
    reviewTransaction,
    serialize,
    sign,
} from '@/extension/background/transactions';
import { getKeypair } from '@/extension/background/wallet';
import { formatSignerScheme } from '@/extension/shared/format';
import type { ProviderRequest, TransactionReview } from '@/extension/shared/messages';
import {
    clearSigner,
    getSignerAddress,
    isTypedWalletSigner,
    signMessageBytes,
    type WalletSigner,
} from '@/extension/shared/signer';
import type { ActiveRpc } from '@/extension/storage/rpcs';
import { saveTransaction, saveTransactions, type SavedTransactionMethod } from '@/extension/storage/saved-transactions';
import { isTrusted, requireTrusted, trust, untrust } from '@/extension/storage/trusted-origins';
import { V2Transaction } from '@/lib/transaction-v2';

function assertSignerSupportsTransaction(signer: WalletSigner, transaction: Transaction | VersionedTransaction): void {
    if (isTypedWalletSigner(signer) && !(transaction instanceof V2Transaction)) {
        throw new Error(
            `${formatSignerScheme(signer.scheme)} typed signer ${signer.address.toBase58()} can only sign v2 transactions`
        );
    }
}

export async function handleProviderRequest(
    request: ProviderRequest,
    sender: chrome.runtime.MessageSender
): Promise<unknown> {
    const origin = getOrigin(sender);
    const keypair = await getKeypair();
    const accountAddress = getSignerAddress(keypair).toBase58();

    try {
        const rpc = await requireActiveRpc();
        validateRequestedChain(request, rpc.chain);
        if (request.method === 'signAndSendTransaction' && (await resolveRpcChain(rpc.url, rpc.kind)) !== rpc.chain) {
            throw new Error('The active RPC changed clusters after it was added');
        }
        const connection = rpc.chain ? new Connection(rpc.url, 'confirmed') : null;
        switch (request.method) {
            case 'connect': {
                const onlyIfTrusted = Boolean(
                    (request.params as { onlyIfTrusted?: boolean } | undefined)?.onlyIfTrusted
                );
                const trusted = await isTrusted(origin);
                if (!trusted && onlyIfTrusted) throw new Error('This site is not connected to Paranoid');
                if (!trusted) {
                    await requireApproval(origin, 'Connect to Paranoid?', [
                        `Account: ${accountAddress}`,
                        ...(isTypedWalletSigner(keypair)
                            ? [`Signer scheme: ${formatSignerScheme(keypair.scheme)} (Typed Signer)`]
                            : []),
                        `Network: ${rpc.chain ? `Solana ${rpc.name}` : 'Sign Only (any cluster)'}`,
                    ]);
                    await trust(origin);
                }
                return accountAddress;
            }
            case 'disconnect':
                await untrust(origin);
                return null;
            case 'signMessage': {
                await requireTrusted(origin);
                const message = new Uint8Array((request.params as { message: number[] }).message);
                const text = new TextDecoder().decode(message);
                await requireApproval(origin, 'Sign message?', [
                    printable(text) ? text : `${message.length} binary bytes`,
                ]);
                return Array.from(await signMessageBytes(message, keypair));
            }
            case 'signTransaction': {
                await requireTrusted(origin);
                const bytes = (request.params as { transaction: number[] }).transaction;
                const transaction = deserialize(bytes);
                assertSignerSupportsTransaction(keypair, transaction);
                await approveOrSaveTransactionForLater(
                    origin,
                    transaction,
                    'signTransaction',
                    undefined,
                    keypair,
                    rpc,
                    connection
                );
                await sign(transaction, keypair);
                return Array.from(await serialize(transaction));
            }
            case 'signAllTransactions': {
                await requireTrusted(origin);
                const bytes = (request.params as { transactions: number[][] }).transactions;
                const transactions = bytes.map(deserialize);
                for (const transaction of transactions) assertSignerSupportsTransaction(keypair, transaction);
                const reviews: TransactionReview[] = [];
                for (const [index, transaction] of transactions.entries()) {
                    reviews.push({
                        title: `Sign transaction ${index + 1} of ${transactions.length}`,
                        // Batch messages can depend on earlier messages in the batch. Preserve
                        // signAllTransactions semantics instead of simulating each in isolation.
                        ...(await reviewTransaction(transaction, rpc, connection, false)),
                    });
                }
                const canSaveForLater =
                    Boolean(connection) && reviews.every(({ requiredSignerCount }) => requiredSignerCount === 1);
                const approvalLines = [
                    `${transactions.length} transactions`,
                    ...(canSaveForLater
                        ? ['Save for Later keeps each transaction as a separate signing request.']
                        : []),
                ];
                const decision = await requestApproval(
                    {
                        origin,
                        title: 'Sign multiple transactions?',
                        lines: approvalLines,
                        transaction: true,
                        canSaveForLater,
                        canRefreshBlockhash: canSaveForLater,
                        transactions: reviews,
                    },
                    connection && canSaveForLater
                        ? async () => {
                              const { blockhash } = await connection.getLatestBlockhash('confirmed');
                              const refreshedTransactions = await Promise.all(
                                  transactions.map(async (transaction) => {
                                      const refreshed = deserialize([...(await serialize(transaction))]);
                                      replaceRecentBlockhash(refreshed, blockhash);
                                      return refreshed;
                                  })
                              );
                              const refreshedReviews: TransactionReview[] = [];
                              for (const [index, transaction] of refreshedTransactions.entries()) {
                                  refreshedReviews.push({
                                      title: reviews[index]!.title,
                                      ...(await reviewTransaction(transaction, rpc, connection, false)),
                                  });
                              }
                              transactions.forEach((transaction) => replaceRecentBlockhash(transaction, blockhash));
                              return { lines: approvalLines, transactions: refreshedReviews };
                          }
                        : undefined
                );
                if (decision === 'save-for-later') {
                    if (!connection) throw new Error('Saving transactions is unavailable in Sign Only mode');
                    if (!canSaveForLater) {
                        throw new Error('Transactions requiring multiple signers cannot be saved for later');
                    }
                    const serializedTransactions = await Promise.all(
                        transactions.map(async (transaction) => [...(await serialize(transaction))])
                    );
                    await saveTransactions(
                        accountAddress,
                        rpc.id,
                        reviews.map((review, index) => ({
                            origin,
                            title: review.title,
                            lines: review.lines,
                            balanceChanges: review.balanceChanges,
                            instructionTree: review.instructionTree,
                            transaction: serializedTransactions[index]!,
                            method: 'signTransaction',
                        }))
                    );
                    throw new Error('Transactions saved for later');
                }
                if (decision !== 'approve') throw new Error('User cancelled the request');
                for (const transaction of transactions) await sign(transaction, keypair);
                return Promise.all(transactions.map(async (transaction) => Array.from(await serialize(transaction))));
            }
            case 'signAndSendTransaction': {
                if (!connection) throw new Error('Select an RPC to sign and send transactions');
                await requireTrusted(origin);
                const { transaction: bytes, options } = request.params as {
                    transaction: number[];
                    options?: SendOptions;
                };
                const transaction = deserialize(bytes);
                assertSignerSupportsTransaction(keypair, transaction);
                await approveOrSaveTransactionForLater(
                    origin,
                    transaction,
                    'signAndSendTransaction',
                    options,
                    keypair,
                    rpc,
                    connection
                );
                await sign(transaction, keypair);
                const simulation =
                    'version' in transaction
                        ? await connection.simulateTransaction(transaction)
                        : await connection.simulateTransaction(transaction);
                if (simulation.value.err) throw new Error(`Simulation failed: ${JSON.stringify(simulation.value.err)}`);
                const signature = await connection.sendRawTransaction(await serialize(transaction), options);
                return { signature };
            }
        }
    } finally {
        clearSigner(keypair);
    }
}

async function approveOrSaveTransactionForLater(
    origin: string,
    transaction: Transaction | VersionedTransaction,
    method: SavedTransactionMethod,
    options: SendOptions | undefined,
    keypair: WalletSigner,
    rpc: ActiveRpc,
    connection: Connection | null
): Promise<void> {
    const title = method === 'signTransaction' ? 'Sign transaction' : 'Sign and send transaction';
    const { lines, balanceChanges, instructionTree, transactionMessage, requiredSignerCount } = await reviewTransaction(
        transaction,
        rpc,
        connection
    );
    const canRefreshBlockhash = Boolean(connection) && requiredSignerCount === 1;
    const decision = await requestApproval(
        {
            origin,
            title,
            lines,
            transaction: true,
            canSaveForLater: canRefreshBlockhash,
            canRefreshBlockhash,
            balanceChanges,
            instructionTree,
            transactionMessage,
            requiredSignerCount,
        },
        connection && canRefreshBlockhash
            ? async () => {
                  const refreshed = deserialize([...(await serialize(transaction))]);
                  const { blockhash } = await connection.getLatestBlockhash('confirmed');
                  replaceRecentBlockhash(refreshed, blockhash);
                  const review = await reviewTransaction(refreshed, rpc, connection);
                  replaceRecentBlockhash(transaction, blockhash);
                  return review;
              }
            : undefined
    );
    if (decision === 'approve') return;
    if (decision === 'save-for-later') {
        if (!connection) throw new Error('Saving transactions is unavailable in Sign Only mode');
        if (requiredSignerCount > 1) {
            throw new Error('Transactions requiring multiple signers cannot be saved for later');
        }
        await saveTransaction(getSignerAddress(keypair).toBase58(), rpc.id, {
            origin,
            title,
            lines,
            balanceChanges,
            instructionTree,
            transaction: [...(await serialize(transaction))],
            method,
            options,
        });
        throw new Error('Transaction saved for later');
    }
    throw new Error('User cancelled the request');
}

function getOrigin(sender: chrome.runtime.MessageSender): string {
    if (!sender.tab?.url) throw new Error('Requests must come from a browser tab');
    const url = new URL(sender.tab.url);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('Unsupported page origin');
    return url.origin;
}

function printable(value: string): boolean {
    return value.length > 0 && value.length <= 1000 && !/[\u0000-\u0008\u000e-\u001f]/.test(value);
}
