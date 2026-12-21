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

    const openHardwareWindow = (device: 'unruggable' | 'ledger') => {
        const url = chrome.runtime.getURL(
            device === 'ledger' ? 'hardware.html?device=ledger&mode=connect' : 'hardware.html?mode=connect'
        );
        if (chrome.tabs?.create) {
            void chrome.tabs.create({ url, active: true });
            window.close();
            return;
        }
        if (chrome.windows?.create) {
            void chrome.windows.create({
                url,
                type: 'normal',
                width: 480,
                height: 680,
                focused: true,
            });
            window.close();
            return;
        }
        if (device === 'ledger') {
            void navigate({
                to: '/hardware/ledger',
                search: { mode: 'connect', address: undefined, derivationPath: undefined },
            });
            return;
        }
        void navigate({ to: '/hardware/unruggable', search: { mode: 'connect', address: undefined, deviceMac: undefined } });
    };

    return (
        <WalletFrame eyebrow="PARANOID / ADD KEYPAIR">
            <BackButton fallback="/wallet" />
            <h1 className="mt-3 mb-3 text-2xl leading-[1.15] font-bold">Add Keypair</h1>
            <p className="mb-5 text-sm leading-normal text-[#b7c8ba]">
                Connect a Ledger or Unruggable hardware wallet, generate a new Ed25519 keypair or v2 typed transaction
                signer in this browser, or import an existing keypair.
            </p>
            <code className={`${panelClassName} block [overflow-wrap:anywhere] text-[#68f58a]`}>
                solana-keygen new -o ./&lt;your custom filename&gt;.json
            </code>
            <p className={warningClassName}>Use a disposable keypair for hot keys that do not use hardware signing.</p>
            <div className="mt-6 grid gap-2.5">
                <button className={buttonClassName} onClick={() => openHardwareWindow('ledger')}>
                    Connect Ledger (Hardware)
                </button>
                <button className={buttonClassName} onClick={() => openHardwareWindow('unruggable')}>
                    Connect Unruggable (Hardware)
                </button>
                <button className={secondaryButtonClassName} onClick={() => navigate({ to: '/add-keypair/generate' })}>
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
