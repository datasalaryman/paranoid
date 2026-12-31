import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Navigate } from '@tanstack/react-router';
import { useId, useState } from 'react';
import type { stakeAccounts, stakeLimits } from '@/extension/background/staking';
import { formatBalance, truncateAddress } from '@/extension/shared/format';
import type { ActiveRpcSummary } from '@/extension/shared/messages';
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
    secondaryButtonClassName,
} from '@/extension/ui/components/ui/styles';
import { useSavedTransactions, useWalletStatus } from '@/extension/ui/queries';

export function StakeSolPage() {
    const status = useWalletStatus();
    const rpc = status.data?.activeRpc;
    const publicKey = status.data?.active?.publicKey;
    const saved = useSavedTransactions(publicKey, rpc?.id);
    if (status.isPending) return <WalletFrame eyebrow="PARANOID / STAKING">Loading...</WalletFrame>;
    if (status.isError) return <p className={errorClassName}>{errorMessage(status.error)}</p>;
    if (!publicKey || !rpc?.chain || rpc.kind === 'sign-only') return <Navigate to="/wallet" replace />;
    return (
        <WalletFrame
            eyebrow="PARANOID / STAKING"
            bottomNav={<TransactionNavigation active="stake" savedTransactionCount={saved.data?.length ?? 0} />}
        >
            <BackButton fallback="/wallet" />
            <h1 className="m-0 text-2xl font-bold">Stake SOL</h1>
            <p className="my-3 text-xs text-[#b7c8ba]">
                {truncateAddress(publicKey)} · {rpc.name} · {formatBalance(status.data.balance)}
            </p>
            <StakeForm key={`${publicKey}:${rpc.id}`} publicKey={publicKey} rpc={rpc} />
        </WalletFrame>
    );
}

type StakeAction =
    | { action: 'undelegate'; address: string; vote: string }
    | { action: 'merge'; address: string; vote: string; source: string }
    | { action: 'withdraw'; address: string; amount: string; expectedBalance: string };

