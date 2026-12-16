import {
    Connection,
    Keypair,
    PublicKey,
    SystemProgram,
    Transaction,
    VersionedTransaction,
    type ParsedInnerInstruction,
    type SendOptions,
} from '@solana/web3.js';
import bs58 from 'bs58';
import nacl from 'tweetnacl';
import { validateSolRecipient, parseSolAmount } from '@/extension/send-sol';
import type {
    ApprovalDecision,
    ApprovalDetails,
    InstructionTreeNode,
    ProviderRequest,
    SavedTransactionSummary,
    SolBalanceChange,
    TransactionHistoryDetails,
    TransactionHistoryPage,
    TransactionReview,
} from '@/extension/messages';
import type { SolanaChain } from '@/lib/solana';
import { deserializeTransaction } from '@/lib/solana';
import { V1Transaction } from '@/lib/transaction-v1';
import {
    addKeypair,
    addRpc,
    getActiveKeypair,
    getActiveRpc,
    getActiveSigner,
    getRpc,
    getVaultStatus,
    listKeypairs,
    listRpcs,
    removeKeypair,
    removeRpc,
    refreshVaultSession,
    renameKeypair,
    selectKeypair,
    selectRpc,
    setRpcExplorerMainnet,
    setupVault,
    unlockVault,
    updateRpc,
    type ActiveRpc,
} from '@/extension/keypairs';
import {
    claimSavedTransaction,
    completeSavedTransaction,
    setSavedTransactionPinned,
    saveTransaction,
    saveTransactions,
    listSavedTransactions,
    moveSavedTransactionToTop,
    refreshSavedTransaction,
    releaseSavedTransaction,
    removeSavedTransaction,
    type SavedTransaction,
    type SavedTransactionMethod,
} from '@/extension/saved-transactions';
import {
    hasStoredTransaction,
    listTransactionHistory,
    storeTransactionHistory,
    toTransactionHistoryItem,
} from '@/extension/transaction-history';

type PendingApproval = {
    details: ApprovalDetails;
    resolve: (decision: ApprovalDecision) => void;
    refreshBlockhash?: () => Promise<Partial<Omit<ApprovalDetails, 'id'>>>;
    refreshInFlight?: Promise<ApprovalDetails>;
};

const pendingApprovals = new Map<string, PendingApproval>();
const approvalWindows = new Map<number, string>();
let sendingSol = false;
const MAINNET_GENESIS_HASH = '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp';
const DEVNET_GENESIS_HASH = 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG';
const TESTNET_GENESIS_HASH = '4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY';

