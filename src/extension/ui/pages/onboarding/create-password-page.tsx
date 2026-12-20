import { useMutation } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { type FormEvent, useState } from 'react';
import { errorMessage, sendMessage } from '@/extension/shared/runtime-messaging';
import { WalletFrame } from '@/extension/ui/components/blocks/wallet-frame';
import {
    buttonClassName,
    errorClassName,
    inputClassName,
    labelClassName,
    warningClassName,
} from '@/extension/ui/components/ui/styles';
import { getWalletStatus, nextWalletPath } from '@/extension/ui/queries';

export function CreatePasswordPage() {
    const navigate = useNavigate();
    const [password, setPassword] = useState('');
    const [confirmation, setConfirmation] = useState('');
    const [localError, setLocalError] = useState('');
    const setup = useMutation({
        mutationFn: (value: string) => sendMessage<boolean>({ type: 'wallet:setup-vault', password: value }),
        onSuccess: async () => {
            setPassword('');
            setConfirmation('');
            await navigate({ to: nextWalletPath(await getWalletStatus()) });
        },
    });

    const submit = (event: FormEvent) => {
        event.preventDefault();
        if (password.length < 8) {
            setLocalError('Use at least 8 characters. A longer password is safer.');
            return;
        }
        if (password !== confirmation) {
            setLocalError('Passwords do not match.');
            return;
        }
        setLocalError('');
        setup.mutate(password);
    };

    return (
        <WalletFrame eyebrow="PARANOID / SECURE WALLET">
            <h1 className="mt-3 mb-3 text-2xl leading-[1.15] font-bold">Create a password</h1>
            <p className="mb-5 text-sm leading-normal text-[#b7c8ba]">
                Your password encrypts every keypair before it is stored. Paranoid cannot recover it.
            </p>
            <form onSubmit={submit}>
                <label className={labelClassName} htmlFor="password">
                    Password
                </label>
                <input
                    id="password"
                    className={inputClassName}
                    type="password"
                    autoComplete="new-password"
                    value={password}
                    onChange={(event) => {
                        setPassword(event.target.value);
                        setLocalError('');
                    }}
                    autoFocus
                />
                <label className={labelClassName} htmlFor="confirm-password">
                    Confirm password
                </label>
                <input
                    id="confirm-password"
                    className={inputClassName}
                    type="password"
                    autoComplete="new-password"
                    value={confirmation}
                    onChange={(event) => {
                        setConfirmation(event.target.value);
                        setLocalError('');
                    }}
                />
                {(localError || setup.isError) && (
                    <p className={errorClassName}>{localError || errorMessage(setup.error)}</p>
                )}
                <p className={warningClassName}>The wallet locks after 5 minutes without activity.</p>
                <button className={`${buttonClassName} mt-4 w-full`} disabled={setup.isPending} type="submit">
                    Create password
                </button>
            </form>
        </WalletFrame>
    );
}
