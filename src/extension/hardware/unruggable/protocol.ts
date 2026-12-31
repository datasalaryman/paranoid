import { PublicKey } from '@solana/web3.js';
import {
    formatDeviceError,
    UnruggableError,
    type UnruggableAuthMode,
    type UnruggableDeviceInfo,
    type UnruggableKeyState,
    type UnruggableLineTransport,
} from '@/extension/hardware/unruggable/types';

export const UNRUGGABLE_DEFAULT_MAX_SIGN_BYTES_V1 = 2048;
export const UNRUGGABLE_DEFAULT_MAX_SIGN_BYTES_V2 = 4096;
export const UNRUGGABLE_MAX_LINE_BYTES = 16_384;

const DEFAULT_COMMAND_TIMEOUT_MS = 10_000;
const INTERACTIVE_CONFIRM_TIMEOUT_MS = 90_000;
const SETUP_CONFIRM_TIMEOUT_MS = 45_000;

const encoder = new TextEncoder();

export function bytesToBase64(bytes: Uint8Array): string {
    let binary = '';
    for (let index = 0; index < bytes.length; index += 1) {
        binary += String.fromCharCode(bytes[index]!);
    }
    return btoa(binary);
}

export function base64ToBytes(value: string): Uint8Array {
    const binary = atob(value.trim());
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) {
        bytes[index] = binary.charCodeAt(index);
    }
    return bytes;
}

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    const digest = await crypto.subtle.digest('SHA-256', copy.buffer);
    return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export function isValidUnruggablePin(pin: string): boolean {
    return /^\d{6}$/.test(pin);
}

/**
 * Decodes newline-delimited UTF-8 frames from arbitrary byte chunks (USB serial or BLE notifications).
 */
export class LineFramer {
    #buffer: number[] = [];
    #discarding = false;
    readonly #maxLen: number;
    readonly #decoder = new TextDecoder('utf-8', { fatal: false });

    constructor(maxLen = UNRUGGABLE_MAX_LINE_BYTES) {
        this.#maxLen = maxLen;
    }

    reset(): void {
        this.#buffer = [];
        this.#discarding = false;
    }

    push(chunk: Uint8Array): string[] {
        const lines: string[] = [];
        for (let index = 0; index < chunk.length; index += 1) {
            const byte = chunk[index]!;
            if (this.#discarding) {
                if (byte === 0x0a) this.#discarding = false;
                continue;
            }
            if (byte === 0x0d) continue;
            if (byte === 0x0a) {
                if (this.#buffer.length > 0) {
                    const line = this.#decoder.decode(new Uint8Array(this.#buffer)).trim();
                    this.#buffer = [];
                    if (line.length > 0) lines.push(line);
                }
                continue;
            }
            if (this.#buffer.length >= this.#maxLen) {
                this.#buffer = [];
                this.#discarding = true;
                continue;
            }
            this.#buffer.push(byte);
        }
        return lines;
    }
}

