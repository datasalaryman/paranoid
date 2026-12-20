import { DEFAULT_LEDGER_DERIVATION_PATH, LedgerSolanaClient } from '@/extension/hardware/ledger/protocol';
import {
    LedgerError,
    type LedgerApduTransport,
    type LedgerAppConfig,
    type LedgerDeviceModel,
} from '@/extension/hardware/ledger/types';
import {
    requestLedgerBleDevice,
    WebBluetoothLedgerTransport,
} from '@/extension/hardware/ledger/web-bluetooth-transport';
import {
    getGrantedLedgerHidDevices,
    requestLedgerHidDevice,
    WebHidLedgerTransport,
    type HidDeviceLike,
} from '@/extension/hardware/ledger/web-hid-transport';

export interface ConnectedLedgerSession {
    client: LedgerSolanaClient;
    transport: LedgerApduTransport;
    appConfig: LedgerAppConfig;
    deviceModel: LedgerDeviceModel;
}

export async function connectLedgerWithTransport(transport: LedgerApduTransport): Promise<ConnectedLedgerSession> {
    const client = new LedgerSolanaClient(transport);
    try {
        await client.open();
        const appConfig = await client.getAppConfiguration();
        return {
            client,
            transport,
            appConfig,
            deviceModel: transport.deviceModel,
        };
    } catch (error) {
        await client.close().catch(() => undefined);
        throw error;
    }
}

export async function connectLedgerHidDevice(device: HidDeviceLike): Promise<ConnectedLedgerSession> {
    return connectLedgerWithTransport(new WebHidLedgerTransport(device));
}

export async function requestAndConnectLedgerUsb(): Promise<ConnectedLedgerSession> {
    const device = await requestLedgerHidDevice();
    return connectLedgerHidDevice(device);
}

export async function requestAndConnectLedgerBle(): Promise<ConnectedLedgerSession> {
    const device = await requestLedgerBleDevice();
    return connectLedgerWithTransport(new WebBluetoothLedgerTransport(device));
}

/**
 * Attempts to silently reconnect to a previously authorized Ledger WebHID USB device.
 * If `expectedAddress` and `derivationPath` are provided, probes each granted device until
 * a matching Solana account is found.
 */
export async function tryAutoReconnectLedgerUsb(match?: {
    expectedAddress?: string;
    derivationPath?: string;
}): Promise<ConnectedLedgerSession | null> {
    const devices = await getGrantedLedgerHidDevices();
    if (devices.length === 0) return null;

    let firstCandidate: ConnectedLedgerSession | null = null;
    for (const device of devices) {
        try {
            const session = await connectLedgerHidDevice(device);
            if (!match?.expectedAddress) {
                return session;
            }
            const path = match.derivationPath ?? DEFAULT_LEDGER_DERIVATION_PATH;
            const { address } = await session.client.getAddress(path, { confirm: false });
            if (address === match.expectedAddress) {
                if (firstCandidate) await firstCandidate.client.close().catch(() => undefined);
                return session;
            }
            if (!firstCandidate) {
                firstCandidate = session;
            } else {
                await session.client.close().catch(() => undefined);
            }
        } catch (error) {
            if (error instanceof LedgerError && error.code === 'BUSY') {
                continue;
            }
            // Device might be locked, in dashboard, or unplugged; try next.
        }
    }
    return firstCandidate;
}
