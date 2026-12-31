import { Connection } from '@solana/web3.js';
import type { ProviderRequest } from '@/extension/shared/messages';
import { getActiveRpc, type ActiveRpc } from '@/extension/storage/rpcs';
import type { SolanaChain } from '@/lib/solana';

const MAINNET_GENESIS_HASH = '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp';
const DEVNET_GENESIS_HASH = 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG';
const TESTNET_GENESIS_HASH = '4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY';
const EDGENET_GENESIS_HASH = 'wnK3YuJPu95kQmNkCsSNZVphQBANPDxqXVrwBQndFWk';

export async function requireActiveRpc(): Promise<ActiveRpc> {
    const rpc = await getActiveRpc();
    if (!rpc) throw new Error('Add an RPC before connecting to Paranoid');
    return rpc;
}

export function validateRequestedChain(request: ProviderRequest, rpcChain: SolanaChain | null): void {
    if (rpcChain === null) {
        if (request.method === 'signAndSendTransaction') {
            throw new Error('Select an RPC to sign and send transactions');
        }
        return;
    }
    if (request.method === 'connect' || request.method === 'disconnect') return;
    const chain = (request.params as { chain?: SolanaChain } | undefined)?.chain;
    if (!chain) return;
    if (chain !== rpcChain) throw new Error(`The dapp requested ${chain}, but the active RPC uses ${rpcChain}`);
}

export async function resolveRpcChain(url: string, kind: ActiveRpc['kind'] = 'custom'): Promise<SolanaChain> {
    const genesisHash = await new Connection(url, 'confirmed').getGenesisHash();
    if (genesisHash === MAINNET_GENESIS_HASH) return 'solana:mainnet';
    if (genesisHash === DEVNET_GENESIS_HASH) return 'solana:devnet';
    if (genesisHash === TESTNET_GENESIS_HASH) return 'solana:testnet';
    if (genesisHash === EDGENET_GENESIS_HASH) return 'solana:edgenet';
    // Custom endpoints may be mainnet forks with their own genesis hash.
    // Built-in Localnet and Edgenet profiles retain their cluster chain across resets.
    if (kind === 'localnet') return 'solana:localnet';
    if (kind === 'edgenet') return 'solana:edgenet';
    return 'solana:mainnet';
}
