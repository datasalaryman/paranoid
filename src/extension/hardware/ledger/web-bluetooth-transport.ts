import {
    BleApduAssembler,
    encodeBleApduFrames,
    encodeBleMtuRequest,
    LEDGER_BLE_DEFAULT_MTU,
    parseBleMtuResponse,
} from '@/extension/hardware/ledger/framing';
import {
    LEDGER_BLE_SPECS,
    LEDGER_MODELS,
    LedgerError,
    type LedgerApduTransport,
    type LedgerBleSpec,
    type LedgerDeviceModel,
} from '@/extension/hardware/ledger/types';

export interface LedgerBluetoothCharacteristicLike {
    readonly value?: DataView | null;
    startNotifications(): Promise<LedgerBluetoothCharacteristicLike>;
    stopNotifications(): Promise<LedgerBluetoothCharacteristicLike>;
    writeValueWithResponse(value: BufferSource): Promise<void>;
    writeValueWithoutResponse?(value: BufferSource): Promise<void>;
    addEventListener(type: 'characteristicvaluechanged', listener: EventListener): void;
    removeEventListener(type: 'characteristicvaluechanged', listener: EventListener): void;
}

export interface LedgerBluetoothServiceLike {
    getCharacteristic(uuid: string): Promise<LedgerBluetoothCharacteristicLike>;
}

export interface LedgerBluetoothGattServerLike {
    readonly connected: boolean;
    connect(): Promise<LedgerBluetoothGattServerLike>;
    disconnect(): void;
    getPrimaryService(uuid: string): Promise<LedgerBluetoothServiceLike>;
}

export interface LedgerBluetoothDeviceLike {
    readonly id: string;
    readonly name?: string;
    readonly gatt?: LedgerBluetoothGattServerLike;
    addEventListener(type: 'gattserverdisconnected', listener: EventListener): void;
    removeEventListener(type: 'gattserverdisconnected', listener: EventListener): void;
}

interface NavigatorBluetoothLike {
    requestDevice(options: {
        filters?: Array<{ services?: string[]; name?: string; namePrefix?: string }>;
        optionalServices?: string[];
    }): Promise<LedgerBluetoothDeviceLike>;
}

function getNavigatorBluetooth(): NavigatorBluetoothLike | null {
    if (typeof navigator === 'undefined' || !('bluetooth' in navigator)) return null;
    return (navigator as unknown as { bluetooth?: NavigatorBluetoothLike }).bluetooth ?? null;
}

export function isLedgerWebBluetoothSupported(): boolean {
    return getNavigatorBluetooth() !== null;
}

export async function requestLedgerBleDevice(): Promise<LedgerBluetoothDeviceLike> {
    const bluetooth = getNavigatorBluetooth();
    if (!bluetooth) {
        throw new LedgerError(
            'TRANSPORT_ERROR',
            'Web Bluetooth is not available in this browser context. Use Chrome or Chromium with Bluetooth enabled.'
        );
    }
    try {
        const serviceUuids = LEDGER_BLE_SPECS.map((spec) => spec.serviceUuid);
        return await bluetooth.requestDevice({
            filters: serviceUuids.map((serviceUuid) => ({ services: [serviceUuid] })),
            optionalServices: serviceUuids,
        });
    } catch (error) {
        throw mapBluetoothError(error);
    }
}

interface PendingBleExchange {
    assembler: BleApduAssembler;
    resolve: (response: Uint8Array) => void;
    reject: (error: Error) => void;
    timer: ReturnType<typeof setTimeout>;
}

const MTU_NEGOTIATION_TIMEOUT_MS = 2_000;

/**
 * Web Bluetooth (GATT) APDU transport for Ledger Nano X, Stax, Flex, and Nano Gen 5.
 * Negotiates BLE MTU (with graceful fallback to 20 bytes) and frames APDUs using Ledger's BLE protocol.
 */
export class WebBluetoothLedgerTransport implements LedgerApduTransport {
    readonly kind = 'ble' as const;
    #deviceModel: LedgerDeviceModel = LEDGER_MODELS.unknown;
    readonly #device: LedgerBluetoothDeviceLike;
    readonly #disconnectListeners = new Set<(reason?: string) => void>();

