import { Connection, PublicKey, SystemProgram, Transaction } from '@solana/web3.js';
import { requestApproval } from '@/extension/background/approvals';
import { requireActiveRpc, resolveRpcChain } from '@/extension/background/rpc';
import {
    deserialize,
    recentBlockhash,
    replaceRecentBlockhash,
    serialize,
    sign,
    simulateTransactionDetails,
    transactionMessageBase64,
} from '@/extension/background/transactions';
import type { WalletStatus, WalletSummary } from '@/extension/shared/messages';
import { parseSolAmount, validateSolRecipient } from '@/extension/shared/send-sol';
import { clearSigner, type WalletSigner } from '@/extension/shared/signer';
import { getActiveKeypair, getActiveSigner, listKeypairs, type StoredKeypair } from '@/extension/storage/keypairs';
import { getActiveRpc, listRpcs } from '@/extension/storage/rpcs';
import { refreshVaultSession } from '@/extension/storage/vault';

let sendingSol = false;

export async function getKeypair(): Promise<WalletSigner> {
    const keypair = await getActiveSigner();
    if (!keypair) throw new Error('Add a keypair before connecting to Paranoid');
    return keypair;
}

function toWalletSummary(stored: StoredKeypair): WalletSummary {
    return {
        name: stored.name,
        label: stored.label ?? stored.name,
        publicKey: stored.publicKey,
        type: stored.type ?? 'imported',
    };
}

export async function getWalletStatus(): Promise<WalletStatus> {
    await refreshVaultSession();
    const [stored, active, rpcs, activeRpc] = await Promise.all([
        listKeypairs(),
        getActiveKeypair(),
        listRpcs(),
        getActiveRpc().catch(() => null),
    ]);
    const activeRpcSummary = activeRpc && {
        id: activeRpc.id,
        name: activeRpc.name,
        kind: activeRpc.kind,
        chain: activeRpc.chain,
        explorerMainnet: activeRpc.explorerMainnet,
        url: activeRpc.url,
    };
    if (active) {
        const publicKey = active.publicKey;
        return {
            active: toWalletSummary(active),
            wallets: stored.map(toWalletSummary),
            activeRpc: activeRpcSummary,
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
        activeRpc: activeRpcSummary,
        rpcs,
        balance: null,
    };
}

export async function sendSol(request: {
    recipient: unknown;
    amount: unknown;
    publicKey: unknown;
    rpcId: unknown;
}): Promise<{ signature: string }> {
    if (sendingSol) throw new Error('A Send SOL request is already in progress');
    sendingSol = true;
    let signer: WalletSigner | null = null;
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
        if ((await resolveRpcChain(rpc.url, rpc.kind)) !== rpc.chain) {
            throw new Error('The active RPC changed clusters');
        }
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
        if ((await resolveRpcChain(rpc.url, rpc.kind)) !== rpc.chain) {
            throw new Error('The active RPC changed clusters');
        }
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
        await sign(transaction, signer);
        const signature = await connection.sendRawTransaction(transaction.serialize(), {
            skipPreflight: false,
            preflightCommitment: 'confirmed',
        });
        return { signature };
    } finally {
        clearSigner(signer);
        sendingSol = false;
    }
}
