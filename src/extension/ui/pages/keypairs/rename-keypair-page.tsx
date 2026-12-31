import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { useEffect, useState } from 'react';
import { formatSignerScheme, formatWalletType } from '@/extension/shared/format';
import { errorMessage, sendMessage } from '@/extension/shared/runtime-messaging';
import { ErrorView } from '@/extension/ui/components/blocks/error-view';
import { WalletFrame } from '@/extension/ui/components/blocks/wallet-frame';
import { BackButton } from '@/extension/ui/components/ui/back-button';
import {
    buttonClassName,
    errorClassName,
    inputClassName,
    labelClassName,
    panelClassName,
    secondaryButtonClassName,
} from '@/extension/ui/components/ui/styles';
import { showToast } from '@/extension/ui/components/ui/toast';
import { getWalletStatus, nextWalletPath, useWalletStatus } from '@/extension/ui/queries';
import { getTypedSignerScheme, isTypedSignerSchemeId } from '@/lib/typed-signer-schemes';

export function RenameKeypairPage({ keypairName }: { keypairName: string }) {
    const navigate = useNavigate();
    const queryClient = useQueryClient();
    const status = useWalletStatus();
    const wallet = status.data?.wallets.find(({ name }) => name === keypairName);
    const typedScheme = wallet && isTypedSignerSchemeId(wallet.scheme) ? getTypedSignerScheme(wallet.scheme) : null;
    const isGeneratedEd25519 = Boolean(wallet && !typedScheme && wallet.type === 'generated');
    const isHardwareWallet = Boolean(
        wallet && (wallet.type === 'hardware-unruggable' || wallet.type === 'hardware-ledger')
    );
    const [label, setLabel] = useState('');
    const [confirmingRemoval, setConfirmingRemoval] = useState(false);
    const rename = useMutation({
        mutationFn: (value: string) => sendMessage<boolean>({ type: 'wallet:rename', name: keypairName, label: value }),
        onSuccess: async () => {
            await queryClient.invalidateQueries({ queryKey: ['wallet-status'] });
            showToast('Keypair label renamed.', 'success');
            await navigate({ to: '/wallet' });
        },
    });
    const remove = useMutation({
        mutationFn: () => sendMessage<boolean>({ type: 'wallet:remove', name: keypairName }),
        onSuccess: async () => {
            queryClient.removeQueries({ queryKey: ['saved-transactions'] });
            await queryClient.invalidateQueries({ queryKey: ['wallet-status'] });
            showToast('Keypair removed.', 'success');
            await navigate({ to: nextWalletPath(await getWalletStatus()) });
        },
    });

    useEffect(() => {
        if (wallet) setLabel(wallet.label);
    }, [wallet]);

    if (status.isError) return <ErrorView message={errorMessage(status.error)} />;
    if (!status.isPending && !wallet) return <ErrorView message="Keypair not found" />;

    return (
        <WalletFrame eyebrow="PARANOID / KEYPAIR SETTINGS">
            <BackButton fallback="/wallet" />
            <h1 className="mt-0 mb-3 text-2xl leading-[1.15] font-bold">Keypair settings</h1>
            <p className="mb-5 text-sm leading-normal text-[#b7c8ba]">
                Choose a label that makes this keypair easy to identify.
            </p>
            <form
                onSubmit={(event) => {
                    event.preventDefault();
                    if (label.trim()) rename.mutate(label);
                }}
            >
                <label className={labelClassName} htmlFor="keypair-label">
                    Label
                </label>
                <input
                    id="keypair-label"
                    className={inputClassName}
                    maxLength={40}
                    value={label}
                    onChange={(event) => setLabel(event.target.value)}
                    autoFocus
                />
                {wallet && (
                    <div className={`${panelClassName} space-y-1 text-xs text-[#b7c8ba]`}>
                        <p className="m-0 text-[10px] tracking-[0.08em] text-[#68f58a] uppercase">
                            {typedScheme
                                ? `${formatSignerScheme(typedScheme.id)} · ${formatWalletType(wallet.type)}`
                                : formatWalletType(wallet.type)}
                        </p>
                        <p className="m-0 truncate font-mono">{wallet.publicKey}</p>
                        {wallet.hardware?.kind === 'ledger' && (
                            <p className="m-0 text-[11px] text-[#829486]">
                                {wallet.hardware.deviceModel ? `Device: ${wallet.hardware.deviceModel}` : 'Ledger'}
                                {wallet.hardware.derivationPath ? ` · Path: ${wallet.hardware.derivationPath}` : ''}
                            </p>
                        )}
                        {typedScheme && (
                            <p className="m-0 text-[11px] text-[#829486]">
                                Scheme: {typedScheme.label} (0x{typedScheme.wireId.toString(16).padStart(2, '0')}) ·
                                Public key: {wallet.signerPublicKeyLength ?? typedScheme.publicKeyLength} bytes
                                {wallet.bump !== undefined ? ` · Bump: ${wallet.bump}` : ''}
                            </p>
                        )}
                    </div>
                )}
                {isGeneratedEd25519 && (
                    <div className="my-[1em] rounded-[6px] border border-[#5c4b23] bg-[#1e1a10] p-[14px] text-xs leading-relaxed text-[#e7d6a8]">
                        <p className="m-0 font-semibold text-[#ffce73]">No recovery available</p>
                        <p className="mt-1 mb-0">
                            Since this keypair was generated in Paranoid, you cannot recover the keypair JSON or seed
                            phrase for your security.
                        </p>
                    </div>
                )}
                {rename.isError && <p className={errorClassName}>{errorMessage(rename.error)}</p>}
                <button
                    className={`${buttonClassName} mt-4 w-full`}
                    disabled={!wallet || !label.trim() || label.trim() === wallet.label || rename.isPending}
                    type="submit"
                >
                    Save label
                </button>
            </form>
            <section className="mt-8 border-t border-[#36433a] pt-5">
                <h2 className="m-0 text-sm font-bold text-[#ff8f8f]">Remove keypair</h2>
                <p className="my-3 text-xs leading-normal text-[#b7c8ba]">
                    {isHardwareWallet
                        ? 'This removes this hardware account and its saved transactions from Paranoid. Your keys remain safely on your hardware device.'
                        : isGeneratedEd25519
                          ? 'This permanently removes the generated keypair and its saved transactions from this browser. Because it cannot be recovered as a keypair JSON or seed phrase, removing it permanently deletes access to this account.'
                          : 'This permanently removes the encrypted keypair and its saved transactions from this browser.'}
                </p>
                {remove.isError && <p className={errorClassName}>{errorMessage(remove.error)}</p>}
                {confirmingRemoval ? (
                    <div className="grid grid-cols-2 gap-2.5">
                        <button
                            className={secondaryButtonClassName}
                            disabled={remove.isPending}
                            type="button"
                            onClick={() => setConfirmingRemoval(false)}
                        >
                            Cancel
                        </button>
                        <button
                            className={`${buttonClassName} bg-[#ff8f8f] text-[#240909]`}
                            disabled={!wallet || remove.isPending}
                            type="button"
                            onClick={() => remove.mutate()}
                        >
                            Remove permanently
                        </button>
                    </div>
                ) : (
                    <button
                        className="w-full cursor-pointer rounded-sm border border-[#7d3f3f] bg-[#2a1717] p-[13px] font-bold text-[#ffb3b3] hover:bg-[#361b1b]"
                        type="button"
                        onClick={() => setConfirmingRemoval(true)}
                    >
                        Remove keypair
                    </button>
                )}
            </section>
        </WalletFrame>
    );
}