    #writeChar: LedgerBluetoothCharacteristicLike | null = null;
    #notifyChar: LedgerBluetoothCharacteristicLike | null = null;
    #mtu = LEDGER_BLE_DEFAULT_MTU;
    #open = false;
    #pending: PendingBleExchange | null = null;
    #pendingMtu: ((mtu: number) => void) | null = null;
    #exchangeQueue: Promise<unknown> = Promise.resolve();
    #boundNotify: EventListener | null = null;
    #boundDisconnect: EventListener | null = null;

    constructor(device: LedgerBluetoothDeviceLike) {
        this.#device = device;
    }

    get deviceModel(): LedgerDeviceModel {
        return this.#deviceModel;
    }

    get mtu(): number {
        return this.#mtu;
    }

    isOpen(): boolean {
        return this.#open && Boolean(this.#device.gatt?.connected);
    }

    onDisconnect(listener: (reason?: string) => void): () => void {
        this.#disconnectListeners.add(listener);
        return () => this.#disconnectListeners.delete(listener);
    }

    async open(): Promise<void> {
        if (this.#open) return;
        if (!this.#device.gatt) {
            throw new LedgerError('TRANSPORT_ERROR', 'Selected Bluetooth device does not expose a GATT server.');
        }

        try {
            const server = this.#device.gatt.connected ? this.#device.gatt : await this.#device.gatt.connect();
            const discovered = await this.#discoverLedgerService(server);
            if (!discovered) {
                throw new LedgerError(
                    'TRANSPORT_ERROR',
                    'Connected Bluetooth device does not expose a recognized Ledger GATT service.'
                );
            }

            this.#deviceModel = discovered.spec.model;
            this.#notifyChar = await discovered.service.getCharacteristic(discovered.spec.notifyUuid);
            this.#writeChar = await discovered.service.getCharacteristic(discovered.spec.writeUuid);

            this.#boundNotify = (event) => {
                const target = event.target as LedgerBluetoothCharacteristicLike | null;
                const value = target?.value;
                if (!value) return;
                const packet = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
                this.#handleNotification(packet);
            };
            this.#notifyChar.addEventListener('characteristicvaluechanged', this.#boundNotify);
            await this.#notifyChar.startNotifications();

            this.#boundDisconnect = () => {
                if (!this.#open) return;
                this.#open = false;
                this.#rejectPending(new LedgerError('DISCONNECTED', 'Ledger Bluetooth connection was lost.'));
                for (const listener of this.#disconnectListeners) {
                    listener('Ledger Bluetooth connection was lost.');
                }
            };
            this.#device.addEventListener('gattserverdisconnected', this.#boundDisconnect);

            this.#open = true;
            await this.#negotiateMtu();
        } catch (error) {
            await this.close().catch(() => undefined);
            throw mapBluetoothError(error);
        }
    }

