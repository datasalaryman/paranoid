import { encodeHidApduFrames, HidApduAssembler } from '@/extension/hardware/ledger/framing';
import {
    identifyLedgerUsbModel,
    LEDGER_HID_USAGE_PAGE,
    LEDGER_USB_VENDOR_ID,
    LedgerError,
    type LedgerApduTransport,
    type LedgerDeviceModel,
} from '@/extension/hardware/ledger/types';

export interface HidCollectionInfoLike {
    readonly usagePage: number;
    readonly usage: number;
}

export interface HidInputReportEventLike {
    readonly device: HidDeviceLike;
    readonly reportId: number;
    readonly data: DataView;
}

export interface HidDeviceLike {
    readonly opened: boolean;
    readonly vendorId: number;
    readonly productId: number;
    readonly productName?: string;
    readonly collections?: readonly HidCollectionInfoLike[];
    open(): Promise<void>;
    close(): Promise<void>;
    sendReport(reportId: number, data: BufferSource): Promise<void>;
    addEventListener(type: 'inputreport', listener: (event: HidInputReportEventLike) => void): void;
    removeEventListener(type: 'inputreport', listener: (event: HidInputReportEventLike) => void): void;
}

export interface HidConnectionEventLike {
    readonly device: HidDeviceLike;
}

interface NavigatorHidLike {
    getDevices(): Promise<HidDeviceLike[]>;
    requestDevice(options: {
        filters: Array<{ vendorId?: number; productId?: number; usagePage?: number; usage?: number }>;
    }): Promise<HidDeviceLike[]>;
    addEventListener?(type: 'disconnect', listener: (event: HidConnectionEventLike) => void): void;
    removeEventListener?(type: 'disconnect', listener: (event: HidConnectionEventLike) => void): void;
}

function getNavigatorHid(): NavigatorHidLike | null {
    if (typeof navigator === 'undefined' || !('hid' in navigator)) return null;
    return (navigator as unknown as { hid?: NavigatorHidLike }).hid ?? null;
}

export function isWebHidSupported(): boolean {
    return getNavigatorHid() !== null;
}

export function isLedgerHidApduInterface(device: HidDeviceLike): boolean {
    if (device.vendorId !== LEDGER_USB_VENDOR_ID) return false;
    if (!device.collections || device.collections.length === 0) return true;
    return device.collections.some((collection) => collection.usagePage === LEDGER_HID_USAGE_PAGE);
}

export async function getGrantedLedgerHidDevices(): Promise<HidDeviceLike[]> {
    const hid = getNavigatorHid();
    if (!hid) return [];
    try {
        const devices = await hid.getDevices();
        const ledgerDevices = devices.filter((device) => device.vendorId === LEDGER_USB_VENDOR_ID);
        const apduInterfaces = ledgerDevices.filter(isLedgerHidApduInterface);
        return apduInterfaces.length > 0 ? apduInterfaces : ledgerDevices;
    } catch {
        return [];
    }
}

export async function requestLedgerHidDevice(): Promise<HidDeviceLike> {
    const hid = getNavigatorHid();
    if (!hid) {
        throw new LedgerError(
            'TRANSPORT_ERROR',
            'WebHID is not available in this browser context. Use Chrome or Chromium.'
        );
    }
    try {
        const devices = await hid.requestDevice({
            filters: [{ vendorId: LEDGER_USB_VENDOR_ID }],
        });
        if (!devices.length) {
            throw new LedgerError('TRANSPORT_ERROR', 'No Ledger USB device was selected.');
        }
        return devices.find(isLedgerHidApduInterface) ?? devices[0]!;
    } catch (error) {
        throw mapHidError(error);
    }
}

interface PendingExchange {
    assembler: HidApduAssembler;
    resolve: (response: Uint8Array) => void;
    reject: (error: Error) => void;
    timer: ReturnType<typeof setTimeout>;
}

/**
 * WebHID APDU transport for Ledger hardware wallets connected over USB.
 * Handles 64-byte HID report framing, response reassembly, and disconnect detection.
 */
export class WebHidLedgerTransport implements LedgerApduTransport {
    readonly kind = 'usb' as const;
    readonly deviceModel: LedgerDeviceModel;
    readonly #device: HidDeviceLike;
    readonly #disconnectListeners = new Set<(reason?: string) => void>();

    #open = false;
    #pending: PendingExchange | null = null;
    #exchangeQueue: Promise<unknown> = Promise.resolve();
    #boundInputReport: ((event: HidInputReportEventLike) => void) | null = null;
    #boundHidDisconnect: ((event: HidConnectionEventLike) => void) | null = null;

    constructor(device: HidDeviceLike) {
        this.#device = device;
        this.deviceModel = identifyLedgerUsbModel(device.productId, device.productName);
    }

    isOpen(): boolean {
        return this.#open && this.#device.opened;
    }

