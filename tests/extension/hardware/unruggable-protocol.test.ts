import { describe, expect, test } from 'bun:test';
import { Keypair } from '@solana/web3.js';
import nacl from 'tweetnacl';
import {
    bytesToBase64,
    LineFramer,
    parseDeviceInfo,
    sha256Hex,
    UNRUGGABLE_BLE_COMMAND_CHAR_UUID,
    UNRUGGABLE_BLE_RESPONSE_CHAR_UUID,
    UNRUGGABLE_BLE_SERVICE_UUID,
    UNRUGGABLE_BLE_WRITE_CHUNK_BYTES,
    UnruggableClient,
    UnruggableError,
    WebBluetoothTransport,
    WebSerialTransport,
    type BluetoothCharacteristicLike,
    type BluetoothDeviceLike,
    type SerialPortLike,
    type UnruggableLineTransport,
} from '@/extension/hardware/unruggable';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

class MockTransport implements UnruggableLineTransport {
    readonly kind = 'usb' as const;
    #open = false;
    #dataListeners = new Set<(chunk: Uint8Array) => void>();
    #disconnectListeners = new Set<(reason?: string) => void>();
    readonly written: string[] = [];
    onWrite?: (command: string, emit: (text: string) => void) => void;

    isOpen(): boolean {
        return this.#open;
    }

    async open(): Promise<void> {
        this.#open = true;
    }

    async close(): Promise<void> {
        this.#open = false;
    }

    async write(bytes: Uint8Array): Promise<void> {
        const text = decoder.decode(bytes);
        this.written.push(text);
        const command = text.replace(/\r?\n$/, '');
        this.onWrite?.(command, (reply) => this.emitText(reply));
    }

    onData(listener: (chunk: Uint8Array) => void): () => void {
        this.#dataListeners.add(listener);
        return () => this.#dataListeners.delete(listener);
    }

    onDisconnect(listener: (reason?: string) => void): () => void {
        this.#disconnectListeners.add(listener);
        return () => this.#disconnectListeners.delete(listener);
    }

