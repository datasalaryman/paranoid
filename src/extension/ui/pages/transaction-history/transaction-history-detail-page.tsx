import { useQuery } from '@tanstack/react-query';
import { Navigate } from '@tanstack/react-router';
import { truncateSignature } from '@/extension/shared/format';
import type { TransactionHistoryDetails } from '@/extension/shared/messages';
import { errorMessage, sendMessage } from '@/extension/shared/runtime-messaging';
import { SolanaIdentifierActions } from '@/extension/ui/components/blocks/solana-identifier-actions';
import { TransactionInformation } from '@/extension/ui/components/blocks/transaction-information';
import { WalletFrame } from '@/extension/ui/components/blocks/wallet-frame';
import { BackButton } from '@/extension/ui/components/ui/back-button';
import { errorClassName } from '@/extension/ui/components/ui/styles';
import { useWalletStatus } from '@/extension/ui/queries';

export function TransactionHistoryDetailPage({ signature }: { signature: string }) {
    const status = useWalletStatus();
    const details = useQuery({
        queryKey: ['transaction-history', status.data?.active?.publicKey, status.data?.activeRpc?.id, signature],
        enabled: Boolean(status.data?.activeRpc?.chain),
        queryFn: () => sendMessage<TransactionHistoryDetails>({ type: 'history:get', signature }),
    });
    const rpc = status.data?.activeRpc;

    if (rpc?.kind === 'sign-only') return <Navigate to="/wallet" replace />;

    return (
        <WalletFrame eyebrow="PARANOID / TRANSACTION">
            <BackButton fallback="/transaction-history" />
            <TransactionInformation
                title={details.isPending ? 'Loading transaction...' : truncateSignature(signature)}
                titleActions={<SolanaIdentifierActions value={signature} kind="signature" rpc={rpc} />}
                rpc={rpc}
                isLoading={details.isPending}
                balanceChanges={details.data?.balanceChanges}
                instructionTree={details.data?.instructionTree}
            />
            {(status.isError || details.isError) && (
                <p className={errorClassName}>{errorMessage(status.error ?? details.error)}</p>
            )}
        </WalletFrame>
    );
}
