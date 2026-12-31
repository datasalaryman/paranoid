import { getRpcExplorerAccountTokensUrl } from '@/extension/shared/explorer';
import { formatBalance, formatSignerScheme, truncateAddress } from '@/extension/shared/format';
import { errorMessage } from '@/extension/shared/runtime-messaging';
import { SolanaIdentifierActions } from '@/extension/ui/components/blocks/solana-identifier-actions';
import { TransactionNavigation } from '@/extension/ui/components/blocks/transaction-navigation';
import { WalletFrame } from '@/extension/ui/components/blocks/wallet-frame';
import { AccountNavigation } from '@/extension/ui/components/groups/account-navigation';
import { SignOnlyExplorerLinks } from '@/extension/ui/components/groups/sign-only-explorer-links';
import {
    errorClassName,
    labelClassName,
    panelClassName,
    secondaryButtonClassName,
    warningClassName,
} from '@/extension/ui/components/ui/styles';
import { AddKeypairPage } from '@/extension/ui/pages/keypairs/add-keypair-page';
import { AddRpcPage } from '@/extension/ui/pages/rpcs/add-rpc-page';
import { useSavedTransactions, useWalletStatus } from '@/extension/ui/queries';
import { getTypedSignerScheme, isTypedSignerSchemeId } from '@/lib/typed-signer-schemes';

