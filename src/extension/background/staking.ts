import { createSolanaRpc, type TransactionMessageBytesBase64 } from '@solana/kit';
import {
    Authorized,
    PublicKey,
    StakeAccount,
    type StakeAccountMeta,
    StakeProgram,
    SystemProgram,
    Transaction,
    VoteProgram,
} from '@solana/web3.js';
import { NO_EPOCH, stakeStatusReader } from '@/extension/background/stake-status';
import { transactionMessageBase64 } from '@/extension/background/transactions';
import {
    submitWalletTransaction,
    transactionContext,
    walletContext,
    type TransactionContext,
    type WalletContextRequest,
} from '@/extension/background/wallet';
import { parseSolAmount, validateSolRecipient } from '@/extension/shared/send-sol';

// Allow for the on-chain Stake program, its program data and the stake history sysvar.
const STAKE_LOADED_DATA_LIMIT = 1024 * 1024;

function sol(lamports: bigint) {
    const digits = lamports.toString().padStart(10, '0');
    return `${digits.slice(0, -9)}.${digits.slice(-9)}`.replace(/\.?0+$/, '');
}

type StakeReader = Awaited<ReturnType<typeof stakeStatusReader>>;

// Staker authority alone does not give the wallet control over withdrawals.
function hasWithdrawalAccess(meta: StakeAccountMeta, payer: PublicKey, reader: StakeReader) {
    return (
        meta.authorized.withdrawer.equals(payer) &&
        meta.lockup.epoch <= reader.epoch &&
        meta.lockup.unixTimestamp <= reader.unixTimestamp
    );
}

async function existingStake(
    { connection, payer }: TransactionContext,
    address: unknown,
    vote: PublicKey,
    reader: StakeReader
) {
    const key = validateSolRecipient(address, { allowOffCurve: true });
    const account = await connection.getAccountInfo(key);
    const state = account?.owner.equals(StakeProgram.programId) && walletStake(account.data, payer);
    if (
        !state ||
        state.__kind !== 'Stake' ||
        !hasWithdrawalAccess(state.meta, payer, reader) ||
        state.stake.delegation.deactivationEpoch !== NO_EPOCH ||
        !state.stake.delegation.voterPubkey.equals(vote)
    ) {
        throw new Error('Stake account is no longer eligible. Refresh and try again.');
    }
    return { key, delegation: state.stake.delegation };
}

type StakeTarget = { address?: unknown; vote?: unknown; mode?: unknown };

async function delegation(context: TransactionContext, votePubkey: PublicKey, target: StakeTarget, amount?: bigint) {
    const { connection, payer, build } = context;
    const reader = target.address ? await stakeStatusReader(connection) : null;
    const existing = reader ? await existingStake(context, target.address, votePubkey, reader) : null;
    // Only a delegation with no effective stake can be recomputed in place.
    const direct = existing && existing.delegation.activationEpoch === reader?.epoch;
    const mode = direct ? 'direct' : existing ? 'later' : 'new';
    if (amount !== undefined && (target.mode ?? 'new') !== mode) {
        throw new Error('Stake status changed. Refresh and review the delegation again.');
    }
    // A seeded account needs only the wallet signature, including on hardware wallets.
    const seed = crypto.randomUUID().replaceAll('-', '');
    const [stakePubkey, rent, walletRent, balance, { value: networkMinimum }] = await Promise.all([
        direct ? existing.key : PublicKey.createWithSeed(payer, seed, StakeProgram.programId),
        direct ? 0n : connection.getMinimumBalanceForRentExemption(StakeProgram.space),
        connection.getMinimumBalanceForRentExemption(0),
        connection.getBalance(payer),
        connection.getStakeMinimumDelegation(),
    ]);
    const minimum = direct
        ? networkMinimum > existing.delegation.stake
            ? networkMinimum - existing.delegation.stake
            : 1n
        : networkMinimum;
    if (amount !== undefined && amount > balance - rent) throw new Error('Insufficient SOL for stake and rent.');
    const funding = direct
        ? [SystemProgram.transfer({ fromPubkey: payer, toPubkey: stakePubkey, lamports: amount ?? minimum })]
        : StakeProgram.createAccountWithSeed({
              fromPubkey: payer,
              basePubkey: payer,
              seed,
              stakePubkey,
              authorized: new Authorized(payer, payer),
              lamports: rent + (amount ?? minimum),
          }).instructions;
    const delegate = StakeProgram.delegate({ stakePubkey, authorizedPubkey: payer, votePubkey });
    const transaction = build([...funding, ...delegate.instructions], STAKE_LOADED_DATA_LIMIT);
    // V2's web3.js message view is V1; quote the original wire message instead.
    const { value: fee } =
        transaction instanceof Transaction
            ? await connection.getFeeForMessage(transaction.compileMessage())
            : await createSolanaRpc(connection.rpcEndpoint)
                  .getFeeForMessage(transactionMessageBase64(transaction) as TransactionMessageBytesBase64)
                  .send();
    if (fee === null) throw new Error('Could not estimate the staking fee. Refresh and try again.');
    // Reserve fees for deactivation, withdrawal and any separate merge.
    const reserve = walletRent + (mode === 'later' ? 3n : 2n) * fee;
    const available = balance - rent - fee - reserve;
    const maximum = available >= minimum ? available : 0n;
    if (amount !== undefined) {
        if (amount < minimum) throw new Error(`Delegate at least ${sol(minimum)} SOL.`);
        if (amount > maximum) throw new Error(`You can currently delegate up to ${sol(maximum)} SOL.`);
    }
    return {
        transaction,
        stakePubkey,
        limits: {
            mode,
            minimum: sol(minimum),
            maximum: sol(maximum),
            rent: sol(rent),
            fee: sol(fee),
            reserve: sol(reserve),
        },
    };
}