function StakeForm({ publicKey, rpc }: { publicKey: string; rpc: ActiveRpcSummary }) {
    const client = useQueryClient();
    const [action, setAction] = useState<'delegate' | 'undelegate'>('delegate');
    const [vote, setVote] = useState('');
    const [selected, setSelected] = useState('');
    const [amount, setAmount] = useState('');
    const [refreshUntil, setRefreshUntil] = useState(0);
    const delegating = action === 'delegate';
    const context = { publicKey, rpcId: rpc.id };
    const accounts = useQuery({
        queryKey: ['staking', context, 'accounts'],
        queryFn: () =>
            sendMessage<Awaited<ReturnType<typeof stakeAccounts>>>({ type: 'wallet:stake-accounts', ...context }),
        refetchInterval: () => (Date.now() < refreshUntil ? 5_000 : 60_000),
    });
    const eligible = accounts.data?.filter((account) => account.canAdd) ?? [];
    const matching = eligible.filter((account) => account.vote === vote.trim());
    const destination = selected
        ? matching.find((account) => account.address === selected)
        : (matching.find((account) => account.direct) ?? matching[0]);
    const target = destination ? { address: destination.address, vote: destination.vote } : undefined;
    const unavailable = Boolean(selected && !destination);
    const limits = useQuery({
        queryKey: ['staking', context, 'limits', target, destination?.direct],
        enabled: delegating && !unavailable,
        queryFn: () =>
            sendMessage<Awaited<ReturnType<typeof stakeLimits>>>({
                type: 'wallet:stake-limits',
                ...context,
                ...target,
            }),
    });
    const submit = useMutation({
        mutationFn: async (selection?: StakeAction) => {
            if (!selection) {
                validateSolRecipient(vote, { allowOffCurve: true });
                parseSolAmount(amount);
                if (!limits.data || unavailable) throw new Error('Review the stake account again.');
            }
            return sendMessage<{ signature: string }>({
                type: 'wallet:stake-sol',
                ...context,
                ...(selection ?? {
                    action: 'delegate',
                    vote: vote.trim(),
                    amount,
                    address: destination?.address,
                    mode: limits.data?.mode,
                }),
            });
        },
        onSuccess: () => {
            setRefreshUntil(Date.now() + 60_000);
            setAmount('');
            for (const key of ['wallet-status', 'transaction-history', 'staking']) {
                void client.invalidateQueries({ queryKey: [key] });
            }
        },
    });
    const error = submit.error ?? (delegating ? limits.error : null);
    const quote = unavailable || accounts.isPending ? undefined : limits.data;
    const canStake = quote && quote.maximum !== '0' && !limits.isError;
    return (
        <>
            <div className="mb-4 grid grid-cols-2 gap-2">
                {(['delegate', 'undelegate'] as const).map((mode) => (
                    <button
                        key={mode}
                        type="button"
                        aria-pressed={action === mode}
                        disabled={submit.isPending}
                        className={action === mode ? buttonClassName : secondaryButtonClassName}
                        onClick={() => {
                            setAction(mode);
                            submit.reset();
                        }}
                    >
                        {mode === 'delegate' ? 'Delegate' : 'Undelegate'}
                    </button>
                ))}
            </div>
            {delegating ? (
                <form
                    className="grid gap-2"
                    onSubmit={(event) => {
                        event.preventDefault();
                        submit.mutate(undefined);
                    }}
                >
                    {(eligible.length > 0 || selected) && (
                        <>
                            <label htmlFor="stake-existing" className={labelClassName}>
                                Add to existing delegation
                            </label>
                            <select
                                id="stake-existing"
                                className={inputClassName}
                                disabled={submit.isPending}
                                value={destination?.address ?? ''}
                                onChange={(event) => {
                                    const account = eligible.find((item) => item.address === event.target.value);
                                    setSelected(event.target.value);
                                    setVote(account?.vote ?? '');
                                    submit.reset();
                                }}
                            >
                                <option value="">Enter a validator below</option>
                                {eligible.map((account) => (
                                    <option key={account.address} value={account.address}>
                                        {truncateAddress(account.address)} · {account.amount} SOL · {account.status}
                                    </option>
                                ))}
                            </select>
                            {unavailable && (
                                <span className={errorClassName}>
                                    This account is unavailable. Select another account or edit the vote address.
                                </span>
                            )}
                        </>
                    )}
                    <label htmlFor="stake-vote" className={labelClassName}>
                        Validator vote account
                    </label>
                    <input
                        id="stake-vote"
                        required
                        className={inputClassName}
                        autoComplete="off"
                        spellCheck={false}
                        value={vote}
                        disabled={submit.isPending}
                        onChange={(event) => {
                            setVote(event.target.value);
                            setSelected('');
                            submit.reset();
                        }}
                    />
                    {destination && (
                        <div className="grid gap-2 text-xs leading-relaxed text-[#b7c8ba]">
                            <span className="break-all">Stake account: {destination.address}</span>
                            {quote?.mode === 'direct' && (
                                <span>
                                    Add SOL directly during this activation epoch. No additional rent is required.
                                </span>
                            )}
                            {quote?.mode === 'later' && (
                                <span>
                                    New SOL must warm up separately. Once both accounts are active, select this account
                                    and merge the new stake below.
                                </span>
                            )}
                            {destination.status === 'Active' &&
                                matching
                                    .filter((item) => item.status === 'Active' && item.address !== destination.address)
                                    .map((source) => (
                                        <div key={source.address} className={panelClassName}>
                                            <span className="block break-all">Merge and close: {source.address}</span>
                                            <button
                                                className={`${secondaryButtonClassName} mt-2 w-full`}
                                                type="button"
                                                disabled={submit.isPending}
                                                onClick={() =>
                                                    submit.mutate({
                                                        action: 'merge',
                                                        address: destination.address,
                                                        vote: vote.trim(),
                                                        source: source.address,
                                                    })
                                                }
                                            >
                                                Merge {source.amount} SOL into selected account
                                            </button>
                                        </div>
                                    ))}
                        </div>
                    )}
                    <AmountField
                        label="Amount in SOL"
                        value={amount}
                        maximum={quote?.maximum}
                        unavailable={limits.isError || unavailable}
                        disabled={submit.isPending}
                        onChange={(value) => {
                            setAmount(value);
                            submit.reset();
                        }}
                    />
                    {quote && (
                        <div className="my-1 text-xs leading-relaxed text-[#b7c8ba]">
                            Minimum: {quote.minimum} SOL.{' '}
                            {quote.mode !== 'direct' && `New stake account rent: ${quote.rent} SOL. `}
                            Max covers the {quote.fee} SOL fee and leaves {quote.reserve} SOL for wallet rent and
                            estimated
                            {quote.mode === 'later'
                                ? ' merge, undelegation and withdrawal fees.'
                                : ' undelegation and withdrawal fees.'}
                            {quote.maximum === '0' && (
                                <p className={errorClassName}>
                                    Insufficient balance for the minimum delegation and reserves.
                                </p>
                            )}
                        </div>
                    )}
                    <button type="submit" className={buttonClassName} disabled={!canStake || submit.isPending}>
                        {submit.isPending
                            ? 'Waiting for approval…'
                            : quote?.mode === 'direct'
                              ? 'Add SOL to stake'
                              : quote?.mode === 'later'
                                ? 'Delegate in new account'
                                : 'Delegate SOL'}
                    </button>
                </form>
            ) : (
                <p className="text-xs leading-relaxed text-[#b7c8ba]">
                    Choose a stake account to deactivate in full. SOL stays in the stake account until you withdraw it
                    after cooldown.
                </p>
            )}
            {error && (
                <p role="alert" className={errorClassName}>
                    {errorMessage(error)}
                </p>
            )}
            {submit.data && (
                <div role="status" className={panelClassName}>
                    Transaction submitted. Confirmation pending.
                    <span className="mt-2 block break-all font-mono text-xs">{submit.data.signature}</span>
                    <SolanaIdentifierActions value={submit.data.signature} kind="signature" rpc={rpc} />
                </div>
            )}
            <div className="mt-4 flex items-center justify-between">
                <h2 className="m-0 text-sm font-bold">Stake accounts</h2>
                <button
                    type="button"
                    className="cursor-pointer border-0 bg-transparent text-xs text-[#68f58a]"
                    disabled={accounts.isFetching || limits.isFetching || submit.isPending}
                    onClick={() => void client.invalidateQueries({ queryKey: ['staking', context] })}
                >
                    Refresh
                </button>
            </div>
            {accounts.isPending && <p>Loading stake accounts…</p>}
            {accounts.isError && (
                <p role="alert" className={errorClassName}>
                    {errorMessage(accounts.error)}
                </p>
            )}
            {accounts.data?.length === 0 && <p className={panelClassName}>No stake accounts found.</p>}
            {accounts.data?.map(({ address, vote, amount, status, earliestEpoch, canUndelegate, withdrawal }) => (
                <div key={address} className={`${panelClassName} grid gap-2 text-xs`}>
                    <div className="flex items-center justify-between gap-2">
                        <strong className="text-sm">{amount} SOL</strong>
                        <span
                            role="status"
                            className={
                                status === 'Active'
                                    ? 'text-[#68f58a]'
                                    : status === 'Inactive'
                                      ? 'text-[#b7c8ba]'
                                      : 'text-[#ffce73]'
                            }
                        >
                            {status}
                        </span>
                    </div>
                    {earliestEpoch && (
                        <span className="text-[#b7c8ba]">
                            {status === 'Warming up' ? 'Fully active' : 'Inactive'} in epoch {earliestEpoch} at the
                            earliest. Cluster limits may delay this.
                        </span>
                    )}
                    {vote && <span className="break-all">Vote account: {vote}</span>}
                    <span className="break-all">Stake account: {address}</span>
                    {!delegating && canUndelegate && vote && (
                        <button
                            type="button"
                            className={secondaryButtonClassName}
                            disabled={submit.isPending}
                            onClick={() => submit.mutate({ action: 'undelegate', address, vote })}
                        >
                            Undelegate SOL
                        </button>
                    )}
                    {!delegating && withdrawal && (
                        <WithdrawForm
                            key={withdrawal.maximum}
                            {...withdrawal}
                            publicKey={publicKey}
                            disabled={submit.isPending}
                            onSubmit={(amount) =>
                                submit.mutate({
                                    action: 'withdraw',
                                    address,
                                    amount,
                                    expectedBalance: withdrawal.maximum,
                                })
                            }
                        />
                    )}
                    {!delegating && status === 'Inactive' && !withdrawal && (
                        <span className="text-[#ffce73]">
                            Withdrawal unavailable. Check withdrawal authority, lockup and RPC availability.
                        </span>
                    )}
                </div>
            ))}
        </>
    );
}

