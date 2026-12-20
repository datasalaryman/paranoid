import { useNavigate } from '@tanstack/react-router';
import { WalletFrame } from '@/extension/ui/components/blocks/wallet-frame';
import { buttonClassName, warningClassName } from '@/extension/ui/components/ui/styles';

export function WelcomePage() {
    const navigate = useNavigate();
    const launchApp = async () => {
        await chrome.storage.local.set({ welcomeCompleted: true });
        await navigate({ to: '/create-password' });
    };

    return (
        <WalletFrame eyebrow="PARANOID / SOLANA WALLET" welcome>
            <div>
                <h1 className="mt-3 mb-2.5 text-[32px] leading-[1.15] font-bold">Paranoid Wallet</h1>
                <p className="m-0 text-[15px] leading-normal text-[#b7c8ba]">A Solana wallet you never have to trust</p>
            </div>
            <div>
                <p className={warningClassName}>Use disposable test keys and review the selected RPC before signing.</p>
                <button className={`${buttonClassName} mt-4 w-full`} onClick={launchApp}>
                    Launch app
                </button>
            </div>
        </WalletFrame>
    );
}