export function WalletPage() {
    const status = useWalletStatus();
    const savedTransactions = useSavedTransactions(status.data?.active?.publicKey, status.data?.activeRpc?.id);

    if (!status.isPending && !status.isError && !status.data.active) return <AddKeypairPage />;
    if (!status.isPending && !status.isError && !status.data.activeRpc) return <AddRpcPage />;

    const active = status.data?.active;
    const activeRpc = status.data?.activeRpc;
    const explorerUrl = active ? getRpcExplorerAccountTokensUrl(active.publicKey, activeRpc) : undefined;
    const typedScheme = active && isTypedSignerSchemeId(active.scheme) ? getTypedSignerScheme(active.scheme) : null;
    const isGeneratedEd25519 = Boolean(active && !typedScheme && active.type === 'generated');
    const isUnruggableHardware = Boolean(active && active.type === 'hardware-unruggable');
    const isLedgerHardware = Boolean(active && active.type === 'hardware-ledger');

    const openVerifyOnDevice = () => {
        if (!active) return;
        const params = new URLSearchParams({ mode: 'verify', address: active.publicKey });
        if (isLedgerHardware) {
            params.set('device', 'ledger');
            if (active.hardware?.derivationPath) params.set('derivationPath', active.hardware.derivationPath);
        } else if (active.hardware?.deviceMac) {
            params.set('deviceMac', active.hardware.deviceMac);
        }
        const url = chrome.runtime.getURL(`hardware.html?${params.toString()}`);
        if (chrome.tabs?.create) {
            void chrome.tabs.create({ url, active: true });
            window.close();
            return;
        }
        void chrome.windows.create({
            url,
            type: 'normal',
            width: 480,
            height: 660,
            focused: true,
        });
    };

    return (
        <WalletFrame
            eyebrow="PARANOID / DEVELOPMENT WALLET"
            topNav={
                <AccountNavigation
                    wallets={status.data?.wallets ?? []}
                    activeWallet={active ?? null}
                    rpcs={status.data?.rpcs ?? []}
                    activeRpc={activeRpc ?? null}
                />
            }
            bottomNav={
                activeRpc?.chain && (
                    <TransactionNavigation savedTransactionCount={savedTransactions.data?.length ?? 0} />
                )
            }
        >
            <div className="mt-3 mb-6 flex items-center gap-2">
                <h1 className="m-0 font-mono text-2xl leading-[1.15] font-bold">
                    {truncateAddress(active?.publicKey)}
                </h1>
                {active && <SolanaIdentifierActions value={active.publicKey} rpc={activeRpc} />}
            </div>
            {isUnruggableHardware && (
                <div className="my-[1em] rounded-[6px] border border-[#2f5d3e] bg-[#122017] p-[14px] text-xs leading-relaxed text-[#b9ffca]">
                    <p className="m-0 font-semibold text-[#68f58a]">Unruggable Hardware Wallet</p>
                    <p className="mt-1 mb-2.5 text-[#b7c8ba]">
                        Keys stay inside your Unruggable device
                        {active?.hardware?.boardProfile ? ` (${active.hardware.boardProfile})` : ''}
                        {active?.hardware?.deviceMac ? ` • MAC ${active.hardware.deviceMac}` : ''}. Transactions and
                        messages require physical button confirmation.
                    </p>
                    <button
                        className={`${secondaryButtonClassName} w-full py-2 text-xs`}
                        type="button"
                        onClick={openVerifyOnDevice}
                    >
                        Verify address on device (QR)
                    </button>
                </div>
            )}
            {isLedgerHardware && (
                <div className="my-[1em] rounded-[6px] border border-[#2f5d3e] bg-[#122017] p-[14px] text-xs leading-relaxed text-[#b9ffca]">
                    <p className="m-0 font-semibold text-[#68f58a]">
                        {active?.hardware?.deviceModel ?? 'Ledger'} Hardware Wallet
                    </p>
                    <p className="mt-1 mb-2.5 text-[#b7c8ba]">
                        Keys stay inside your Ledger device
                        {active?.hardware?.derivationPath ? ` • Path ${active.hardware.derivationPath}` : ''}.
                        Transactions and messages require physical device confirmation.
                    </p>
                    <button
                        className={`${secondaryButtonClassName} w-full py-2 text-xs`}
                        type="button"
                        onClick={openVerifyOnDevice}
                    >
                        Verify address on Ledger
                    </button>
                </div>
            )}
            {typedScheme && (
                <div className="my-[1em] rounded-[6px] border border-[#2f5d3e] bg-[#122017] p-[14px] text-xs leading-relaxed text-[#b9ffca]">
                    <p className="m-0 font-semibold text-[#68f58a]">
                        {formatSignerScheme(typedScheme.id)}
                        {typedScheme.postQuantum ? ' Post-Quantum' : ''} Typed Signer (SIMD-0759)
                    </p>
                    <p className="mt-1 mb-0 text-[#b7c8ba]">
                        Off-curve PDA address{active?.bump !== undefined ? ` (bump ${active.bump})` : ''} derived from a{' '}
                        {active?.signerPublicKeyLength ?? typedScheme.publicKeyLength}-byte {typedScheme.label} public
                        key. Signs v2 transactions only.
                    </p>
                </div>
            )}
            {status.isError ? (
                <p className={errorClassName}>{errorMessage(status.error)}</p>
            ) : activeRpc?.kind === 'sign-only' ? (
                active && <SignOnlyExplorerLinks publicKey={active.publicKey} />
            ) : (
                <div>
                    <p className={labelClassName}>Balance</p>
                    <p className={panelClassName}>{formatBalance(status.data?.balance)}</p>
                    {explorerUrl && (
                        <div className="my-[1em] rounded-[6px] border border-[#36433a] bg-[#101411] p-[14px] text-xs leading-relaxed text-[#b7c8ba]">
                            Paranoid will not show your token balances. To view them, visit Solana Explorer{' '}
                            <a
                                className="inline-flex items-center gap-1 font-semibold text-[#68f58a] underline decoration-[#68f58a]/50 underline-offset-2 hover:decoration-[#68f58a]"
                                href={explorerUrl}
                                target="_blank"
                                rel="noreferrer"
                            >
                                here
                                <svg
                                    aria-hidden="true"
                                    className="size-3"
                                    viewBox="0 0 16 16"
                                    fill="none"
                                    stroke="currentColor"
                                    strokeWidth="1.75"
                                >
                                    <path d="M5 11 11 5M6 5h5v5" strokeLinecap="round" strokeLinejoin="round" />
                                </svg>
                            </a>
                            .
                        </div>
                    )}
                </div>
            )}
            {isGeneratedEd25519 && (
                <div className="my-[1em] rounded-[6px] border border-[#5c4b23] bg-[#1e1a10] p-[14px] text-xs leading-relaxed text-[#e7d6a8]">
                    <p className="m-0 font-semibold text-[#ffce73]">Generated Ed25519 keypair</p>
                    <p className="mt-1 mb-0">
                        Since this keypair was generated in Paranoid, you cannot recover the keypair JSON or seed phrase
                        for your security.
                    </p>
                </div>
            )}
            <p className={warningClassName}>
                {isUnruggableHardware
                    ? 'Private keys remain on your Unruggable hardware wallet. Custom RPC URLs are encrypted at rest.'
                    : isLedgerHardware
                      ? 'Private keys remain on your Ledger hardware wallet. Custom RPC URLs are encrypted at rest.'
                      : isGeneratedEd25519
                        ? 'Generated keypairs are non-extractable in this browser. Imported keypairs and custom RPC URLs are encrypted at rest.'
                        : typedScheme
                          ? `${typedScheme.label} typed signer seeds and custom RPC URLs are encrypted at rest.`
                          : 'Keypairs and custom RPC URLs are encrypted at rest.'}
            </p>
        </WalletFrame>
    );
}
