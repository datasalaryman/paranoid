import { validateMnemonic } from '@scure/bip39';
import { wordlist } from '@scure/bip39/wordlists/english.js';
import { useNavigate } from '@tanstack/react-router';
import { useState } from 'react';
import { keypairFromMnemonic } from '@/extension/shared/mnemonic';
import { ImportFrame } from '@/extension/ui/components/blocks/import-frame';
import { buttonClassName, inputClassName, labelClassName } from '@/extension/ui/components/ui/styles';
import { getWalletStatus, nextWalletPath, useImportKeypair } from '@/extension/ui/queries';

export function SeedPhrasePage() {
    const navigate = useNavigate();
    const [phrase, setPhrase] = useState('');
    const importKeypair = useImportKeypair();

    const submit = () => {
        const normalized = phrase.trim().toLowerCase().replace(/\s+/g, ' ');
        const words = normalized ? normalized.split(' ') : [];
        if ((words.length !== 12 && words.length !== 24) || !validateMnemonic(normalized, wordlist)) {
            importKeypair.setLocalError('Enter a valid 12 or 24 word seed phrase.');
            return;
        }
        importKeypair.mutate(
            { secretKey: Array.from(keypairFromMnemonic(normalized).secretKey), keypairType: 'seed-phrase' },
            {
                onSuccess: async () => navigate({ to: nextWalletPath(await getWalletStatus()) }),
            }
        );
    };

    return (
        <ImportFrame
            title="Import seed phrase"
            error={importKeypair.error}
            onBack={() => navigate({ to: '/add-keypair' })}
        >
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
                }}
                placeholder="word one word two ..."
            />
            <button className={`${buttonClassName} mt-4 w-full`} disabled={importKeypair.isPending} onClick={submit}>
                Import keypair
            </button>
        </ImportFrame>
    );
}