export async function stakeLimits(request: WalletContextRequest & StakeTarget) {
    // The vote address and amount do not affect the fee for this instruction set.
    const vote = request.address ? validateSolRecipient(request.vote, { allowOffCurve: true }) : VoteProgram.programId;
    return (await delegation(await transactionContext(request), vote, request)).limits;
}

function walletStake(data: Uint8Array, payer: PublicKey) {
    const { state } = StakeAccount.fromAccountData(data);
    if (state.__kind !== 'Stake' && state.__kind !== 'Initialized') return;
    if (state.meta.authorized.staker.equals(payer)) return state;
}

function withdrawalLimits(
    state: NonNullable<ReturnType<typeof walletStake>>,
    payer: PublicKey,
    reader: StakeReader,
    balance: bigint,
    rent: bigint
) {
    if (!hasWithdrawalAccess(state.meta, payer, reader) || balance <= 0n) return;
    if (state.__kind === 'Stake') {
        const { delegation } = state.stake;
        if (delegation.deactivationEpoch > reader.epoch || reader.statusOf(delegation) !== 'Inactive') return;
    }
    return { maximum: sol(balance), partialMaximum: sol(balance > rent ? balance - rent : 0n) };
}

export async function stakeAccounts(request: WalletContextRequest) {
    const { connection, payer } = await walletContext(request);
    const accounts = await connection.getProgramAccounts(StakeProgram.programId, {
        // Staker follows the state discriminant (4 bytes) and rent reserve (8 bytes).
        filters: [{ dataSize: StakeProgram.space }, { memcmp: { offset: 12, bytes: payer.toBase58() } }],
    });
    if (!accounts.length) return [];
    const [reader, rent] = await Promise.all([
        stakeStatusReader(connection).catch(() => null),
        connection.getMinimumBalanceForRentExemption(StakeProgram.space).catch(() => null),
    ]);
    return accounts.flatMap(({ pubkey, account }) => {
        const state = walletStake(account.data, payer);
        if (!state) return [];
        const delegation = state.__kind === 'Stake' ? state.stake.delegation : null;
        const status = delegation ? (reader?.statusOf(delegation) ?? 'Status unavailable') : 'Inactive';
        const withdrawal =
            reader && rent !== null && status === 'Inactive'
                ? withdrawalLimits(state, payer, reader, account.lamports, rent)
                : undefined;
        return [
            {
                address: pubkey.toBase58(),
                vote: delegation?.voterPubkey.toBase58(),
                amount: sol(status === 'Inactive' || !delegation ? account.lamports : delegation.stake),
                ...(withdrawal && { withdrawal }),
                status,
                earliestEpoch: status === 'Warming up' || status === 'Cooling down' ? reader?.nextEpoch : undefined,
                // Stake::deactivate permits cancellation even in the activation epoch.
                canUndelegate: delegation?.deactivationEpoch === NO_EPOCH,
                canAdd: Boolean(
                    reader &&
                    delegation?.deactivationEpoch === NO_EPOCH &&
                    hasWithdrawalAccess(state.meta, payer, reader)
                ),
                direct: Boolean(reader && delegation?.activationEpoch === reader.epoch),
            },
        ];
    });
}

