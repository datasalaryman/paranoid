import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { IDBFactory } from 'fake-indexeddb';
import {
    address,
    appendTransactionMessageInstructions,
    blockhash,
    compileTransaction,
    createTransactionMessage,
    getTransactionEncoder,
    pipe,
    setTransactionMessageConfig,
    setTransactionMessageFeePayer,
    setTransactionMessageLifetimeUsingBlockhash,
} from '@solana/kit';
import {
    Keypair,
    SystemProgram,
    Transaction,
    TransactionMessage,
    VersionedTransaction,
} from '@solana/web3.js';
import nacl from 'tweetnacl';
import { setupBackground } from '@/extension/background';
import { deserialize, transactionMessageBytes } from '@/extension/background/transactions';
import { getWalletStatus } from '@/extension/background/wallet';
import { base64ToBytes, bytesToBase64 } from '@/extension/hardware/unruggable/protocol';
import type { ApprovalDetails, HardwareSigningRequest } from '@/extension/shared/messages';
import { addHardwareAddress, getActiveAddress, listAddresses, removeAddress } from '@/extension/storage/addresses';
import {
    ADDRESS_STORE,
    isHardwareAddress,
    KEYPAIR_STORE,
    openDatabase,
    request,
    type StoredAddress,
    type StoredKeypair,
} from '@/extension/storage/database';
import { addRpc, selectRpc } from '@/extension/storage/rpcs';
import { saveTransaction } from '@/extension/storage/saved-transactions';
import { lockVault, setupVault } from '@/extension/storage/vault';
import { V1Transaction } from '@/lib/transaction-v1';
import { V2Transaction } from '@/lib/transaction-v2';

const SAMPLE_BLOCKHASH = '11111111111111111111111111111111';

