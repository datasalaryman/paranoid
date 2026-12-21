import { validateMnemonic } from '@scure/bip39';
import { wordlist } from '@scure/bip39/wordlists/english.js';
import { useNavigate } from '@tanstack/react-router';
import { useState } from 'react';
import { formatSignerScheme } from '@/extension/shared/format';
import type { SignerScheme } from '@/extension/shared/messages';
import { keypairFromMnemonic, seedFromMnemonic } from '@/extension/shared/mnemonic';
import { ImportFrame } from '@/extension/ui/components/blocks/import-frame';
import { buttonClassName, inputClassName, labelClassName } from '@/extension/ui/components/ui/styles';
import { getWalletStatus, nextWalletPath, useImportKeypair, useImportTypedSigner } from '@/extension/ui/queries';
import {
    ED25519_SCHEME_ID,
    getTypedSignerScheme,
    isTypedSignerSchemeId,
    listTypedSignerSchemes,
} from '@/lib/typed-signer-schemes';

export function SeedPhrasePage() {
    const navigate = useNavigate();
    const typedSchemes = listTypedSignerSchemes();
    const [phrase, setPhrase] = useState('');
    const [scheme, setScheme] = useState<SignerScheme>(ED25519_SCHEME_ID);
    const importKeypair = useImportKeypair();
    const importTypedSigner = useImportTypedSigner();
    const isTypedScheme = isTypedSignerSchemeId(scheme);
    const isPending = importKeypair.isPending || importTypedSigner.isPending;
    const error = isTypedScheme ? importTypedSigner.error : importKeypair.error;

    const submit = async () => {
        const normalized = phrase.trim().toLowerCase().replace(/\s+/g, ' ');
        const words = normalized ? normalized.split(' ') : [];
        if ((words.length !== 12 && words.length !== 24) || !validateMnemonic(normalized, wordlist)) {
            const message = 'Enter a valid 12 or 24 word seed phrase.';
            if (isTypedScheme) importTypedSigner.setLocalError(message);
            else importKeypair.setLocalError(message);
            return;
        }
        if (isTypedScheme) {
            const descriptor = getTypedSignerScheme(scheme);
            const seed = seedFromMnemonic(normalized, descriptor.seedLength);
            try {
                importTypedSigner.mutate(
                    { scheme, seed: Array.from(seed), keypairType: 'seed-phrase' },
                    {
                        onSuccess: async () => navigate({ to: nextWalletPath(await getWalletStatus()) }),
                    }
                );
            } finally {
                seed.fill(0);
            }
            return;
        }
        const keypair = await keypairFromMnemonic(normalized);
        const secretKey = keypair.secretKey;
        try {
            importKeypair.mutate(
                { secretKey: Array.from(secretKey), keypairType: 'seed-phrase' },
                {
                    onSuccess: async () => navigate({ to: nextWalletPath(await getWalletStatus()) }),
                }
            );
        } finally {
            secretKey.fill(0);
        }
    };

    return (
        <ImportFrame title="Import seed phrase" error={error} onBack={() => navigate({ to: '/add-keypair' })}>
            <fieldset className="mb-4 border-0 p-0">
                <legend className={labelClassName}>Signer scheme</legend>
                <div className="grid grid-cols-2 gap-2">
                    <button
                        type="button"
                        disabled={isPending}
                        aria-pressed={scheme === ED25519_SCHEME_ID}
                        className={`cursor-pointer rounded-[6px] border p-2.5 text-xs font-semibold ${
                            scheme === ED25519_SCHEME_ID
                                ? 'border-[#68f58a] bg-[#142419] text-[#b9ffca]'
                                : 'border-[#36433a] bg-[#151a17] text-[#b7c8ba]'
                        }`}
                        onClick={() => {
                            setScheme(ED25519_SCHEME_ID);
                            importKeypair.setLocalError('');
                            importTypedSigner.setLocalError('');
                        }}
                    >
                        Ed25519
                    </button>
                    {typedSchemes.map((descriptor) => (
                        <button
                            key={descriptor.id}
                            type="button"
                            disabled={isPending}
                            aria-pressed={scheme === descriptor.id}
                            className={`cursor-pointer rounded-[6px] border p-2.5 text-xs font-semibold ${
                                scheme === descriptor.id
                                    ? 'border-[#68f58a] bg-[#142419] text-[#b9ffca]'
                                    : 'border-[#36433a] bg-[#151a17] text-[#b7c8ba]'
                            }`}
                            onClick={() => {
                                setScheme(descriptor.id);
                                importKeypair.setLocalError('');
                                importTypedSigner.setLocalError('');
                            }}
                        >
                            {descriptor.shortLabel}
                        </button>
                    ))}
                </div>
            </fieldset>
            <label className={labelClassName} htmlFor="seed-phrase">
                12 or 24 words
            </label>
            <textarea
                id="seed-phrase"
                className={`${inputClassName} min-h-32 resize-none`}
                value={phrase}
                autoComplete="off"
                spellCheck={false}
                onChange={(event) => {
                    setPhrase(event.target.value);
                    importKeypair.setLocalError('');
                    importTypedSigner.setLocalError('');
                }}
                placeholder="word one word two ..."
            />
            <button className={`${buttonClassName} mt-4 w-full`} disabled={isPending} onClick={() => void submit()}>
                {isTypedScheme ? `Import ${formatSignerScheme(scheme)} signer` : 'Import keypair'}
            </button>
        </ImportFrame>
    );
}