export function setupBackground(): void {
    const fileSelections = new Map<number, File>();

    chrome.windows.onRemoved.addListener((windowId) => {
        const id = approvalWindows.get(windowId);
        if (!id) return;
        approvalWindows.delete(windowId);
        const pending = pendingApprovals.get(id);
        if (pending) {
            pendingApprovals.delete(id);
            pending.resolve('cancel');
        }
    });

    chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
        if (message?.type === 'wallet:file-selected' || message?.type === 'wallet:resume-file') {
            const { windowId, file } = message;
            if (
                !isExtensionPage(sender) ||
                sender.url !== chrome.runtime.getURL('popup.html') ||
                !Number.isInteger(windowId)
            ) {
                sendResponse(null);
                return;
            }
            if (message.type === 'wallet:resume-file') {
                const selection = fileSelections.get(windowId);
                fileSelections.delete(windowId);
                sendResponse(selection ?? null);
                return;
            }
            if (file instanceof File) {
                fileSelections.set(windowId, file);
                // Give the native chooser time to return focus. Only reopen if this popup disappeared.
                setTimeout(async () => {
                    if (fileSelections.get(windowId) !== file) return;
                    const contexts = await chrome.runtime
                        .getContexts({ contextTypes: [chrome.runtime.ContextType.POPUP] })
                        .catch(() => null);
                    if (fileSelections.get(windowId) !== file) return;
                    if (!contexts || contexts.length) {
                        fileSelections.delete(windowId);
                        return;
                    }
                    void chrome.action.openPopup({ windowId }).catch(() => undefined);
                }, 250);
                setTimeout(() => {
                    if (fileSelections.get(windowId) === file) fileSelections.delete(windowId);
                }, 5000);
            }
            sendResponse(null);
            return;
        }

        if (message?.type === 'provider-request') {
            handleProviderRequest(message.request, sender)
                .then(sendResponse)
                .catch((error) => sendResponse({ __error: error instanceof Error ? error.message : String(error) }));
            return true;
        }

        if (message?.type === 'approval:get') {
            if (!isApprovalPage(sender)) {
                sendResponse({ __error: 'Approvals are only available from Paranoid' });
                return;
            }
            sendResponse(pendingApprovals.get(message.id)?.details || null);
            return;
        }

        if (message?.type === 'approval:refresh-blockhash') {
            if (!isApprovalPage(sender)) {
                sendResponse({ __error: 'Approvals are only available from Paranoid' });
                return;
            }
            refreshPendingApprovalBlockhash(message.id)
                .then(sendResponse)
                .catch((error) => sendResponse({ __error: error instanceof Error ? error.message : String(error) }));
            return true;
        }

        if (message?.type === 'approval:resolve') {
            if (!isApprovalPage(sender)) {
                sendResponse({ __error: 'Approvals are only available from Paranoid' });
                return;
            }
            const decision =
                message.decision === 'save-for-later' || message.decision === 'cancel' || message.decision === 'approve'
                    ? message.decision
                    : message.approved
                      ? 'approve'
                      : 'cancel';
            resolvePendingApproval(message.id, decision)
                .then(() => sendResponse(true))
                .catch((error) => sendResponse({ __error: error instanceof Error ? error.message : String(error) }));
            return true;
        }

        if (message?.type === 'wallet:send-sol') {
            if (!isExtensionPage(sender)) {
                sendResponse({ __error: 'Wallet management is only available from Paranoid' });
                return;
            }
            sendSol(message)
                .then(sendResponse)
                .catch((error) => sendResponse({ __error: error instanceof Error ? error.message : String(error) }));
            return true;
        }

        if (message?.type === 'wallet:status') {
            if (!isExtensionPage(sender)) {
                sendResponse({ __error: 'Wallet management is only available from Paranoid' });
                return;
            }
            getWalletStatus()
                .then(sendResponse)
                .catch((error) => sendResponse({ __error: error instanceof Error ? error.message : String(error) }));
            return true;
        }

        if (message?.type === 'wallet:vault-status') {
            if (!isExtensionPage(sender)) {
                sendResponse({ __error: 'Wallet management is only available from Paranoid' });
                return;
            }
            getVaultStatus()
                .then(sendResponse)
                .catch((error) => sendResponse({ __error: error instanceof Error ? error.message : String(error) }));
            return true;
        }

        if (message?.type === 'wallet:activity') {
            if (!isExtensionPage(sender)) {
                sendResponse({ __error: 'Wallet management is only available from Paranoid' });
                return;
            }
            refreshVaultSession()
                .then(() => sendResponse(true))
                .catch((error) => sendResponse({ __error: error instanceof Error ? error.message : String(error) }));
            return true;
        }

        if (message?.type === 'wallet:keepalive') {
            if (!isExtensionPage(sender)) {
                sendResponse({ __error: 'Wallet management is only available from Paranoid' });
                return;
            }
            sendResponse(true);
            return;
        }

        if (message?.type === 'wallet:setup-vault' || message?.type === 'wallet:unlock') {
            if (!isExtensionPage(sender)) {
                sendResponse({ __error: 'Wallet management is only available from Paranoid' });
                return;
            }
            const operation =
                message.type === 'wallet:setup-vault' ? setupVault(message.password) : unlockVault(message.password);
            operation
                .then(() => sendResponse(true))
                .catch((error) => sendResponse({ __error: error instanceof Error ? error.message : String(error) }));
            return true;
        }

        if (message?.type === 'wallet:import') {
            if (!isExtensionPage(sender)) {
                sendResponse({ __error: 'Wallet management is only available from Paranoid' });
                return;
            }
            const secretKey = new Uint8Array(message.secretKey);
            addKeypair(secretKey)
                .then(({ name, publicKey }) => sendResponse({ name, publicKey }))
                .catch((error) => sendResponse({ __error: error instanceof Error ? error.message : String(error) }))
                .finally(() => secretKey.fill(0));
            return true;
        }

        if (message?.type === 'wallet:select') {
            if (!isExtensionPage(sender)) {
                sendResponse({ __error: 'Wallet management is only available from Paranoid' });
                return;
            }
            selectKeypair(message.name)
                .then(() => sendResponse(true))
                .catch((error) => sendResponse({ __error: error instanceof Error ? error.message : String(error) }));
            return true;
        }

        if (message?.type === 'wallet:rename') {
            if (!isExtensionPage(sender)) {
                sendResponse({ __error: 'Wallet management is only available from Paranoid' });
                return;
            }
            renameKeypair(message.name, message.label)
                .then(() => sendResponse(true))
                .catch((error) => sendResponse({ __error: error instanceof Error ? error.message : String(error) }));
            return true;
        }

        if (message?.type === 'wallet:remove') {
            if (!isExtensionPage(sender)) {
                sendResponse({ __error: 'Wallet management is only available from Paranoid' });
                return;
            }
            removeKeypair(message.name)
                .then(() => sendResponse(true))
                .catch((error) => sendResponse({ __error: error instanceof Error ? error.message : String(error) }));
            return true;
        }

        if (message?.type === 'wallet:add-rpc') {
            if (!isExtensionPage(sender)) {
                sendResponse({ __error: 'Wallet management is only available from Paranoid' });
                return;
            }
            resolveRpcChain(message.url)
                .then((chain) => addRpc(message.url, chain))
                .then(sendResponse)
                .catch((error) => sendResponse({ __error: error instanceof Error ? error.message : String(error) }));
            return true;
        }

        if (message?.type === 'wallet:select-rpc') {
            if (!isExtensionPage(sender)) {
                sendResponse({ __error: 'Wallet management is only available from Paranoid' });
                return;
            }
            selectRpc(message.id)
                .then(() => sendResponse(true))
                .catch((error) => sendResponse({ __error: error instanceof Error ? error.message : String(error) }));
            return true;
        }

        if (message?.type === 'wallet:get-rpc') {
            if (!isExtensionPage(sender)) {
                sendResponse({ __error: 'Wallet management is only available from Paranoid' });
                return;
            }
            getRpc(message.id)
                .then(sendResponse)
                .catch((error) => sendResponse({ __error: error instanceof Error ? error.message : String(error) }));
            return true;
        }

        if (message?.type === 'wallet:update-rpc') {
            if (!isExtensionPage(sender)) {
                sendResponse({ __error: 'Wallet management is only available from Paranoid' });
                return;
            }
            if (typeof message.explorerMainnet !== 'boolean') {
                sendResponse({ __error: 'Explorer mainnet preference must be a boolean' });
                return;
            }
            resolveRpcChain(message.url)
                .then((chain) => updateRpc(message.id, message.label, message.url, chain, message.explorerMainnet))
                .then(() => sendResponse(true))
                .catch((error) => sendResponse({ __error: error instanceof Error ? error.message : String(error) }));
            return true;
        }

        if (message?.type === 'wallet:set-rpc-explorer-mainnet') {
            if (!isExtensionPage(sender)) {
                sendResponse({ __error: 'Wallet management is only available from Paranoid' });
                return;
            }
            if (typeof message.explorerMainnet !== 'boolean') {
                sendResponse({ __error: 'Explorer mainnet preference must be a boolean' });
                return;
            }
            setRpcExplorerMainnet(message.id, message.explorerMainnet)
                .then(() => sendResponse(true))
                .catch((error) => sendResponse({ __error: error instanceof Error ? error.message : String(error) }));
            return true;
        }

        if (message?.type === 'wallet:remove-rpc') {
            if (!isExtensionPage(sender)) {
                sendResponse({ __error: 'Wallet management is only available from Paranoid' });
                return;
            }
            removeRpc(message.id)
                .then(() => sendResponse(true))
                .catch((error) => sendResponse({ __error: error instanceof Error ? error.message : String(error) }));
            return true;
        }

        if (message?.type === 'saved-transactions:list') {
            if (!isExtensionPage(sender)) {
                sendResponse({ __error: 'Saved transactions are only available from Paranoid' });
                return;
            }
            getActiveSavedTransactionSummaries()
                .then(sendResponse)
                .catch((error) => sendResponse({ __error: error instanceof Error ? error.message : String(error) }));
            return true;
        }

        if (message?.type === 'history:list') {
            if (!isExtensionPage(sender)) {
                sendResponse({ __error: 'Transaction history is only available from Paranoid' });
                return;
            }
            getActiveTransactionHistory(typeof message.before === 'string' ? message.before : undefined)
                .then(sendResponse)
                .catch((error) => sendResponse({ __error: error instanceof Error ? error.message : String(error) }));
            return true;
        }

        if (message?.type === 'history:get') {
            if (!isExtensionPage(sender)) {
                sendResponse({ __error: 'Transaction history is only available from Paranoid' });
                return;
            }
            getActiveTransactionHistoryDetails(message.signature)
                .then(sendResponse)
                .catch((error) => sendResponse({ __error: error instanceof Error ? error.message : String(error) }));
            return true;
        }

        if (message?.type === 'saved-transactions:get') {
            if (!isExtensionPage(sender)) {
                sendResponse({ __error: 'Saved transactions are only available from Paranoid' });
                return;
            }
            getActiveSavedTransactionSummary(message.id)
                .then(sendResponse)
                .catch((error) => sendResponse({ __error: error instanceof Error ? error.message : String(error) }));
            return true;
        }

        if (message?.type === 'saved-transactions:sign') {
            if (!isExtensionPage(sender)) {
                sendResponse({ __error: 'Saved transactions are only available from Paranoid' });
                return;
            }
            signSavedTransaction(message.id)
                .then(sendResponse)
                .catch((error) => sendResponse({ __error: error instanceof Error ? error.message : String(error) }));
            return true;
        }

        if (message?.type === 'saved-transactions:save-for-later') {
            if (!isExtensionPage(sender)) {
                sendResponse({ __error: 'Saved transactions are only available from Paranoid' });
                return;
            }
            moveActiveSavedTransactionToTop(message.id)
                .then(() => sendResponse(true))
                .catch((error) => sendResponse({ __error: error instanceof Error ? error.message : String(error) }));
            return true;
        }

        if (message?.type === 'saved-transactions:refresh-blockhash') {
            if (!isExtensionPage(sender)) {
                sendResponse({ __error: 'Saved transactions are only available from Paranoid' });
                return;
            }
            refreshActiveSavedTransactionBlockhash(message.id)
                .then(() => sendResponse(true))
                .catch((error) => sendResponse({ __error: error instanceof Error ? error.message : String(error) }));
            return true;
        }

        if (message?.type === 'saved-transactions:set-pinned') {
            if (!isExtensionPage(sender)) {
                sendResponse({ __error: 'Saved transactions are only available from Paranoid' });
                return;
            }
            setActiveSavedTransactionPinned(message.id, message.pinned)
                .then(() => sendResponse(true))
                .catch((error) => sendResponse({ __error: error instanceof Error ? error.message : String(error) }));
            return true;
        }

        if (message?.type === 'saved-transactions:remove') {
            if (!isExtensionPage(sender)) {
                sendResponse({ __error: 'Saved transactions are only available from Paranoid' });
                return;
            }
            removeActiveSavedTransaction(message.id)
                .then(() => sendResponse(true))
                .catch((error) => sendResponse({ __error: error instanceof Error ? error.message : String(error) }));
            return true;
        }
    });
}