function AmountField({
    label,
    value,
    maximum,
    unavailable,
    disabled,
    onChange,
}: {
    label: string;
    value: string;
    maximum?: string;
    unavailable?: boolean;
    disabled: boolean;
    onChange: (value: string) => void;
}) {
    const id = useId();
    return (
        <>
            <label htmlFor={id} className={labelClassName}>
                {label}
            </label>
            <div className="rounded-[6px] border border-[#36433a] bg-[#101411] focus-within:border-[#68f58a]">
                <input
                    id={id}
                    required
                    inputMode="decimal"
                    placeholder="0.00"
                    autoComplete="off"
                    className="w-full border-0 bg-transparent p-3 text-sm text-[#e7f7e9] outline-none"
                    aria-describedby={`${id}-max`}
                    value={value}
                    disabled={disabled}
                    onChange={(event) => onChange(event.target.value)}
                />
                <div className="flex items-center justify-between px-3 pb-2 text-xs text-[#b7c8ba]">
                    <span id={`${id}-max`}>
                        {unavailable
                            ? 'Maximum unavailable'
                            : maximum
                              ? `Maximum: ${maximum} SOL`
                              : 'Calculating maximum…'}
                    </span>
                    <button
                        type="button"
                        disabled={unavailable || !maximum || maximum === '0' || disabled}
                        className="cursor-pointer border-0 bg-transparent font-bold text-[#68f58a] disabled:opacity-45"
                        onClick={() => maximum && onChange(maximum)}
                    >
                        Max
                    </button>
                </div>
            </div>
        </>
    );
}

