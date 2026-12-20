import { parseKeypairFile } from '@/extension/shared/keypair-file';
import { useNavigate } from '@tanstack/react-router';
import { useEffect, useEffectEvent, useRef, useState } from 'react';
import { errorMessage } from '@/extension/shared/runtime-messaging';
import { ImportFrame } from '@/extension/ui/components/blocks/import-frame';
import { buttonClassName, panelClassName, secondaryButtonClassName } from '@/extension/ui/components/ui/styles';
import { rememberFileSelection, takeResumedFile } from '@/extension/ui/file-selection';
import { getWalletStatus, nextWalletPath, useImportKeypair, useImportTypedSigner } from '@/extension/ui/queries';

export function KeypairFilePage() {
    const navigate = useNavigate();
    const [fileName, setFileName] = useState('No file selected');
    const [key, setKey] = useState<Awaited<ReturnType<typeof parseKeypairFile>> | null>(null);
    const selection = useRef(0);
    const importKeypair = useImportKeypair();
    const importTyped = useImportTypedSigner();
    const isPending = importKeypair.isPending || importTyped.isPending;

    const selectFile = async (file: File | undefined) => {
        if (isPending) return;
        const current = ++selection.current;
        setKey(null);
        importKeypair.reset();
        importTyped.reset();
        if (!file) {
            setFileName('No file selected');
            importKeypair.setLocalError('Copy one JSON file in your file manager, then paste it here.');
            return;
        }
        setFileName(file.name);
        importKeypair.setLocalError('');
        try {
            const parsed = await parseKeypairFile(await file.text());
            if (current === selection.current) setKey(parsed);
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
            error={importKeypair.error || importTyped.error}
            onBack={() => navigate({ to: '/add-keypair' })}
        >
            <p className="mb-4 text-sm leading-normal text-[#b7c8ba]">
                Choose a Solana CLI keypair or a typed signer JSON file containing a scheme and seed.
            </p>
            <label className={`${secondaryButtonClassName} block text-center`}>
                Choose .json file
                <input
                    className="hidden"
                    type="file"
                    accept="application/json,.json"
                    disabled={isPending}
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
                disabled={!key || isPending}
                onClick={() => {
                    if (!key) return;
                    const onSuccess = async () => navigate({ to: nextWalletPath(await getWalletStatus()) });
                    if ('scheme' in key) importTyped.mutate({ ...key, keypairType: 'keypair-file' }, { onSuccess });
                    else importKeypair.mutate({ ...key, keypairType: 'keypair-file' }, { onSuccess });
                }}
            >
                Import keypair
            </button>
        </ImportFrame>
    );
}
