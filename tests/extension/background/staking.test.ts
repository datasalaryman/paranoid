import { expect, spyOn, test } from 'bun:test';
import { blockhash, lamports } from '@solana/kit';
import { getSysvarStakeHistoryEncoder } from '@solana/sysvars';
import {
    Connection,
    Keypair,
    StakeInstruction,
    StakeProgram,
    SystemInstruction,
    Transaction,
    VoteProgram,
} from '@solana/web3.js';
import { stakeAccounts, stakeLimits, stakeSol } from '@/extension/background/staking';
import * as transactions from '@/extension/background/transactions';
import * as keypairs from '@/extension/storage/keypairs';
import * as rpcs from '@/extension/storage/rpcs';

test('staking pins the cluster, reserves rent and fees, and builds wallet-authorized stake instructions', async () => {
    const payer = (await Keypair.generate()).publicKey;
    const vote = (await Keypair.generate()).publicKey;
    const stake = (await Keypair.generate()).publicKey;
    const context = { publicKey: payer.toBase58(), rpcId: 'devnet' };
    const rpc: rpcs.ActiveRpc = {
        id: 'devnet',
        name: 'Devnet',
        kind: 'devnet',
        chain: 'solana:devnet',
        url: 'https://api.devnet.solana.com',
    };
    const active = spyOn(rpcs, 'getActiveRpc').mockResolvedValue(rpc);
    const balance = spyOn(Connection.prototype, 'getBalance').mockResolvedValue(lamports(2_003_188_681n));
    const account = {
        owner: VoteProgram.programId,
        data: new Uint8Array(),
        lamports: 1n,
        executable: false,
        rentEpoch: 0n,
    };
    const info = spyOn(Connection.prototype, 'getAccountInfo').mockResolvedValue(account);
    const programAccounts = spyOn(Connection.prototype, 'getProgramAccounts');
    const sysvars = spyOn(Connection.prototype, 'getMultipleAccountsInfo');
    const simulation = spyOn(transactions, 'simulateTransactionDetails').mockRejectedValue(
        new Error('stop before approval')
    );
    const spies = [
        active,
        balance,
        info,
        programAccounts,
        sysvars,
        simulation,
        spyOn(keypairs, 'getActiveKeypair').mockResolvedValue({
            name: 'payer',
            address: context.publicKey,
            publicKey: context.publicKey,
            scheme: 'ed25519',
            type: 'imported',
            createdAt: 0,
        }),
        spyOn(Connection.prototype, 'getGenesisHash').mockResolvedValue('EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG'),
        spyOn(Connection.prototype, 'getLatestBlockhash').mockResolvedValue({
            blockhash: blockhash(stake.toBase58()),
            lastValidBlockHeight: 100n,
        }),
        spyOn(Connection.prototype, 'getStakeMinimumDelegation').mockResolvedValue({
            context: { slot: 1n },
            value: lamports(1_000_000_000n),
        }),
        spyOn(Connection.prototype, 'getMinimumBalanceForRentExemption').mockImplementation(async (size) =>
            lamports(size === 200 ? 2_282_880n : 890_800n)
        ),
        spyOn(Connection.prototype, 'getFeeForMessage').mockResolvedValue({
            context: { slot: 1n },
            value: lamports(5_000n),
        }),
    ];
    try {
        active.mockResolvedValueOnce({ ...rpc, kind: 'sign-only', chain: null });
        await expect(stakeLimits(context)).rejects.toThrow('Select an RPC');
        balance.mockResolvedValueOnce(lamports(1_003_188_679n));
        expect((await stakeLimits(context)).maximum).toBe('0');
        const limits = await stakeLimits(context);
        expect(limits).toEqual({
            mode: 'new',
            minimum: '1',
            maximum: '2.000000001',
            rent: '0.00228288',
            fee: '0.000005',
            reserve: '0.0009008',
        });
        const request = { ...context, vote: vote.toBase58(), amount: limits.maximum, action: 'delegate' };
        info.mockResolvedValueOnce(null);
        await expect(stakeSol(request)).rejects.toThrow('vote account');
        await expect(stakeSol({ ...request, amount: '0.999999999' })).rejects.toThrow('at least');
        await expect(stakeSol({ ...request, amount: '2.000000002' })).rejects.toThrow('up to');
        expect(simulation).not.toHaveBeenCalled();
        await expect(stakeSol(request)).rejects.toThrow('stop before approval');
        const tx = simulation.mock.calls[0][1] as Transaction;
        expect(tx.compileMessage().header.numRequiredSignatures).toBe(1);
        const [create, initialize, delegate] = tx.instructions;
        const funding = SystemInstruction.decodeCreateWithSeed(create);
        expect(funding.lamports).toBe(2_002_282_881n);
        expect(funding.programId.equals(StakeProgram.programId)).toBe(true);
        const { authorized } = StakeInstruction.decodeInitialize(initialize);
        expect(authorized.staker.equals(payer) && authorized.withdrawer.equals(payer)).toBe(true);
        expect(StakeInstruction.decodeDelegate(delegate).votePubkey.equals(vote)).toBe(true);

        const data = new Uint8Array(200);
        data[0] = 2; // StakeStateV2::Stake
        data.set(payer.toBytes(), 12);
        data.set(payer.toBytes(), 44);
        data.set(vote.toBytes(), 124);
        new DataView(data.buffer).setBigUint64(156, 2_000_000_001n, true);
        data.fill(255, 172, 180); // No deactivation epoch.
        const delegated = { ...account, owner: StakeProgram.programId, data, lamports: lamports(2_002_282_881n) };
        programAccounts.mockResolvedValue([{ pubkey: stake, account: delegated }]);
        info.mockResolvedValue(delegated);
        const selection = { address: stake.toBase58(), vote: request.vote, amount: request.amount };
        const clock = new Uint8Array(40);
        const history = getSysvarStakeHistoryEncoder().encode(
            [3n, 2n, 1n, 0n].map((epoch) => ({
                epoch,
                stakeHistory: {
                    effective: lamports(100_000_000_000n),
                    activating: lamports(epoch === 0n ? 18_000_000_000n : 1_000_000_001n),
                    deactivating: lamports(epoch === 2n ? 18_000_000_000n : 1_000_000_001n),
                },
            }))
        );
        sysvars.mockResolvedValue([
            { ...account, data: clock },
            { ...account, data: new Uint8Array(history) },
        ]);
        expect(await stakeAccounts(context)).toEqual([
            { ...selection, status: 'Warming up', earliestEpoch: '1', canUndelegate: true, canAdd: true, direct: true },
        ]);
        const deactivate = { ...context, ...selection, action: 'undelegate' };
        await expect(stakeSol(deactivate)).rejects.toThrow('stop before approval');
        const unstake = simulation.mock.calls[1][1] as Transaction;
        expect(StakeInstruction.decodeDeactivate(unstake.instructions[0]).stakePubkey.equals(stake)).toBe(true);
        const target = { ...context, ...selection };
        expect(await stakeLimits(target)).toMatchObject({
            mode: 'direct',
            rent: '0',
            minimum: '0.000000001',
            maximum: '2.002282881',
        });
        const topUp = { ...target, action: 'delegate', mode: 'direct', amount: '0.01' };
        info.mockResolvedValueOnce(account);
        await expect(stakeSol(topUp)).rejects.toThrow('stop before approval');
        const direct = simulation.mock.calls.at(-1)![1] as Transaction;
        expect(direct.instructions).toHaveLength(2);
        const transfer = SystemInstruction.decodeTransfer(direct.instructions[0]);
        expect(transfer.lamports).toBe(10_000_000n);
        expect(transfer.toPubkey.equals(stake)).toBe(true);
        expect(StakeInstruction.decodeDelegate(direct.instructions[1]).stakePubkey.equals(stake)).toBe(true);
        data.set(vote.toBytes(), 44);
        await expect(stakeLimits(target)).rejects.toThrow('no longer eligible');
        data.set(payer.toBytes(), 44);
        // Cancelling in the same epoch leaves no effective stake to cool down.
        new DataView(data.buffer).setBigUint64(172, 0n, true);
        expect((await stakeAccounts(context))[0]).toMatchObject({ status: 'Inactive', canUndelegate: false });
        data.fill(255, 172, 180);
        clock[16] = 1;
        expect((await stakeAccounts(context))[0]).toMatchObject({ status: 'Warming up', earliestEpoch: '2' });
        info.mockResolvedValueOnce(account);
        await expect(stakeSol(topUp)).rejects.toThrow('Stake status changed');
        const source = (await Keypair.generate()).publicKey;
        const merge = { ...target, action: 'merge', source: source.toBase58() };
        await expect(stakeSol(merge)).rejects.toThrow('fully active');
        clock[16] = 2;
        // The second epoch has enough capacity to activate all remaining stake.
        expect((await stakeAccounts(context))[0].status).toBe('Active');
        expect((await stakeAccounts(context))[0].earliestEpoch).toBeUndefined();
        const later = await stakeLimits(target);
        expect(later).toMatchObject({ mode: 'later', minimum: '1', maximum: '1.999995001' });
        info.mockResolvedValueOnce(account);
        await expect(stakeSol({ ...topUp, amount: later.maximum, mode: later.mode })).rejects.toThrow(
            'stop before approval'
        );
        const separate = simulation.mock.calls.at(-1)![1] as Transaction;
        expect(separate.instructions).toHaveLength(3);
        const fresh = StakeInstruction.decodeDelegate(separate.instructions[2]);
        expect(fresh.votePubkey.equals(vote)).toBe(true);
        expect(fresh.stakePubkey.equals(stake)).toBe(false);
        await expect(stakeSol({ ...merge, source: selection.address })).rejects.toThrow('distinct');
        await expect(stakeSol({ ...merge, vote: payer.toBase58() })).rejects.toThrow('no longer eligible');
        await expect(stakeSol(merge)).rejects.toThrow('stop before approval');
        const merged = simulation.mock.calls.at(-1)![1] as Transaction;
        const instruction = StakeInstruction.decodeMerge(merged.instructions[0]);
        expect(instruction.stakePubkey.equals(stake)).toBe(true);
        expect(instruction.sourceStakePubKey.equals(source)).toBe(true);
        await expect(stakeSol({ ...deactivate, vote: payer.toBase58() })).rejects.toThrow('Delegation changed');
        await expect(stakeSol(deactivate)).rejects.toThrow('stop before approval');
        new DataView(data.buffer).setBigUint64(172, 2n, true);
        expect(await stakeAccounts(context)).toEqual([
            {
                ...selection,
                status: 'Cooling down',
                earliestEpoch: '3',
                canUndelegate: false,
                canAdd: false,
                direct: false,
            },
        ]);
        await expect(stakeSol(deactivate)).rejects.toThrow('Delegation changed');
        const withdraw = {
            ...context,
            action: 'withdraw',
            address: stake.toBase58(),
            amount: '2.002282881',
            expectedBalance: '2.002282881',
        };
        await expect(stakeSol(withdraw)).rejects.toThrow('not available');
        clock[16] = 3;
        expect((await stakeAccounts(context))[0]).toMatchObject({ status: 'Cooling down', earliestEpoch: '4' });
        clock[16] = 4;
        expect((await stakeAccounts(context))[0]).toMatchObject({
            status: 'Inactive',
            amount: '2.002282881',
            withdrawal: { maximum: '2.002282881', partialMaximum: '2.000000001' },
        });
        await expect(stakeSol({ ...withdraw, expectedBalance: '1' })).rejects.toThrow('balance changed');
        await expect(stakeSol({ ...withdraw, amount: '2.002282882' })).rejects.toThrow('exceeds');
        await expect(stakeSol({ ...withdraw, amount: '2.000000002' })).rejects.toThrow('rent');
        for (const [amount, expected] of [
            ['2.000000001', 2_000_000_001n],
            ['2.002282881', 2_002_282_881n],
        ] as const) {
            await expect(stakeSol({ ...withdraw, amount })).rejects.toThrow('stop before approval');
            const transaction = simulation.mock.calls.at(-1)![1] as Transaction;
            const withdrawal = StakeInstruction.decodeWithdraw(transaction.instructions[0]);
            expect(withdrawal.lamports).toBe(expected);
            expect(withdrawal.stakePubkey.equals(stake)).toBe(true);
            expect(withdrawal.authorizedPubkey.equals(payer) && withdrawal.toPubkey.equals(payer)).toBe(true);
        }
        data[84] = 5; // Lockup until epoch 5.
        expect((await stakeAccounts(context))[0].withdrawal).toBeUndefined();
        await expect(stakeSol(withdraw)).rejects.toThrow('not available');
        data[84] = 0;
        data.set(vote.toBytes(), 44);
        expect((await stakeAccounts(context))[0].withdrawal).toBeUndefined();
        await expect(stakeSol(withdraw)).rejects.toThrow('not available');
        data.set(payer.toBytes(), 44);
        data.fill(255, 172, 180);
        sysvars.mockResolvedValueOnce([null, null]);
        expect((await stakeAccounts(context))[0].status).toBe('Status unavailable');
        data.set(vote.toBytes(), 12);
        await expect(stakeSol(deactivate)).rejects.toThrow('Delegation changed');
    } finally {
        for (const spy of spies) spy.mockRestore();
    }
});
