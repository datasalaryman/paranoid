// This is copied from @solana/wallet-standard-chains

import type { IdentifierString } from '@wallet-standard/base';
import { Transaction, VersionedTransaction } from '@solana/web3.js';
import bs58 from 'bs58';
import { V1Transaction } from './transaction-v1';
import { V2Transaction } from './transaction-v2';

/** Solana Mainnet (beta) cluster, e.g. https://api.mainnet-beta.solana.com */
export const SOLANA_MAINNET_CHAIN = 'solana:mainnet';

/** Solana Devnet cluster, e.g. https://api.devnet.solana.com */
export const SOLANA_DEVNET_CHAIN = 'solana:devnet';

/** Solana Testnet cluster, e.g. https://api.testnet.solana.com */
export const SOLANA_TESTNET_CHAIN = 'solana:testnet';

/** Solana Edgenet cluster, e.g. https://edgenet.solana.com */
export const SOLANA_EDGENET_CHAIN = 'solana:edgenet';

/** Solana Localnet cluster, e.g. http://localhost:8899 */
export const SOLANA_LOCALNET_CHAIN = 'solana:localnet';

/** Array of all Solana clusters */
export const SOLANA_CHAINS = [
    SOLANA_MAINNET_CHAIN,
    SOLANA_DEVNET_CHAIN,
    SOLANA_TESTNET_CHAIN,
    SOLANA_EDGENET_CHAIN,
    SOLANA_LOCALNET_CHAIN,
] as const;

/** Type of all Solana clusters */
export type SolanaChain = (typeof SOLANA_CHAINS)[number];

/**
 * Check if a chain corresponds with one of the Solana clusters.
 */
export function isSolanaChain(chain: IdentifierString): chain is SolanaChain {
    return SOLANA_CHAINS.includes(chain as SolanaChain);
}

export function getSolanaExplorerAccountUrl(address: string, chain: SolanaChain, customRpcUrl?: string): string {
    const explorerUrl = new URL(`/address/${encodeURIComponent(address)}`, 'https://explorer.solana.com');

    if (customRpcUrl) {
        explorerUrl.searchParams.set('cluster', 'custom');
        explorerUrl.searchParams.set('customUrl', customRpcUrl);
    } else if (chain !== SOLANA_MAINNET_CHAIN) {
        explorerUrl.searchParams.set('cluster', chain.replace('solana:', ''));
    }

    return explorerUrl.toString();
}

export function getSolanaExplorerAccountTokensUrl(address: string, chain: SolanaChain, customRpcUrl?: string): string {
    const explorerUrl = new URL(`/address/${encodeURIComponent(address)}/tokens`, 'https://explorer.solana.com');

    if (customRpcUrl) {
        explorerUrl.searchParams.set('cluster', 'custom');
        explorerUrl.searchParams.set('customUrl', customRpcUrl);
    } else if (chain !== SOLANA_MAINNET_CHAIN) {
        explorerUrl.searchParams.set('cluster', chain.replace('solana:', ''));
    }

    return explorerUrl.toString();
}

export function getSolanaExplorerTransactionUrl(signature: string, chain: SolanaChain, customRpcUrl?: string): string {
    const explorerUrl = new URL(`/tx/${encodeURIComponent(signature)}`, 'https://explorer.solana.com');

    if (customRpcUrl) {
        explorerUrl.searchParams.set('cluster', 'custom');
        explorerUrl.searchParams.set('customUrl', customRpcUrl);
    } else if (chain !== SOLANA_MAINNET_CHAIN) {
        explorerUrl.searchParams.set('cluster', chain.replace('solana:', ''));
    }

    return explorerUrl.toString();
}

export function isVersionedTransaction(
    transaction: Transaction | VersionedTransaction
): transaction is VersionedTransaction {
    return 'version' in transaction;
}

export function isV2TransactionId(value: string): boolean {
    return /^[0-9a-f]{64}$/.test(value);
}

export function decodeSignatureOrTransactionId(value: string, isV2 = false): Uint8Array {
    if (isV2 && isV2TransactionId(value)) {
        const bytes = new Uint8Array(32);
        for (let i = 0; i < 32; i++) {
            bytes[i] = Number.parseInt(value.slice(i * 2, i * 2 + 2), 16);
        }
        return bytes;
    }
    return bs58.decode(value);
}

export function deserializeTransaction(transaction: Uint8Array): Transaction | VersionedTransaction {
    if (transaction[0] === 0x82) return new V2Transaction(transaction);
    if (transaction[0] === 0x81) return new V1Transaction(transaction);
    try {
        return VersionedTransaction.deserialize(transaction);
    } catch {
        return Transaction.from(transaction);
    }
}