function isApprovalPage(sender: chrome.runtime.MessageSender): boolean {
    // Approval popup windows have a tab, unlike the toolbar popup.
    return (
        isExtensionPage(sender) ||
        (sender.id === chrome.runtime.id && sender.url?.split(/[?#]/)[0] === chrome.runtime.getURL('approval.html'))
    );
}

function isExtensionPage(sender: chrome.runtime.MessageSender): boolean {
    return sender.id === chrome.runtime.id && !sender.tab && Boolean(sender.url?.startsWith(chrome.runtime.getURL('')));
}

async function sendSol(request: {
    recipient: unknown;
    amount: unknown;
    publicKey: unknown;
    rpcId: unknown;
}): Promise<{ signature: string }> {
    if (sendingSol) throw new Error('A Send SOL request is already in progress');
    sendingSol = true;
    let signer: Keypair | null = null;
    try {
        const recipient = validateSolRecipient(request.recipient);
        const lamports = parseSolAmount(request.amount);
        const [account, activeRpc] = await Promise.all([getActiveKeypair(), requireActiveRpc()]);
        if (!account || account.publicKey !== request.publicKey) {
            throw new Error('The active account changed. Review Send SOL again');
        }
        if (!activeRpc.chain) throw new Error('Select an RPC to send SOL');
        if (activeRpc.id !== request.rpcId) throw new Error('The active RPC changed. Review Send SOL again');
        const publicKey = account.publicKey;
        const rpc = { ...activeRpc };
        if ((await resolveRpcChain(rpc.url, rpc.kind)) !== rpc.chain)
            throw new Error('The active RPC changed clusters');
        const connection = new Connection(rpc.url, 'confirmed');
        const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash('confirmed');
        const transaction = new Transaction({
            feePayer: new PublicKey(publicKey),
            blockhash,
            lastValidBlockHeight,
        }).add(SystemProgram.transfer({ fromPubkey: new PublicKey(publicKey), toPubkey: recipient, lamports }));
        // Simulation checks transfer funds and fees without obtaining a signer.
        const details = await simulateTransactionDetails(connection, transaction);
        const amount = `${lamports / 1_000_000_000n}.${(lamports % 1_000_000_000n).toString().padStart(9, '0')}`;
        const approvalLines = [
            `Recipient: ${recipient.toBase58()}`,
            `Amount: ${amount} SOL`,
            `Fee payer: ${publicKey}`,
            `RPC: ${rpc.name}`,
        ];
        const decision = await requestApproval(
            {
                origin: chrome.runtime.getURL(''),
                title: 'Send SOL',
                lines: approvalLines,
                ...details,
                transactionMessage: transactionMessageBase64(transaction),
                transaction: true,
                canSaveForLater: false,
                canRefreshBlockhash: true,
            },
            async () => {
                const refreshed = deserialize([...serialize(transaction)]);
                const { blockhash: refreshedBlockhash } = await connection.getLatestBlockhash('confirmed');
                replaceRecentBlockhash(refreshed, refreshedBlockhash);
                const refreshedDetails = await simulateTransactionDetails(connection, refreshed);
                replaceRecentBlockhash(transaction, refreshedBlockhash);
                return {
                    lines: approvalLines,
                    ...refreshedDetails,
                    transactionMessage: transactionMessageBase64(refreshed),
                };
            }
        );
        if (decision !== 'approve') throw new Error('User cancelled the request');
        if ((await resolveRpcChain(rpc.url, rpc.kind)) !== rpc.chain)
            throw new Error('The active RPC changed clusters');
        if (!(await connection.isBlockhashValid(recentBlockhash(transaction), { commitment: 'confirmed' })).value) {
            throw new Error('Send SOL transaction expired. Review and approve a new request');
        }
        const [currentAccount, currentRpc] = await Promise.all([getActiveKeypair(), getActiveRpc()]);
        if (currentAccount?.publicKey !== publicKey) throw new Error('The active account changed before signing');
        if (currentRpc?.id !== rpc.id || currentRpc.url !== rpc.url || currentRpc.chain !== rpc.chain) {
            throw new Error('The active RPC changed before signing');
        }
        signer = await getKeypair();
        if (signer.publicKey.toBase58() !== publicKey) throw new Error('The active account changed before signing');
        transaction.partialSign(signer);
        const signature = await connection.sendRawTransaction(transaction.serialize(), {
            skipPreflight: false,
            preflightCommitment: 'confirmed',
        });
        return { signature };
    } finally {
        signer?.secretKey.fill(0);
        sendingSol = false;
    }
}

async function handleProviderRequest(request: ProviderRequest, sender: chrome.runtime.MessageSender): Promise<unknown> {
    const origin = getOrigin(sender);
    const keypair = await getKeypair();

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
                        `Account: ${keypair.publicKey.toBase58()}`,
                        `Network: ${rpc.chain ? `Solana ${rpc.name}` : 'Sign Only (any cluster)'}`,
                    ]);
                    await trust(origin);
                }
                return keypair.publicKey.toBase58();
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
                return Array.from(nacl.sign.detached(message, keypair.secretKey));
            }
            case 'signTransaction': {
                await requireTrusted(origin);
                const bytes = (request.params as { transaction: number[] }).transaction;
                const transaction = deserialize(bytes);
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
                return Array.from(serialize(transaction));
            }
            case 'signAllTransactions': {
                await requireTrusted(origin);
                const bytes = (request.params as { transactions: number[][] }).transactions;
                const transactions = bytes.map(deserialize);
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
                              const refreshedTransactions = transactions.map((transaction) => {
                                  const refreshed = deserialize([...serialize(transaction)]);
                                  replaceRecentBlockhash(refreshed, blockhash);
                                  return refreshed;
                              });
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
                    await saveTransactions(
                        keypair.publicKey.toBase58(),
                        rpc.id,
                        reviews.map((review, index) => ({
                            origin,
                            title: review.title,
                            lines: review.lines,
                            balanceChanges: review.balanceChanges,
                            instructionTree: review.instructionTree,
                            transaction: [...serialize(transactions[index]!)],
                            method: 'signTransaction',
                        }))
                    );
                    throw new Error('Transactions saved for later');
                }
                if (decision !== 'approve') throw new Error('User cancelled the request');
                for (const transaction of transactions) await sign(transaction, keypair);
                return transactions.map((transaction) => Array.from(serialize(transaction)));
            }
            case 'signAndSendTransaction': {
                if (!connection) throw new Error('Select an RPC to sign and send transactions');
                await requireTrusted(origin);
                const { transaction: bytes, options } = request.params as {
                    transaction: number[];
                    options?: SendOptions;
                };
                const transaction = deserialize(bytes);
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
                const signature = await connection.sendRawTransaction(serialize(transaction), options);
                return { signature };
            }
        }
    } finally {
        keypair.secretKey.fill(0);
    }
}

