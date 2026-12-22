import {
    getPendingApproval,
    refreshPendingApprovalBlockhash,
    resolvePendingApproval,
} from '@/extension/background/approvals';
import { createFileSelectionStore } from '@/extension/background/file-selection';
import { handleProviderRequest } from '@/extension/background/provider';
import { resolveRpcChain } from '@/extension/background/rpc';
import {
    getActiveSavedTransactionSummaries,
    getActiveSavedTransactionSummary,
    moveActiveSavedTransactionToTop,
    refreshActiveSavedTransactionBlockhash,
    removeActiveSavedTransaction,
    setActiveSavedTransactionPinned,
    signSavedTransaction,
} from '@/extension/background/saved-transactions';
import {
    getActiveTransactionHistory,
    getActiveTransactionHistoryDetails,
} from '@/extension/background/transaction-history';
import { getWalletStatus, sendSol } from '@/extension/background/wallet';
import { stakeAccounts, stakeLimits, stakeSol } from '@/extension/background/staking';
import { errorMessage } from '@/extension/shared/runtime-messaging';
import {
    addHardwareAddress,
    addTypedSignerAddressFromSeed,
    generateTypedSignerAddress,
} from '@/extension/storage/addresses';
import { addKeypair, generateKeypair, removeKeypair, renameKeypair, selectKeypair } from '@/extension/storage/keypairs';
import { addRpc, getRpc, removeRpc, selectRpc, setRpcExplorerMainnet, updateRpc } from '@/extension/storage/rpcs';
import { getVaultStatus, refreshVaultSession, setupVault, unlockVault } from '@/extension/storage/vault';
import { isTypedSignerSchemeId } from '@/lib/typed-signer-schemes';

type SendResponse = (response?: unknown) => void;

