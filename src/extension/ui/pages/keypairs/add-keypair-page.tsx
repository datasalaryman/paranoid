import { useNavigate } from '@tanstack/react-router';
import { WalletFrame } from '@/extension/ui/components/blocks/wallet-frame';
import { BackButton } from '@/extension/ui/components/ui/back-button';
import {
    buttonClassName,
    panelClassName,
    secondaryButtonClassName,
    warningClassName,
} from '@/extension/ui/components/ui/styles';

export function AddKeypairPage() {
    const navigate = useNavigate();

    return (
        <WalletFrame eyebrow="PARANOID / ADD KEYPAIR">
            <BackButton fallback="/wallet" />
            <h1 className="mt-3 mb-3 text-2xl leading-[1.15] font-bold">Add Keypair</h1>
            <p className="mb-5 text-sm leading-normal text-[#b7c8ba]">
                Generate a new Ed25519 keypair or v2 typed transaction signer in this browser, or import an existing
                keypair.
            </p>
            <code className={`${panelClassName} block [overflow-wrap:anywhere] text-[#68f58a]`}>
                solana-keygen new -o ./&lt;your custom filename&gt;.json
            </code>
            <p className={warningClassName}>Use a disposable keypair that does not hold real assets.</p>
            <div className="mt-6 grid gap-2.5">
                <button className={buttonClassName} onClick={() => navigate({ to: '/add-keypair/generate' })}>
                    Generate Ed25519 keypair
                </button>
                <button
                    className={secondaryButtonClassName}
                    onClick={() => navigate({ to: '/add-keypair/typed-signer' })}
                >
                    Generate typed signer (Post-Quantum)
                </button>
                <button
                    className={secondaryButtonClassName}
                    onClick={() => navigate({ to: '/add-keypair/seed-phrase' })}
                >
                    Import seed phrase
                </button>
                <button className={secondaryButtonClassName} onClick={() => navigate({ to: '/add-keypair/file' })}>
                    Select keypair JSON
                </button>
            </div>
        </WalletFrame>
    );
}