function getOrigin(sender: chrome.runtime.MessageSender): string {
    if (!sender.tab?.url) throw new Error('Requests must come from a browser tab');
    const url = new URL(sender.tab.url);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('Unsupported page origin');
    return url.origin;
}

async function getKeypair(): Promise<Keypair> {
    const keypair = await getActiveSigner();
    if (!keypair) throw new Error('Add a keypair before connecting to Paranoid');
    return keypair;
}

async function requireActiveRpc() {
    const rpc = await getActiveRpc();
    if (!rpc) throw new Error('Add an RPC before connecting to Paranoid');
    return rpc;
}

export function validateRequestedChain(request: ProviderRequest, rpcChain: SolanaChain | null): void {
    if (rpcChain === null) {
        if (request.method === 'signAndSendTransaction') {
            throw new Error('Select an RPC to sign and send transactions');
        }
        return;
    }
    if (request.method === 'connect' || request.method === 'disconnect') return;
    const chain = (request.params as { chain?: SolanaChain } | undefined)?.chain;
    if (!chain) return;
    if (chain !== rpcChain) throw new Error(`The dapp requested ${chain}, but the active RPC uses ${rpcChain}`);
}

export async function resolveRpcChain(url: string, kind: ActiveRpc['kind'] = 'custom'): Promise<SolanaChain> {
    const genesisHash = await new Connection(url, 'confirmed').getGenesisHash();
    if (genesisHash === MAINNET_GENESIS_HASH) return 'solana:mainnet';
    if (genesisHash === DEVNET_GENESIS_HASH) return 'solana:devnet';
    if (genesisHash === TESTNET_GENESIS_HASH) return 'solana:testnet';
    // Custom endpoints may be mainnet forks with their own genesis hash.
    // Only the explicitly selected built-in Localnet profile defaults to localnet.
    return kind === 'localnet' ? 'solana:localnet' : 'solana:mainnet';
}

