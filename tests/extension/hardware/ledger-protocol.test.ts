import { describe, expect, test } from 'bun:test';
import { Keypair } from '@solana/web3.js';
import nacl from 'tweetnacl';
import {
    BleApduAssembler,
    buildApdu,
    DEFAULT_LEDGER_DERIVATION_PATH,
    encodeBleApduFrames,
    encodeBleMtuRequest,
    encodeHidApduFrames,
    formatDerivationPathForScheme,
    formatLedgerStatusWord,
    HidApduAssembler,
    identifyLedgerUsbModel,
    isSolanaOffchainMessage,
    LEDGER_BLE_SPECS,
    LEDGER_HID_PACKET_SIZE,
    LEDGER_HID_USAGE_PAGE,
    LEDGER_P1_CONFIRM,
    LEDGER_P1_NON_CONFIRM,
    LEDGER_P2_EXTEND,
    LEDGER_P2_MORE,
    LEDGER_P2_NONE,
    LEDGER_SOLANA_CLA,
    LEDGER_SOLANA_INS,
    LEDGER_USB_VENDOR_ID,
    LedgerError,
    LedgerSolanaClient,
    normalizeDerivationPath,
    parseBleMtuResponse,
    parseDerivationPath,
    serializeDerivationPath,
    SOLANA_OFFCHAIN_MESSAGE_DOMAIN,
    WebBluetoothLedgerTransport,
    WebHidLedgerTransport,
    type HidDeviceLike,
    type HidInputReportEventLike,
    type LedgerApduTransport,
    type LedgerBluetoothCharacteristicLike,
    type LedgerBluetoothDeviceLike,
} from '@/extension/hardware/ledger';

const encoder = new TextEncoder();

function concatBytes(...chunks: Uint8Array[]): Uint8Array {
    const total = chunks.reduce((sum, item) => sum + item.length, 0);
    const out = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
        out.set(chunk, offset);
        offset += chunk.length;
    }
    return out;
}

function withStatusWord(data: Uint8Array, sw = 0x9000): Uint8Array {
    return concatBytes(data, new Uint8Array([(sw >> 8) & 0xff, sw & 0xff]));
}

class MockLedgerTransport implements LedgerApduTransport {
    readonly kind = 'usb' as const;
    readonly deviceModel = { id: 'nanoX' as const, name: 'Ledger Nano X' };
    #open = false;
    #disconnectListeners = new Set<(reason?: string) => void>();
    readonly receivedApdus: Uint8Array[] = [];
    handler: (apdu: Uint8Array) => Uint8Array | Promise<Uint8Array> = () => withStatusWord(new Uint8Array(0));

    isOpen(): boolean {
        return this.#open;
    }

    async open(): Promise<void> {
        this.#open = true;
    }

    async close(): Promise<void> {
        this.#open = false;
    }

    onDisconnect(listener: (reason?: string) => void): () => void {
        this.#disconnectListeners.add(listener);
        return () => this.#disconnectListeners.delete(listener);
    }

