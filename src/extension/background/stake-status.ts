import { getSysvarClockDecoder, getSysvarStakeHistoryDecoder } from '@solana/sysvars';
import {
    type Connection,
    type StakeAccountDelegation,
    SYSVAR_CLOCK_PUBKEY,
    SYSVAR_STAKE_HISTORY_PUBKEY,
} from '@solana/web3.js';

export const NO_EPOCH = 0xffff_ffff_ffff_ffffn;

export async function stakeStatusReader(connection: Connection) {
    // Read both sysvars from the same slot, once for all of the wallet's accounts.
    const [clock, history] = await connection.getMultipleAccountsInfo([
        SYSVAR_CLOCK_PUBKEY,
        SYSVAR_STAKE_HISTORY_PUBKEY,
    ]);
    if (!clock || !history) throw new Error('Stake history unavailable');
    const { epoch, unixTimestamp } = getSysvarClockDecoder().decode(clock.data);
    const entries = getSysvarStakeHistoryDecoder().decode(history.data);
    const byEpoch = new Map(entries.map((entry) => [entry.epoch, entry.stakeHistory]));

    function remaining(amount: bigint, start: bigint, end: bigint, direction: 'activating' | 'deactivating') {
        for (let e = start; e < end && amount > 0n; e++) {
            const totals = byEpoch.get(e);
            // The Stake program treats transitions older than retained history as complete.
            if (!totals) return 0n;
            if (!totals[direction]) break;
            // Each account gets its proportional share of Solana's 9% cluster-wide
            // warmup/cooldown allowance per epoch, with at least one lamport of progress.
            const weight = Number(amount) / Number(totals[direction]);
            const change = Math.max(1, Math.floor(weight * (Number(totals.effective) * 0.09)));
            amount -= BigInt(change);
        }
        return amount > 0n ? amount : 0n;
    }

    function statusOf({ stake, activationEpoch, deactivationEpoch }: StakeAccountDelegation) {
        const bootstrap = activationEpoch === NO_EPOCH;
        if (!stake || (!bootstrap && (activationEpoch === deactivationEpoch || epoch < activationEpoch)))
            return 'Inactive';
        const end = epoch < deactivationEpoch ? epoch : deactivationEpoch;
        const warming = bootstrap ? 0n : remaining(stake, activationEpoch, end, 'activating');
        if (epoch < deactivationEpoch) return warming ? 'Warming up' : 'Active';
        return remaining(stake - warming, deactivationEpoch, epoch, 'deactivating') ? 'Cooling down' : 'Inactive';
    }

    // Future cluster-wide demand is unknown until the epoch closes. A partial
    // transition can finish no earlier than the next epoch, even if it began long ago.
    return { statusOf, epoch, unixTimestamp, nextEpoch: (epoch + 1n).toString() };
}