export function parseDeviceInfo(line: string): UnruggableDeviceInfo {
    if (!line.startsWith('INFO;')) {
        throw new UnruggableError('PROTOCOL_ERROR', `Unexpected GET_INFO reply: ${line}`, line);
    }
    const fields: Record<string, string> = {};
    for (const part of line.split(';').slice(1)) {
        const separator = part.indexOf('=');
        if (separator <= 0) continue;
        const key = part.slice(0, separator).trim();
        const value = part.slice(separator + 1).trim();
        fields[key] = value;
    }

    const protocolVersion = parsePositiveInt(fields.PROTOCOL, 1);
    const maxSignBytes = parsePositiveInt(
        fields.MAX_SIGN_BYTES,
        protocolVersion >= 2 ? UNRUGGABLE_DEFAULT_MAX_SIGN_BYTES_V2 : UNRUGGABLE_DEFAULT_MAX_SIGN_BYTES_V1
    );
    const authMode = parseAuthMode(fields.AUTH_MODE);
    const keyState = parseKeyState(fields.KEY_STATE);
    const finalized = fields.FINALIZED === '1';
    const locked = fields.LOCKED === '1';
    const retriesLeft = parseNonNegativeInt(fields.RETRIES_LEFT, 10);
    const localPin = fields.LOCAL_PIN === '1';
    const sessionUnlocked = fields.SESSION_UNLOCKED === '1';
    const unlockRemainingSecs = parseNonNegativeInt(fields.UNLOCK_REMAINING_SECS, 0);
    const reviewTimeoutSecs = parsePositiveInt(fields.REVIEW_TIMEOUT_SECS, protocolVersion >= 2 ? 60 : 30);
    const deviceMac =
        fields.DEVICE_MAC && fields.DEVICE_MAC !== 'UNAVAILABLE' ? fields.DEVICE_MAC : undefined;
    const transports = fields.TRANSPORTS
        ? fields.TRANSPORTS.split(',')
              .map((entry) => entry.trim())
              .filter(Boolean)
        : ['USB'];
    const bleBonds =
        fields.BLE_BONDS !== undefined && /^\d+$/.test(fields.BLE_BONDS)
            ? Number.parseInt(fields.BLE_BONDS, 10)
            : undefined;

    return {
        raw: line,
        fields,
        protocolVersion,
        firmwareVersion: fields.VER || 'unknown',
        boardProfile: fields.BOARD || (protocolVersion >= 2 ? 'dual-element-se050' : 'esp32-v1'),
        authMode,
        finalized,
        locked,
        retriesLeft,
        keyState,
        maxSignBytes,
        localPin,
        sessionUnlocked,
        unlockRemainingSecs,
        reviewTimeoutSecs,
        deviceMac,
        transports,
        activeTransport: fields.ACTIVE_TRANSPORT,
        bleBonds,
    };
}

function parseAuthMode(value: string | undefined): UnruggableAuthMode {
    if (value === 'UNSET' || value === 'NONE' || value === 'PIN' || value === 'OTP') return value;
    return 'UNKNOWN';
}

function parseKeyState(value: string | undefined): UnruggableKeyState {
    if (value === 'UNINITIALIZED' || value === 'READY' || value === 'FAULT') return value;
    return 'UNKNOWN';
}

function parsePositiveInt(value: string | undefined, fallback: number): number {
    if (!value || !/^\d+$/.test(value)) return fallback;
    const parsed = Number.parseInt(value, 10);
    return parsed > 0 ? parsed : fallback;
}

function parseNonNegativeInt(value: string | undefined, fallback: number): number {
    if (!value || !/^\d+$/.test(value)) return fallback;
    return Number.parseInt(value, 10);
}

interface PendingWaiter {
    matches: (line: string) => boolean;
    resolve: (line: string) => void;
    reject: (error: Error) => void;
    timer: ReturnType<typeof setTimeout>;
}

/**
 * Serialized line-protocol client for Unruggable V1 and V2 hardware signers.
 * Keeps strictly one command in flight and filters USB diagnostic console lines.
 */
export class UnruggableClient {
    readonly #transport: UnruggableLineTransport;
    readonly #framer = new LineFramer();
    #unsubData: (() => void) | null = null;
    #unsubDisconnect: (() => void) | null = null;
    #queue: Promise<void> = Promise.resolve();
    #waiter: PendingWaiter | null = null;
    #bufferedLines: string[] = [];
    #closed = false;
    #disconnectListeners = new Set<(reason?: string) => void>();

    constructor(transport: UnruggableLineTransport) {
        this.#transport = transport;
    }

    get transportKind() {
        return this.#transport.kind;
    }

    isOpen(): boolean {
        return !this.#closed && this.#transport.isOpen();
    }

    onDisconnect(listener: (reason?: string) => void): () => void {
        this.#disconnectListeners.add(listener);
        return () => {
            this.#disconnectListeners.delete(listener);
        };
    }