function WithdrawForm({
    maximum,
    partialMaximum,
    publicKey,
    disabled,
    onSubmit,
}: {
    maximum: string;
    partialMaximum: string;
    publicKey: string;
    disabled: boolean;
    onSubmit: (amount: string) => void;
}) {
    const [amount, setAmount] = useState('');
    let error = '';
    let close = false;
    if (amount) {
        try {
            const value = parseSolAmount(amount);
            close = value === parseSolAmount(maximum);
            if (!close && (partialMaximum === '0' || value > parseSolAmount(partialMaximum))) {
                error = 'Choose Max to close the account or leave enough SOL for rent.';
            }
        } catch (reason) {
            error = errorMessage(reason);
        }
    }
    return (
        <form
            className="grid gap-2"
            onSubmit={(event) => {
                event.preventDefault();
                if (!disabled && !error && amount) onSubmit(amount);
            }}
        >
            <AmountField
                label="Withdraw amount in SOL"
                value={amount}
                maximum={maximum}
                disabled={disabled}
                onChange={setAmount}
            />
            <span className="leading-relaxed text-[#b7c8ba]">
                Return to {truncateAddress(publicKey)}.{' '}
                {partialMaximum !== '0' && `Withdraw up to ${partialMaximum} SOL to keep the account open. `}
                Max returns the rent reserve and closes the stake account.
            </span>
            {error && (
                <span role="alert" className={errorClassName}>
                    {error}
                </span>
            )}
            <button type="submit" className={buttonClassName} disabled={disabled || !amount || Boolean(error)}>
                {close ? 'Withdraw all and close account' : 'Withdraw SOL'}
            </button>
        </form>
    );
}
