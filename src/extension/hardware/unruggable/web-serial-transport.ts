import { UnruggableError, type UnruggableLineTransport } from '@/extension/hardware/unruggable/types';

export interface SerialPortFilter {
    usbVendorId?: number;
    usbProductId?: number;
}

export interface SerialPortInfo {
    usbVendorId?: number;
    usbProductId?: number;
}

export interface SerialPortLike {
    readonly readable: ReadableStream<Uint8Array> | null;
    readonly writable: WritableStream<Uint8Array> | null;
    open(options: { baudRate: number; bufferSize?: number }): Promise<void>;
    close(): Promise<void>;
    setSignals?(signals: { dataTerminalReady?: boolean; requestToSend?: boolean }): Promise<void>;
    getInfo?(): SerialPortInfo;
    addEventListener?(type: 'disconnect', listener: EventListener): void;
    removeEventListener?(type: 'disconnect', listener: EventListener): void;
}

interface NavigatorSerialLike {
    requestPort(options?: { filters?: SerialPortFilter[] }): Promise<SerialPortLike>;
    getPorts(): Promise<SerialPortLike[]>;
}

/**
 * Known USB VIDs for Unruggable boards:
 * - 0x303A: Espressif native USB Serial/JTAG (ESP32-S3 V2 boards, PID 0x1001)
 * - 0x10C4: Silicon Labs CP210x (common ESP32 V1 dev boards)
 * - 0x1A86: WCH CH34x (common ESP32 USB-UART bridges)
 * - 0x0403: FTDI (USB-UART bridges)
 */
export const UNRUGGABLE_USB_FILTERS: SerialPortFilter[] = [
    { usbVendorId: 0x303a },
    { usbVendorId: 0x10c4 },
    { usbVendorId: 0x1a86 },
    { usbVendorId: 0x0403 },
];

const UNRUGGABLE_BAUD_RATE = 115_200;

function getNavigatorSerial(): NavigatorSerialLike | null {
    if (typeof navigator === 'undefined' || !('serial' in navigator)) return null;
    return (navigator as unknown as { serial?: NavigatorSerialLike }).serial ?? null;
}

export function isWebSerialSupported(): boolean {
    return getNavigatorSerial() !== null;
}

export async function requestUnruggableSerialPort(options?: { showAllPorts?: boolean }): Promise<SerialPortLike> {
    const serial = getNavigatorSerial();
    if (!serial) {
        throw new UnruggableError(
            'UNSUPPORTED',
            'Web Serial is not available in this browser context. Use Chrome or Chromium.'
        );
    }
    try {
        return await serial.requestPort(options?.showAllPorts ? undefined : { filters: UNRUGGABLE_USB_FILTERS });
    } catch (error) {
        throw mapSerialError(error);
    }
}

export async function getGrantedSerialPorts(): Promise<SerialPortLike[]> {
    const serial = getNavigatorSerial();
    if (!serial) return [];
    const ports = await serial.getPorts();
    // Prefer Espressif native USB Serial/JTAG (0x303A) first when multiple ports are granted.
    return [...ports].sort((left, right) => {
        const leftScore = left.getInfo?.().usbVendorId === 0x303a ? 0 : 1;
        const rightScore = right.getInfo?.().usbVendorId === 0x303a ? 0 : 1;
        return leftScore - rightScore;
    });
}

/**
 * Web Serial transport for Unruggable V1/V2 USB connections.
 * Maintains a continuous reader loop while open so the ESP32-S3 USB CDC IN monitor
 * (`SERIAL_IN_TOKEN`, 500ms timeout) keeps the unlock session alive across review & signing.
 */
export class WebSerialTransport implements UnruggableLineTransport {
    readonly kind = 'usb' as const;
    readonly #port: SerialPortLike;
    #open = false;
    #closing = false;
    #reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
    #readLoopPromise: Promise<void> | null = null;
    #dataListeners = new Set<(chunk: Uint8Array) => void>();
    #disconnectListeners = new Set<(reason?: string) => void>();
    #onPortDisconnect: EventListener | null = null;

    constructor(port: SerialPortLike) {
        this.#port = port;
    }

    get port(): SerialPortLike {
        return this.#port;
    }

