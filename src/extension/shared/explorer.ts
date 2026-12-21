import type { ActiveRpcSummary } from '@/extension/shared/messages';
import {
    getSolanaExplorerAccountTokensUrl,
    getSolanaExplorerAccountUrl,
    getSolanaExplorerTransactionUrl,
    type SolanaChain,
} from '@/lib/solana';

function resolveExplorerContext(rpc: ActiveRpcSummary | null | undefined): {
    chain: SolanaChain;
    customRpcUrl?: string;
} | null {
    if (!rpc?.chain) return null;
    const explorerMainnet = rpc.kind === 'custom' && rpc.explorerMainnet;
    return {
        chain: explorerMainnet ? 'solana:mainnet' : rpc.chain,
        customRpcUrl:
            !explorerMainnet && (rpc.kind === 'custom' || rpc.kind === 'localnet' || rpc.kind === 'edgenet')
                ? rpc.url
                : undefined,
    };
}

export function getRpcExplorerAccountUrl(
    address: string,
    rpc: ActiveRpcSummary | null | undefined
): string | undefined {
    const context = resolveExplorerContext(rpc);
    return context ? getSolanaExplorerAccountUrl(address, context.chain, context.customRpcUrl) : undefined;
}

export function getRpcExplorerAccountTokensUrl(
    address: string,
    rpc: ActiveRpcSummary | null | undefined
): string | undefined {
    const context = resolveExplorerContext(rpc);
    return context ? getSolanaExplorerAccountTokensUrl(address, context.chain, context.customRpcUrl) : undefined;
}

export function getRpcExplorerTransactionUrl(
    signature: string,
    rpc: ActiveRpcSummary | null | undefined
): string | undefined {
    const context = resolveExplorerContext(rpc);
    return context ? getSolanaExplorerTransactionUrl(signature, context.chain, context.customRpcUrl) : undefined;
}
