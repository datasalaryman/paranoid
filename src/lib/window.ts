import type {
    PublicKey,
    SendOptions,
    Transaction,
    TransactionId,
    TransactionSignature,
    TransactionV2,
    VersionedTransaction,
} from '@solana/web3.js';
import type { SolanaChain } from '@/lib/solana';

export type ParanoidTransaction = Transaction | VersionedTransaction | TransactionV2;

export interface Event {
    connect(...args: unknown[]): unknown;
    disconnect(...args: unknown[]): unknown;
    accountChanged(...args: unknown[]): unknown;
}

export interface EventEmitter {
    on<E extends keyof Event>(event: E, listener: Event[E], context?: any): void;
    off<E extends keyof Event>(event: E, listener: Event[E], context?: any): void;
}

export interface ParanoidProvider extends EventEmitter {
    publicKey: PublicKey | null;
    connect(options?: { onlyIfTrusted?: boolean }): Promise<{ publicKey: PublicKey }>;
    disconnect(): Promise<void>;
    signAndSendTransaction<T extends ParanoidTransaction>(
        transaction: T,
        options?: SendOptions,
        chain?: SolanaChain
    ): Promise<{ signature: TransactionSignature | TransactionId }>;
    signTransaction<T extends ParanoidTransaction>(transaction: T, chain?: SolanaChain): Promise<T>;
    signAllTransactions<T extends ParanoidTransaction>(transactions: T[], chain?: SolanaChain): Promise<T[]>;
    signMessage(message: Uint8Array): Promise<{ signature: Uint8Array }>;
}
