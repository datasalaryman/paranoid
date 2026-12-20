import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { useEffect, useState } from 'react';
import { normalizeRpcUrl, withCustomRpcAccess } from '@/extension/shared/custom-rpc';
import type { ActiveRpcSummary } from '@/extension/shared/messages';
import { errorMessage, sendMessage } from '@/extension/shared/runtime-messaging';
import { ErrorView } from '@/extension/ui/components/blocks/error-view';
import { WalletFrame } from '@/extension/ui/components/blocks/wallet-frame';
import { BackButton } from '@/extension/ui/components/ui/back-button';
import {
    buttonClassName,
    errorClassName,
    inputClassName,
    labelClassName,
    secondaryButtonClassName,
} from '@/extension/ui/components/ui/styles';
import { showToast } from '@/extension/ui/components/ui/toast';

export function RpcSettingsPage({ rpcId }: { rpcId: string }) {
    const navigate = useNavigate();
    const queryClient = useQueryClient();
    const rpc = useQuery({
        queryKey: ['rpc', rpcId],
        queryFn: () => sendMessage<ActiveRpcSummary>({ type: 'wallet:get-rpc', id: rpcId }),
    });
    const [label, setLabel] = useState('');
    const [url, setUrl] = useState('');
    const [explorerMainnet, setExplorerMainnet] = useState(false);
    const [localError, setLocalError] = useState('');
    const [confirmingRemoval, setConfirmingRemoval] = useState(false);
    const update = useMutation({
        mutationFn: ({ label, url, explorerMainnet }: { label: string; url: string; explorerMainnet: boolean }) =>
            sendMessage<boolean>({ type: 'wallet:update-rpc', id: rpcId, label, url, explorerMainnet }),
        onSuccess: async () => {
            await queryClient.invalidateQueries({ queryKey: ['wallet-status'] });
            queryClient.removeQueries({ queryKey: ['rpc', rpcId] });
            showToast('Custom RPC updated.', 'success');
            await navigate({ to: '/wallet' });
        },
    });
    const remove = useMutation({
        mutationFn: () => sendMessage<boolean>({ type: 'wallet:remove-rpc', id: rpcId }),
        onSuccess: async () => {
            queryClient.removeQueries({ queryKey: ['rpc', rpcId] });
            queryClient.removeQueries({ queryKey: ['saved-transactions'] });
            await queryClient.invalidateQueries({ queryKey: ['wallet-status'] });
            showToast('Custom RPC removed.', 'success');
            await navigate({ to: '/wallet' });
        },
    });

    useEffect(() => {
        if (!rpc.data) return;
        setLabel(rpc.data.name);
        setUrl(rpc.data.url);
        setExplorerMainnet(rpc.data.explorerMainnet ?? false);
    }, [rpc.data]);

    if (rpc.isError) return <ErrorView message={errorMessage(rpc.error)} />;

    const unchanged =
        label.trim() === rpc.data?.name &&
        url.trim() === rpc.data?.url &&
        explorerMainnet === (rpc.data?.explorerMainnet ?? false);
    return (
        <WalletFrame eyebrow="PARANOID / RPC SETTINGS">
            <BackButton fallback="/wallet" />
            <h1 className="mt-0 mb-3 text-2xl leading-[1.15] font-bold">Custom RPC settings</h1>
            <p className="mb-5 text-sm leading-normal text-[#b7c8ba]">
                Update the label or endpoint. Paranoid verifies the endpoint's Solana cluster before saving it.
            </p>
            <form
                onSubmit={async (event) => {
                    event.preventDefault();
                    setLocalError('');
                    try {
                        const normalized = normalizeRpcUrl(url);
                        await withCustomRpcAccess(normalized, () =>
                            update.mutateAsync({ label, url: normalized, explorerMainnet })
                        );
                    } catch (error) {
                        setLocalError(errorMessage(error));
                    }
                }}
            >
                <label className={labelClassName} htmlFor="rpc-label">
                    Label
                </label>
                <input
                    id="rpc-label"
                    className={inputClassName}
                    maxLength={40}
                    value={label}
                    onChange={(event) => setLabel(event.target.value)}
                    autoFocus
                />
                <label className={labelClassName} htmlFor="rpc-settings-url">
                    RPC URL
                </label>
                <input
                    id="rpc-settings-url"
                    className={inputClassName}
                    type="url"
                    inputMode="url"
                    value={url}
                    onChange={(event) => {
                        setUrl(event.target.value);
                        setLocalError('');
                    }}
                />
                <label className="mt-5 flex cursor-pointer items-center justify-between gap-3 text-sm">
                    Open explorer links on mainnet
                    <input
                        type="checkbox"
                        role="switch"
                        checked={explorerMainnet}
                        onChange={(event) => setExplorerMainnet(event.target.checked)}
                        className="relative h-6 w-10 shrink-0 cursor-pointer appearance-none rounded-full border border-[#36433a] bg-[#202722] before:absolute before:top-0.5 before:left-0.5 before:size-4 before:rounded-full before:bg-[#b7c8ba] before:transition-transform checked:bg-[#68f58a] checked:before:translate-x-4 checked:before:bg-[#081009] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#68f58a]"
                    />
                </label>
                <p className="text-xs leading-normal text-[#b7c8ba]">
                    When enabled, explorer links use mainnet without including your RPC URL. Wallet requests still use
                    this endpoint.
                </p>
                {(localError || update.isError) && (
                    <p className={errorClassName}>{localError || errorMessage(update.error)}</p>
                )}
                <button
                    className={`${buttonClassName} mt-4 w-full`}
                    disabled={!rpc.data || !label.trim() || !url.trim() || unchanged || update.isPending}
                    type="submit"
                >
                    Save RPC
                </button>
            </form>
            <section className="mt-8 border-t border-[#36433a] pt-5">
                <h2 className="m-0 text-sm font-bold text-[#ff8f8f]">Remove custom RPC</h2>
                <p className="my-3 text-xs leading-normal text-[#b7c8ba]">
                    This permanently removes the encrypted URL and its saved transactions from this browser.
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
                            disabled={!rpc.data || remove.isPending}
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
                        Remove custom RPC
                    </button>
                )}
            </section>
        </WalletFrame>
    );
}