    onDisconnect(listener: (reason?: string) => void): () => void {
        this.#disconnectListeners.add(listener);
        return () => this.#disconnectListeners.delete(listener);
    }

    async open(): Promise<void> {
        if (this.#open) return;
        try {
            if (!this.#device.opened) {
                await this.#device.open();
            }
        } catch (error) {
            throw mapHidError(error);
        }

        this.#boundInputReport = (event) => {
            this.#handleInputReport(event);
        };
        this.#device.addEventListener('inputreport', this.#boundInputReport);

        const hid = getNavigatorHid();
        if (hid?.addEventListener) {
            this.#boundHidDisconnect = (event) => {
                if (event.device === this.#device) {
                    this.#handleUnexpectedDisconnect('Ledger USB device was disconnected.');
                }
            };
            hid.addEventListener('disconnect', this.#boundHidDisconnect);
        }

        this.#open = true;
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
        const wasOpen = this.#open;
        this.#open = false;
        this.#rejectPending(new LedgerError('DISCONNECTED', 'Ledger USB connection closed.'));

        if (this.#boundInputReport) {
            this.#device.removeEventListener('inputreport', this.#boundInputReport);
            this.#boundInputReport = null;
        }
        const hid = getNavigatorHid();
        if (this.#boundHidDisconnect && hid?.removeEventListener) {
            hid.removeEventListener('disconnect', this.#boundHidDisconnect);
            this.#boundHidDisconnect = null;
        }

        if (wasOpen && this.#device.opened) {
            await this.#device.close().catch(() => undefined);
        }
    }

    async #exchangeSingle(apdu: Uint8Array, timeoutMs: number): Promise<Uint8Array> {
        if (!this.isOpen()) {
            throw new LedgerError('DISCONNECTED', 'Ledger USB connection is not open.');
        }

        const frames = encodeHidApduFrames(apdu);

        return new Promise<Uint8Array>((resolve, reject) => {
            const assembler = new HidApduAssembler();
            const timer = setTimeout(() => {
                if (this.#pending?.assembler === assembler) {
                    this.#pending = null;
                    reject(
                        new LedgerError(
                            'TIMEOUT',
                            'Timed out waiting for a response from your Ledger device. Check the device screen.'
                        )
                    );
                }
            }, timeoutMs);

            this.#pending = { assembler, resolve, reject, timer };

            void (async () => {
                try {
                    for (const frame of frames) {
                        if (!this.isOpen()) {
                            throw new LedgerError('DISCONNECTED', 'Ledger USB device disconnected during write.');
                        }
                        await this.#device.sendReport(0, frame as unknown as BufferSource);
                    }
                } catch (error) {
                    if (this.#pending?.assembler === assembler) {
                        clearTimeout(timer);
                        this.#pending = null;
                        reject(mapHidError(error));
                    }
                }
            })();
        });
    }

    #handleInputReport(event: HidInputReportEventLike): void {
        const pending = this.#pending;
        if (!pending) return;
        const packet = new Uint8Array(event.data.buffer, event.data.byteOffset, event.data.byteLength);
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

    #handleUnexpectedDisconnect(reason: string): void {
        if (!this.#open) return;
        this.#open = false;
        this.#rejectPending(new LedgerError('DISCONNECTED', reason));
        if (this.#boundInputReport) {
            this.#device.removeEventListener('inputreport', this.#boundInputReport);
            this.#boundInputReport = null;
        }
        const hid = getNavigatorHid();
        if (this.#boundHidDisconnect && hid?.removeEventListener) {
            hid.removeEventListener('disconnect', this.#boundHidDisconnect);
            this.#boundHidDisconnect = null;
        }
        for (const listener of this.#disconnectListeners) {
            listener(reason);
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

function mapHidError(error: unknown): LedgerError {
    if (error instanceof LedgerError) return error;
    const domName = error instanceof Error ? error.name : '';
    const message = error instanceof Error ? error.message : String(error);

    if (domName === 'NotFoundError') {
        return new LedgerError('TRANSPORT_ERROR', 'No Ledger USB device was selected.');
    }
    if (domName === 'InvalidStateError') {
        return new LedgerError(
            'BUSY',
            'This Ledger USB interface is busy or in use by another app (such as Ledger Live). Close other wallet apps and try again.'
        );
    }
    if (domName === 'NotAllowedError' || domName === 'SecurityError') {
        return new LedgerError(
            'TRANSPORT_ERROR',
            'USB HID permission denied. On Linux, ensure Ledger udev rules are installed and reconnect the device.'
        );
    }
    if (domName === 'NetworkError') {
        return new LedgerError('DISCONNECTED', 'Ledger USB communication failed. Check the USB cable and try again.');
    }
    return new LedgerError('TRANSPORT_ERROR', message || 'Ledger USB HID communication failed.');
}
