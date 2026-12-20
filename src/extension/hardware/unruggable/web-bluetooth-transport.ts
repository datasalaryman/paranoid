import { UnruggableError, type UnruggableLineTransport } from '@/extension/hardware/unruggable/types';

export const UNRUGGABLE_BLE_DEVICE_NAME = 'URG-A1';
export const UNRUGGABLE_BLE_SERVICE_UUID = 'fadca57e-6a94-46b2-b4a6-b1db7414f20a';
export const UNRUGGABLE_BLE_COMMAND_CHAR_UUID = '9077d3f0-abf5-4af1-b5b3-5f55ef718c4d';
export const UNRUGGABLE_BLE_RESPONSE_CHAR_UUID = '4ac99e70-4c90-40c5-84a7-1ed789bb98ac';

/**
 * Firmware rejects BLE prepared/long writes (`is_prep || offset != 0`).
 * Because Web Bluetooth does not expose the negotiated ATT MTU, we conservatively
 * chunk every GATT write to 20 bytes (minimum ATT_MTU 23 minus 3-byte ATT header).
 */
export const UNRUGGABLE_BLE_WRITE_CHUNK_BYTES = 20;

export interface BluetoothCharacteristicLike {
    readonly value?: DataView | null;
    startNotifications(): Promise<BluetoothCharacteristicLike>;
    stopNotifications(): Promise<BluetoothCharacteristicLike>;
    writeValueWithResponse(value: BufferSource): Promise<void>;
    addEventListener(type: 'characteristicvaluechanged', listener: EventListener): void;
    removeEventListener(type: 'characteristicvaluechanged', listener: EventListener): void;
}

export interface BluetoothServiceLike {
    getCharacteristic(uuid: string): Promise<BluetoothCharacteristicLike>;
}

export interface BluetoothGattServerLike {
    readonly connected: boolean;
    connect(): Promise<BluetoothGattServerLike>;
    disconnect(): void;
    getPrimaryService(uuid: string): Promise<BluetoothServiceLike>;
}

export interface BluetoothDeviceLike {
    readonly id: string;
    readonly name?: string;
    readonly gatt?: BluetoothGattServerLike;
    addEventListener(type: 'gattserverdisconnected', listener: EventListener): void;
    removeEventListener(type: 'gattserverdisconnected', listener: EventListener): void;
}

interface NavigatorBluetoothLike {
    requestDevice(options: {
        filters?: Array<{ services?: string[]; name?: string; namePrefix?: string }>;
        optionalServices?: string[];
    }): Promise<BluetoothDeviceLike>;
}

function getNavigatorBluetooth(): NavigatorBluetoothLike | null {
    if (typeof navigator === 'undefined' || !('bluetooth' in navigator)) return null;
    return (navigator as unknown as { bluetooth?: NavigatorBluetoothLike }).bluetooth ?? null;
}

export function isWebBluetoothSupported(): boolean {
    return getNavigatorBluetooth() !== null;
}

export async function requestUnruggableBleDevice(): Promise<BluetoothDeviceLike> {
    const bluetooth = getNavigatorBluetooth();
    if (!bluetooth) {
        throw new UnruggableError(
            'UNSUPPORTED',
            'Web Bluetooth is not available in this browser context. Use Chrome or Chromium with Bluetooth enabled.'
        );
    }
    try {
        return await bluetooth.requestDevice({
            filters: [{ services: [UNRUGGABLE_BLE_SERVICE_UUID] }, { name: UNRUGGABLE_BLE_DEVICE_NAME }],
            optionalServices: [UNRUGGABLE_BLE_SERVICE_UUID],
        });
    } catch (error) {
        throw mapBluetoothError(error);
    }
}

export class WebBluetoothTransport implements UnruggableLineTransport {
    readonly kind = 'ble' as const;
    readonly #device: BluetoothDeviceLike;
    readonly #chunkSize: number;
    #open = false;
    #closing = false;
    #commandChar: BluetoothCharacteristicLike | null = null;
    #responseChar: BluetoothCharacteristicLike | null = null;
    #dataListeners = new Set<(chunk: Uint8Array) => void>();
    #disconnectListeners = new Set<(reason?: string) => void>();
    #onNotification: EventListener | null = null;
    #onDisconnected: EventListener | null = null;

    constructor(device: BluetoothDeviceLike, chunkSize = UNRUGGABLE_BLE_WRITE_CHUNK_BYTES) {
        this.#device = device;
        this.#chunkSize = Math.max(1, Math.min(chunkSize, 512));
    }

    get device(): BluetoothDeviceLike {
        return this.#device;
    }

    isOpen(): boolean {
        return this.#open && Boolean(this.#device.gatt?.connected);
    }

    onData(listener: (chunk: Uint8Array) => void): () => void {
        this.#dataListeners.add(listener);
        return () => {
            this.#dataListeners.delete(listener);
        };
    }

