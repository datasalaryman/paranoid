import { WalletFrame } from '@/extension/ui/components/blocks/wallet-frame';
import { buttonClassName } from '@/extension/ui/components/ui/styles';

export function ErrorView({ message, close = false }: { message: string; close?: boolean }) {
    return (
        <WalletFrame eyebrow="PARANOID / WALLET">
            <h1 className="mt-3 mb-5 text-2xl leading-[1.15] font-bold">{message}</h1>
            {close && (
                <button className={buttonClassName} onClick={() => window.close()}>
                    Close
                </button>
            )}
        </WalletFrame>
    );
}
