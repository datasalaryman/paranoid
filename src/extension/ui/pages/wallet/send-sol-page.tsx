import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Navigate } from '@tanstack/react-router';
import { type FormEvent, useState } from 'react';
import { formatBalance, formatSignerScheme } from '@/extension/shared/format';
import { errorMessage, sendMessage } from '@/extension/shared/runtime-messaging';
import { parseSolAmount, validateSolRecipient } from '@/extension/shared/send-sol';
import { SolanaIdentifierActions } from '@/extension/ui/components/blocks/solana-identifier-actions';
import { TransactionNavigation } from '@/extension/ui/components/blocks/transaction-navigation';
import { WalletFrame } from '@/extension/ui/components/blocks/wallet-frame';
import { BackButton } from '@/extension/ui/components/ui/back-button';
import {
    buttonClassName,
    errorClassName,
    inputClassName,
    labelClassName,
    panelClassName,
    warningClassName,
} from '@/extension/ui/components/ui/styles';
import { showToast } from '@/extension/ui/components/ui/toast';
import { useSavedTransactions, useWalletStatus } from '@/extension/ui/queries';
import { isTypedSignerSchemeId } from '@/lib/typed-signer-schemes';

export function SendSolPage() {
    const queryClient = useQueryClient();
    const [recipient, setRecipient] = useState('');
    const [amount, setAmount] = useState('');
    const [allowOffCurve, setAllowOffCurve] = useState(false);
    const [errors, setErrors] = useState<{ recipient?: string; amount?: string }>({});
    const status = useWalletStatus();
    const active = status.data?.active;
    const rpc = status.data?.activeRpc;
    const savedTransactions = useSavedTransactions(active?.publicKey, rpc?.id);
    const activeIsTypedSigner = isTypedSignerSchemeId(active?.scheme);
    const knownTypedRecipient = status.data?.wallets.find(
        (wallet) => isTypedSignerSchemeId(wallet.scheme) && wallet.publicKey === recipient.trim()
    );
    const isKnownTypedSigner = Boolean(knownTypedRecipient);
    const effectiveAllowOffCurve = allowOffCurve || isKnownTypedSigner;
    const send = useMutation({
        mutationFn: () =>
            sendMessage<{ signature: string }>({
                type: 'wallet:send-sol',
                recipient: recipient.trim(),
                amount: amount.trim(),
                publicKey: active?.publicKey,
                rpcId: rpc?.id,
                allowOffCurve: effectiveAllowOffCurve,
            }),
        onSuccess: () => {
            setAmount('');
            showToast('Transaction submitted', 'success');
            void queryClient.invalidateQueries({ queryKey: ['wallet-status'] });
            void queryClient.invalidateQueries({ queryKey: ['transaction-history'] });
        },
    });
    const submit = (event: FormEvent<HTMLFormElement>) => {
        event.preventDefault();
        if (send.isPending) return;
        const nextErrors: typeof errors = {};
        try {
            validateSolRecipient(recipient, { allowOffCurve: effectiveAllowOffCurve });
        } catch (error) {
            nextErrors.recipient = errorMessage(error);
        }
        try {
            parseSolAmount(amount);
        } catch (error) {
            nextErrors.amount = errorMessage(error);
        }
        setErrors(nextErrors);
        if (!nextErrors.recipient && !nextErrors.amount) send.mutate();
    };

    if (rpc?.kind === 'sign-only') return <Navigate to="/wallet" replace />;

    return (
        <WalletFrame
            eyebrow="PARANOID / SEND SOL"
            bottomNav={
                <TransactionNavigation active="send" savedTransactionCount={savedTransactions.data?.length ?? 0} />
            }
        >
            <BackButton fallback="/wallet" />
            <h1 className="mt-0 mb-3 text-2xl leading-[1.15] font-bold">Send SOL</h1>
            <p className={panelClassName}>
                From: <span className="break-all font-mono text-xs">{active?.publicKey ?? 'Loading...'}</span>
                <span className="mt-2 block text-xs text-[#b7c8ba]">RPC: {rpc?.name}</span>
                <span className="mt-2 block text-xs">Balance: {formatBalance(status.data?.balance)}</span>
                {activeIsTypedSigner && (
                    <span className="mt-2 block text-xs text-[#68f58a]">
                        {formatSignerScheme(active?.scheme)} typed signer: sends a v2 transaction.
                    </span>
                )}
            </p>
            <form onSubmit={submit} noValidate className="grid gap-3">
                <label htmlFor="sol-recipient" className={labelClassName}>
                    Solana Address
                </label>
                <input
                    id="sol-recipient"
                    className={inputClassName}
                    value={recipient}
                    disabled={send.isPending}
                    autoComplete="off"
                    spellCheck={false}
                    aria-invalid={Boolean(errors.recipient)}
                    aria-describedby={errors.recipient ? 'sol-recipient-error' : undefined}
                    onChange={(event) => {
                        setRecipient(event.target.value);
                        setErrors({ ...errors, recipient: undefined });
                        send.reset();
                    }}
                />
                {errors.recipient && (
                    <p id="sol-recipient-error" role="alert" className={errorClassName}>
                        {errors.recipient}
                    </p>
                )}
                <label className="flex cursor-pointer items-center gap-2 text-xs text-[#b7c8ba]">
                    <input
                        type="checkbox"
                        checked={effectiveAllowOffCurve}
                        disabled={send.isPending || isKnownTypedSigner}
                        onChange={(event) => {
                            setAllowOffCurve(event.target.checked);
                            setErrors({ ...errors, recipient: undefined });
                        }}
                    />
                    <span>
                        {knownTypedRecipient
                            ? `Recipient is one of your ${formatSignerScheme(knownTypedRecipient.scheme)} typed signer addresses (off-curve)`
                            : 'Allow off-curve address (typed signer / PDA)'}
                    </span>
                </label>
                <label htmlFor="sol-amount" className={labelClassName}>
                    Amount in SOL
                </label>
                <input
                    id="sol-amount"
                    className={inputClassName}
                    value={amount}
                    disabled={send.isPending}
                    inputMode="decimal"
                    autoComplete="off"
                    placeholder="0.00"
                    aria-invalid={Boolean(errors.amount)}
                    aria-describedby="sol-amount-help sol-amount-error"
                    onChange={(event) => {
                        setAmount(event.target.value);
                        setErrors({ ...errors, amount: undefined });
                        send.reset();
                    }}
                />
                <p id="sol-amount-help" className="m-0 text-xs text-[#b7c8ba]">
                    Up to 9 decimal places. Leave enough SOL for the network fee.
                </p>
                {errors.amount && (
                    <p id="sol-amount-error" role="alert" className={errorClassName}>
                        {errors.amount}
                    </p>
                )}
                <p className={warningClassName}>
                    Review balance changes and instructions in the approval window before signing.
                </p>
                <button className={buttonClassName} disabled={send.isPending || !active || !rpc?.chain} type="submit">
                    {send.isPending ? 'Waiting for approval and submission...' : 'Send'}
                </button>
            </form>
            {(status.isError || send.isError) && (
                <p role="alert" className={errorClassName}>
                    {errorMessage(status.error ?? send.error)}
                </p>
            )}
            {send.data && (
                <div role="status" className={panelClassName}>
                    <p className="mt-0">Transaction submitted. Confirmation is pending.</p>
                    <span className="break-all font-mono text-xs">{send.data.signature}</span>
                    <SolanaIdentifierActions value={send.data.signature} kind="signature" rpc={rpc} />
                </div>
            )}
        </WalletFrame>
    );
}