async function getWalletStatus() {
    await refreshVaultSession();
    const [stored, active, rpcs, activeRpc] = await Promise.all([
        listKeypairs(),
        getActiveKeypair(),
        listRpcs(),
        getActiveRpc().catch(() => null),
    ]);
    if (active) {
        const publicKey = active.publicKey;
        return {
            active: { name: active.name, label: active.label ?? active.name, publicKey: active.publicKey },
            wallets: stored.map(({ name, label, publicKey }) => ({ name, label: label ?? name, publicKey })),
            activeRpc: activeRpc && {
                id: activeRpc.id,
                name: activeRpc.name,
                kind: activeRpc.kind,
                chain: activeRpc.chain,
                explorerMainnet: activeRpc.explorerMainnet,
                url: activeRpc.url,
            },
            rpcs,
            balance: activeRpc?.chain
                ? await new Connection(activeRpc.url, 'confirmed')
                      .getBalance(new PublicKey(publicKey))
                      .catch(() => null)
                : null,
        };
    }
    return {
        active: null,
        wallets: [],
        activeRpc: activeRpc && {
            id: activeRpc.id,
            name: activeRpc.name,
            kind: activeRpc.kind,
            chain: activeRpc.chain,
            explorerMainnet: activeRpc.explorerMainnet,
            url: activeRpc.url,
        },
        rpcs,
        balance: null,
    };
}

async function isTrusted(origin: string): Promise<boolean> {
    const { trustedOrigins = [] } = await chrome.storage.local.get('trustedOrigins');
    return (trustedOrigins as string[]).includes(origin);
}

async function trust(origin: string): Promise<void> {
    const { trustedOrigins = [] } = await chrome.storage.local.get('trustedOrigins');
    await chrome.storage.local.set({ trustedOrigins: [...new Set([...(trustedOrigins as string[]), origin])] });
}

async function untrust(origin: string): Promise<void> {
    const { trustedOrigins = [] } = await chrome.storage.local.get('trustedOrigins');
    await chrome.storage.local.set({ trustedOrigins: (trustedOrigins as string[]).filter((item) => item !== origin) });
}

async function requireTrusted(origin: string): Promise<void> {
    if (!(await isTrusted(origin))) throw new Error('Connect this site before requesting a signature');
}

async function requireApproval(origin: string, title: string, lines: string[]): Promise<void> {
    const id = crypto.randomUUID();
    const decision = new Promise<ApprovalDecision>((resolve) => {
        pendingApprovals.set(id, { details: { id, origin, title, lines }, resolve });
    });
    const approvalWindow = await chrome.windows.create({
        url: chrome.runtime.getURL(`approval.html?id=${encodeURIComponent(id)}`),
        type: 'popup',
        width: 420,
        height: 560,
        focused: true,
    });
    if (approvalWindow.id !== undefined) approvalWindows.set(approvalWindow.id, id);
    if ((await decision) !== 'approve') throw new Error('User rejected the request');
}

async function approveOrSaveTransactionForLater(
    origin: string,
    transaction: Transaction | VersionedTransaction,
    method: SavedTransactionMethod,
    options: SendOptions | undefined,
    keypair: Keypair,
    rpc: Awaited<ReturnType<typeof requireActiveRpc>>,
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
                  const refreshed = deserialize([...serialize(transaction)]);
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
        await saveTransaction(keypair.publicKey.toBase58(), rpc.id, {
            origin,
            title,
            lines,
            balanceChanges,
            instructionTree,
            transaction: [...serialize(transaction)],
            method,
            options,
        });
        throw new Error('Transaction saved for later');
    }
    throw new Error('User cancelled the request');
}

