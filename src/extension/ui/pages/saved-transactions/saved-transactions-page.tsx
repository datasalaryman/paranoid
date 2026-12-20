import { Navigate, useNavigate } from '@tanstack/react-router';
import { errorMessage } from '@/extension/shared/runtime-messaging';
import { TransactionNavigation } from '@/extension/ui/components/blocks/transaction-navigation';
import { WalletFrame } from '@/extension/ui/components/blocks/wallet-frame';
import { SavedTransactionGroups } from '@/extension/ui/components/groups/saved-transaction-groups';
import { BackButton } from '@/extension/ui/components/ui/back-button';
import { errorClassName, panelClassName } from '@/extension/ui/components/ui/styles';
import { useSavedTransactions, useWalletStatus } from '@/extension/ui/queries';

export function SavedTransactionsPage() {
    const navigate = useNavigate();
    const status = useWalletStatus();
    const savedTransactions = useSavedTransactions(status.data?.active?.publicKey, status.data?.activeRpc?.id);
    const freshTransactions = savedTransactions.data?.filter((transaction) => !transaction.expiredBlockhash) ?? [];
    const expiredTransactions = savedTransactions.data?.filter((transaction) => transaction.expiredBlockhash) ?? [];

    if (status.data?.activeRpc?.kind === 'sign-only') return <Navigate to="/wallet" replace />;

    return (
        <WalletFrame
            eyebrow="PARANOID / SAVED TRANSACTIONS"
            bottomNav={
                <TransactionNavigation
                    active="saved-transactions"
                    savedTransactionCount={savedTransactions.data?.length ?? 0}
                />
            }
        >
            <BackButton fallback="/wallet" />
            <h1 className="mt-0 mb-3 text-2xl leading-[1.15] font-bold">Saved Transactions</h1>
            <p className="mb-5 text-sm leading-normal text-[#b7c8ba]">Saved transactions for this keypair and RPC.</p>
            {(status.isError || savedTransactions.isError) && (
                <p className={errorClassName}>{errorMessage(status.error ?? savedTransactions.error)}</p>
            )}
            {!savedTransactions.isPending && savedTransactions.data?.length === 0 && (
                <p className={panelClassName}>There are no saved transactions.</p>
            )}
            <SavedTransactionGroups
                freshTransactions={freshTransactions}
                expiredTransactions={expiredTransactions}
                navigate={navigate}
            />
        </WalletFrame>
    );
}
