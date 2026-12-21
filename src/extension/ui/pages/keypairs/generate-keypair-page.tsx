import { useNavigate } from '@tanstack/react-router';
import { WalletFrame } from '@/extension/ui/components/blocks/wallet-frame';
import { buttonClassName, errorClassName, panelClassName, warningClassName } from '@/extension/ui/components/ui/styles';
import { showToast } from '@/extension/ui/components/ui/toast';
import { getWalletStatus, nextWalletPath, useGenerateKeypair } from '@/extension/ui/queries';

export function GenerateKeypairPage() {
    const navigate = useNavigate();
    const generateKeypair = useGenerateKeypair();

    return (
        <WalletFrame eyebrow="PARANOID / ADD KEYPAIR">
            <button
                className="mb-4 cursor-pointer border-0 bg-transparent p-0 text-xs text-[#b7c8ba]"
                type="button"
                disabled={generateKeypair.isPending}
                onClick={() => navigate({ to: '/add-keypair' })}
            >
                &lt; Back
            </button>
            <h1 className="mt-0 mb-3 text-2xl leading-[1.15] font-bold">Generate Ed25519 keypair</h1>
            <p className="mb-4 text-sm leading-normal text-[#b7c8ba]">
                Generate a new non-extractable Ed25519 keypair signer directly in this browser.
            </p>
            <div className={`${panelClassName} border-[#5c4b23] bg-[#1e1a10] text-xs leading-relaxed text-[#ffce73]`}>
                <p className="m-0 font-semibold">No keypair JSON or seed phrase recovery</p>
                <p className="mt-2 mb-0 text-[#e7d6a8]">
                    Because this keypair is generated in Paranoid, you cannot recover the keypair JSON or a seed phrase
                    for your security. The private key is non-extractable and cannot be exported or backed up.
                </p>
                <p className="mt-2 mb-0 text-[#e7d6a8]">
                    If you remove this keypair or clear your browser data, access to this account is permanently lost.
                </p>
            </div>
            {generateKeypair.error && <p className={errorClassName}>{generateKeypair.error}</p>}
            <button
                className={`${buttonClassName} mt-4 w-full`}
                type="button"
                disabled={generateKeypair.isPending}
                onClick={() =>
                    generateKeypair.mutate(undefined, {
                        onSuccess: async () => {
                            showToast('Ed25519 keypair generated.', 'success');
                            await navigate({ to: nextWalletPath(await getWalletStatus()) });
                        },
                    })
                }
            >
                {generateKeypair.isPending ? 'Generating...' : 'Generate keypair'}
            </button>
            <p className={warningClassName}>Use a disposable keypair that does not hold real assets.</p>
        </WalletFrame>
    );
}