    async exchange(apdu: Uint8Array, timeoutMs = 60_000): Promise<Uint8Array> {
        const next = this.#exchangeQueue.then(
            () => this.#exchangeSingle(apdu, timeoutMs),
            () => this.#exchangeSingle(apdu, timeoutMs)
        );
        this.#exchangeQueue = next.then(
            () => undefined,
            () => undefined
        );
        return next;
    }

    async close(): Promise<void> {
        this.#open = false;
        this.#pendingMtu = null;
        this.#rejectPending(new LedgerError('DISCONNECTED', 'Ledger Bluetooth connection closed.'));

        if (this.#notifyChar && this.#boundNotify) {
            this.#notifyChar.removeEventListener('characteristicvaluechanged', this.#boundNotify);
            await this.#notifyChar.stopNotifications().catch(() => undefined);
        }
        this.#boundNotify = null;

        if (this.#boundDisconnect) {
            this.#device.removeEventListener('gattserverdisconnected', this.#boundDisconnect);
            this.#boundDisconnect = null;
        }

        if (this.#device.gatt?.connected) {
            try {
                this.#device.gatt.disconnect();
            } catch {
                // Ignore disconnect errors on already-dropped BLE links.
            }
        }

        this.#writeChar = null;
        this.#notifyChar = null;
    }

    async #discoverLedgerService(
        server: LedgerBluetoothGattServerLike
    ): Promise<{ spec: LedgerBleSpec; service: LedgerBluetoothServiceLike } | null> {
        for (const spec of LEDGER_BLE_SPECS) {
            try {
                const service = await server.getPrimaryService(spec.serviceUuid);
                return { spec, service };
            } catch {
                // Try next Ledger BLE model service UUID.
            }
        }
        return null;
    }

    async #negotiateMtu(): Promise<void> {
        const writeChar = this.#writeChar;
        if (!writeChar) return;

        try {
            const negotiated = await new Promise<number | null>((resolve) => {
                const timer = setTimeout(() => {
                    this.#pendingMtu = null;
                    resolve(null);
                }, MTU_NEGOTIATION_TIMEOUT_MS);

                this.#pendingMtu = (mtu) => {
                    clearTimeout(timer);
                    this.#pendingMtu = null;
                    resolve(mtu);
                };

                void writeChar
                    .writeValueWithResponse(encodeBleMtuRequest() as unknown as BufferSource)
                    .catch(() => {
                        clearTimeout(timer);
                        this.#pendingMtu = null;
                        resolve(null);
                    });
            });
            if (negotiated !== null) {
                this.#mtu = negotiated;
            }
        } catch {
            // Fall back to default 20-byte MTU when firmware ignores 0x08 MTU queries.
            this.#mtu = LEDGER_BLE_DEFAULT_MTU;
        }
    }

    async #exchangeSingle(apdu: Uint8Array, timeoutMs: number): Promise<Uint8Array> {
        if (!this.isOpen() || !this.#writeChar) {
            throw new LedgerError('DISCONNECTED', 'Ledger Bluetooth connection is not open.');
        }

        const writeChar = this.#writeChar;
        const frames = encodeBleApduFrames(apdu, this.#mtu);

        return new Promise<Uint8Array>((resolve, reject) => {
            const assembler = new BleApduAssembler();
            const timer = setTimeout(() => {
                if (this.#pending?.assembler === assembler) {
                    this.#pending = null;
                    reject(
                        new LedgerError(
                            'TIMEOUT',
                            'Timed out waiting for a response from your Ledger device over Bluetooth.'
                        )
                    );
                }
            }, timeoutMs);

            this.#pending = { assembler, resolve, reject, timer };

            void (async () => {
                try {
                    for (const frame of frames) {
                        if (!this.isOpen()) {
                            throw new LedgerError('DISCONNECTED', 'Ledger Bluetooth disconnected during write.');
                        }
                        await writeChar.writeValueWithResponse(frame as unknown as BufferSource);
                    }
                } catch (error) {
                    if (this.#pending?.assembler === assembler) {
                        clearTimeout(timer);
                        this.#pending = null;
                        reject(mapBluetoothError(error));
                    }
                }
            })();
        });
    }

    #handleNotification(packet: Uint8Array): void {
        const mtu = parseBleMtuResponse(packet);
        if (mtu !== null) {
            this.#pendingMtu?.(mtu);
            return;
        }

        const pending = this.#pending;
        if (!pending) return;

        try {
            const response = pending.assembler.push(packet);
            if (response) {
                clearTimeout(pending.timer);
                this.#pending = null;
                pending.resolve(response);
            }
        } catch (error) {
            clearTimeout(pending.timer);
            this.#pending = null;
            pending.reject(error instanceof Error ? error : new LedgerError('PROTOCOL_ERROR', String(error)));
        }
    }

    #rejectPending(error: LedgerError): void {
        if (!this.#pending) return;
        clearTimeout(this.#pending.timer);
        const pending = this.#pending;
        this.#pending = null;
        pending.reject(error);
    }
}

function mapBluetoothError(error: unknown): LedgerError {
    if (error instanceof LedgerError) return error;
    const domName = error instanceof Error ? error.name : '';
    const message = error instanceof Error ? error.message : String(error);

    if (domName === 'NotFoundError') {
        return new LedgerError('TRANSPORT_ERROR', 'No Ledger Bluetooth device was selected.');
    }
    if (domName === 'SecurityError' || domName === 'NotAllowedError') {
        return new LedgerError(
            'TRANSPORT_ERROR',
            'Bluetooth permission was denied. Ensure Bluetooth is enabled and pairing is confirmed on your Ledger.'
        );
    }
    if (domName === 'NetworkError') {
        return new LedgerError(
            'DISCONNECTED',
            'Bluetooth GATT connection failed. Make sure your Ledger is unlocked with Bluetooth enabled.'
        );
    }
    return new LedgerError('TRANSPORT_ERROR', message || 'Ledger Bluetooth communication failed.');
}