describe('Unruggable hardware wallet storage and background signing workflows', () => {
    let originalIndexedDB: PropertyDescriptor | undefined;
    let originalChrome: typeof chrome;
    let originalFetch: typeof fetch;
    let sessionStore: Record<string, unknown>;
    let listener: Parameters<typeof chrome.runtime.onMessage.addListener>[0];
    let createdApprovalUrl: string | null;
    let nextWindowId: number;
    let deviceKeypair: Keypair;

    const sendRuntimeMessage = <T,>(
        message: unknown,
        sender: chrome.runtime.MessageSender = {
            id: 'paranoid',
            url: 'chrome-extension://paranoid/popup.html',
        }
    ): Promise<T> =>
        new Promise((resolve, reject) => {
            const handled = listener(message, sender, (response?: unknown) => {
                if (response && typeof response === 'object' && '__error' in response) {
                    reject(new Error(String((response as { __error: unknown }).__error)));
                    return;
                }
                resolve(response as T);
            });
            if (!handled) {
                // Synchronous handlers already invoked sendResponse.
            }
        });

    const approveLatestWithDevice = async (signerKeypair: Keypair, corruptSignature = false): Promise<ApprovalDetails> => {
        for (let attempt = 0; attempt < 40 && !createdApprovalUrl; attempt += 1) {
            await new Promise((resolve) => setTimeout(resolve, 5));
        }
        if (!createdApprovalUrl) throw new Error('Expected approval window to be created');
        const id = new URL(createdApprovalUrl).searchParams.get('id')!;
        createdApprovalUrl = null;
        const approvalSender: chrome.runtime.MessageSender = {
            id: 'paranoid',
            url: `chrome-extension://paranoid/approval.html?id=${id}`,
            tab: { id: 99 } as chrome.tabs.Tab,
        };
        const details = await sendRuntimeMessage<ApprovalDetails>({ type: 'approval:get', id }, approvalSender);
        const hardware: HardwareSigningRequest | undefined = details.hardwareSigner;
        const signatures = hardware?.payloads.map((payload) => {
            const message = base64ToBytes(payload.messageBase64);
            const sig = nacl.sign.detached(message, signerKeypair.secretKey);
            if (corruptSignature) sig[0] = (sig[0]! ^ 0xff) & 0xff;
            return bytesToBase64(sig);
        });
        await sendRuntimeMessage(
            { type: 'approval:resolve', id, decision: 'approve', ...(signatures ? { signatures } : {}) },
            approvalSender
        );
        return details;
    };

    beforeEach(async () => {
        originalIndexedDB = Object.getOwnPropertyDescriptor(globalThis, 'indexedDB');
        originalChrome = globalThis.chrome;
        originalFetch = globalThis.fetch;
        Object.defineProperty(globalThis, 'indexedDB', { configurable: true, value: new IDBFactory() });
        sessionStore = {};
        createdApprovalUrl = null;
        nextWindowId = 1;
        deviceKeypair = await Keypair.generate();

        globalThis.chrome = {
            storage: {
                session: {
                    async get(keys: string[]) {
                        const result: Record<string, unknown> = {};
                        for (const key of keys) {
                            if (key in sessionStore) result[key] = sessionStore[key];
                        }
                        return result;
                    },
                    async set(values: Record<string, unknown>) {
                        Object.assign(sessionStore, values);
                    },
                    async remove(keys: string[]) {
                        for (const key of keys) delete sessionStore[key];
                    },
                },
                local: {
                    async get() {
                        return { trustedOrigins: ['https://dapp.example'] };
                    },
                    async set() {},
                },
            },
            runtime: {
                id: 'paranoid',
                getURL: (path: string) => `chrome-extension://paranoid/${path}`,
                onMessage: {
                    addListener(value: typeof listener) {
                        listener = value;
                    },
                },
            },
            windows: {
                onRemoved: { addListener() {} },
                async create(options: { url?: string }) {
                    createdApprovalUrl = options.url ?? null;
                    return { id: nextWindowId++ };
                },
            },
        } as unknown as typeof chrome;

        setupBackground();
        await setupVault('test-password-123');
        await selectRpc('sign-only');
    });

    afterEach(() => {
        lockVault();
        globalThis.chrome = originalChrome;
        globalThis.fetch = originalFetch;
        if (originalIndexedDB) Object.defineProperty(globalThis, 'indexedDB', originalIndexedDB);
        else Reflect.deleteProperty(globalThis, 'indexedDB');
    });

    test('adds Unruggable hardware account from hardware.html without storing secret keys in keypairs store', async () => {
        const hardwareSender: chrome.runtime.MessageSender = {
            id: 'paranoid',
            url: 'chrome-extension://paranoid/hardware.html?mode=connect',
            tab: { id: 12 } as chrome.tabs.Tab,
        };
        const added = await sendRuntimeMessage<{
            name: string;
            address: string;
            type: string;
            hardware?: { kind: string; deviceMac?: string; transport?: string };
        }>(
            {
                type: 'wallet:add-hardware',
                address: deviceKeypair.publicKey.toBase58(),
                label: 'My Unruggable V2',
                deviceMac: 'AA:BB:CC:DD:EE:FF',
                boardProfile: 'dual-element-se050',
                transport: 'usb',
            },
            hardwareSender
        );

        expect(added.type).toBe('hardware-unruggable');
        expect(added.address).toBe(deviceKeypair.publicKey.toBase58());
        expect(added.hardware?.deviceMac).toBe('AA:BB:CC:DD:EE:FF');

        // Re-adding same hardware address deduplicates and updates metadata.
        const updated = await sendRuntimeMessage<{ name: string; hardware?: { transport?: string } }>(
            {
                type: 'wallet:add-hardware',
                address: deviceKeypair.publicKey.toBase58(),
                transport: 'ble',
            },
            hardwareSender
        );
        expect(updated.name).toBe(added.name);
        expect(updated.hardware?.transport).toBe('ble');
        expect(await listAddresses()).toHaveLength(1);

        // Verify nothing was written into KEYPAIR_STORE.
        const db = await openDatabase();
        const [addresses, keypairs] = await Promise.all([
            request<StoredAddress[]>(db.transaction(ADDRESS_STORE).objectStore(ADDRESS_STORE).getAll()),
            request<StoredKeypair[]>(db.transaction(KEYPAIR_STORE).objectStore(KEYPAIR_STORE).getAll()),
        ]);
        db.close();
        expect(keypairs).toHaveLength(0);
        expect(addresses).toHaveLength(1);
        expect(isHardwareAddress(addresses[0]!)).toBe(true);

        const status = await getWalletStatus();
        expect(status.active?.type).toBe('hardware-unruggable');
        expect(status.active?.hardware?.deviceMac).toBe('AA:BB:CC:DD:EE:FF');

        // Untrusted web tab cannot add hardware accounts.
        const untrustedKeypair = await Keypair.generate();
        await expect(
            sendRuntimeMessage(
                { type: 'wallet:add-hardware', address: untrustedKeypair.publicKey.toBase58() },
                { id: 'paranoid', url: 'https://evil.example', tab: { id: 5 } as chrome.tabs.Tab }
            )
        ).rejects.toThrow(/only available from Paranoid/i);

        // Removing works cleanly.
        await removeAddress(added.name);
        expect(await getActiveAddress()).toBeNull();
    });

    test('provider connect and signMessage work with Unruggable hardware signer and reject forged signatures', async () => {
        await addHardwareAddress({
            address: deviceKeypair.publicKey.toBase58(),
            deviceMac: '11:22:33:44:55:66',
            transport: 'usb',
        });

        const pageSender: chrome.runtime.MessageSender = {
            id: 'paranoid',
            tab: { id: 1, url: 'https://dapp.example/app' } as chrome.tabs.Tab,
        };

        // connect needs no hardware interaction for a trusted origin
        const connectedPubkey = await sendRuntimeMessage<string>(
            {
                type: 'provider-request',
                request: { channel: 'paranoid:page', id: 'req-1', method: 'connect', params: { onlyIfTrusted: true } },
            },
            pageSender
        );
        expect(connectedPubkey).toBe(deviceKeypair.publicKey.toBase58());

        // signMessage signs via approval window and verifies Ed25519 signature
        const message = new TextEncoder().encode('Sign in to dApp');
        const signPromise = sendRuntimeMessage<number[]>(
            {
                type: 'provider-request',
                request: {
                    channel: 'paranoid:page',
                    id: 'req-2',
                    method: 'signMessage',
                    params: { message: Array.from(message) },
                },
            },
            pageSender
        );
        const approval = await approveLatestWithDevice(deviceKeypair);
        expect(approval.hardwareSigner?.kind).toBe('unruggable');
        expect(approval.hardwareSigner?.payloads).toHaveLength(1);

        const signatureBytes = new Uint8Array(await signPromise);
        expect(nacl.sign.detached.verify(message, signatureBytes, deviceKeypair.publicKey.toBytes())).toBe(true);

        // Corrupted / wrong-device signature is rejected before returning to dApp
        const badSignPromise = sendRuntimeMessage<number[]>(
            {
                type: 'provider-request',
                request: {
                    channel: 'paranoid:page',
                    id: 'req-3',
                    method: 'signMessage',
                    params: { message: Array.from(message) },
                },
            },
            pageSender
        );
        await approveLatestWithDevice(deviceKeypair, true);
        await expect(badSignPromise).rejects.toThrow(/invalid Ed25519 signature/i);
    });

    test('provider signTransaction signs Legacy, V0, V1, and V2 transactions with Unruggable hardware signer', async () => {
        await addHardwareAddress({
            address: deviceKeypair.publicKey.toBase58(),
            boardProfile: 'dual-element-se050',
            transport: 'usb',
        });
        const recipient = (await Keypair.generate()).publicKey;
        const transferIx = SystemProgram.transfer({
            fromPubkey: deviceKeypair.publicKey,
            toPubkey: recipient,
            lamports: 1_000_000,
        });
        const pageSender: chrome.runtime.MessageSender = {
            id: 'paranoid',
            tab: { id: 1, url: 'https://dapp.example/swap' } as chrome.tabs.Tab,
        };

        // 1. Legacy Transaction
        const legacyTx = new Transaction({
            feePayer: deviceKeypair.publicKey,
            recentBlockhash: SAMPLE_BLOCKHASH,
        }).add(transferIx);
        const legacyBytes = Array.from(await legacyTx.serialize({ requireAllSignatures: false, verifySignatures: false }));
        const legacyPromise = sendRuntimeMessage<number[]>(
            {
                type: 'provider-request',
                request: { channel: 'paranoid:page', id: 'legacy', method: 'signTransaction', params: { transaction: legacyBytes } },
            },
            pageSender
        );
        await approveLatestWithDevice(deviceKeypair);
        const signedLegacy = deserialize(await legacyPromise) as VersionedTransaction;
        expect(
            nacl.sign.detached.verify(
                signedLegacy.message.serialize(),
                signedLegacy.signatures[0]!,
                deviceKeypair.publicKey.toBytes()
            )
        ).toBe(true);

        // 2. V0 VersionedTransaction
        const v0Msg = new TransactionMessage({
            payerKey: deviceKeypair.publicKey,
            recentBlockhash: SAMPLE_BLOCKHASH,
            instructions: [transferIx],
        }).compileToV0Message();
        const v0Tx = new VersionedTransaction(v0Msg);
        const v0Promise = sendRuntimeMessage<number[]>(
            {
                type: 'provider-request',
                request: {
                    channel: 'paranoid:page',
                    id: 'v0',
                    method: 'signTransaction',
                    params: { transaction: Array.from(v0Tx.serialize()) },
                },
            },
            pageSender
        );
        await approveLatestWithDevice(deviceKeypair);
        const signedV0 = deserialize(await v0Promise) as VersionedTransaction;
        expect(
            nacl.sign.detached.verify(
                signedV0.message.serialize(),
                signedV0.signatures[0]!,
                deviceKeypair.publicKey.toBytes()
            )
        ).toBe(true);

        // 3. V1 Transaction
        const v1Compiled = compileTransaction(
            pipe(
                createTransactionMessage({ version: 1 }),
                (msg) => setTransactionMessageFeePayer(address(deviceKeypair.publicKey.toBase58()), msg),
                (msg) =>
                    setTransactionMessageLifetimeUsingBlockhash(
                        { blockhash: blockhash(SAMPLE_BLOCKHASH), lastValidBlockHeight: 100n },
                        msg
                    ),
                (msg) =>
                    setTransactionMessageConfig(
                        { computeUnitLimit: 30_000, loadedAccountsDataSizeLimit: 65_536 },
                        msg
                    ),
                (msg) =>
                    appendTransactionMessageInstructions(
                        [
                            {
                                programAddress: address('MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr'),
                                accounts: [],
                                data: new TextEncoder().encode('unruggable-v1'),
                            },
                        ],
                        msg
                    )
            )
        );
        const v1Tx = new V1Transaction(new Uint8Array(getTransactionEncoder().encode(v1Compiled)));
        const v1Promise = sendRuntimeMessage<number[]>(
            {
                type: 'provider-request',
                request: {
                    channel: 'paranoid:page',
                    id: 'v1',
                    method: 'signTransaction',
                    params: { transaction: Array.from(v1Tx.serialize()) },
                },
            },
            pageSender
        );
        await approveLatestWithDevice(deviceKeypair);
        const signedV1 = deserialize(await v1Promise) as V1Transaction;
        expect(
            nacl.sign.detached.verify(
                signedV1.messageBytes,
                signedV1.signatures[0]!,
                deviceKeypair.publicKey.toBytes()
            )
        ).toBe(true);

        // 4. V2 Transaction (Ed25519 wire scheme 0x00)
        const v2Tx = V2Transaction.create({
            feePayer: deviceKeypair.publicKey,
            recentBlockhash: SAMPLE_BLOCKHASH,
            instructions: [transferIx],
            config: { computeUnitLimit: 200_000, loadedAccountsDataSizeLimit: 64 * 1024 },
        });
        const v2Promise = sendRuntimeMessage<number[]>(
            {
                type: 'provider-request',
                request: {
                    channel: 'paranoid:page',
                    id: 'v2',
                    method: 'signTransaction',
                    params: { transaction: Array.from(v2Tx.serialize()) },
                },
            },
            pageSender
        );
        await approveLatestWithDevice(deviceKeypair);
        const signedV2 = deserialize(await v2Promise) as V2Transaction;
        expect(await signedV2.verifySignatures()).toBe(true);
    });

    test('provider signAllTransactions signs multiple transactions in a single Unruggable approval', async () => {
        await addHardwareAddress({ address: deviceKeypair.publicKey.toBase58(), transport: 'usb' });
        const pageSender: chrome.runtime.MessageSender = {
            id: 'paranoid',
            tab: { id: 1, url: 'https://dapp.example/batch' } as chrome.tabs.Tab,
        };
        const makeTxBytes = async (lamports: number) => {
            const recipientKey = (await Keypair.generate()).publicKey;
            const tx = new Transaction({
                feePayer: deviceKeypair.publicKey,
                recentBlockhash: SAMPLE_BLOCKHASH,
            }).add(
                SystemProgram.transfer({
                    fromPubkey: deviceKeypair.publicKey,
                    toPubkey: recipientKey,
                    lamports,
                })
            );
            return Array.from(await tx.serialize({ requireAllSignatures: false, verifySignatures: false }));
        };

        const batchPromise = sendRuntimeMessage<number[][]>(
            {
                type: 'provider-request',
                request: {
                    channel: 'paranoid:page',
                    id: 'batch',
                    method: 'signAllTransactions',
                    params: { transactions: [await makeTxBytes(1000), await makeTxBytes(2000)] },
                },
            },
            pageSender
        );
        const details = await approveLatestWithDevice(deviceKeypair);
        expect(details.hardwareSigner?.payloads).toHaveLength(2);

        const signedBatch = await batchPromise;
        expect(signedBatch).toHaveLength(2);
        for (const raw of signedBatch) {
            const tx = deserialize(raw) as VersionedTransaction;
            expect(
                nacl.sign.detached.verify(
                    tx.message.serialize(),
                    tx.signatures[0]!,
                    deviceKeypair.publicKey.toBytes()
                )
            ).toBe(true);
        }
    });

    test('signSavedTransaction routes Unruggable hardware accounts through approval window before broadcasting', async () => {
        // Stub RPC JSON-RPC responses for custom localnet cluster.
        const genesisHash = 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG'; // devnet genesis hash
        const expectedTxSig = '5'.repeat(88);
        globalThis.fetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
            const body = JSON.parse(String(init?.body ?? '{}')) as { id?: number; method?: string };
            let result: unknown = null;
            if (body.method === 'getGenesisHash') result = genesisHash;
            else if (body.method === 'getMultipleAccounts') result = { context: { slot: 1 }, value: [null, null, null] };
            else if (body.method === 'simulateTransaction') {
                result = {
                    context: { slot: 1 },
                    value: {
                        err: null,
                        accounts: [
                            { lamports: 1000, data: ['', 'base64'], owner: '11111111111111111111111111111111', executable: false, rentEpoch: 0 },
                            { lamports: 2000, data: ['', 'base64'], owner: '11111111111111111111111111111111', executable: false, rentEpoch: 0 },
                            { lamports: 0, data: ['', 'base64'], owner: '11111111111111111111111111111111', executable: false, rentEpoch: 0 },
                        ],
                        innerInstructions: [],
                    },
                };
            } else if (body.method === 'sendTransaction') result = expectedTxSig;
            else if (body.method === 'getLatestBlockhash') {
                result = { context: { slot: 1 }, value: { blockhash: SAMPLE_BLOCKHASH, lastValidBlockHeight: 100 } };
            }
            return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id ?? 1, result }), {
                status: 200,
                headers: { 'content-type': 'application/json' },
            });
        }) as typeof fetch;

        const rpc = await addRpc('https://rpc.example', 'solana:devnet');
        await selectRpc(rpc.id);
        await addHardwareAddress({ address: deviceKeypair.publicKey.toBase58(), transport: 'usb' });

        const savedRecipient = (await Keypair.generate()).publicKey;
        const tx = new Transaction({
            feePayer: deviceKeypair.publicKey,
            recentBlockhash: SAMPLE_BLOCKHASH,
        }).add(
            SystemProgram.transfer({
                fromPubkey: deviceKeypair.publicKey,
                toPubkey: savedRecipient,
                lamports: 5000,
            })
        );
        const saved = await saveTransaction(deviceKeypair.publicKey.toBase58(), rpc.id, {
            origin: 'https://dapp.example',
            title: 'Saved hardware transfer',
            lines: ['Network: Solana Devnet'],
            transaction: Array.from(await tx.serialize({ requireAllSignatures: false, verifySignatures: false })),
            method: 'signAndSendTransaction',
        });

        const signSavedPromise = sendRuntimeMessage<{ signature: string }>({
            type: 'saved-transactions:sign',
            id: saved.id,
        });
        const details = await approveLatestWithDevice(deviceKeypair);
        expect(details.hardwareSigner?.address).toBe(deviceKeypair.publicKey.toBase58());
        expect(details.hardwareSigner?.payloads[0]?.messageBase64).toBe(
            bytesToBase64(transactionMessageBytes(tx))
        );

        const result = await signSavedPromise;
        expect(result.signature).toBe(expectedTxSig);
    });

    test('sendSol routes Unruggable hardware accounts through approval window and refreshes hardware payload on blockhash refresh', async () => {
        const genesisHash = 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG';
        const refreshedBlockhash = (await Keypair.generate()).publicKey.toBase58();
        const expectedTxSig = '7'.repeat(88);
        let blockhashCalls = 0;

        globalThis.fetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
            const body = JSON.parse(String(init?.body ?? '{}')) as { id?: number; method?: string };
            let result: unknown = null;
            if (body.method === 'getGenesisHash') result = genesisHash;
            else if (body.method === 'getLatestBlockhash') {
                blockhashCalls += 1;
                result = {
                    context: { slot: blockhashCalls },
                    value: {
                        blockhash: blockhashCalls === 1 ? SAMPLE_BLOCKHASH : refreshedBlockhash,
                        lastValidBlockHeight: 100,
                    },
                };
            } else if (body.method === 'isBlockhashValid') {
                result = { context: { slot: 2 }, value: true };
            } else if (body.method === 'getMultipleAccounts') {
                result = { context: { slot: 1 }, value: [null, null, null] };
            } else if (body.method === 'simulateTransaction') {
                result = {
                    context: { slot: 1 },
                    value: {
                        err: null,
                        accounts: [
                            { lamports: 10_000_000, data: ['', 'base64'], owner: '11111111111111111111111111111111', executable: false, rentEpoch: 0 },
                            { lamports: 5_000, data: ['', 'base64'], owner: '11111111111111111111111111111111', executable: false, rentEpoch: 0 },
                            { lamports: 0, data: ['', 'base64'], owner: '11111111111111111111111111111111', executable: false, rentEpoch: 0 },
                        ],
                        innerInstructions: [],
                    },
                };
            } else if (body.method === 'sendTransaction') {
                result = expectedTxSig;
            }
            return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id ?? 1, result }), {
                status: 200,
                headers: { 'content-type': 'application/json' },
            });
        }) as typeof fetch;

        const rpc = await addRpc('https://rpc.example', 'solana:devnet');
        await selectRpc(rpc.id);
        await addHardwareAddress({ address: deviceKeypair.publicKey.toBase58(), transport: 'usb' });
        const recipient = (await Keypair.generate()).publicKey.toBase58();

        const sendPromise = sendRuntimeMessage<{ signature: string }>({
            type: 'wallet:send-sol',
            recipient,
            amount: '0.001',
            publicKey: deviceKeypair.publicKey.toBase58(),
            rpcId: rpc.id,
        });

        for (let attempt = 0; attempt < 40 && !createdApprovalUrl; attempt += 1) {
            await new Promise((resolve) => setTimeout(resolve, 5));
        }
        const id = new URL(createdApprovalUrl!).searchParams.get('id')!;
        createdApprovalUrl = null;
        const approvalSender: chrome.runtime.MessageSender = {
            id: 'paranoid',
            url: `chrome-extension://paranoid/approval.html?id=${id}`,
            tab: { id: 99 } as chrome.tabs.Tab,
        };

        const initialDetails = await sendRuntimeMessage<ApprovalDetails>({ type: 'approval:get', id }, approvalSender);
        const initialPayload = initialDetails.hardwareSigner?.payloads[0]?.messageBase64;
        expect(initialPayload).toBeDefined();

        // Trigger blockhash refresh and verify hardwareSigner.payloads updates to match.
        const refreshedDetails = await sendRuntimeMessage<ApprovalDetails>(
            { type: 'approval:refresh-blockhash', id },
            approvalSender
        );
        const refreshedPayload = refreshedDetails.hardwareSigner?.payloads[0]?.messageBase64;
        expect(refreshedPayload).toBeDefined();
        expect(refreshedPayload).not.toBe(initialPayload);

        const sig = nacl.sign.detached(base64ToBytes(refreshedPayload!), deviceKeypair.secretKey);
        await sendRuntimeMessage(
            { type: 'approval:resolve', id, decision: 'approve', signatures: [bytesToBase64(sig)] },
            approvalSender
        );

        const result = await sendPromise;
        expect(result.signature).toBe(expectedTxSig);
    });
});
