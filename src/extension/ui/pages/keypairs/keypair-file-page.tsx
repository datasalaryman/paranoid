import { Keypair } from '@solana/web3.js';
import { useNavigate } from '@tanstack/react-router';
import { useEffect, useEffectEvent, useRef, useState } from 'react';
import { errorMessage } from '@/extension/shared/runtime-messaging';
import { ImportFrame } from '@/extension/ui/components/blocks/import-frame';
import { buttonClassName, panelClassName, secondaryButtonClassName } from '@/extension/ui/components/ui/styles';
import { rememberFileSelection, takeResumedFile } from '@/extension/ui/file-selection';
import { getWalletStatus, nextWalletPath, useImportKeypair } from '@/extension/ui/queries';

export function KeypairFilePage() {
    const navigate = useNavigate();
    const [fileName, setFileName] = useState('No file selected');
    const [secretKey, setSecretKey] = useState<number[] | null>(null);
    const selection = useRef(0);
    const importKeypair = useImportKeypair();

    const selectFile = async (file: File | undefined) => {
        if (importKeypair.isPending) return;
        const current = ++selection.current;
        setSecretKey(null);
        if (!file) {
            setFileName('No file selected');
            importKeypair.setLocalError('Copy one JSON file in your file manager, then paste it here.');
            return;
        }
        setFileName(file.name);
        importKeypair.setLocalError('');
        try {
            const text = await file.text();
            if (current !== selection.current) return;
            const parsed: unknown = JSON.parse(text);
            if (
                !Array.isArray(parsed) ||
                parsed.length !== 64 ||
                parsed.some((value) => !Number.isInteger(value) || value < 0 || value > 255)
            ) {
                throw new Error('Select a Solana keypair JSON file containing 64 bytes.');
            }
            Keypair.fromSecretKey(new Uint8Array(parsed));
            setSecretKey(parsed as number[]);
        } catch (error) {
            if (current === selection.current) importKeypair.setLocalError(errorMessage(error));
        }
    };

    const loadFile = useEffectEvent(selectFile);
    useEffect(() => {
        const resumed = takeResumedFile();
        if (resumed) void loadFile(resumed);
        const paste = (event: ClipboardEvent) => {
            event.preventDefault();
            const files = event.clipboardData?.files;
            void loadFile(files?.length === 1 ? files[0] : undefined);
        };
        document.addEventListener('paste', paste);
        return () => document.removeEventListener('paste', paste);
    }, []);

    return (
        <ImportFrame
            title="Select keypair file"
            error={importKeypair.error}
            onBack={() => navigate({ to: '/add-keypair' })}
        >
            <p className="mb-4 text-sm leading-normal text-[#b7c8ba]">Choose the JSON file created by solana-keygen.</p>
            <label className={`${secondaryButtonClassName} block text-center`}>
                Choose .json file
                <input
                    className="hidden"
                    type="file"
                    accept="application/json,.json"
                    disabled={importKeypair.isPending}
                    onInput={(event) => {
                        const file = event.currentTarget.files?.[0];
                        if (!file) return;
                        rememberFileSelection(file);
                        void selectFile(file);
                        event.currentTarget.value = '';
                    }}
                />
            </label>
            <p className={`${panelClassName} truncate text-sm`}>{fileName}</p>
            <button
                className={`${buttonClassName} mt-4 w-full`}
                disabled={!secretKey || importKeypair.isPending}
                onClick={() =>
                    secretKey &&
                    importKeypair.mutate(
                        { secretKey, keypairType: 'keypair-file' },
                        {
                            onSuccess: async () => navigate({ to: nextWalletPath(await getWalletStatus()) }),
                        }
                    )
                }
            >
                Import keypair
            </button>
        </ImportFrame>
    );
}
