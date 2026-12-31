import type { HardwareWalletKind, SignerScheme, WalletType } from '@/extension/shared/messages';
import { ED25519_SCHEME_ID, getTypedSignerScheme, isTypedSignerSchemeId } from '@/lib/typed-signer-schemes';

export function truncateAddress(address: string): string;
export function truncateAddress(address: string | undefined): string;
export function truncateAddress(address: string | undefined): string {
    return address ? `${address.slice(0, 4)}...${address.slice(-4)}` : 'Loading...';
}

export function truncateSignature(signature: string): string {
    return signature.length > 24 ? `${signature.slice(0, 12)}...${signature.slice(-12)}` : signature;
}

export function formatBalance(lamports: number | null | undefined): string {
    if (lamports === undefined) return 'Loading...';
    if (lamports === null) return 'Unavailable';
    return `${(lamports / 1_000_000_000).toLocaleString(undefined, { maximumFractionDigits: 9 })} SOL`;
}

export function formatSolChange(lamports: number): string {
    if (lamports === 0) return 'No change';
    const amount = (Math.abs(lamports) / 1_000_000_000).toLocaleString(undefined, { maximumFractionDigits: 9 });
    return `${lamports > 0 ? '+' : '-'}${amount} SOL`;
}

export function formatHardwareWalletName(kind: HardwareWalletKind): string {
    switch (kind) {
        case 'unruggable':
            return 'Unruggable';
        case 'ledger':
            return 'Ledger';
    }
}

export function formatWalletType(type: WalletType): string {
    switch (type) {
        case 'generated':
            return 'Generated';
        case 'seed-phrase':
            return 'Seed phrase';
        case 'keypair-file':
            return 'Keypair JSON';
        case 'imported':
            return 'Imported';
        case 'hardware-unruggable':
            return 'Unruggable';
        case 'hardware-ledger':
            return 'Ledger';
    }
}

export function formatSignerScheme(scheme: SignerScheme | undefined): string {
    if (!scheme || scheme === ED25519_SCHEME_ID) return 'Ed25519';
    if (isTypedSignerSchemeId(scheme)) return getTypedSignerScheme(scheme).label;
    return scheme;
}