    isOpen(): boolean {
        return this.#open;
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
        this.#closing = false;
        try {
            try {
                await this.#port.open({ baudRate: UNRUGGABLE_BAUD_RATE, bufferSize: 16_384 });
            } catch (openError) {
                if (openError instanceof Error && openError.name === 'InvalidStateError') {
                    await this.#port.close().catch(() => undefined);
                    await this.#port.open({ baudRate: UNRUGGABLE_BAUD_RATE, bufferSize: 16_384 });
                } else {
                    throw openError;
                }
            }
            // Avoid unintended ESP32 auto-reset on external USB-UART bridges (CP210x/CH34x/FTDI).
            // Leave DTR/RTS untouched on Espressif native USB Serial/JTAG (0x303A) because
            // deasserting DTR/RTS sequentially can reset the ESP32-S3 or close CDC host presence.
            const vendorId = this.#port.getInfo?.().usbVendorId;
            if (vendorId !== 0x303a) {
                await this.#port
                    .setSignals?.({ dataTerminalReady: false, requestToSend: false })
                    .catch(() => undefined);
            }
        } catch (error) {
            throw mapSerialError(error);
        }

        if (!this.#port.readable || !this.#port.writable) {
            await this.#port.close().catch(() => undefined);
            throw new UnruggableError('TRANSPORT_ERROR', 'USB serial port does not expose readable/writable streams.');
        }

        this.#open = true;
        this.#onPortDisconnect = () => {
            this.#notifyDisconnect('Unruggable USB cable was disconnected.');
        };
        this.#port.addEventListener?.('disconnect', this.#onPortDisconnect);
        this.#readLoopPromise = this.#runReadLoop();
    }

    async write(bytes: Uint8Array): Promise<void> {
        if (!this.#open || !this.#port.writable) {
            throw new UnruggableError('DISCONNECTED', 'USB serial port is not open.');
        }
        const writer = this.#port.writable.getWriter();
        try {
            await writer.write(bytes);
        } catch (error) {
            throw mapSerialError(error);
        } finally {
            writer.releaseLock();
        }
    }

    async close(): Promise<void> {
        if (this.#closing) return;
        this.#closing = true;
        this.#open = false;
        if (this.#onPortDisconnect) {
            this.#port.removeEventListener?.('disconnect', this.#onPortDisconnect);
            this.#onPortDisconnect = null;
        }
        if (this.#reader) {
            await this.#reader.cancel().catch(() => undefined);
        }
        if (this.#readLoopPromise) {
            await this.#readLoopPromise.catch(() => undefined);
            this.#readLoopPromise = null;
        }
        await this.#port.close().catch(() => undefined);
    }

    async #runReadLoop(): Promise<void> {
        if (!this.#port.readable) return;
        const reader = this.#port.readable.getReader();
        this.#reader = reader;
        try {
            while (this.#open) {
                const { value, done } = await reader.read();
                if (done) break;
                if (value && value.length > 0) {
                    for (const listener of this.#dataListeners) {
                        listener(value);
                    }
                }
            }
        } catch (error) {
            if (!this.#closing) {
                this.#notifyDisconnect(
                    error instanceof Error ? `USB serial error: ${error.message}` : 'USB serial read failed.'
                );
            }
        } finally {
            reader.releaseLock();
            if (this.#reader === reader) this.#reader = null;
            if (!this.#closing && this.#open) {
                this.#notifyDisconnect('USB serial connection closed unexpectedly.');
            }
        }
    }

    #notifyDisconnect(reason: string): void {
        if (!this.#open && this.#closing) return;
        this.#open = false;
        this.#closing = true;
        if (this.#onPortDisconnect) {
            this.#port.removeEventListener?.('disconnect', this.#onPortDisconnect);
            this.#onPortDisconnect = null;
        }
        for (const listener of this.#disconnectListeners) {
            listener(reason);
        }
    }
}

function mapSerialError(error: unknown): UnruggableError {
    if (error instanceof UnruggableError) return error;
    const domName = error instanceof Error ? error.name : '';
    const message = error instanceof Error ? error.message : String(error);

    if (domName === 'NotFoundError') {
        return new UnruggableError('TRANSPORT_ERROR', 'No USB device was selected.');
    }
    if (domName === 'InvalidStateError' && /already open/i.test(message)) {
        return new UnruggableError(
            'BUSY',
            'This USB port is already open in another tab or application. Close the other session and try again.'
        );
    }
    if (domName === 'NetworkError' || /failed to open serial port|permission|access/i.test(message)) {
        return new UnruggableError(
            'TRANSPORT_ERROR',
            `Could not open USB serial port (${message}). On Linux, ensure your user has permission to access /dev/ttyACM* (e.g. dialout group or a udev rule for 303a:1001) and that no other app is using the port.`
        );
    }
    return new UnruggableError('TRANSPORT_ERROR', message || 'USB serial communication failed.');
}