    async open(): Promise<void> {
        this.#closed = false;
        this.#framer.reset();
        this.#bufferedLines = [];
        this.#unsubData = this.#transport.onData((chunk) => this.#handleChunk(chunk));
        this.#unsubDisconnect = this.#transport.onDisconnect((reason) => this.#handleDisconnect(reason));
        try {
            await this.#transport.open();
        } catch (error) {
            this.#cleanupSubscriptions();
            throw error;
        }
    }

    async close(): Promise<void> {
        if (this.#closed) return;
        this.#closed = true;
        this.#rejectWaiter(new UnruggableError('DISCONNECTED', 'Connection to Unruggable was closed.'));
        this.#cleanupSubscriptions();
        await this.#transport.close().catch(() => undefined);
    }

    async ping(timeoutMs = 3_000): Promise<void> {
        const line = await this.#runExclusive(() =>
            this.#sendAndExpect('PING', (candidate) => candidate === 'PONG', timeoutMs)
        );
        if (line !== 'PONG') {
            throw new UnruggableError('PROTOCOL_ERROR', `Unexpected PING reply: ${line}`, line);
        }
    }

    /**
     * Retries PING briefly to tolerate post-open board settle time (e.g., SE050/Tropic startup).
     */
    async waitUntilReady(attempts = 4, perAttemptTimeoutMs = 1_500): Promise<void> {
        let lastError: unknown;
        for (let attempt = 0; attempt < attempts; attempt += 1) {
            if (!this.isOpen()) {
                throw new UnruggableError('DISCONNECTED', 'Unruggable disconnected before becoming ready.');
            }
            try {
                await this.ping(perAttemptTimeoutMs);
                return;
            } catch (error) {
                lastError = error;
                if (error instanceof UnruggableError && error.code === 'DISCONNECTED') throw error;
                if (attempt + 1 < attempts) {
                    await new Promise((resolve) => setTimeout(resolve, 400));
                }
            }
        }
        throw lastError instanceof Error
            ? lastError
            : new UnruggableError('TIMEOUT', 'Unruggable did not respond to PING.');
    }