export function createMessageListener() {
    const fileSelections = createFileSelectionStore();

    return (
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        message: any,
        sender: chrome.runtime.MessageSender,
        sendResponse: SendResponse
    ): boolean | undefined => {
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
                sendResponse(fileSelections.resume(windowId));
                return;
            }
            fileSelections.remember(windowId, file);
            sendResponse(null);
            return;
        }

        if (message?.type === 'provider-request') {
            return replyAsync(sendResponse, () => handleProviderRequest(message.request, sender));
        }

        switch (message?.type) {
            case 'approval:get':
                if (!requireApprovalSender(sender, sendResponse)) return;
                sendResponse(getPendingApproval(message.id));
                return;

            case 'approval:refresh-blockhash':
                if (!requireApprovalSender(sender, sendResponse)) return;
                return replyAsync(sendResponse, () => refreshPendingApprovalBlockhash(message.id));

            case 'approval:resolve': {
                if (!requireApprovalSender(sender, sendResponse)) return;
                const decision =
                    message.decision === 'save-for-later' ||
                    message.decision === 'cancel' ||
                    message.decision === 'approve'
                        ? message.decision
                        : message.approved
                          ? 'approve'
                          : 'cancel';
                return replyAsync(sendResponse, async () => {
                    await resolvePendingApproval(message.id, decision, message.signatures);
                    return true;
                });
            }

            case 'wallet:stake-limits':
                if (!requireExtensionSender(sender, sendResponse, 'Wallet management')) return;
                return replyAsync(sendResponse, () => stakeLimits(message));
            case 'wallet:stake-accounts':
                if (!requireExtensionSender(sender, sendResponse, 'Wallet management')) return;
                return replyAsync(sendResponse, () => stakeAccounts(message));
            case 'wallet:stake-sol':
                if (!requireExtensionSender(sender, sendResponse, 'Wallet management')) return;
                return replyAsync(sendResponse, () => stakeSol(message));
            case 'wallet:send-sol':
                if (!requireExtensionSender(sender, sendResponse, 'Wallet management')) return;
                return replyAsync(sendResponse, () => sendSol(message));

            case 'wallet:status':
                if (!requireExtensionSender(sender, sendResponse, 'Wallet management')) return;
                return replyAsync(sendResponse, () => getWalletStatus());

            case 'wallet:vault-status':
                if (!requireExtensionSender(sender, sendResponse, 'Wallet management')) return;
                return replyAsync(sendResponse, () => getVaultStatus());

            case 'wallet:activity':
                if (!requireExtensionSender(sender, sendResponse, 'Wallet management')) return;
                return replyAsync(sendResponse, async () => {
                    await refreshVaultSession();
                    return true;
                });

            case 'wallet:keepalive':
                if (!requireExtensionSender(sender, sendResponse, 'Wallet management')) return;
                sendResponse(true);
                return;

            case 'wallet:setup-vault':
                if (!requireExtensionSender(sender, sendResponse, 'Wallet management')) return;
                return replyAsync(sendResponse, async () => {
                    await setupVault(message.password);
                    return true;
                });

            case 'wallet:unlock':
                if (!requireExtensionSender(sender, sendResponse, 'Wallet management')) return;
                return replyAsync(sendResponse, async () => {
                    await unlockVault(message.password);
                    return true;
                });

            case 'wallet:import': {
                if (!requireExtensionSender(sender, sendResponse, 'Wallet management')) return;
                return replyAsync(sendResponse, async () => {
                    const secretKey = new Uint8Array(message.secretKey);
                    try {
                        const { name, publicKey, type } = await addKeypair(secretKey, message.keypairType);
                        return { name, publicKey, type };
                    } finally {
                        secretKey.fill(0);
                    }
                });
            }

            case 'wallet:generate': {
                if (!requireExtensionSender(sender, sendResponse, 'Wallet management')) return;
                return replyAsync(sendResponse, async () => {
                    const { name, publicKey, type } = await generateKeypair();
                    return { name, address: publicKey, publicKey, scheme: 'ed25519', type };
                });
            }

            case 'wallet:generate-typed-signer': {
                if (!requireExtensionSender(sender, sendResponse, 'Wallet management')) return;
                return replyAsync(sendResponse, async () => {
                    if (!isTypedSignerSchemeId(message.scheme)) {
                        throw new Error(`Unsupported typed signer scheme: ${String(message.scheme)}`);
                    }
                    const { name, address, scheme, bump, publicKey, type } = await generateTypedSignerAddress(
                        message.scheme
                    );
                    return {
                        name,
                        address,
                        publicKey: address,
                        scheme,
                        type,
                        bump,
                        signerPublicKeyLength: publicKey.length,
                    };
                });
            }

            case 'wallet:import-typed-signer': {
                if (!requireExtensionSender(sender, sendResponse, 'Wallet management')) return;
                return replyAsync(sendResponse, async () => {
                    if (!isTypedSignerSchemeId(message.scheme)) {
                        throw new Error(`Unsupported typed signer scheme: ${String(message.scheme)}`);
                    }
                    const seed = new Uint8Array(message.seed);
                    try {
                        const { name, address, scheme, bump, publicKey, type } = await addTypedSignerAddressFromSeed(
                            message.scheme,
                            seed,
                            message.keypairType ?? 'seed-phrase'
                        );
                        return {
                            name,
                            address,
                            publicKey: address,
                            scheme,
                            type,
                            bump,
                            signerPublicKeyLength: publicKey.length,
                        };
                    } finally {
                        seed.fill(0);
                    }
                });
            }

            case 'wallet:add-hardware': {
                if (!requireExtensionSender(sender, sendResponse, 'Wallet management')) return;
                return replyAsync(sendResponse, async () => {
                    const kind = message.kind === 'ledger' ? 'ledger' : 'unruggable';
                    const address = typeof message.address === 'string' ? message.address : '';
                    const label = typeof message.label === 'string' ? message.label : undefined;
                    const deviceMac = typeof message.deviceMac === 'string' ? message.deviceMac : undefined;
                    const boardProfile = typeof message.boardProfile === 'string' ? message.boardProfile : undefined;
                    const derivationPath =
                        typeof message.derivationPath === 'string' ? message.derivationPath : undefined;
                    const deviceModel = typeof message.deviceModel === 'string' ? message.deviceModel : undefined;
                    const transport =
                        message.transport === 'usb' || message.transport === 'ble' ? message.transport : undefined;
                    const stored = await addHardwareAddress({
                        kind,
                        address,
                        scheme: message.scheme,
                        signerPublicKey: message.signerPublicKey,
                        label,
                        deviceMac,
                        boardProfile,
                        derivationPath,
                        deviceModel,
                        transport,
                    });
                    return {
                        name: stored.name,
                        label: stored.label ?? stored.name,
                        address: stored.address,
                        publicKey: stored.address,
                        scheme: stored.scheme,
                        type: stored.type,
                        hardware: {
                            kind: stored.type === 'hardware-ledger' ? 'ledger' : 'unruggable',
                            ...(stored.deviceMac !== undefined ? { deviceMac: stored.deviceMac } : {}),
                            ...(stored.boardProfile !== undefined ? { boardProfile: stored.boardProfile } : {}),
                            ...(stored.derivationPath !== undefined ? { derivationPath: stored.derivationPath } : {}),
                            ...(stored.deviceModel !== undefined ? { deviceModel: stored.deviceModel } : {}),
                            ...(stored.transport !== undefined ? { transport: stored.transport } : {}),
                        },
                    };
                });
            }

            case 'wallet:select':
                if (!requireExtensionSender(sender, sendResponse, 'Wallet management')) return;
                return replyAsync(sendResponse, async () => {
                    await selectKeypair(message.name);
                    return true;
                });

            case 'wallet:rename':
                if (!requireExtensionSender(sender, sendResponse, 'Wallet management')) return;
                return replyAsync(sendResponse, async () => {
                    await renameKeypair(message.name, message.label);
                    return true;
                });

            case 'wallet:remove':
                if (!requireExtensionSender(sender, sendResponse, 'Wallet management')) return;
                return replyAsync(sendResponse, async () => {
                    await removeKeypair(message.name);
                    return true;
                });

            case 'wallet:add-rpc':
                if (!requireExtensionSender(sender, sendResponse, 'Wallet management')) return;
                return replyAsync(sendResponse, async () => {
                    const chain = await resolveRpcChain(message.url);
                    return addRpc(message.url, chain);
                });

            case 'wallet:select-rpc':
                if (!requireExtensionSender(sender, sendResponse, 'Wallet management')) return;
                return replyAsync(sendResponse, async () => {
                    await selectRpc(message.id);
                    return true;
                });

            case 'wallet:get-rpc':
                if (!requireExtensionSender(sender, sendResponse, 'Wallet management')) return;
                return replyAsync(sendResponse, () => getRpc(message.id));

            case 'wallet:update-rpc':
                if (!requireExtensionSender(sender, sendResponse, 'Wallet management')) return;
                if (typeof message.explorerMainnet !== 'boolean') {
                    sendResponse({ __error: 'Explorer mainnet preference must be a boolean' });
                    return;
                }
                return replyAsync(sendResponse, async () => {
                    const chain = await resolveRpcChain(message.url);
                    await updateRpc(message.id, message.label, message.url, chain, message.explorerMainnet);
                    return true;
                });

            case 'wallet:set-rpc-explorer-mainnet':
                if (!requireExtensionSender(sender, sendResponse, 'Wallet management')) return;
                if (typeof message.explorerMainnet !== 'boolean') {
                    sendResponse({ __error: 'Explorer mainnet preference must be a boolean' });
                    return;
                }
                return replyAsync(sendResponse, async () => {
                    await setRpcExplorerMainnet(message.id, message.explorerMainnet);
                    return true;
                });

            case 'wallet:remove-rpc':
                if (!requireExtensionSender(sender, sendResponse, 'Wallet management')) return;
                return replyAsync(sendResponse, async () => {
                    await removeRpc(message.id);
                    return true;
                });

            case 'history:list':
                if (!requireExtensionSender(sender, sendResponse, 'Transaction history')) return;
                return replyAsync(sendResponse, () =>
                    getActiveTransactionHistory(typeof message.before === 'string' ? message.before : undefined)
                );

            case 'history:get':
                if (!requireExtensionSender(sender, sendResponse, 'Transaction history')) return;
                return replyAsync(sendResponse, () => getActiveTransactionHistoryDetails(message.signature));

            case 'saved-transactions:list':
                if (!requireExtensionSender(sender, sendResponse, 'Saved transactions')) return;
                return replyAsync(sendResponse, () => getActiveSavedTransactionSummaries());

            case 'saved-transactions:get':
                if (!requireExtensionSender(sender, sendResponse, 'Saved transactions')) return;
                return replyAsync(sendResponse, () => getActiveSavedTransactionSummary(message.id));

            case 'saved-transactions:sign':
                if (!requireExtensionSender(sender, sendResponse, 'Saved transactions')) return;
                return replyAsync(sendResponse, () => signSavedTransaction(message.id));

            case 'saved-transactions:save-for-later':
                if (!requireExtensionSender(sender, sendResponse, 'Saved transactions')) return;
                return replyAsync(sendResponse, async () => {
                    await moveActiveSavedTransactionToTop(message.id);
                    return true;
                });

            case 'saved-transactions:refresh-blockhash':
                if (!requireExtensionSender(sender, sendResponse, 'Saved transactions')) return;
                return replyAsync(sendResponse, async () => {
                    await refreshActiveSavedTransactionBlockhash(message.id);
                    return true;
                });

            case 'saved-transactions:set-pinned':
                if (!requireExtensionSender(sender, sendResponse, 'Saved transactions')) return;
                return replyAsync(sendResponse, async () => {
                    await setActiveSavedTransactionPinned(message.id, message.pinned);
                    return true;
                });

            case 'saved-transactions:remove':
                if (!requireExtensionSender(sender, sendResponse, 'Saved transactions')) return;
                return replyAsync(sendResponse, async () => {
                    await removeActiveSavedTransaction(message.id);
                    return true;
                });
        }
    };
}

