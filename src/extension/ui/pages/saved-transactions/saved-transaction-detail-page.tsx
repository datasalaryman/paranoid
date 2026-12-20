import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Navigate } from '@tanstack/react-router';
import type { SavedTransactionSummary } from '@/extension/shared/messages';
import { errorMessage, sendMessage } from '@/extension/shared/runtime-messaging';
import { TransactionInformation } from '@/extension/ui/components/blocks/transaction-information';
import { WalletFrame } from '@/extension/ui/components/blocks/wallet-frame';
import { BackButton, useBackNavigation } from '@/extension/ui/components/ui/back-button';
import {
    buttonClassName,
    errorClassName,
    secondaryButtonClassName,
    warningClassName,
} from '@/extension/ui/components/ui/styles';
import { showToast } from '@/extension/ui/components/ui/toast';
import { useWalletStatus } from '@/extension/ui/queries';

export function SavedTransactionDetailPage({ transactionId }: { transactionId: string }) {
    const goBack = useBackNavigation('/saved-transactions');
    const queryClient = useQueryClient();
    const status = useWalletStatus();
    const request = useQuery({
        queryKey: ['saved-transactions', status.data?.active?.publicKey, status.data?.activeRpc?.id, transactionId],
        enabled: Boolean(status.data?.activeRpc?.chain),
        queryFn: () => sendMessage<SavedTransactionSummary>({ type: 'saved-transactions:get', id: transactionId }),
    });
    const transaction = request.data;
    const decision = useMutation({
        mutationFn: (value: 'sign' | 'save-for-later' | 'refresh-blockhash' | 'remove') =>
            sendMessage<{ signature: string } | boolean>({ type: `saved-transactions:${value}`, id: transactionId }),
        onSuccess: async (_, value) => {
            if (value === 'sign') {
                showToast('Transaction signed and sent successfully.', 'success');
                void queryClient.invalidateQueries({ queryKey: ['wallet-status'] });
                void queryClient.invalidateQueries({ queryKey: ['transaction-history'] });
            }
            if (value === 'refresh-blockhash') showToast('Transaction blockhash refreshed.', 'success');
            if (value === 'remove') showToast('Saved transaction removed.', 'success');
            await queryClient.invalidateQueries({ queryKey: ['saved-transactions'] });
            goBack();
        },
        onError: (error, value) => {
            if (value === 'sign') {
                showToast(`Transaction failed: ${errorMessage(error)}`, 'error');
            }
        },
    });

    if (status.data?.activeRpc?.kind === 'sign-only') return <Navigate to="/wallet" replace />;

    return (
        <WalletFrame eyebrow="PARANOID / SIGNING REQUEST">
            <BackButton fallback="/saved-transactions" disabled={decision.isPending} />
            {request.isError && <p className={errorClassName}>{errorMessage(request.error)}</p>}
            <TransactionInformation
                title={transaction?.title ?? (request.isPending ? 'Loading transaction...' : 'Transaction unavailable')}
                isLoading={request.isPending}
                origin={transaction?.origin}
                lines={transaction?.lines}
                simulationError={transaction?.simulationError}
                balanceChanges={transaction?.balanceChanges}
                instructionTree={transaction?.instructionTree}
                transactionMessage={transaction?.transactionMessage}
                onMessageCopied={() => showToast('Transaction message copied to clipboard.', 'success')}
                onMessageCopyError={(error) =>
                    showToast(`Could not copy transaction message: ${errorMessage(error)}`, 'error')
                }
            />
            <p className={warningClassName}>
                Sign &amp; Send submits this saved transaction through{' '}
                {status.data?.activeRpc?.name ?? 'the selected RPC'}.
            </p>
            {decision.isError && <p className={errorClassName}>{errorMessage(decision.error)}</p>}
            <div className={`mt-6 grid gap-2.5 ${transaction?.expiredBlockhash ? 'grid-cols-2' : 'grid-cols-3'}`}>
                <button
                    className={secondaryButtonClassName}
                    disabled={!transaction || decision.isPending}
                    onClick={goBack}
                >
                    Cancel
                </button>
                <button
                    className={secondaryButtonClassName}
                    disabled={!transaction || decision.isPending}
                    onClick={() => decision.mutate('save-for-later')}
                >
                    Save for Later
                </button>
                {transaction?.expiredBlockhash ? (
                    <button
                        className={secondaryButtonClassName}
                        disabled={decision.isPending}
                        onClick={() => decision.mutate('remove')}
                    >
                        Remove
                    </button>
                ) : (
                    <button
                        className={buttonClassName}
                        disabled={!transaction || decision.isPending}
                        onClick={() => decision.mutate('sign')}
                    >
                        Sign &amp; Send
                    </button>
                )}
                {transaction?.expiredBlockhash && (
                    <button
                        className={buttonClassName}
                        disabled={decision.isPending}
                        onClick={() => decision.mutate('refresh-blockhash')}
                    >
                        Refresh blockhash
                    </button>
                )}
            </div>
        </WalletFrame>
    );
}
