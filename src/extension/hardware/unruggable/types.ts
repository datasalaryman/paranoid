export type UnruggableTransportKind = 'usb' | 'ble';

export type UnruggableAuthMode = 'UNSET' | 'NONE' | 'PIN' | 'OTP' | 'UNKNOWN';

export type UnruggableKeyState = 'UNINITIALIZED' | 'READY' | 'FAULT' | 'UNKNOWN';

export interface UnruggableDeviceInfo {
    raw: string;
    fields: Record<string, string>;
    protocolVersion: number;
    firmwareVersion: string;
    boardProfile: string;
    authMode: UnruggableAuthMode;
    finalized: boolean;
    locked: boolean;
    retriesLeft: number;
    keyState: UnruggableKeyState;
    maxSignBytes: number;
    localPin: boolean;
    sessionUnlocked: boolean;
    unlockRemainingSecs: number;
    reviewTimeoutSecs: number;
    deviceMac?: string;
    transports: string[];
    activeTransport?: string;
    bleBonds?: number;
}

export interface UnruggableLineTransport {
    readonly kind: UnruggableTransportKind;
    isOpen(): boolean;
    open(): Promise<void>;
    close(): Promise<void>;
    write(bytes: Uint8Array): Promise<void>;
    onData(listener: (chunk: Uint8Array) => void): () => void;
    onDisconnect(listener: (reason?: string) => void): () => void;
}

export type UnruggableErrorCode =
    | 'LOCKED'
    | 'AUTH_FAILED'
    | 'AUTH_LOCKED'
    | 'BAD_PIN_FORMAT'
    | 'MODE_UNSET'
    | 'MODE_FINAL'
    | 'AUTH_MODE_MISMATCH'
    | 'PIN_REQUIRED'
    | 'WALLET_NOT_INITIALIZED'
    | 'WALLET_ALREADY_INITIALIZED'
    | 'KEYSTORE_CORRUPT'
    | 'USER_REJECTED'
    | 'CONFIRM_TIMEOUT'
    | 'BUTTON_TIMEOUT'
    | 'PAYLOAD_TOO_LARGE'
    | 'BUSY'
    | 'UNSUPPORTED'
    | 'RESET_UNAVAILABLE'
    | 'DISCONNECTED'
    | 'TIMEOUT'
    | 'PROTOCOL_ERROR'
    | 'PUBKEY_MISMATCH'
    | 'TRANSPORT_ERROR'
    | 'DEVICE_ERROR';

export class UnruggableError extends Error {
    readonly code: UnruggableErrorCode;
    readonly raw?: string;

    constructor(code: UnruggableErrorCode, message: string, raw?: string) {
        super(message);
        this.name = 'UnruggableError';
        this.code = code;
        this.raw = raw;
    }
}

export function formatDeviceError(raw: string): UnruggableError {
    const detail = raw.startsWith('ERROR:') ? raw.slice('ERROR:'.length).trim() : raw.trim();

    switch (detail) {
        case 'LOCKED':
            return new UnruggableError('LOCKED', 'Unruggable is locked. Unlock the device and try again.', raw);
        case 'AUTH_FAILED':
            return new UnruggableError(
                'AUTH_FAILED',
                'Incorrect PIN. An attempt was used (10 failed attempts permanently lock the device).',
                raw
            );
        case 'AUTH_LOCKED':
            return new UnruggableError(
                'AUTH_LOCKED',
                'This Unruggable device is permanently locked after too many failed PIN attempts.',
                raw
            );
        case 'BAD_PIN_FORMAT':
            return new UnruggableError('BAD_PIN_FORMAT', 'PIN must be exactly 6 numeric digits.', raw);
        case 'MODE_UNSET':
            return new UnruggableError('MODE_UNSET', 'Device PIN has not been set up yet.', raw);
        case 'MODE_FINAL':
            return new UnruggableError('MODE_FINAL', 'Device PIN mode is already finalized and cannot be changed.', raw);
        case 'AUTH_MODE_MISMATCH':
            return new UnruggableError('AUTH_MODE_MISMATCH', 'Device authentication mode does not match.', raw);
        case 'PIN_REQUIRED':
            return new UnruggableError('PIN_REQUIRED', 'A 6-digit PIN must be configured on this device.', raw);
        case 'WALLET_NOT_INITIALIZED':
            return new UnruggableError(
                'WALLET_NOT_INITIALIZED',
                'No wallet key has been created on this Unruggable device yet.',
                raw
            );
        case 'WALLET_ALREADY_INITIALIZED':
            return new UnruggableError(
                'WALLET_ALREADY_INITIALIZED',
                'This Unruggable device already has a wallet key.',
                raw
            );
        case 'KEYSTORE_CORRUPT':
            return new UnruggableError(
                'KEYSTORE_CORRUPT',
                'Unruggable reported a secure-element keystore fault.',
                raw
            );
        case 'USER_REJECTED':
            return new UnruggableError('USER_REJECTED', 'Signing was rejected on the Unruggable device.', raw);
        case 'CONFIRM_TIMEOUT':
        case 'BUTTON_TIMEOUT':
            return new UnruggableError(
                detail === 'CONFIRM_TIMEOUT' ? 'CONFIRM_TIMEOUT' : 'BUTTON_TIMEOUT',
                'Confirmation timed out on the Unruggable device.',
                raw
            );
        case 'PAYLOAD_TOO_LARGE':
            return new UnruggableError(
                'PAYLOAD_TOO_LARGE',
                'Transaction or message exceeds the maximum payload size supported by this Unruggable device.',
                raw
            );
        case 'BUSY':
            return new UnruggableError(
                'BUSY',
                'Unruggable is busy (active local menu or another USB/BLE host session). Wait a moment and try again.',
                raw
            );
        case 'UNSUPPORTED':
            return new UnruggableError('UNSUPPORTED', 'This command is not supported by this Unruggable firmware.', raw);
        case 'RESET_UNAVAILABLE':
            return new UnruggableError('RESET_UNAVAILABLE', 'Device reset is disabled on V2 hardware.', raw);
        default:
            return new UnruggableError('DEVICE_ERROR', `Unruggable error: ${detail || 'Unknown error'}`, raw);
    }
}
