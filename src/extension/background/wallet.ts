import { blockhash as toBlockhash } from '@solana/kit';
import { Connection, PublicKey, SystemProgram, Transaction, type TransactionInstruction } from '@solana/web3.js';
import { requestApprovalWithResult } from '@/extension/background/approvals';
import { requireActiveRpc, resolveRpcChain } from '@/extension/background/rpc';
import {
    deserialize,
    recentBlockhash,
    replaceRecentBlockhash,
    serialize,
    sign,
    simulateTransactionDetails,
    transactionMessageBase64,
    transactionMessageBytes,
} from '@/extension/background/transactions';
import { formatSignerScheme } from '@/extension/shared/format';
import type { HardwareSigningRequest, WalletStatus, WalletSummary } from '@/extension/shared/messages';
import { parseSolAmount, validateSolRecipient } from '@/extension/shared/send-sol';
import {
    attachHardwareSignatures,
    clearSigner,
    getSignerAddress,
    isHardwareWalletSigner,
    type WalletSigner,
} from '@/extension/shared/signer';
import { listAddresses, type StoredAccount } from '@/extension/storage/addresses';
import { getActiveKeypair, getActiveSigner } from '@/extension/storage/keypairs';
import { getActiveRpc, listRpcs } from '@/extension/storage/rpcs';
import { refreshVaultSession } from '@/extension/storage/vault';
import { V2Transaction } from '@/lib/transaction-v2';
import { isTypedSignerSchemeId } from '@/lib/typed-signer-schemes';

let submitting = false;

export async function getKeypair(): Promise<WalletSigner> {
    const keypair = await getActiveSigner();
    if (!keypair) throw new Error('Add a keypair before connecting to Paranoid');
    return keypair;
}

function toWalletSummary(stored: StoredAccount): WalletSummary {
    const address = stored.address ?? stored.publicKey;
    return {
        name: stored.name,
        label: stored.label ?? stored.name,
        address,
        publicKey: address,
        scheme: stored.scheme ?? 'ed25519',
        type: stored.type ?? 'imported',
        ...(stored.bump !== undefined ? { bump: stored.bump } : {}),
        ...(stored.signerPublicKeyLength !== undefined ? { signerPublicKeyLength: stored.signerPublicKeyLength } : {}),
        ...(stored.hardware !== undefined ? { hardware: stored.hardware } : {}),
    };
}