    onDisconnect(listener: (reason?: string) => void): () => void {
        this.#disconnectListeners.add(listener);
        return () => {
            this.#disconnectListeners.delete(listener);
        };
    }

    async open(): Promise<void> {
        if (this.#open) return;
        if (!this.#device.gatt) {
            throw new UnruggableError('TRANSPORT_ERROR', 'Selected Bluetooth device does not support GATT.');
        }
        this.#closing = false;
        try {
            const server = await this.#device.gatt.connect();
            const service = await server.getPrimaryService(UNRUGGABLE_BLE_SERVICE_UUID);
            const commandChar = await service.getCharacteristic(UNRUGGABLE_BLE_COMMAND_CHAR_UUID);
            const responseChar = await service.getCharacteristic(UNRUGGABLE_BLE_RESPONSE_CHAR_UUID);

            this.#commandChar = commandChar;
            this.#responseChar = responseChar;

            this.#onNotification = (event: Event) => {
                const target = event.target as BluetoothCharacteristicLike | null;
                const dataView = target?.value;
                if (!dataView || dataView.byteLength === 0) return;
                const bytes = new Uint8Array(dataView.buffer, dataView.byteOffset, dataView.byteLength);
                const copy = new Uint8Array(bytes);
                for (const listener of this.#dataListeners) {
                    listener(copy);
                }
            };
            this.#onDisconnected = () => {
                this.#notifyDisconnect('Unruggable Bluetooth connection closed.');
            };

            responseChar.addEventListener('characteristicvaluechanged', this.#onNotification);
            this.#device.addEventListener('gattserverdisconnected', this.#onDisconnected);
            await responseChar.startNotifications();
            this.#open = true;
        } catch (error) {
            await this.close().catch(() => undefined);
            throw mapBluetoothError(error);
        }
    }

    async write(bytes: Uint8Array): Promise<void> {
        if (!this.isOpen() || !this.#commandChar) {
            throw new UnruggableError('DISCONNECTED', 'Bluetooth connection is not open.');
        }
        try {
            for (let offset = 0; offset < bytes.length; offset += this.#chunkSize) {
                const slice = bytes.slice(offset, offset + this.#chunkSize);
                await this.#commandChar.writeValueWithResponse(slice);
            }
        } catch (error) {
            throw mapBluetoothError(error);
        }
    }

    async close(): Promise<void> {
        if (this.#closing && !this.#open) return;
        this.#closing = true;
        this.#open = false;
        if (this.#responseChar && this.#onNotification) {
            this.#responseChar.removeEventListener('characteristicvaluechanged', this.#onNotification);
            await this.#responseChar.stopNotifications().catch(() => undefined);
        }
        if (this.#onDisconnected) {
            this.#device.removeEventListener('gattserverdisconnected', this.#onDisconnected);
        }
        this.#onNotification = null;
        this.#onDisconnected = null;
        this.#commandChar = null;
        this.#responseChar = null;
        if (this.#device.gatt?.connected) {
            try {
                this.#device.gatt.disconnect();
            } catch {
                // Ignore disconnect errors on shutdown
            }
        }
    }

    #notifyDisconnect(reason: string): void {
        if (this.#closing && !this.#open) return;
        this.#open = false;
        this.#closing = true;
        if (this.#responseChar && this.#onNotification) {
            this.#responseChar.removeEventListener('characteristicvaluechanged', this.#onNotification);
        }
        if (this.#onDisconnected) {
            this.#device.removeEventListener('gattserverdisconnected', this.#onDisconnected);
        }
        this.#onNotification = null;
        this.#onDisconnected = null;
        this.#commandChar = null;
        this.#responseChar = null;
        for (const listener of this.#disconnectListeners) {
            listener(reason);
        }
    }
}

function mapBluetoothError(error: unknown): UnruggableError {
    if (error instanceof UnruggableError) return error;
    const domName = error instanceof Error ? error.name : '';
    const message = error instanceof Error ? error.message : String(error);

    if (domName === 'NotFoundError') {
        return new UnruggableError('TRANSPORT_ERROR', 'No Unruggable Bluetooth device was selected.');
    }
    if (domName === 'SecurityError' || /authentication|encrypt|pair|bond/i.test(message)) {
        return new UnruggableError(
            'TRANSPORT_ERROR',
            'Bluetooth pairing failed. Enter the 6-digit pairing code shown on your Unruggable screen in your OS Bluetooth dialog, and ensure USB is not currently connected.'
        );
    }
    if (/disconnected|not connected|gatt/i.test(message)) {
        return new UnruggableError(
            'DISCONNECTED',
            `Bluetooth connection interrupted (${message}). Make sure Unruggable is awake and not busy on USB.`
        );
    }
    return new UnruggableError('TRANSPORT_ERROR', message || 'Bluetooth communication failed.');
}