export function stakeSol(
    request: WalletContextRequest &
        StakeTarget & {
            action: unknown;
            amount?: unknown;
            expectedBalance?: unknown;
            source?: unknown;
        }
) {
    return submitWalletTransaction(request, async (context) => {
        const { connection, payer, build } = context;
        if (request.action === 'withdraw') {
            const stakePubkey = validateSolRecipient(request.address, { allowOffCurve: true });
            const amount = parseSolAmount(request.amount);
            const [account, reader, rent] = await Promise.all([
                connection.getAccountInfo(stakePubkey),
                stakeStatusReader(connection),
                connection.getMinimumBalanceForRentExemption(StakeProgram.space),
            ]);
            const state = account?.owner.equals(StakeProgram.programId) && walletStake(account.data, payer);
            if (!account || !state || !withdrawalLimits(state, payer, reader, account.lamports, rent)) {
                throw new Error('This stake account is not available for withdrawal.');
            }
            if (request.expectedBalance !== sol(account.lamports))
                throw new Error('Stake balance changed. Refresh and review the amount.');
            const remaining = account.lamports - amount;
            if (remaining < 0n) throw new Error('Amount exceeds the stake account balance.');
            if (remaining > 0n && remaining < rent)
                throw new Error(`Leave at least ${sol(rent)} SOL for rent or withdraw the full balance.`);
            const withdraw = StakeProgram.withdraw({
                stakePubkey,
                authorizedPubkey: payer,
                toPubkey: payer,
                lamports: amount,
            });
            return {
                title: 'Withdraw SOL',
                lines: [
                    `Stake account: ${stakePubkey}`,
                    `Return to wallet: ${payer}`,
                    `Withdraw: ${sol(amount)} SOL`,
                    remaining === 0n
                        ? 'Withdraw the entire balance including rent and close the stake account.'
                        : `Remaining balance: ${sol(remaining)} SOL`,
                ],
                transaction: build(withdraw.instructions, STAKE_LOADED_DATA_LIMIT),
            };
        }
        const vote = validateSolRecipient(request.vote, { allowOffCurve: true });
        const voteLine = `Vote account: ${vote.toBase58()}`;
        if (request.action === 'merge') {
            const reader = await stakeStatusReader(connection);
            const [destination, source] = await Promise.all([
                existingStake(context, request.address, vote, reader),
                existingStake(context, request.source, vote, reader),
            ]);
            if (
                destination.key.equals(source.key) ||
                reader.statusOf(destination.delegation) !== 'Active' ||
                reader.statusOf(source.delegation) !== 'Active'
            ) {
                throw new Error('Choose two distinct, fully active stake accounts.');
            }
            const merge = StakeProgram.merge({
                stakePubkey: destination.key,
                sourceStakePubKey: source.key,
                authorizedPubkey: payer,
            });
            return {
                title: 'Merge stake accounts',
                lines: [
                    voteLine,
                    `Keep: ${destination.key}`,
                    `Merge and close: ${source.key}`,
                    `Stake to merge: ${sol(source.delegation.stake)} SOL`,
                    'Source rent stays in the destination as unstaked SOL.',
                ],
                transaction: build(merge.instructions, STAKE_LOADED_DATA_LIMIT),
            };
        }
        if (request.action === 'undelegate') {
            const stakePubkey = validateSolRecipient(request.address, { allowOffCurve: true });
            const account = await connection.getAccountInfo(stakePubkey);
            const state = account?.owner.equals(StakeProgram.programId) && walletStake(account.data, payer);
            if (
                !state ||
                state.__kind !== 'Stake' ||
                state.stake.delegation.deactivationEpoch !== NO_EPOCH ||
                !state.stake.delegation.voterPubkey.equals(vote)
            ) {
                throw new Error('Delegation changed. Refresh and try again.');
            }
            return {
                title: 'Undelegate SOL',
                lines: [
                    voteLine,
                    `Stake account: ${stakePubkey}`,
                    `Deactivate entire stake: ${sol(state.stake.delegation.stake)} SOL`,
                ],
                transaction: build(
                    StakeProgram.deactivate({ stakePubkey, authorizedPubkey: payer }).instructions,
                    STAKE_LOADED_DATA_LIMIT
                ),
            };
        }
        if (request.action !== 'delegate') throw new Error('Invalid staking action.');
        const amount = parseSolAmount(request.amount);
        const account = await connection.getAccountInfo(vote);
        if (!account?.owner.equals(VoteProgram.programId)) throw new Error('Enter a vote account on this cluster.');
        const { transaction, stakePubkey, limits } = await delegation(context, vote, request, amount);
        return {
            title: limits.mode === 'direct' ? 'Add to stake' : 'Delegate SOL',
            lines: [
                voteLine,
                `${limits.mode === 'direct' ? 'Existing' : 'New'} stake account: ${stakePubkey}`,
                ...(limits.mode === 'later' ? [`Merge separately into ${request.address} after activation.`] : []),
                `Delegate: ${sol(amount)} SOL`,
                ...(limits.mode === 'direct' ? [] : [`Additional stake account rent: ${limits.rent} SOL`]),
                `Estimated fee: ${limits.fee} SOL`,
            ],
            transaction,
        };
    });
}
