import type { ConfirmedSignatureInfo } from '@solana/web3.js';
import type { SolanaChain } from '@/lib/solana';
import type { SignerScheme, TypedSignerSchemeId } from '@/lib/typed-signer-schemes';

export type { SignerScheme, TypedSignerSchemeId };

export type ProviderMethod =
    'connect' | 'disconnect' | 'signAndSendTransaction' | 'signTransaction' | 'signAllTransactions' | 'signMessage';

export interface ProviderRequest {
    channel: 'paranoid:page';
    id: string;
    method: ProviderMethod;
    params?: unknown;
}

export interface ProviderResponse {
    channel: 'paranoid:extension';
    id: string;
    result?: unknown;
    error?: string;
}

export type HardwareWalletKind = 'unruggable' | 'ledger';

export interface HardwareSigningPayload {
    label: string;
    messageBase64: string;
    payloadType?: 'transaction' | 'message';
}

export interface HardwareSigningRequest {
    kind: HardwareWalletKind;
    scheme?: TypedSignerSchemeId;
    address: string;
    deviceMac?: string;
    derivationPath?: string;
    deviceModel?: string;
    transport?: 'usb' | 'ble';
    payloads: HardwareSigningPayload[];
}

export interface ApprovalDetails {
    id: string;
    origin: string;
    title: string;
    lines: string[];
    transaction?: boolean;
    canSaveForLater?: boolean;
    canRefreshBlockhash?: boolean;
    balanceChanges?: SolBalanceChange[];
    instructionTree?: InstructionTreeNode[];
    transactionMessage?: string;
    requiredSignerCount?: number;
    transactions?: TransactionReview[];
    hardwareSigner?: HardwareSigningRequest;
}

export interface TransactionReview {
    title: string;
    lines: string[];
    balanceChanges?: SolBalanceChange[];
    instructionTree?: InstructionTreeNode[];
    transactionMessage: string;
    requiredSignerCount: number;
}

export type ApprovalDecision = 'approve' | 'cancel' | 'save-for-later';

export interface SavedTransactionSummary {
    id: string;
    origin: string;
    title: string;
    lines: string[];
    method: 'signTransaction' | 'signAndSendTransaction';
    createdAt: number;
    expiredBlockhash: boolean;
    pinned?: boolean;
    simulationError?: string;
    balanceChanges?: SolBalanceChange[];
    instructionTree?: InstructionTreeNode[];
    transactionMessage: string;
}

export interface TransactionHistoryItem {
    signature: string;
    slot: number;
    blockTime: number | null;
    confirmationStatus: ConfirmedSignatureInfo['confirmationStatus'];
    memo: string | null;
    failed: boolean;
}

export interface TransactionHistoryPage {
    transactions: TransactionHistoryItem[];
    nextBefore?: string;
}

export interface TransactionHistoryDetails {
    balanceChanges: SolBalanceChange[];
    instructionTree: InstructionTreeNode[];
}

export interface InstructionTreeNode {
    programId: string;
    data: number[];
    instructionName?: string;
    innerInstructions: InstructionTreeNode[];
}

export interface SolBalanceChange {
    address: string;
    lamports: number;
}

export type WalletType =
    | 'generated'
    | 'seed-phrase'
    | 'keypair-file'
    | 'imported'
    | 'hardware-unruggable'
    | 'hardware-ledger';

export interface HardwareWalletMetadata {
    kind: HardwareWalletKind;
    deviceMac?: string;
    boardProfile?: string;
    derivationPath?: string;
    deviceModel?: string;
    transport?: 'usb' | 'ble';
}

export interface WalletSummary {
    name: string;
    label: string;
    address?: string;
    publicKey: string;
    scheme?: SignerScheme;
    type: WalletType;
    bump?: number;
    signerPublicKeyLength?: number;
    hardware?: HardwareWalletMetadata;
}

export interface WalletStatus {
    active: WalletSummary | null;
    wallets: WalletSummary[];
    activeRpc: ActiveRpcSummary | null;
    rpcs: RpcSummary[];
    balance: number | null;
}

export interface RpcSummary {
    id: string;
    name: string;
    kind: 'localnet' | 'edgenet' | 'devnet' | 'testnet' | 'custom' | 'sign-only';
    chain: SolanaChain | null;
    explorerMainnet?: boolean;
}

export interface ActiveRpcSummary extends RpcSummary {
    url: string;
}

export interface VaultStatus {
    configured: boolean;
    unlocked: boolean;
}
