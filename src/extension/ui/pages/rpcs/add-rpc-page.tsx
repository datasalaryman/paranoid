import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { errorMessage, sendMessage } from '@/extension/shared/runtime-messaging';
import { WalletFrame } from '@/extension/ui/components/blocks/wallet-frame';
import {
    buttonClassName,
    errorClassName,
    secondaryButtonClassName,
    warningClassName,
} from '@/extension/ui/components/ui/styles';

export function AddRpcPage() {
    const navigate = useNavigate();
    const queryClient = useQueryClient();
    const selectRpc = useMutation({
        mutationFn: (id: string) => sendMessage<boolean>({ type: 'wallet:select-rpc', id }),
        onSuccess: async () => {
            await queryClient.invalidateQueries({ queryKey: ['wallet-status'] });
            await navigate({ to: '/wallet' });
        },
    });

    return (
        <WalletFrame eyebrow="PARANOID / ADD RPC">
            <h1 className="mt-3 mb-3 text-2xl leading-[1.15] font-bold">Add RPC</h1>
            <p className="mb-5 text-sm leading-normal text-[#b7c8ba]">
                Choose where Paranoid sends Solana requests. You can change this from the account page.
            </p>
            <div className="grid gap-2.5">
                <button
                    className={buttonClassName}
                    disabled={selectRpc.isPending}
                    onClick={() => selectRpc.mutate('localnet')}
                >
                    Use Localnet
                </button>
                <button
                    className={buttonClassName}
                    disabled={selectRpc.isPending}
                    onClick={() => selectRpc.mutate('edgenet')}
                >
                    Use Edgenet
                </button>
                <button
                    className={buttonClassName}
                    disabled={selectRpc.isPending}
                    onClick={() => selectRpc.mutate('devnet')}
                >
                    Use Devnet
                </button>
                <button
                    className={secondaryButtonClassName}
                    disabled={selectRpc.isPending}
                    onClick={() => selectRpc.mutate('testnet')}
                >
                    Use Testnet
                </button>
                <button
                    className={secondaryButtonClassName}
                    disabled={selectRpc.isPending}
                    onClick={() => selectRpc.mutate('sign-only')}
                >
                    Sign Only
                </button>
                <button
                    className={`${secondaryButtonClassName} mt-2`}
                    disabled={selectRpc.isPending}
                    onClick={() => void navigate({ to: '/add-rpc/custom' })}
                >
                    Use Custom RPC
                </button>
            </div>
            {selectRpc.isError && <p className={errorClassName}>{errorMessage(selectRpc.error)}</p>}
            <p className={warningClassName}>
                The selected RPC can observe your account activity and submitted transactions. Sign Only works across
                clusters without an RPC, simulation, or broadcasting.
            </p>
        </WalletFrame>
    );
}