async function reviewTransaction(
    transaction: Transaction | VersionedTransaction,
    rpc: Awaited<ReturnType<typeof requireActiveRpc>>,
    connection: Connection | null,
    simulate = true
): Promise<Omit<TransactionReview, 'title'>> {
    const lines = transactionLines(transaction, rpc.name);
    if (!connection) lines.push('Sign Only: cluster is not checked. Transaction is not simulated or broadcast.');
    else if (!simulate) lines.push('Batch signing: transactions are not simulated.');
    const details =
        connection && simulate
            ? await simulateTransactionDetails(connection, transaction)
            : {
                  instructionTree: buildInstructionTree(
                      transaction,
                      'version' in transaction
                          ? transaction.message.staticAccountKeys
                          : transaction.compileMessage().accountKeys,
                      []
                  ),
              };
    return {
        lines,
        ...details,
        transactionMessage: transactionMessageBase64(transaction),
        requiredSignerCount: requiredSignerCount(transaction),
    };
}

export function transactionLines(transaction: Transaction | VersionedTransaction, rpcName: string): string[] {
    const lines = [`Network: Solana ${rpcName}`];
    if ('version' in transaction) {
        lines.push(`Version: ${transaction.version}`);
        if (transaction instanceof V1Transaction) {
            const config = transaction.config;
            lines.push(
                `Compute unit limit: ${config.computeUnitLimit ?? 0} CU`,
                `Loaded accounts data size limit: ${config.loadedAccountsDataSizeLimit ?? 0} bytes`,
                `Heap size: ${config.heapSize ?? 32768} bytes`,
                `Priority fee (total): ${config.priorityFeeLamports ?? 0n} lamports`,
                'V1 resources come from the message config. ComputeBudget instructions have no effect.'
            );
        }
        lines.push(`Instructions: ${transaction.message.compiledInstructions.length}`);
        for (const instruction of transaction.message.compiledInstructions) {
            lines.push(
                `Program: ${transaction.message.staticAccountKeys[instruction.programIdIndex]?.toBase58() || 'lookup table'}`
            );
        }
    } else {
        lines.push('Version: legacy');
        lines.push(`Instructions: ${transaction.instructions.length}`);
        transaction.instructions.forEach((instruction) => lines.push(`Program: ${instruction.programId.toBase58()}`));
    }
    return lines;
}

async function simulateTransactionDetails(
    connection: Connection,
    transaction: Transaction | VersionedTransaction
): Promise<{ balanceChanges: SolBalanceChange[]; instructionTree: InstructionTreeNode[] }> {
    const accountKeys = await transactionAccountKeys(connection, transaction);
    const addresses = accountKeys.map((key) => key.toBase58());
    const simulatedTransaction =
        transaction instanceof VersionedTransaction
            ? transaction
            : new VersionedTransaction(transaction.compileMessage());
    const [before, simulation] = await Promise.all([
        connection.getMultipleAccountsInfo(accountKeys, 'confirmed'),
        connection.simulateTransaction(simulatedTransaction, {
            commitment: 'confirmed',
            sigVerify: false,
            innerInstructions: true,
            accounts: { encoding: 'base64', addresses },
        }),
    ]);
    if (simulation.value.err) throw new Error(`Simulation failed: ${JSON.stringify(simulation.value.err)}`);
    if (!simulation.value.accounts) throw new Error('Simulation did not return account balances');
    return {
        balanceChanges: calculateSolBalanceChanges(
            addresses,
            before.map((account) => account?.lamports ?? null),
            simulation.value.accounts.map((account) => account?.lamports ?? null)
        ),
        instructionTree: buildInstructionTree(transaction, accountKeys, simulation.value.innerInstructions ?? []),
    };
}

export function buildInstructionTree(
    transaction: Transaction | VersionedTransaction,
    accountKeys: PublicKey[],
    innerInstructionGroups: TransactionInnerInstructionGroup[]
): InstructionTreeNode[] {
    const innerByOuterIndex = new Map(innerInstructionGroups.map((group) => [group.index, group.instructions]));
    const outerInstructions =
        transaction instanceof VersionedTransaction
            ? transaction.message.compiledInstructions.map((instruction) => ({
                  programId: accountKeys[instruction.programIdIndex]?.toBase58() ?? 'Unknown',
                  data: [...instruction.data],
              }))
            : transaction.instructions.map((instruction) => ({
                  programId: instruction.programId.toBase58(),
                  data: [...instruction.data],
              }));

    return outerInstructions.map((instruction, index) => ({
        ...instruction,
        innerInstructions: (innerByOuterIndex.get(index) ?? []).map((innerInstruction) => ({
            programId:
                'programId' in innerInstruction
                    ? innerInstruction.programId.toBase58()
                    : (accountKeys[innerInstruction.programIdIndex]?.toBase58() ?? 'Unknown'),
            data: 'data' in innerInstruction ? [...bs58.decode(innerInstruction.data)] : [],
            instructionName:
                'parsed' in innerInstruction && typeof innerInstruction.parsed?.type === 'string'
                    ? formatInstructionName(innerInstruction.parsed.type)
                    : undefined,
            innerInstructions: [],
        })),
    }));
}

type TransactionInnerInstruction =
    ParsedInnerInstruction['instructions'][number] | { programIdIndex: number; data: string };