    async getInfo(timeoutMs = DEFAULT_COMMAND_TIMEOUT_MS): Promise<UnruggableDeviceInfo> {
        const line = await this.#runExclusive(() =>
            this.#sendAndExpect('GET_INFO', (candidate) => candidate.startsWith('INFO;'), timeoutMs)
        );
        return parseDeviceInfo(line);
    }

    async getPubkey(timeoutMs = DEFAULT_COMMAND_TIMEOUT_MS): Promise<string> {
        const line = await this.#runExclusive(() =>
            this.#sendAndExpect('GET_PUBKEY', (candidate) => candidate.startsWith('PUBKEY:'), timeoutMs)
        );
        return parsePubkeyLine(line);
    }

    async unlockOnDevice(timeoutMs = INTERACTIVE_CONFIRM_TIMEOUT_MS): Promise<number> {
        const line = await this.#runExclusive(() =>
            this.#sendAndExpect('UNLOCK:DEVICE', (candidate) => candidate.startsWith('UNLOCKED_UNTIL:'), timeoutMs)
        );
        return parseUnlockedUntil(line);
    }

    async unlockWithPin(pin: string, timeoutMs = 15_000): Promise<number> {
        const trimmed = pin.trim();
        if (!isValidUnruggablePin(trimmed)) {
            throw new UnruggableError('BAD_PIN_FORMAT', 'PIN must be exactly 6 numeric digits.');
        }
        const line = await this.#runExclusive(() =>
            this.#sendAndExpect(
                `UNLOCK:PIN:${trimmed}`,
                (candidate) => candidate.startsWith('UNLOCKED_UNTIL:'),
                timeoutMs
            )
        );
        return parseUnlockedUntil(line);
    }

    async lock(timeoutMs = DEFAULT_COMMAND_TIMEOUT_MS): Promise<void> {
        await this.#runExclusive(() =>
            this.#sendAndExpect('LOCK', (candidate) => candidate === 'LOCKED', timeoutMs)
        );
    }

    async sign(
        messageBytes: Uint8Array,
        options?: { maxSignBytes?: number; timeoutMs?: number }
    ): Promise<Uint8Array> {
        const maxSignBytes = options?.maxSignBytes ?? UNRUGGABLE_DEFAULT_MAX_SIGN_BYTES_V2;
        if (messageBytes.length === 0) {
            throw new UnruggableError('PROTOCOL_ERROR', 'Cannot sign an empty payload.');
        }
        if (messageBytes.length > maxSignBytes) {
            throw new UnruggableError(
                'PAYLOAD_TOO_LARGE',
                `Payload is ${messageBytes.length} bytes, exceeding this device's ${maxSignBytes}-byte limit.`
            );
        }
        const payloadBase64 = bytesToBase64(messageBytes);
        const timeoutMs = options?.timeoutMs ?? INTERACTIVE_CONFIRM_TIMEOUT_MS;
        const line = await this.#runExclusive(() =>
            this.#sendAndExpect(
                `SIGN:${payloadBase64}`,
                (candidate) => candidate.startsWith('SIGNATURE:'),
                timeoutMs
            )
        );
        const signatureBase64 = line.slice('SIGNATURE:'.length).trim();
        let signature: Uint8Array;
        try {
            signature = base64ToBytes(signatureBase64);
        } catch {
            throw new UnruggableError('PROTOCOL_ERROR', 'Device returned invalid base64 signature.', line);
        }
        if (signature.length !== 64) {
            throw new UnruggableError(
                'PROTOCOL_ERROR',
                `Expected 64-byte Ed25519 signature, received ${signature.length} bytes.`,
                line
            );
        }
        return signature;
    }

    async showReceiveQr(timeoutMs = DEFAULT_COMMAND_TIMEOUT_MS): Promise<void> {
        await this.#runExclusive(() =>
            this.#sendAndExpect('SHOW_RECEIVE_QR', (candidate) => candidate === 'RECEIVE_QR_SHOWN', timeoutMs)
        );
    }

    async hideReceiveQr(timeoutMs = DEFAULT_COMMAND_TIMEOUT_MS): Promise<void> {
        await this.#runExclusive(() =>
            this.#sendAndExpect('HIDE_RECEIVE_QR', (candidate) => candidate === 'HOME_SHOWN', timeoutMs)
        );
    }

    async setModePin(pin: string, timeoutMs = SETUP_CONFIRM_TIMEOUT_MS): Promise<void> {
        const trimmed = pin.trim();
        if (!isValidUnruggablePin(trimmed)) {
            throw new UnruggableError('BAD_PIN_FORMAT', 'PIN must be exactly 6 numeric digits.');
        }
        await this.#runExclusive(() =>
            this.#sendAndExpect(`SET_MODE:PIN:${trimmed}`, (candidate) => candidate === 'MODE_SET:PIN', timeoutMs)
        );
    }

    /**
     * V2 wallet key creation (`GENERATE`). Firmware sends two protocol lines:
     * `KEY_GENERATED` followed by `PUBKEY:<base58>`, and resets the unlock window.
     */
    async generateKey(timeoutMs = SETUP_CONFIRM_TIMEOUT_MS): Promise<{ pubkey: string }> {
        return this.#runExclusive(async () => {
            await this.#sendAndExpect('GENERATE', (candidate) => candidate === 'KEY_GENERATED', timeoutMs);
            const pubkeyLine = await this.#waitForLine(
                (candidate) => candidate.startsWith('PUBKEY:'),
                DEFAULT_COMMAND_TIMEOUT_MS
            );
            return { pubkey: parsePubkeyLine(pubkeyLine) };
        });
    }

    #runExclusive<T>(task: () => Promise<T>): Promise<T> {
        const next = this.#queue.then(task, task);
        this.#queue = next.then(
            () => undefined,
            () => undefined
        );
        return next;
    }

    async #sendAndExpect(
        command: string,
        matches: (line: string) => boolean,
        timeoutMs: number
    ): Promise<string> {
        if (!this.isOpen()) {
            throw new UnruggableError('DISCONNECTED', 'Unruggable is not connected.');
        }
        // Discard any stale diagnostic lines buffered while idle before issuing a new command.
        this.#bufferedLines = [];
        const waiterPromise = this.#waitForLine(matches, timeoutMs);
        try {
            await this.#transport.write(encoder.encode(`${command}\n`));
        } catch (error) {
            this.#rejectWaiter(
                error instanceof UnruggableError
                    ? error
                    : new UnruggableError(
                          'TRANSPORT_ERROR',
                          error instanceof Error ? error.message : String(error)
                      )
            );
        }
        return waiterPromise;
    }

    #waitForLine(matches: (line: string) => boolean, timeoutMs: number): Promise<string> {
        // Check already-buffered lines (for multi-line replies like KEY_GENERATED + PUBKEY:...).
        while (this.#bufferedLines.length > 0) {
            const line = this.#bufferedLines.shift()!;
            if (line.startsWith('ERROR:')) {
                return Promise.reject(formatDeviceError(line));
            }
            if (matches(line)) {
                return Promise.resolve(line);
            }
        }

        return new Promise<string>((resolve, reject) => {
            const timer = setTimeout(() => {
                if (this.#waiter?.resolve === resolve) {
                    this.#waiter = null;
                }
                reject(
                    new UnruggableError(
                        'TIMEOUT',
                        'Timed out waiting for a response from Unruggable. Make sure the device is connected and awake.'
                    )
                );
            }, timeoutMs);

            this.#waiter = {
                matches,
                resolve,
                reject,
                timer,
            };
        });
    }

    #handleChunk(chunk: Uint8Array): void {
        const lines = this.#framer.push(chunk);
        for (const line of lines) {
            if (!this.#waiter) {
                if (this.#bufferedLines.length < 32) {
                    this.#bufferedLines.push(line);
                }
                continue;
            }
            if (line.startsWith('ERROR:')) {
                const waiter = this.#waiter;
                this.#waiter = null;
                clearTimeout(waiter.timer);
                waiter.reject(formatDeviceError(line));
                continue;
            }
            if (this.#waiter.matches(line)) {
                const waiter = this.#waiter;
                this.#waiter = null;
                clearTimeout(waiter.timer);
                waiter.resolve(line);
            }
            // Otherwise ignore USB console diagnostic lines (e.g. `🔐 SIGN gate: ...`).
        }
    }

    #handleDisconnect(reason?: string): void {
        this.#closed = true;
        this.#rejectWaiter(
            new UnruggableError(
                'DISCONNECTED',
                reason || 'Unruggable disconnected. Reconnect the device and try again.'
            )
        );
        this.#cleanupSubscriptions();
        for (const listener of this.#disconnectListeners) {
            try {
                listener(reason);
            } catch {
                // Ignore listener errors during disconnect cleanup
            }
        }
    }

    #rejectWaiter(error: Error): void {
        if (!this.#waiter) return;
        const waiter = this.#waiter;
        this.#waiter = null;
        clearTimeout(waiter.timer);
        waiter.reject(error);
    }

    #cleanupSubscriptions(): void {
        this.#unsubData?.();
        this.#unsubData = null;
        this.#unsubDisconnect?.();
        this.#unsubDisconnect = null;
    }
}

function parsePubkeyLine(line: string): string {
    const pubkey = line.slice('PUBKEY:'.length).trim();
    try {
        const parsed = new PublicKey(pubkey);
        return parsed.toBase58();
    } catch {
        throw new UnruggableError('PROTOCOL_ERROR', `Device returned invalid Solana public key: ${pubkey}`, line);
    }
}

function parseUnlockedUntil(line: string): number {
    const raw = line.slice('UNLOCKED_UNTIL:'.length).trim();
    if (!/^\d+$/.test(raw)) {
        throw new UnruggableError('PROTOCOL_ERROR', `Unexpected unlock response: ${line}`, line);
    }
    return Number.parseInt(raw, 10);
}