export async function getWalletStatus(): Promise<WalletStatus> {
    await refreshVaultSession();
    const [stored, active, rpcs, activeRpc] = await Promise.all([
        listAddresses(),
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
        const accountAddress = active.address ?? active.publicKey;
        const balance = activeRpc?.chain
            ? await new Connection(activeRpc.url, 'confirmed')
                  .getBalance(new PublicKey(accountAddress))
                  .then((lamports) => Number(lamports))
                  .catch(() => null)
            : null;
        return {
            active: toWalletSummary(active),
            wallets: stored.map(toWalletSummary),
            activeRpc: activeRpcSummary,
            rpcs,
            balance,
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

export type WalletContextRequest = { publicKey: unknown; rpcId: unknown };

export async function walletContext(request: WalletContextRequest) {
    const [account, rpc] = await Promise.all([getActiveKeypair(), requireActiveRpc()]);
    const publicKey = account?.address ?? account?.publicKey;
    if (!account || !publicKey || publicKey !== request.publicKey) throw new Error('The active account changed');
    if (!rpc.chain || rpc.kind === 'sign-only') throw new Error('Select an RPC to submit transactions');
    if (rpc.id !== request.rpcId) throw new Error('The active RPC changed');
    if ((await resolveRpcChain(rpc.url, rpc.kind)) !== rpc.chain) throw new Error('The active RPC changed clusters');
    return {
        account,
        rpc,
        publicKey,
        payer: new PublicKey(publicKey),
        connection: new Connection(rpc.url, 'confirmed'),
    };
}

export async function transactionContext(request: WalletContextRequest) {
    const context = await walletContext(request);
    const { blockhash, lastValidBlockHeight } = await context.connection.getLatestBlockhash('confirmed');
    const feePayer = context.payer;
    const build = (instructions: TransactionInstruction[], loadedAccountsDataSizeLimit = 64 * 1024) =>
        isTypedSignerSchemeId(context.account.scheme)
            ? V2Transaction.create({
                  feePayer,
                  recentBlockhash: blockhash,
                  instructions,
                  config: { computeUnitLimit: 200_000, loadedAccountsDataSizeLimit },
              })
            : new Transaction({ feePayer, blockhash, lastValidBlockHeight }).add(...instructions);
    return { ...context, build };
}

export type TransactionContext = Awaited<ReturnType<typeof transactionContext>>;

export async function sendSol(
    request: WalletContextRequest & {
        recipient: unknown;
        amount: unknown;
        allowOffCurve?: unknown;
    }
): Promise<{ signature: string }> {
    const knownAddresses = await listAddresses().catch(() => []);
    const recipientText = typeof request.recipient === 'string' ? request.recipient.trim() : '';
    const isKnownTypedSigner = knownAddresses.some(
        (item) =>
            isTypedSignerSchemeId(item.scheme) && (item.address === recipientText || item.publicKey === recipientText)
    );
    const allowOffCurve = Boolean(request.allowOffCurve) || isKnownTypedSigner;
    const recipient = validateSolRecipient(request.recipient, { allowOffCurve });
    const lamports = parseSolAmount(request.amount);
    return submitWalletTransaction(request, async ({ payer, build }) => {
        const transferInstruction = SystemProgram.transfer({
            fromPubkey: payer,
            toPubkey: recipient,
            lamports,
        });
        const amount = `${lamports / 1_000_000_000n}.${(lamports % 1_000_000_000n).toString().padStart(9, '0')}`;
        return {
            transaction: build([transferInstruction]),
            title: 'Send SOL',
            lines: [`Recipient: ${recipient.toBase58()}`, `Amount: ${amount} SOL`],
        };
    });
}

export async function submitWalletTransaction(
    request: WalletContextRequest,
    prepare: (context: TransactionContext) => Promise<{
        transaction: Transaction | V2Transaction;
        title: string;
        lines: string[];
    }>
) {
    if (submitting) throw new Error('A transaction is already in progress');
    submitting = true;
    let signer: WalletSigner | null = null;
    try {
        const context = await transactionContext(request);
        const { account, rpc, publicKey, connection } = context;
        const accountScheme = account.scheme ?? 'ed25519';
        const isTypedAccount = isTypedSignerSchemeId(accountScheme);
        const { transaction, title, lines } = await prepare(context);
        const details = await simulateTransactionDetails(connection, transaction);
        const approvalLines = [
            ...lines,
            `Fee payer: ${publicKey}`,
            ...(isTypedAccount ? [`Version: 2 (${formatSignerScheme(accountScheme)} Typed Signer)`] : []),
            `RPC: ${rpc.name}`,
        ];
        const initialMessageBase64 = transactionMessageBase64(transaction);
        const buildHardwareRequest = (messageBase64: string): HardwareSigningRequest | undefined => {
            if (account.type !== 'hardware-unruggable' && account.type !== 'hardware-ledger') {
                return undefined;
            }
            const kind = account.hardware?.kind ?? (account.type === 'hardware-ledger' ? 'ledger' : 'unruggable');
            return {
                kind,
                address: publicKey,
                ...(isTypedAccount ? { scheme: accountScheme } : {}),
                ...(account.hardware?.deviceMac !== undefined ? { deviceMac: account.hardware.deviceMac } : {}),
                ...(account.hardware?.derivationPath !== undefined
                    ? { derivationPath: account.hardware.derivationPath }
                    : {}),
                ...(account.hardware?.deviceModel !== undefined ? { deviceModel: account.hardware.deviceModel } : {}),
                ...(account.hardware?.transport !== undefined ? { transport: account.hardware.transport } : {}),
                payloads: [{ label: title, messageBase64, payloadType: 'transaction' }],
            };
        };
        const hardwareSigner = buildHardwareRequest(initialMessageBase64);
        const { decision, signatures } = await requestApprovalWithResult(
            {
                origin: chrome.runtime.getURL(''),
                title,
                lines: approvalLines,
                ...details,
                transactionMessage: initialMessageBase64,
                transaction: true,
                canSaveForLater: false,
                canRefreshBlockhash: true,
                ...(hardwareSigner ? { hardwareSigner } : {}),
            },
            async () => {
                const refreshed = deserialize([...(await serialize(transaction))]);
                const { blockhash: refreshedBlockhash } = await connection.getLatestBlockhash('confirmed');
                replaceRecentBlockhash(refreshed, refreshedBlockhash);
                const refreshedDetails = await simulateTransactionDetails(connection, refreshed);
                replaceRecentBlockhash(transaction, refreshedBlockhash);
                const refreshedMessageBase64 = transactionMessageBase64(refreshed);
                const refreshedHardware = buildHardwareRequest(refreshedMessageBase64);
                return {
                    lines: approvalLines,
                    ...refreshedDetails,
                    transactionMessage: refreshedMessageBase64,
                    ...(refreshedHardware ? { hardwareSigner: refreshedHardware } : {}),
                };
            }
        );
        if (decision !== 'approve') throw new Error('User cancelled the request');
        if ((await resolveRpcChain(rpc.url, rpc.kind)) !== rpc.chain) {
            throw new Error('The active RPC changed clusters');
        }
        if (
            !(await connection.isBlockhashValid(toBlockhash(recentBlockhash(transaction)), { commitment: 'confirmed' }))
                .value
        ) {
            throw new Error(`${title} transaction expired. Review and approve a new request`);
        }
        const [currentAccount, currentRpc] = await Promise.all([getActiveKeypair(), getActiveRpc()]);
        const currentAddress = currentAccount ? (currentAccount.address ?? currentAccount.publicKey) : null;
        if (currentAddress !== publicKey) throw new Error('The active account changed before signing');
        if (currentRpc?.id !== rpc.id || currentRpc.url !== rpc.url || currentRpc.chain !== rpc.chain) {
            throw new Error('The active RPC changed before signing');
        }
        signer = await getKeypair();
        if (getSignerAddress(signer).toBase58() !== publicKey) {
            throw new Error('The active account changed before signing');
        }
        if (isHardwareWalletSigner(signer)) {
            signer = await attachHardwareSignatures(signer, [transactionMessageBytes(transaction)], signatures);
        }
        await sign(transaction, signer);
        const signature = await connection.sendRawTransaction(await serialize(transaction), {
            skipPreflight: false,
            preflightCommitment: 'confirmed',
        });
        return { signature };
    } finally {
        clearSigner(signer);
        submitting = false;
    }
}