type TransactionInnerInstructionGroup = {
    index: number;
    instructions: TransactionInnerInstruction[];
};

function formatInstructionName(value: string): string {
    return value.charAt(0).toUpperCase() + value.slice(1);
}

async function transactionAccountKeys(
    connection: Connection,
    transaction: Transaction | VersionedTransaction
): Promise<PublicKey[]> {
    if (!('version' in transaction)) return transaction.compileMessage().accountKeys;
    const lookupTables = await Promise.all(
        transaction.message.addressTableLookups.map(async ({ accountKey }) => {
            const { value } = await connection.getAddressLookupTable(accountKey, { commitment: 'confirmed' });
            if (!value) throw new Error(`Address lookup table not found: ${accountKey.toBase58()}`);
            return value;
        })
    );
    return transaction.message.getAccountKeys({ addressLookupTableAccounts: lookupTables }).keySegments().flat();
}

export function calculateSolBalanceChanges(
    addresses: string[],
    beforeLamports: Array<number | null>,
    afterLamports: Array<number | null>
): SolBalanceChange[] {
    if (addresses.length !== beforeLamports.length || addresses.length !== afterLamports.length) {
        throw new Error('Simulation returned an unexpected number of accounts');
    }
    return addresses.map((address, index) => ({
        address,
        lamports: (afterLamports[index] ?? 0) - (beforeLamports[index] ?? 0),
    }));
}

async function requestApproval(
    details: Omit<ApprovalDetails, 'id'>,
    refreshBlockhash?: PendingApproval['refreshBlockhash']
): Promise<ApprovalDecision> {
    const id = crypto.randomUUID();
    const decision = new Promise<ApprovalDecision>((resolve) => {
        pendingApprovals.set(id, { details: { ...details, id }, resolve, refreshBlockhash });
    });
    const approvalWindow = await chrome.windows.create({
        url: chrome.runtime.getURL(`approval.html?id=${encodeURIComponent(id)}`),
        type: 'popup',
        width: 420,
        height: 560,
        focused: true,
    });
    if (approvalWindow.id !== undefined) approvalWindows.set(approvalWindow.id, id);
    return decision;
}

async function refreshPendingApprovalBlockhash(id: unknown): Promise<ApprovalDetails> {
    if (typeof id !== 'string' || !id) throw new Error('Approval request is required');
    const pending = pendingApprovals.get(id);
    if (!pending) throw new Error('This request expired');
    if (!pending.refreshBlockhash) throw new Error('Blockhash refresh is unavailable for this request');
    if (pending.refreshInFlight) return pending.refreshInFlight;

    const refresh = pending
        .refreshBlockhash()
        .then((details) => {
            if (pendingApprovals.get(id) !== pending) throw new Error('This request expired');
            pending.details = { ...pending.details, ...details, id };
            return pending.details;
        })
        .finally(() => {
            if (pending.refreshInFlight === refresh) pending.refreshInFlight = undefined;
        });
    pending.refreshInFlight = refresh;
    return refresh;
}

async function resolvePendingApproval(id: unknown, decision: ApprovalDecision): Promise<void> {
    if (typeof id !== 'string' || !id) return;
    const pending = pendingApprovals.get(id);
    if (!pending) return;
    if (pending.refreshInFlight) await pending.refreshInFlight;
    if (pendingApprovals.get(id) !== pending) return;
    pendingApprovals.delete(id);
    pending.resolve(decision);
}

async function getActiveSavedTransactionSummaries(): Promise<SavedTransactionSummary[]> {
    const [keypair, rpc] = await Promise.all([getActiveKeypair(), getActiveRpc()]);
    if (!keypair || !rpc?.chain) return [];
    const transactions = await listSavedTransactions(keypair.publicKey, rpc.id);
    const connection = new Connection(rpc.url, 'confirmed');
    const validityByBlockhash = new Map<string, Promise<boolean>>();
    return Promise.all(
        transactions.map(async (transaction) => {
            const deserialized = deserialize(transaction.transaction);
            const blockhash = recentBlockhash(deserialized);
            let validity = validityByBlockhash.get(blockhash);
            if (!validity) {
                validity = connection.isBlockhashValid(blockhash).then(({ value }) => value);
                validityByBlockhash.set(blockhash, validity);
            }
            return toSavedTransactionSummary(transaction, !(await validity), deserialized);
        })
    );
}

