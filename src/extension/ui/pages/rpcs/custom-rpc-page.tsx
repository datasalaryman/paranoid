import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { useEffect, useRef, useState } from 'react';
import { normalizeRpcUrl, withCustomRpcAccess } from '@/extension/shared/custom-rpc';
import type { RpcSummary } from '@/extension/shared/messages';
import { errorMessage, sendMessage } from '@/extension/shared/runtime-messaging';
import { WalletFrame } from '@/extension/ui/components/blocks/wallet-frame';
import { BackButton } from '@/extension/ui/components/ui/back-button';
import {
    buttonClassName,
    errorClassName,
    inputClassName,
    labelClassName,
    secondaryButtonClassName,
} from '@/extension/ui/components/ui/styles';

export function CustomRpcPage() {
    const navigate = useNavigate();
    const queryClient = useQueryClient();
    const [url, setUrl] = useState('');
    const [localError, setLocalError] = useState('');
    const [addedRpc, setAddedRpc] = useState<RpcSummary | null>(null);
    const explorerDialog = useRef<HTMLDialogElement>(null);
    const addRpc = useMutation({
        mutationFn: (value: string) => sendMessage<RpcSummary>({ type: 'wallet:add-rpc', url: value }),
        onSuccess: (rpc) => {
            setUrl('');
            setAddedRpc(rpc);
        },
    });
    const saveExplorerPreference = useMutation({
        mutationFn: (explorerMainnet: boolean) => {
            if (!addedRpc) throw new Error('Custom RPC not found');
            return sendMessage<boolean>({
                type: 'wallet:set-rpc-explorer-mainnet',
                id: addedRpc.id,
                explorerMainnet,
            });
        },
        onSuccess: async () => {
            await queryClient.invalidateQueries({ queryKey: ['wallet-status'] });
            await navigate({ to: '/wallet' });
        },
    });

    useEffect(() => {
        if (addedRpc) explorerDialog.current?.showModal();
    }, [addedRpc]);

    return (
        <WalletFrame eyebrow="PARANOID / ADD RPC">
            <BackButton fallback="/wallet" />
            <h1 className="mt-0 mb-3 text-2xl leading-[1.15] font-bold">Custom RPC</h1>
            <p className="mb-5 text-sm leading-normal text-[#b7c8ba]">
                The full URL is encrypted with your wallet password before it is stored.
            </p>
            <form
                onSubmit={async (event) => {
                    event.preventDefault();
                    setLocalError('');
                    try {
                        const normalized = normalizeRpcUrl(url);
                        await withCustomRpcAccess(normalized, () => addRpc.mutateAsync(normalized));
                    } catch (error) {
                        setLocalError(errorMessage(error));
                    }
                }}
            >
                <label className={labelClassName} htmlFor="rpc-url">
                    RPC URL
                </label>
                <input
                    id="rpc-url"
                    className={inputClassName}
                    type="url"
                    inputMode="url"
                    placeholder="https://rpc.example.com"
                    value={url}
                    onChange={(event) => {
                        setUrl(event.target.value);
                        setLocalError('');
                    }}
                    autoFocus
                />
                {(localError || addRpc.isError) && (
                    <p className={errorClassName}>{localError || errorMessage(addRpc.error)}</p>
                )}
                <button
                    className={`${buttonClassName} mt-4 w-full`}
                    disabled={!url.trim() || addRpc.isPending || !!addedRpc}
                    type="submit"
                >
                    Add RPC
                </button>
            </form>
            <dialog
                ref={explorerDialog}
                aria-labelledby="rpc-explorer-title"
                aria-describedby="rpc-explorer-description"
                onCancel={(event) => event.preventDefault()}
                className="m-auto w-[calc(100%-32px)] max-w-sm rounded-[6px] border border-[#36433a] bg-[#151a17] p-5 text-[#e7f7e9] backdrop:bg-black/70"
            >
                <h2 id="rpc-explorer-title" className="mt-0 text-lg font-bold">
                    Open explorer links on mainnet?
                </h2>
                <p id="rpc-explorer-description" className="text-sm leading-normal text-[#b7c8ba]">
                    Custom RPC added. Use mainnet for this RPC's explorer links instead of including your RPC URL? This
                    does not change where wallet requests are sent. You can change this in RPC settings.
                </p>
                {saveExplorerPreference.isError && (
                    <p className={errorClassName}>{errorMessage(saveExplorerPreference.error)}</p>
                )}
                <div className="mt-4 grid grid-cols-2 gap-2.5">
                    <button
                        type="button"
                        className={buttonClassName}
                        autoFocus
                        disabled={saveExplorerPreference.isPending}
                        onClick={() => saveExplorerPreference.mutate(true)}
                    >
                        Yes
                    </button>
                    <button
                        type="button"
                        className={secondaryButtonClassName}
                        disabled={saveExplorerPreference.isPending}
                        onClick={() => saveExplorerPreference.mutate(false)}
                    >
                        No
                    </button>
                </div>
            </dialog>
        </WalletFrame>
    );
}
