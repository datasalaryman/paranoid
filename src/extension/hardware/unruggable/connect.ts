import { UnruggableClient } from '@/extension/hardware/unruggable/protocol';
import {
    UnruggableError,
    type UnruggableDeviceInfo,
    type UnruggableLineTransport,
} from '@/extension/hardware/unruggable/types';
import {
    requestUnruggableBleDevice,
    WebBluetoothTransport,
} from '@/extension/hardware/unruggable/web-bluetooth-transport';
import {
    getGrantedSerialPorts,
    requestUnruggableSerialPort,
    type SerialPortLike,
    WebSerialTransport,
} from '@/extension/hardware/unruggable/web-serial-transport';

export interface ConnectedUnruggableSession {
    client: UnruggableClient;
    transport: UnruggableLineTransport;
    info: UnruggableDeviceInfo;
    pubkey: string | null;
}

export async function connectWithTransport(
    transport: UnruggableLineTransport
): Promise<ConnectedUnruggableSession> {
    const client = new UnruggableClient(transport);
    try {
        await client.open();
        await client.waitUntilReady();
        const info = await client.getInfo();
        let pubkey: string | null = null;
        if (info.keyState === 'READY') {
            pubkey = await client.getPubkey();
        }
        return { client, transport, info, pubkey };
    } catch (error) {
        await client.close().catch(() => undefined);
        throw error;
    }
}

export async function connectSerialPort(port: SerialPortLike): Promise<ConnectedUnruggableSession> {
    return connectWithTransport(new WebSerialTransport(port));
}

export async function requestAndConnectUsb(options?: {
    showAllPorts?: boolean;
}): Promise<ConnectedUnruggableSession> {
    const port = await requestUnruggableSerialPort(options);
    return connectSerialPort(port);
}

export async function requestAndConnectBle(): Promise<ConnectedUnruggableSession> {
    const device = await requestUnruggableBleDevice();
    return connectWithTransport(new WebBluetoothTransport(device));
}

/**
 * Attempts to silently reconnect to a previously granted Web Serial port.
 * If `expectedAddress` or `expectedDeviceMac` is provided, checks each granted port
 * until a matching Unruggable device is found.
 */
export async function tryAutoReconnectUsb(match?: {
    expectedAddress?: string;
    expectedDeviceMac?: string;
}): Promise<ConnectedUnruggableSession | null> {
    const ports = await getGrantedSerialPorts();
    if (ports.length === 0) return null;

    let firstCandidate: ConnectedUnruggableSession | null = null;
    for (const port of ports) {
        try {
            const session = await connectSerialPort(port);
            const macMatches =
                !match?.expectedDeviceMac ||
                !session.info.deviceMac ||
                session.info.deviceMac === match.expectedDeviceMac;
            const addressMatches =
                !match?.expectedAddress || !session.pubkey || session.pubkey === match.expectedAddress;

            if (macMatches && addressMatches) {
                if (firstCandidate) await firstCandidate.client.close().catch(() => undefined);
                return session;
            }
            if (!firstCandidate) {
                firstCandidate = session;
            } else {
                await session.client.close().catch(() => undefined);
            }
        } catch (error) {
            if (error instanceof UnruggableError && error.code === 'BUSY') {
                continue;
            }
            // Port might belong to a non-Unruggable device or disconnected board; try next.
        }
    }
    return firstCandidate;
}
