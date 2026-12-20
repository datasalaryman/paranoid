import { useInfiniteQuery } from '@tanstack/react-query';
import { Link, Navigate } from '@tanstack/react-router';
import { useEffect, useRef } from 'react';
import { truncateAddress, truncateSignature } from '@/extension/shared/format';
import type { TransactionHistoryPage } from '@/extension/shared/messages';
import { errorMessage, sendMessage } from '@/extension/shared/runtime-messaging';
import { SolanaIdentifierActions } from '@/extension/ui/components/blocks/solana-identifier-actions';
import { TransactionNavigation } from '@/extension/ui/components/blocks/transaction-navigation';
import { WalletFrame } from '@/extension/ui/components/blocks/wallet-frame';
import { BackButton } from '@/extension/ui/components/ui/back-button';
import { errorClassName, panelClassName } from '@/extension/ui/components/ui/styles';
import { useSavedTransactions, useWalletStatus } from '@/extension/ui/queries';

export function TransactionHistoryPageView() {
    const loadMoreRef = useRef<HTMLDivElement>(null);
    const status = useWalletStatus();
    const active = status.data?.active;
    const rpc = status.data?.activeRpc;
    const savedTransactions = useSavedTransactions(active?.publicKey, rpc?.id);
    const history = useInfiniteQuery({
        queryKey: ['transaction-history', active?.publicKey, rpc?.id],
        enabled: Boolean(active && rpc?.chain),
        initialPageParam: undefined as string | undefined,
        queryFn: ({ pageParam }) => sendMessage<TransactionHistoryPage>({ type: 'history:list', before: pageParam }),
        getNextPageParam: (page) => page.nextBefore,
    });

    useEffect(() => {
        const target = loadMoreRef.current;
        if (!target || !history.hasNextPage) return;
        const observer = new IntersectionObserver(([entry]) => {
            if (entry?.isIntersecting && !history.isFetchingNextPage) void history.fetchNextPage();
        });
        observer.observe(target);
        return () => observer.disconnect();
    }, [history.fetchNextPage, history.hasNextPage, history.isFetchingNextPage]);

    const transactions = history.data?.pages.flatMap((page) => page.transactions) ?? [];

    if (rpc?.kind === 'sign-only') return <Navigate to="/wallet" replace />;

    return (
        <WalletFrame
            eyebrow="PARANOID / TRANSACTION HISTORY"
            bottomNav={
                <TransactionNavigation active="history" savedTransactionCount={savedTransactions.data?.length ?? 0} />
            }
        >
            <BackButton fallback="/wallet" />
            <h1 className="mt-0 mb-3 text-2xl leading-[1.15] font-bold">Transaction History</h1>
            <p className="mb-5 text-sm leading-normal text-[#b7c8ba]">
                Recent transactions that included{' '}
                <span className="inline-flex items-center gap-1 align-middle">
                    {truncateAddress(active?.publicKey)}
                    {active && <SolanaIdentifierActions value={active.publicKey} rpc={rpc} />}
                </span>
                .
            </p>
            {(status.isError || history.isError) && (
                <p className={errorClassName}>{errorMessage(status.error ?? history.error)}</p>
            )}
            {!status.isPending && !history.isPending && transactions.length === 0 && !history.isError && (
                <p className={panelClassName}>There are no transactions for this address.</p>
            )}
            <div className="grid gap-2.5">
                {transactions.map((transaction) => (
                    <div
                        key={transaction.signature}
                        className="relative min-w-0 rounded-[6px] border border-[#36433a] bg-[#151a17] p-[14px] text-left text-[#e7f7e9] hover:border-[#68f58a]"
                    >
                        <div className="flex items-center gap-2">
                            <Link
                                className="min-w-0 truncate font-mono text-sm font-semibold no-underline after:absolute after:inset-0 focus-visible:outline-2 focus-visible:outline-[#68f58a]"
                                to="/transaction-history/$signature"
                                params={{ signature: transaction.signature }}
                                title={transaction.signature}
                            >
                                {truncateSignature(transaction.signature)}
                            </Link>
                            <span className="relative z-10 inline-flex">
                                <SolanaIdentifierActions value={transaction.signature} kind="signature" rpc={rpc} />
                            </span>
                        </div>
                        <span
                            className={`mt-2 block text-[11px] tracking-[0.08em] uppercase ${
                                transaction.failed ? 'text-[#ff8f8f]' : 'text-[#68f58a]'
                            }`}
                        >
                            {transaction.failed ? 'Failed' : (transaction.confirmationStatus ?? 'Processed')} / Slot{' '}
                            {transaction.slot.toLocaleString()}
                        </span>
                        <span className="mt-1 block truncate text-xs text-[#b7c8ba]">
                            {transaction.blockTime
                                ? new Date(transaction.blockTime * 1000).toLocaleString()
                                : 'Time unavailable'}
                            {transaction.memo ? ` / ${transaction.memo}` : ''}
                        </span>
                    </div>
                ))}
            </div>
            <div ref={loadMoreRef} className="h-8" aria-hidden="true" />
            {history.isFetchingNextPage && <p className="text-center text-xs text-[#b7c8ba]">Loading more...</p>}
        </WalletFrame>
    );
}
