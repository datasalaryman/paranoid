import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import type {
    SavedTransactionSummary,
    SignerScheme,
    TypedSignerSchemeId,
    WalletStatus,
    WalletType,
} from '@/extension/shared/messages';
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
    const queryClient = useQueryClient();
    const [localError, setLocalError] = useState('');
    const mutation = useMutation({
        mutationFn: ({
            secretKey,
            keypairType,
        }: {
            secretKey: number[];
            keypairType: 'seed-phrase' | 'keypair-file';
        }) =>
            sendMessage<{ name: string; publicKey: string; type: WalletType }>({
                type: 'wallet:import',
                secretKey,
                keypairType,
            }),
        onSuccess: async () => {
            await queryClient.invalidateQueries({ queryKey: ['wallet-status'] });
        },
    });
    return {
        ...mutation,
        error: localError || (mutation.isError ? errorMessage(mutation.error) : ''),
        setLocalError,
    };
}

export function useImportTypedSigner() {
    const queryClient = useQueryClient();
    const [localError, setLocalError] = useState('');
    const mutation = useMutation({
        mutationFn: ({
            scheme,
            seed,
            keypairType = 'seed-phrase',
        }: {
            scheme: TypedSignerSchemeId;
            seed: number[];
            keypairType?: 'seed-phrase' | 'keypair-file';
        }) =>
            sendMessage<{
                name: string;
                address: string;
                publicKey: string;
                scheme: SignerScheme;
                type: WalletType;
                bump: number;
                signerPublicKeyLength: number;
            }>({
                type: 'wallet:import-typed-signer',
                scheme,
                seed,
                keypairType,
            }),
        onSuccess: async () => {
            await queryClient.invalidateQueries({ queryKey: ['wallet-status'] });
        },
    });
    return {
        ...mutation,
        error: localError || (mutation.isError ? errorMessage(mutation.error) : ''),
        setLocalError,
    };
}

export function useGenerateKeypair() {
    const queryClient = useQueryClient();
    const mutation = useMutation({
        mutationFn: () =>
            sendMessage<{ name: string; publicKey: string; type: 'generated' }>({ type: 'wallet:generate' }),
        onSuccess: async () => {
            await queryClient.invalidateQueries({ queryKey: ['wallet-status'] });
        },
    });
    return {
        ...mutation,
        error: mutation.isError ? errorMessage(mutation.error) : '',
    };
}

export function useGenerateTypedSigner() {
    const queryClient = useQueryClient();
    const mutation = useMutation({
        mutationFn: (scheme: TypedSignerSchemeId) =>
            sendMessage<{
                name: string;
                address: string;
                publicKey: string;
                scheme: TypedSignerSchemeId;
                type: 'generated';
                bump: number;
                signerPublicKeyLength: number;
            }>({ type: 'wallet:generate-typed-signer', scheme }),
        onSuccess: async () => {
            await queryClient.invalidateQueries({ queryKey: ['wallet-status'] });
        },
    });
    return {
        ...mutation,
        error: mutation.isError ? errorMessage(mutation.error) : '',
    };
}