    emitText(text: string): void {
        const bytes = encoder.encode(text);
        for (const listener of this.#dataListeners) listener(bytes);
    }

    emitChunks(chunks: string[]): void {
        for (const chunk of chunks) this.emitText(chunk);
    }

    triggerDisconnect(reason?: string): void {
        this.#open = false;
        for (const listener of this.#disconnectListeners) listener(reason);
    }
}

describe('Unruggable line protocol and transports', () => {
    test('LineFramer handles fragmentation, CRLF, and overlong lines without poisoning next line', () => {
        const framer = new LineFramer(8);
        expect(framer.push(encoder.encode('PI'))).toEqual([]);
        expect(framer.push(encoder.encode('NG\r\n'))).toEqual(['PING']);
        expect(framer.push(encoder.encode('1234567890overflow\nPONG\n'))).toEqual(['PONG']);
    });

    test('parseDeviceInfo parses both V2 dual-element and V1 preorder GET_INFO lines', () => {
        const v2Line =
            'INFO;PROTOCOL=2;BLE_SECURITY=SC_MITM_BOND;SESSION_BOUND=1;VER=0.3.3;BOARD=dual-element-se050;' +
            'AUTH_MODE=PIN;FINALIZED=1;LOCKED=0;RETRIES_LEFT=9;KEY_STATE=READY;PQC_STATE=UNINITIALIZED;' +
            'TX_V1=1;MAX_SIGN_BYTES=4096;PIN_BACKEND=SE050;SOLANA_BACKEND=TROPIC;PQC_BACKEND=DISABLED;' +
            'PQC_SUPPORTED=0;TRANSPORTS=USB,BLE;IPHONE_TRANSPORT=BLE;ACTIVE_TRANSPORT=USB;LOCAL_PIN=1;' +
            'SESSION_UNLOCKED=1;UNLOCK_REMAINING_SECS=380;REVIEW_TIMEOUT_SECS=60;DEVICE_MAC=AA:BB:CC:DD:EE:FF;BLE_BONDS=1';
        const v2 = parseDeviceInfo(v2Line);
        expect(v2.protocolVersion).toBe(2);
        expect(v2.firmwareVersion).toBe('0.3.3');
        expect(v2.boardProfile).toBe('dual-element-se050');
        expect(v2.authMode).toBe('PIN');
        expect(v2.finalized).toBe(true);
        expect(v2.locked).toBe(false);
        expect(v2.retriesLeft).toBe(9);
        expect(v2.keyState).toBe('READY');
        expect(v2.maxSignBytes).toBe(4096);
        expect(v2.localPin).toBe(true);
        expect(v2.sessionUnlocked).toBe(true);
        expect(v2.unlockRemainingSecs).toBe(380);
        expect(v2.deviceMac).toBe('AA:BB:CC:DD:EE:FF');
        expect(v2.transports).toEqual(['USB', 'BLE']);
        expect(v2.bleBonds).toBe(1);

        const v1Line = 'INFO;VER=0.1.0;AUTH_MODE=PIN;FINALIZED=1;LOCKED=0;RETRIES_LEFT=10;KEY_STATE=READY';
        const v1 = parseDeviceInfo(v1Line);
        expect(v1.protocolVersion).toBe(1);
        expect(v1.firmwareVersion).toBe('0.1.0');
        expect(v1.maxSignBytes).toBe(2048);
        expect(v1.localPin).toBe(false);
        expect(v1.deviceMac).toBeUndefined();
    });

    test('UnruggableClient filters USB diagnostic logs and handles PING, GET_INFO, GET_PUBKEY, UNLOCK, SIGN, QR, LOCK', async () => {
        const keypair = await Keypair.generate();
        const transport = new MockTransport();
        transport.onWrite = (command, emit) => {
            if (command === 'PING') {
                // Simulate truncated diagnostic followed by fresh-line reply (`write_usb_response`).
                transport.emitChunks(['Host command failed: truncated', '\nPONG\n']);
            } else if (command === 'GET_INFO') {
                emit(
                    'ℹ️  status query\n\nINFO;PROTOCOL=2;VER=0.3.3;BOARD=dual-element-se050;AUTH_MODE=PIN;FINALIZED=1;LOCKED=0;RETRIES_LEFT=10;KEY_STATE=READY;MAX_SIGN_BYTES=4096;LOCAL_PIN=1;SESSION_UNLOCKED=0;UNLOCK_REMAINING_SECS=0;DEVICE_MAC=11:22:33:44:55:66\n'
                );
            } else if (command === 'GET_PUBKEY') {
                emit(`\nPUBKEY:${keypair.publicKey.toBase58()}\n`);
            } else if (command === 'UNLOCK:DEVICE' || command === 'UNLOCK:PIN:246810') {
                emit('🔐 UNLOCK timing: result=ok\n\nUNLOCKED_UNTIL:1800000420\n');
            } else if (command.startsWith('SIGN:')) {
                const payload = Uint8Array.from(Buffer.from(command.slice('SIGN:'.length), 'base64'));
                const signature = nacl.sign.detached(payload, keypair.secretKey);
                emit(
                    `🔐 SIGN gate: ok\nSIGN review: blind=false pages=3\n✅ TROPIC sign success\n\nSIGNATURE:${bytesToBase64(signature)}\n`
                );
            } else if (command === 'SHOW_RECEIVE_QR') {
                emit('\nRECEIVE_QR_SHOWN\n');
            } else if (command === 'HIDE_RECEIVE_QR') {
                emit('\nHOME_SHOWN\n');
            } else if (command === 'LOCK') {
                emit('\nLOCKED\n');
            }
        };

        const client = new UnruggableClient(transport);
        await client.open();

        await client.ping();
        const info = await client.getInfo();
        expect(info.firmwareVersion).toBe('0.3.3');
        expect(info.localPin).toBe(true);

        const pubkey = await client.getPubkey();
        expect(pubkey).toBe(keypair.publicKey.toBase58());

        expect(await client.unlockOnDevice()).toBe(1800000420);
        expect(await client.unlockWithPin('246810')).toBe(1800000420);

        const message = encoder.encode('hello unruggable');
        const signature = await client.sign(message, { maxSignBytes: info.maxSignBytes });
        expect(signature).toHaveLength(64);
        expect(nacl.sign.detached.verify(message, signature, keypair.publicKey.toBytes())).toBe(true);

        await client.showReceiveQr();
        await client.hideReceiveQr();
        await client.lock();
        await client.close();
    });

    test('UnruggableClient supports Phase 3 blank device setup (SET_MODE:PIN + multi-line GENERATE)', async () => {
        const keypair = await Keypair.generate();
        const transport = new MockTransport();
        transport.onWrite = (command, emit) => {
            if (command === 'SET_MODE:PIN:135790') {
                emit('🔘 confirm success: title=SET DEVICE PIN\n\nMODE_SET:PIN\n');
            } else if (command === 'GENERATE') {
                emit(`🔘 confirm success\n\nKEY_GENERATED\n\nPUBKEY:${keypair.publicKey.toBase58()}\n`);
            }
        };

        const client = new UnruggableClient(transport);
        await client.open();

        await client.setModePin('135790');
        const result = await client.generateKey();
        expect(result.pubkey).toBe(keypair.publicKey.toBase58());
        await client.close();
    });

    test('UnruggableClient maps device errors, rejects oversized payloads, and handles mid-command disconnect', async () => {
        const transport = new MockTransport();
        transport.onWrite = (command, emit) => {
            if (command === 'UNLOCK:PIN:000000') {
                emit('\nERROR:AUTH_FAILED\n');
            } else if (command.startsWith('SIGN:')) {
                emit('\nERROR:USER_REJECTED\n');
            }
        };

        const client = new UnruggableClient(transport);
        await client.open();

        await expect(client.unlockWithPin('1234')).rejects.toMatchObject({ code: 'BAD_PIN_FORMAT' });
        await expect(client.unlockWithPin('000000')).rejects.toMatchObject({ code: 'AUTH_FAILED' });
        await expect(client.sign(new Uint8Array(5000), { maxSignBytes: 4096 })).rejects.toMatchObject({
            code: 'PAYLOAD_TOO_LARGE',
        });
        await expect(client.sign(encoder.encode('tx'))).rejects.toMatchObject({ code: 'USER_REJECTED' });

        // Disconnect while a command is waiting
        transport.onWrite = () => {
            setTimeout(() => transport.triggerDisconnect('Cable unplugged'), 10);
        };
        await expect(client.ping()).rejects.toBeInstanceOf(UnruggableError);
    });

    test('WebBluetoothTransport chunks GATT writes to <= 20 bytes and reassembles fragmented notifications', async () => {
        const writes: Uint8Array[] = [];
        let notifyListener: EventListener | null = null;
        let notificationsStarted = false;

        const commandChar: BluetoothCharacteristicLike = {
            startNotifications: async () => commandChar,
            stopNotifications: async () => commandChar,
            writeValueWithResponse: async (value: BufferSource) => {
                const view =
                    value instanceof ArrayBuffer
                        ? new Uint8Array(value)
                        : new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
                writes.push(new Uint8Array(view));
            },
            addEventListener() {},
            removeEventListener() {},
        };
        const responseChar: BluetoothCharacteristicLike = {
            value: null,
            startNotifications: async () => {
                notificationsStarted = true;
                return responseChar;
            },
            stopNotifications: async () => responseChar,
            writeValueWithResponse: async () => {},
            addEventListener(_type, listener) {
                notifyListener = listener;
            },
            removeEventListener() {
                notifyListener = null;
            },
        };
        const device: BluetoothDeviceLike = {
            id: 'urg-a1-test',
            name: 'URG-A1',
            gatt: {
                connected: true,
                connect: async () => device.gatt!,
                disconnect() {},
                getPrimaryService: async (uuid) => {
                    expect(uuid).toBe(UNRUGGABLE_BLE_SERVICE_UUID);
                    return {
                        getCharacteristic: async (charUuid) => {
                            if (charUuid === UNRUGGABLE_BLE_COMMAND_CHAR_UUID) return commandChar;
                            if (charUuid === UNRUGGABLE_BLE_RESPONSE_CHAR_UUID) return responseChar;
                            throw new Error(`Unexpected characteristic ${charUuid}`);
                        },
                    };
                },
            },
            addEventListener() {},
            removeEventListener() {},
        };

        const bleTransport = new WebBluetoothTransport(device);
        const received: Uint8Array[] = [];
        bleTransport.onData((chunk) => received.push(chunk));
        await bleTransport.open();
        expect(notificationsStarted).toBe(true);

        const payload = encoder.encode(`SIGN:${'A'.repeat(65)}\n`);
        await bleTransport.write(payload);
        expect(writes.length).toBeGreaterThan(3);
        for (const chunk of writes) {
            expect(chunk.length).toBeLessThanOrEqual(UNRUGGABLE_BLE_WRITE_CHUNK_BYTES);
        }
        const recombined = new Uint8Array(writes.reduce((sum, chunk) => sum + chunk.length, 0));
        let offset = 0;
        for (const chunk of writes) {
            recombined.set(chunk, offset);
            offset += chunk.length;
        }
        expect(decoder.decode(recombined)).toBe(decoder.decode(payload));

        // Emit notification
        const notifyBytes = encoder.encode('PONG\n');
        const fakeEvent = {
            target: {
                value: new DataView(notifyBytes.buffer, notifyBytes.byteOffset, notifyBytes.byteLength),
            },
        } as unknown as Event;
        (notifyListener as ((ev: Event) => void) | null)?.(fakeEvent);
        expect(decoder.decode(received[0]!)).toBe('PONG\n');

        await bleTransport.close();
    });

    test('WebSerialTransport opens at 115200, deasserts DTR/RTS, reads stream continuously, and writes', async () => {
        let openOpts: { baudRate: number } | undefined;
        let signals: { dataTerminalReady?: boolean; requestToSend?: boolean } | undefined;
        const writtenChunks: Uint8Array[] = [];
        let streamController: ReadableStreamDefaultController<Uint8Array> | null = null;
        let closed = false;

        const port: SerialPortLike = {
            readable: new ReadableStream<Uint8Array>({
                start(controller) {
                    streamController = controller;
                },
            }),
            writable: new WritableStream<Uint8Array>({
                write(chunk) {
                    writtenChunks.push(new Uint8Array(chunk));
                },
            }),
            open: async (opts) => {
                openOpts = opts;
            },
            setSignals: async (value) => {
                signals = value;
            },
            close: async () => {
                closed = true;
            },
        };

        const transport = new WebSerialTransport(port);
        const client = new UnruggableClient(transport);
        await client.open();

        expect(openOpts?.baudRate).toBe(115_200);
        expect(signals).toEqual({ dataTerminalReady: false, requestToSend: false });

        const pingPromise = client.ping();
        streamController!.enqueue(encoder.encode('\nPONG\n'));
        await pingPromise;

        expect(decoder.decode(writtenChunks[0]!)).toBe('PING\n');
        await client.close();
        expect(closed).toBe(true);
    });

    test('sha256Hex matches known SHA-256 vector for blind-sign hash display', async () => {
        expect(await sha256Hex(encoder.encode('abc'))).toBe(
            'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'
        );
    });
});
