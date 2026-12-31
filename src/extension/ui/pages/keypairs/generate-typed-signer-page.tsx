import { useNavigate } from '@tanstack/react-router';
import { useState } from 'react';
import { WalletFrame } from '@/extension/ui/components/blocks/wallet-frame';
import {
    buttonClassName,
    errorClassName,
    labelClassName,
    panelClassName,
    warningClassName,
} from '@/extension/ui/components/ui/styles';
import { showToast } from '@/extension/ui/components/ui/toast';
import { getWalletStatus, nextWalletPath, useGenerateTypedSigner } from '@/extension/ui/queries';
import { listTypedSignerSchemes, type TypedSignerSchemeId } from '@/lib/typed-signer-schemes';

export function GenerateTypedSignerPage() {
    const navigate = useNavigate();
    const schemes = listTypedSignerSchemes();
    const [selectedId, setSelectedId] = useState<TypedSignerSchemeId>(schemes[0]!.id);
    const selected = schemes.find(({ id }) => id === selectedId) ?? schemes[0]!;
    const generateTypedSigner = useGenerateTypedSigner();
    const wireHex = `0x${selected.wireId.toString(16).padStart(2, '0')}`;

    return (
        <WalletFrame eyebrow="PARANOID / TYPED SIGNER">
            <button
                className="mb-4 cursor-pointer border-0 bg-transparent p-0 text-xs text-[#b7c8ba]"
                type="button"
                disabled={generateTypedSigner.isPending}
                onClick={() => navigate({ to: '/add-keypair' })}
            >
                &lt; Back
            </button>
            <h1 className="mt-0 mb-3 text-2xl leading-[1.15] font-bold">Generate typed signer</h1>
            <p className="mb-4 text-sm leading-normal text-[#b7c8ba]">
                Generate a v2 typed transaction signer (SIMD-0759) using a registered non-Ed25519 signature scheme.
            </p>
            <fieldset className="mb-4 border-0 p-0">
                <legend className={labelClassName}>Signature scheme</legend>
                <div className="grid gap-2">
                    {schemes.map((scheme) => (
                        <button
                            key={scheme.id}
                            type="button"
                            disabled={generateTypedSigner.isPending}
                            aria-pressed={scheme.id === selected.id}
                            className={`flex cursor-pointer items-center justify-between rounded-[6px] border p-3 text-left text-xs ${
                                scheme.id === selected.id
                                    ? 'border-[#68f58a] bg-[#142419] text-[#b9ffca]'
                                    : 'border-[#36433a] bg-[#151a17] text-[#b7c8ba]'
                            }`}
                            onClick={() => setSelectedId(scheme.id)}
                        >
                            <span className="font-semibold">
                                {scheme.label} ({scheme.standard})
                            </span>
                            <span className="font-mono text-[10px] uppercase">
                                0x{scheme.wireId.toString(16).padStart(2, '0')}
                                {scheme.postQuantum ? ' · PQ' : ''}
                            </span>
                        </button>
                    ))}
                </div>
            </fieldset>
            <div className={`${panelClassName} space-y-2 text-xs leading-relaxed text-[#b7c8ba]`}>
                <p className="m-0 font-semibold text-[#68f58a]">How typed signers work</p>
                <p className="m-0">
                    Your 32-byte Solana address is an off-curve System Program PDA derived from scheme {wireHex} and the
                    SHA-256 hash of your {selected.publicKeyLength.toLocaleString()}-byte {selected.label} public key.
                    Addresses no longer map 1-to-1 with public keys.
                </p>
                <p className="m-0">
                    {selected.label} typed signers can only sign v2 transactions, where the canonical bump, public key,
                    and {selected.signatureLength.toLocaleString()}-byte signature are encoded inline in
                    TypedSignatures.
                </p>
                <p className="m-0 text-[#e7d6a8]">
                    Your {selected.seedLength}-byte seed is encrypted at rest in the browser vault. Removing this signer
                    permanently deletes access to its address.
                </p>
            </div>
            {generateTypedSigner.error && <p className={errorClassName}>{generateTypedSigner.error}</p>}
            <button
                className={`${buttonClassName} mt-4 w-full`}
                type="button"
                disabled={generateTypedSigner.isPending}
                onClick={() =>
                    generateTypedSigner.mutate(selected.id, {
                        onSuccess: async () => {
                            showToast(`${selected.label} typed signer generated.`, 'success');
                            await navigate({ to: nextWalletPath(await getWalletStatus()) });
                        },
                    })
                }
            >
                {generateTypedSigner.isPending ? 'Generating...' : `Generate ${selected.label} typed signer`}
            </button>
            <p className={warningClassName}>Use a disposable signer that does not hold real assets.</p>
        </WalletFrame>
    );
}