async function getActiveTransactionHistory(before?: string): Promise<TransactionHistoryPage> {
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

async function getActiveTransactionHistoryDetails(signature: string): Promise<TransactionHistoryDetails> {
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

async function getActiveSavedTransactionSummary(id: string): Promise<SavedTransactionSummary> {
    const [keypair, rpc] = await Promise.all([getActiveKeypair(), getActiveRpc()]);
    if (!keypair || !rpc?.chain) throw new Error('Select a keypair and RPC first');
    const savedTransaction = (await listSavedTransactions(keypair.publicKey, rpc.id)).find(
        (transaction) => transaction.id === id
    );
    if (!savedTransaction) throw new Error('Saved transaction not found');

    const transaction = deserialize(savedTransaction.transaction);
    const connection = new Connection(rpc.url, 'confirmed');
    const expiredBlockhash = !(await connection.isBlockhashValid(recentBlockhash(transaction))).value;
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

function requiredSignerCount(transaction: Transaction | VersionedTransaction): number {
    return 'version' in transaction
        ? transaction.message.header.numRequiredSignatures
        : transaction.compileMessage().header.numRequiredSignatures;
}

async function moveActiveSavedTransactionToTop(id: string): Promise<void> {
    const [keypair, rpc] = await Promise.all([getActiveKeypair(), getActiveRpc()]);
    if (!keypair || !rpc?.chain) throw new Error('Select a keypair and RPC first');
    await moveSavedTransactionToTop(keypair.publicKey, rpc.id, id);
}

async function setActiveSavedTransactionPinned(id: string, pinned: boolean): Promise<void> {
    if (typeof pinned !== 'boolean') throw new Error('Invalid pin state');
    const [keypair, rpc] = await Promise.all([getActiveKeypair(), getActiveRpc()]);
    if (!keypair || !rpc?.chain) throw new Error('Select a keypair and RPC first');
    await setSavedTransactionPinned(keypair.publicKey, rpc.id, id, pinned);
}

async function removeActiveSavedTransaction(id: string): Promise<void> {
    const [keypair, rpc] = await Promise.all([getActiveKeypair(), getActiveRpc()]);
    if (!keypair || !rpc?.chain) throw new Error('Select a keypair and RPC first');
    await removeSavedTransaction(keypair.publicKey, rpc.id, id);
}

async function refreshActiveSavedTransactionBlockhash(id: string): Promise<void> {
    const [keypair, rpc] = await Promise.all([getActiveKeypair(), requireActiveRpc()]);
    if (!rpc.chain) throw new Error('Blockhash refresh is unavailable in Sign Only mode');
    if (!keypair) throw new Error('Select a keypair first');
    const transactions = await listSavedTransactions(keypair.publicKey, rpc.id);
    const savedTransaction = transactions.find((transaction) => transaction.id === id);
    if (!savedTransaction) throw new Error('Saved transaction not found');

    const connection = new Connection(rpc.url, 'confirmed');
    const transaction = deserialize(savedTransaction.transaction);
    const { blockhash } = await connection.getLatestBlockhash('confirmed');
    replaceRecentBlockhash(transaction, blockhash);
    await refreshSavedTransaction(keypair.publicKey, rpc.id, id, [...serialize(transaction)]);
}

export function replaceRecentBlockhash(transaction: Transaction | VersionedTransaction, blockhash: string): void {
    if (transaction instanceof V1Transaction) {
        transaction.replaceRecentBlockhash(blockhash);
    } else if ('version' in transaction) {
        transaction.message.recentBlockhash = blockhash;
        transaction.signatures = transaction.signatures.map((signature) => new Uint8Array(signature.length));
    } else {
        transaction.recentBlockhash = blockhash;
        transaction.signatures.forEach((signature) => (signature.signature = null));
    }
}

async function signSavedTransaction(id: string): Promise<{ signature: string }> {
    const [storedKeypair, rpc] = await Promise.all([getActiveKeypair(), requireActiveRpc()]);
    if (!rpc.chain) throw new Error('Saved transactions are unavailable in Sign Only mode');
    if (!storedKeypair) throw new Error('Select a keypair first');
    const savedTransaction = await claimSavedTransaction(storedKeypair.publicKey, rpc.id, id);

    let keypair: Keypair | null = null;
    try {
        validateRequestedChain({ channel: 'paranoid:page', id, method: savedTransaction.method }, rpc.chain);
        keypair = await getKeypair();
        if (keypair.publicKey.toBase58() !== storedKeypair.publicKey) {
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
        await sign(transaction, keypair);
        // Saving ends the original dapp request. The saved action owns submission,
        // including requests originally made through signTransaction/signAllTransactions.
        const connection = new Connection(rpc.url, 'confirmed');
        const simulationTransaction =
            'version' in transaction ? transaction : VersionedTransaction.deserialize(serialize(transaction));
        const simulation = await connection.simulateTransaction(simulationTransaction, {
            commitment: 'confirmed',
            sigVerify: true,
        });
        if (simulation.value.err) throw new Error(`Simulation failed: ${JSON.stringify(simulation.value.err)}`);
        const signature = await connection.sendRawTransaction(serialize(transaction), savedTransaction.options);
        await completeSavedTransaction(storedKeypair.publicKey, rpc.id, id);
        return { signature };
    } catch (error) {
        await releaseSavedTransaction(storedKeypair.publicKey, rpc.id, id).catch(() => undefined);
        throw error;
    } finally {
        keypair?.secretKey.fill(0);
    }
}

function deserialize(bytes: number[]): Transaction | VersionedTransaction {
    return deserializeTransaction(new Uint8Array(bytes));
}

function recentBlockhash(transaction: Transaction | VersionedTransaction): string {
    const blockhash = 'version' in transaction ? transaction.message.recentBlockhash : transaction.recentBlockhash;
    if (!blockhash) throw new Error('Saved transaction does not have a recent blockhash');
    return blockhash;
}

async function sign(transaction: Transaction | VersionedTransaction, keypair: Keypair): Promise<void> {
    if ('version' in transaction) await transaction.sign([keypair]);
    else transaction.partialSign(keypair);
}

function serialize(transaction: Transaction | VersionedTransaction): Uint8Array {
    return 'version' in transaction
        ? transaction.serialize()
        : transaction.serialize({ requireAllSignatures: false, verifySignatures: false });
}

export function transactionMessageBase64(transaction: Transaction | VersionedTransaction): string {
    const message =
        transaction instanceof V1Transaction
            ? transaction.messageBytes
            : 'version' in transaction
              ? transaction.message.serialize()
              : transaction.serializeMessage();
    let binary = '';
    for (const byte of message) binary += String.fromCharCode(byte);
    return btoa(binary);
}

function printable(value: string): boolean {
    return value.length > 0 && value.length <= 1000 && !/[\u0000-\u0008\u000e-\u001f]/.test(value);
}
