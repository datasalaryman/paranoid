import { useMutation, useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import type { SavedTransactionSummary, WalletStatus } from '@/extension/shared/messages';
import { errorMessage, sendMessage } from '@/extension/shared/runtime-messaging';

export function getWalletStatus(): Promise<WalletStatus> {
    return sendMessage<WalletStatus>({ type: 'wallet:status' });
}

export function nextWalletPath(status: WalletStatus): '/add-keypair' | '/add-rpc' | '/wallet' {
    if (!status.active) return '/add-keypair';
    return status.activeRpc ? '/wallet' : '/add-rpc';
}

export function useWalletStatus() {
    return useQuery({
        queryKey: ['wallet-status'],
        queryFn: getWalletStatus,
    });
}

export function useSavedTransactions(publicKey?: string, rpcId?: string) {
    return useQuery({
        queryKey: ['saved-transactions', publicKey, rpcId],
        enabled: Boolean(publicKey && rpcId && rpcId !== 'sign-only'),
        queryFn: () => sendMessage<SavedTransactionSummary[]>({ type: 'saved-transactions:list' }),
    });
}

export function useImportKeypair() {
    const [localError, setLocalError] = useState('');
    const mutation = useMutation({
        mutationFn: (secretKey: number[]) =>
            sendMessage<{ name: string; publicKey: string }>({ type: 'wallet:import', secretKey }),
    });
    return {
        ...mutation,
        error: localError || (mutation.isError ? errorMessage(mutation.error) : ''),
        setLocalError,
    };
}