    triggerDisconnect(reason?: string): void {
        this.#open = false;
        for (const listener of this.#disconnectListeners) listener(reason);
    }

    async exchange(apdu: Uint8Array): Promise<Uint8Array> {
        if (!this.#open) throw new LedgerError('DISCONNECTED', 'Mock transport is closed');
        this.receivedApdus.push(new Uint8Array(apdu));
        return await this.handler(apdu);
    }
}

describe('Ledger Solana APDU protocol, framing, and transports', () => {
    test('parses, normalizes, formats, and serializes Solana BIP32 derivation paths', () => {
        expect(formatDerivationPathForScheme('standard', 0)).toBe("44'/501'/0'/0'");
        expect(formatDerivationPathForScheme('standard', 3)).toBe("44'/501'/3'/0'");
        expect(formatDerivationPathForScheme('ledger-live', 2)).toBe("44'/501'/2'");
        expect(formatDerivationPathForScheme('root', 0)).toBe("44'/501'");

        expect(normalizeDerivationPath("m/44'/501'/0'/0'")).toBe("44'/501'/0'/0'");
        expect(parseDerivationPath("44'/501'/0'/0'")).toEqual([
            (44 | 0x80000000) >>> 0,
            (501 | 0x80000000) >>> 0,
            (0 | 0x80000000) >>> 0,
            (0 | 0x80000000) >>> 0,
        ]);

        const serialized = serializeDerivationPath("44'/501'/1'");
        expect(serialized.length).toBe(1 + 3 * 4);
        expect(serialized[0]).toBe(3);
        const view = new DataView(serialized.buffer);
        expect(view.getUint32(1, false)).toBe((44 | 0x80000000) >>> 0);
        expect(view.getUint32(5, false)).toBe((501 | 0x80000000) >>> 0);
        expect(view.getUint32(9, false)).toBe((1 | 0x80000000) >>> 0);

        expect(() => parseDerivationPath("44'/501/0'")).toThrow(LedgerError);
        expect(() => parseDerivationPath("44'")).toThrow(LedgerError);
        expect(() => parseDerivationPath("44'/501'/0'/0'/0'/0'")).toThrow(LedgerError);
        expect(() => parseDerivationPath('')).toThrow(LedgerError);
    });

    test('identifies Ledger USB device models from product IDs', () => {
        expect(identifyLedgerUsbModel(0x1011).name).toBe('Ledger Nano S');
        expect(identifyLedgerUsbModel(0x4011).name).toBe('Ledger Nano X');
        expect(identifyLedgerUsbModel(0x5011).name).toBe('Ledger Nano S Plus');
        expect(identifyLedgerUsbModel(0x6011).name).toBe('Ledger Stax');
        expect(identifyLedgerUsbModel(0x7011).name).toBe('Ledger Flex');
        expect(identifyLedgerUsbModel(0x8011).name).toBe('Ledger Nano Gen 5');
    });

    test('encodes and reassembles multi-packet 64-byte HID APDU frames', () => {
        const payload = new Uint8Array(200);
        for (let i = 0; i < payload.length; i += 1) payload[i] = i & 0xff;

        const frames = encodeHidApduFrames(payload);
        expect(frames.length).toBe(4); // 57 + 59 + 59 + 25 = 200
        for (const frame of frames) {
            expect(frame.length).toBe(LEDGER_HID_PACKET_SIZE);
            expect(frame[0]).toBe(0x01);
            expect(frame[1]).toBe(0x01);
            expect(frame[2]).toBe(0x05);
        }

        const assembler = new HidApduAssembler();
        // Unrelated channel / tag packets are ignored safely
        expect(assembler.push(new Uint8Array(64))).toBeNull();

        let result: Uint8Array | null = null;
        for (const frame of frames) {
            result = assembler.push(frame);
        }
        expect(result).toEqual(payload);

        // Out-of-order sequence throws protocol error
        expect(() => assembler.push(frames[1]!)).toThrow(LedgerError);
    });

    test('encodes and reassembles BLE APDU frames and parses MTU negotiation', () => {
        expect(encodeBleMtuRequest()).toEqual(new Uint8Array([0x08, 0x00, 0x00, 0x00, 0x00]));
        expect(parseBleMtuResponse(new Uint8Array([0x08, 0x00, 0x00, 0x00, 0x01, 0x80]))).toBe(128);
        expect(parseBleMtuResponse(new Uint8Array([0x05, 0x00, 0x00, 0x00, 0x02, 0x90, 0x00]))).toBeNull();

        const payload = new Uint8Array(66);
        for (let i = 0; i < payload.length; i += 1) payload[i] = (i * 3) & 0xff;

        // Default 20-byte MTU
        const frames20 = encodeBleApduFrames(payload, 20);
        expect(frames20.length).toBe(4); // 15 + 17 + 17 + 17 = 66
        for (const frame of frames20) {
            expect(frame.length).toBeLessThanOrEqual(20);
        }
        const assembler = new BleApduAssembler();
        let assembled: Uint8Array | null = null;
        for (const frame of frames20) {
            assembled = assembler.push(frame);
        }
        expect(assembled).toEqual(payload);

        // Negotiated 128-byte MTU fits in a single frame
        const frames128 = encodeBleApduFrames(payload, 128);
        expect(frames128.length).toBe(1);
        expect(assembler.push(frames128[0]!)).toEqual(payload);
    });

    test('LedgerSolanaClient handles GET_APP_CONFIG, GET_PUBKEY, chunked SIGN_MESSAGE, and SIGN_OFFCHAIN_MESSAGE', async () => {
        const keypair = await Keypair.generate();
        const transport = new MockLedgerTransport();
        let accumulatedPayload = new Uint8Array(0);
        let expectedSignIns = 0;
        const observedP2s: number[] = [];

        transport.handler = (apdu) => {
            expect(apdu[0]).toBe(LEDGER_SOLANA_CLA);
            const ins = apdu[1]!;
            const p1 = apdu[2]!;
            const p2 = apdu[3]!;
            const lc = apdu[4]!;
            const data = apdu.subarray(5, 5 + lc);

            if (ins === LEDGER_SOLANA_INS.GET_APP_CONFIG) {
                return withStatusWord(new Uint8Array([0x01, 0x00, 1, 16, 0]));
            }
            if (ins === LEDGER_SOLANA_INS.GET_PUBKEY) {
                expect(p1 === LEDGER_P1_NON_CONFIRM || p1 === LEDGER_P1_CONFIRM).toBe(true);
                expect(data).toEqual(serializeDerivationPath(DEFAULT_LEDGER_DERIVATION_PATH));
                return withStatusWord(keypair.publicKey.toBytes());
            }
            if (ins === LEDGER_SOLANA_INS.SIGN_MESSAGE || ins === LEDGER_SOLANA_INS.SIGN_OFFCHAIN_MESSAGE) {
                expect(p1).toBe(LEDGER_P1_CONFIRM);
                observedP2s.push(p2);
                if ((p2 & LEDGER_P2_EXTEND) === 0) {
                    accumulatedPayload = new Uint8Array(data);
                    expectedSignIns = ins;
                } else {
                    expect(ins).toBe(expectedSignIns);
                    accumulatedPayload = concatBytes(accumulatedPayload, data);
                }
                if ((p2 & LEDGER_P2_MORE) !== 0) {
                    return withStatusWord(new Uint8Array(0));
                }
                // Strip [numSigners=1, numComponents, ...4*numComponents]
                expect(accumulatedPayload[0]).toBe(1);
                const numComponents = accumulatedPayload[1]!;
                const messageStart = 2 + numComponents * 4;
                const messageBytes = accumulatedPayload.subarray(messageStart);
                const signature = nacl.sign.detached(messageBytes, keypair.secretKey);
                return withStatusWord(signature);
            }
            return withStatusWord(new Uint8Array(0), 0x6d00);
        };

        const client = new LedgerSolanaClient(transport);
        await client.open();

        const config = await client.getAppConfiguration();
        expect(config).toEqual({
            blindSigningEnabled: true,
            pubKeyDisplayMode: 0,
            version: '1.16.0',
            major: 1,
            minor: 16,
            patch: 0,
        });

        const addrSilent = await client.getAddress(DEFAULT_LEDGER_DERIVATION_PATH, { confirm: false });
        expect(addrSilent.address).toBe(keypair.publicKey.toBase58());
        const addrConfirm = await client.getAddress(DEFAULT_LEDGER_DERIVATION_PATH, { confirm: true });
        expect(addrConfirm.address).toBe(keypair.publicKey.toBase58());

        // Large transaction message (> 255 bytes) triggers 3 APDU chunks: P2_MORE -> P2_EXTEND|P2_MORE -> P2_EXTEND
        const largeTxMessage = new Uint8Array(600);
        for (let i = 0; i < largeTxMessage.length; i += 1) largeTxMessage[i] = (i + 7) & 0xff;
        const txSig = await client.signTransaction(DEFAULT_LEDGER_DERIVATION_PATH, largeTxMessage);
        expect(txSig.length).toBe(64);
        expect(nacl.sign.detached.verify(largeTxMessage, txSig, keypair.publicKey.toBytes())).toBe(true);
        expect(observedP2s).toEqual([LEDGER_P2_MORE, LEDGER_P2_EXTEND | LEDGER_P2_MORE, LEDGER_P2_EXTEND]);

        // Off-chain message with \xffsolana offchain prefix
        observedP2s.length = 0;
        const offchainMessage = concatBytes(
            SOLANA_OFFCHAIN_MESSAGE_DOMAIN,
            new Uint8Array([0x01, 0x01]),
            keypair.publicKey.toBytes(),
            encoder.encode('Sign in to Paranoid')
        );
        expect(isSolanaOffchainMessage(offchainMessage)).toBe(true);
        const offchainSig = await client.signPayload(DEFAULT_LEDGER_DERIVATION_PATH, offchainMessage, 'message');
        expect(offchainSig.length).toBe(64);
        expect(nacl.sign.detached.verify(offchainMessage, offchainSig, keypair.publicKey.toBytes())).toBe(true);
        expect(observedP2s).toEqual([LEDGER_P2_NONE]);

        // Raw non-offchain message is rejected cleanly before hitting device
        const rawMessage = encoder.encode('raw non-offchain message');
        expect(isSolanaOffchainMessage(rawMessage)).toBe(false);
        await expect(client.signPayload(DEFAULT_LEDGER_DERIVATION_PATH, rawMessage, 'message')).rejects.toMatchObject({
            code: 'UNSUPPORTED_MESSAGE_FORMAT',
        });

        await client.close();
    });

    test('maps Ledger status words to typed LedgerError codes', () => {
        expect(formatLedgerStatusWord(0x6985).code).toBe('USER_REJECTED');
        expect(formatLedgerStatusWord(0x6808).code).toBe('BLIND_SIGNING_REQUIRED');
        expect(formatLedgerStatusWord(0x5515).code).toBe('DEVICE_LOCKED');
        expect(formatLedgerStatusWord(0x6e00).code).toBe('APP_NOT_OPEN');
        expect(formatLedgerStatusWord(0x6d00).code).toBe('APP_NOT_OPEN');
        expect(formatLedgerStatusWord(0x6a80, 'transaction').code).toBe('INVALID_DATA');
        expect(formatLedgerStatusWord(0x6a81, 'offchain').code).toBe('INVALID_DATA');
        expect(formatLedgerStatusWord(0x6a83).code).toBe('PAYLOAD_TOO_LARGE');
        expect(formatLedgerStatusWord(0x6f00).code).toBe('DEVICE_ERROR');
    });

    test('WebHidLedgerTransport frames outgoing reports and reassembles incoming HID responses', async () => {
        const sentReports: Array<{ reportId: number; bytes: Uint8Array }> = [];
        let inputListener: ((event: HidInputReportEventLike) => void) | null = null;
        let isOpened = false;

        const mockHidDevice: HidDeviceLike = {
            get opened() {
                return isOpened;
            },
            vendorId: LEDGER_USB_VENDOR_ID,
            productId: 0x5011,
            productName: 'Nano S Plus',
            collections: [{ usagePage: LEDGER_HID_USAGE_PAGE, usage: 0x01 }],
            open: async () => {
                isOpened = true;
            },
            close: async () => {
                isOpened = false;
            },
            sendReport: async (reportId, data) => {
                const bytes =
                    data instanceof ArrayBuffer
                        ? new Uint8Array(data)
                        : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
                sentReports.push({ reportId, bytes: new Uint8Array(bytes) });

                // Reply with a 66-byte response (64-byte signature + 9000) split across 2 HID packets
                const responseApdu = withStatusWord(new Uint8Array(64).fill(0xab), 0x9000);
                const replyFrames = encodeHidApduFrames(responseApdu);
                queueMicrotask(() => {
                    for (const frame of replyFrames) {
                        inputListener?.({
                            device: mockHidDevice,
                            reportId: 0,
                            data: new DataView(frame.buffer, frame.byteOffset, frame.byteLength),
                        });
                    }
                });
            },
            addEventListener(_type, listener) {
                inputListener = listener;
            },
            removeEventListener() {
                inputListener = null;
            },
        };

        const transport = new WebHidLedgerTransport(mockHidDevice);
        expect(transport.deviceModel.name).toBe('Ledger Nano S Plus');
        await transport.open();
        expect(transport.isOpen()).toBe(true);

        const requestApdu = buildApdu(LEDGER_SOLANA_CLA, LEDGER_SOLANA_INS.GET_APP_CONFIG, 0, 0);
        const response = await transport.exchange(requestApdu);

        expect(sentReports).toHaveLength(1);
        expect(sentReports[0]!.reportId).toBe(0);
        expect(sentReports[0]!.bytes.length).toBe(64);
        expect(response.length).toBe(66);
        expect(response[64]).toBe(0x90);
        expect(response[65]).toBe(0x00);

        await transport.close();
        expect(transport.isOpen()).toBe(false);
    });

    test('WebBluetoothLedgerTransport discovers service, negotiates MTU, and exchanges framed APDUs', async () => {
        const nanoXSpec = LEDGER_BLE_SPECS[0]!;
        let notifyListener: EventListener | null = null;
        let gattConnected = true;
        const writes: Uint8Array[] = [];

        const emitNotification = (bytes: Uint8Array) => {
            const event = {
                target: { value: new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength) },
            } as unknown as Event;
            (notifyListener as ((ev: Event) => void) | null)?.(event);
        };

        const writeChar: LedgerBluetoothCharacteristicLike = {
            startNotifications: async () => writeChar,
            stopNotifications: async () => writeChar,
            writeValueWithResponse: async (data) => {
                const bytes =
                    data instanceof ArrayBuffer
                        ? new Uint8Array(data)
                        : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
                writes.push(new Uint8Array(bytes));

                if (bytes[0] === 0x08) {
                    queueMicrotask(() => emitNotification(new Uint8Array([0x08, 0x00, 0x00, 0x00, 0x01, 0x80])));
                    return;
                }
                if (bytes[0] === 0x05) {
                    const reply = withStatusWord(new Uint8Array([0x01, 0x00, 1, 16, 0]));
                    const replyFrames = encodeBleApduFrames(reply, 128);
                    queueMicrotask(() => {
                        for (const frame of replyFrames) emitNotification(frame);
                    });
                }
            },
            addEventListener() {},
            removeEventListener() {},
        };

        const notifyChar: LedgerBluetoothCharacteristicLike = {
            startNotifications: async () => notifyChar,
            stopNotifications: async () => notifyChar,
            writeValueWithResponse: async () => {},
            addEventListener(_type, listener) {
                notifyListener = listener;
            },
            removeEventListener() {
                notifyListener = null;
            },
        };

        const bleDevice: LedgerBluetoothDeviceLike = {
            id: 'ledger-nano-x-test',
            name: 'Nano X 1234',
            gatt: {
                get connected() {
                    return gattConnected;
                },
                connect: async () => {
                    gattConnected = true;
                    return bleDevice.gatt!;
                },
                disconnect() {
                    gattConnected = false;
                },
                getPrimaryService: async (uuid) => {
                    if (uuid !== nanoXSpec.serviceUuid) throw new Error('Service not found');
                    return {
                        getCharacteristic: async (charUuid) => {
                            if (charUuid === nanoXSpec.notifyUuid) return notifyChar;
                            if (charUuid === nanoXSpec.writeUuid) return writeChar;
                            throw new Error(`Unexpected characteristic ${charUuid}`);
                        },
                    };
                },
            },
            addEventListener() {},
            removeEventListener() {},
        };

        const transport = new WebBluetoothLedgerTransport(bleDevice);
        const client = new LedgerSolanaClient(transport);
        await client.open();

        expect(transport.deviceModel.name).toBe('Ledger Nano X');
        expect(transport.mtu).toBe(128);

        const config = await client.getAppConfiguration();
        expect(config.version).toBe('1.16.0');
        expect(config.blindSigningEnabled).toBe(true);
        expect(writes.length).toBe(2); // 1 MTU query + 1 APDU frame

        await client.close();
        expect(transport.isOpen()).toBe(false);
    });
});