function replyAsync(sendResponse: SendResponse, handler: () => Promise<unknown>): true {
    handler()
        .then(sendResponse)
        .catch((error) => sendResponse({ __error: errorMessage(error) }));
    return true;
}

function requireApprovalSender(sender: chrome.runtime.MessageSender, sendResponse: SendResponse): boolean {
    if (isApprovalPage(sender)) return true;
    sendResponse({ __error: 'Approvals are only available from Paranoid' });
    return false;
}

function requireExtensionSender(
    sender: chrome.runtime.MessageSender,
    sendResponse: SendResponse,
    feature: 'Wallet management' | 'Saved transactions' | 'Transaction history'
): boolean {
    if (isExtensionPage(sender)) return true;
    const verb = feature === 'Saved transactions' ? 'are' : 'is';
    sendResponse({ __error: `${feature} ${verb} only available from Paranoid` });
    return false;
}

function isApprovalPage(sender: chrome.runtime.MessageSender): boolean {
    // Approval popup windows have a tab, unlike the toolbar popup.
    return (
        isExtensionPage(sender) ||
        (sender.id === chrome.runtime.id && sender.url?.split(/[?#]/)[0] === chrome.runtime.getURL('approval.html'))
    );
}

function isHardwarePage(sender: chrome.runtime.MessageSender): boolean {
    return (
        sender.id === chrome.runtime.id &&
        sender.url?.split(/[?#]/)[0] === chrome.runtime.getURL('hardware.html')
    );
}

function isExtensionPage(sender: chrome.runtime.MessageSender): boolean {
    return (
        (sender.id === chrome.runtime.id && !sender.tab && Boolean(sender.url?.startsWith(chrome.runtime.getURL('')))) ||
        isHardwarePage(sender)
    );
}
