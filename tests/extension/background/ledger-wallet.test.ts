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
import { SOLANA_OFFCHAIN_MESSAGE_DOMAIN } from '@/extension/hardware/ledger';
import { base64ToBytes, bytesToBase64 } from '@/extension/hardware/unruggable/protocol';
import { formatWalletType } from '@/extension/shared/format';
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

describe('Ledger hardware wallet storage and background signing workflows', () => {
    let originalIndexedDB: PropertyDescriptor | undefined;
    let originalChrome: typeof chrome;
    let originalFetch: typeof fetch;
    let sessionStore: Record<string, unknown>;
    let listener: Parameters<typeof chrome.runtime.onMessage.addListener>[0];
    let createdApprovalUrl: string | null;
    let nextWindowId: number;
    let ledgerKeypair: Keypair;

    const sendRuntimeMessage = <T,>(
        message: unknown,
        sender: chrome.runtime.MessageSender = {
            id: 'paranoid',
            url: 'chrome-extension://paranoid/popup.html',
        }
    ): Promise<T> =>
        new Promise((resolve, reject) => {
            listener(message, sender, (response?: unknown) => {
                if (response && typeof response === 'object' && '__error' in response) {
                    reject(new Error(String((response as { __error: unknown }).__error)));
                    return;
                }
                resolve(response as T);
            });
        });

    const approveLatestWithLedger = async (
        signerKeypair: Keypair,
        corruptSignature = false
    ): Promise<ApprovalDetails> => {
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
        ledgerKeypair = await Keypair.generate();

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

    test('adds Ledger hardware accounts from hardware.html without storing secret keys in keypairs store', async () => {
        expect(formatWalletType('hardware-ledger')).toBe('Ledger');

        const hardwareSender: chrome.runtime.MessageSender = {
            id: 'paranoid',
            url: 'chrome-extension://paranoid/hardware.html?device=ledger&mode=connect',
            tab: { id: 12 } as chrome.tabs.Tab,
        };
        const added = await sendRuntimeMessage<{
            name: string;
            address: string;
            type: string;
            hardware?: { kind: string; derivationPath?: string; deviceModel?: string; transport?: string };
        }>(
            {
                type: 'wallet:add-hardware',
                kind: 'ledger',
                address: ledgerKeypair.publicKey.toBase58(),
                label: 'Ledger Nano X #0',
                derivationPath: "m/44'/501'/0'/0'",
                deviceModel: 'Ledger Nano X',
                transport: 'usb',
            },
            hardwareSender
        );

        expect(added.type).toBe('hardware-ledger');
        expect(added.address).toBe(ledgerKeypair.publicKey.toBase58());
        expect(added.hardware).toEqual({
            kind: 'ledger',
            derivationPath: "44'/501'/0'/0'",
            deviceModel: 'Ledger Nano X',
            transport: 'usb',
        });

        // Re-adding same Ledger address deduplicates and updates transport metadata.
        const updated = await sendRuntimeMessage<{ name: string; hardware?: { transport?: string } }>(
            {
                type: 'wallet:add-hardware',
                kind: 'ledger',
                address: ledgerKeypair.publicKey.toBase58(),
                derivationPath: "44'/501'/0'/0'",
                transport: 'ble',
            },
            hardwareSender
        );
        expect(updated.name).toBe(added.name);
        expect(updated.hardware?.transport).toBe('ble');

        // A second derivation path account can coexist alongside an Unruggable account.
        const secondLedgerKey = await Keypair.generate();
        await addHardwareAddress({
            kind: 'ledger',
            address: secondLedgerKey.publicKey.toBase58(),
            label: 'Ledger Account 1',
            derivationPath: "44'/501'/1'/0'",
            deviceModel: 'Ledger Nano X',
            transport: 'usb',
        });
        const unruggableKey = await Keypair.generate();
        await addHardwareAddress({
            kind: 'unruggable',
            address: unruggableKey.publicKey.toBase58(),
            label: 'My Unruggable',
            transport: 'usb',
        });

        const db = await openDatabase();
        const tx = db.transaction([ADDRESS_STORE, KEYPAIR_STORE]);
        const [addresses, keypairs] = await Promise.all([
            request<StoredAddress[]>(tx.objectStore(ADDRESS_STORE).getAll()),
            request<StoredKeypair[]>(tx.objectStore(KEYPAIR_STORE).getAll()),
        ]);
        db.close();

        expect(keypairs).toHaveLength(0);
        expect(addresses).toHaveLength(3);
        expect(addresses.every((record) => isHardwareAddress(record))).toBe(true);

        const accounts = await listAddresses();
        expect(accounts.map((a) => a.type).sort()).toEqual([
            'hardware-ledger',
            'hardware-ledger',
            'hardware-unruggable',
        ]);

        // Removing accounts cleans up cleanly
        await removeAddress(added.name);
        expect(await listAddresses()).toHaveLength(2);
    });

    test('provider connect and signMessage work with Ledger hardware signer and reject forged signatures', async () => {
        await addHardwareAddress({
            kind: 'ledger',
            address: ledgerKeypair.publicKey.toBase58(),
            derivationPath: "44'/501'/0'/0'",
            deviceModel: 'Ledger Stax',
            transport: 'usb',
        });
        const status = await getWalletStatus();
        expect(status.active?.type).toBe('hardware-ledger');
        expect(status.active?.hardware?.kind).toBe('ledger');
        expect(status.active?.hardware?.derivationPath).toBe("44'/501'/0'/0'");

        const pageSender: chrome.runtime.MessageSender = {
            tab: { url: 'https://dapp.example/app' } as chrome.tabs.Tab,
        };

        const connectedAddress = await sendRuntimeMessage<string>(
            {
                type: 'provider-request',
                request: { channel: 'paranoid:page', id: '1', method: 'connect' },
            },
            pageSender
        );
        expect(connectedAddress).toBe(ledgerKeypair.publicKey.toBase58());

        // Off-chain message signing with Ledger hardware approval
        const offchainBody = new TextEncoder().encode('hello ledger offchain');
        const message = new Uint8Array(
            SOLANA_OFFCHAIN_MESSAGE_DOMAIN.length + 2 + 32 + offchainBody.length
        );
        message.set(SOLANA_OFFCHAIN_MESSAGE_DOMAIN, 0);
        message[16] = 0x01;
        message[17] = 0x01;
        message.set(ledgerKeypair.publicKey.toBytes(), 18);
        message.set(offchainBody, 50);

        const signPromise = sendRuntimeMessage<number[]>(
            {
                type: 'provider-request',
                request: {
                    channel: 'paranoid:page',
                    id: '2',
                    method: 'signMessage',
                    params: { message: Array.from(message) },
                },
            },
            pageSender
        );
        const approval = await approveLatestWithLedger(ledgerKeypair);
        expect(approval.hardwareSigner?.kind).toBe('ledger');
        expect(approval.hardwareSigner?.derivationPath).toBe("44'/501'/0'/0'");
        expect(approval.hardwareSigner?.payloads).toHaveLength(1);
        expect(approval.hardwareSigner?.payloads[0]?.payloadType).toBe('message');

        const signature = new Uint8Array(await signPromise);
        expect(signature.length).toBe(64);
        expect(nacl.sign.detached.verify(message, signature, ledgerKeypair.publicKey.toBytes())).toBe(true);

        // Forged signature must be rejected by the background verifier
        const forgedPromise = sendRuntimeMessage<number[]>(
            {
                type: 'provider-request',
                request: {
                    channel: 'paranoid:page',
                    id: '3',
                    method: 'signMessage',
                    params: { message: Array.from(message) },
                },
            },
            pageSender
        );
        await approveLatestWithLedger(ledgerKeypair, true);
        await expect(forgedPromise).rejects.toThrow('Ledger returned an invalid Ed25519 signature');
    });

    test('provider signTransaction signs Legacy, V0, V1, and V2 transactions with Ledger hardware signer', async () => {
        await addHardwareAddress({
            kind: 'ledger',
            address: ledgerKeypair.publicKey.toBase58(),
            derivationPath: "44'/501'/0'",
            deviceModel: 'Ledger Flex',
            transport: 'usb',
        });
        const pageSender: chrome.runtime.MessageSender = {
            tab: { url: 'https://dapp.example/tx' } as chrome.tabs.Tab,
        };
        const recipient = (await Keypair.generate()).publicKey;

        // 1. Legacy Transaction
        const legacyTx = new Transaction({
            feePayer: ledgerKeypair.publicKey,
            recentBlockhash: SAMPLE_BLOCKHASH,
        }).add(
            SystemProgram.transfer({
                fromPubkey: ledgerKeypair.publicKey,
                toPubkey: recipient,
                lamports: 10_000,
            })
        );
        const legacyBytes = Array.from(await legacyTx.serialize({ requireAllSignatures: false, verifySignatures: false }));
        const legacyPromise = sendRuntimeMessage<number[]>(
            {
                type: 'provider-request',
                request: {
                    channel: 'paranoid:page',
                    id: 'legacy',
                    method: 'signTransaction',
                    params: { transaction: legacyBytes },
                },
            },
            pageSender
        );
        const legacyDetails = await approveLatestWithLedger(ledgerKeypair);
        expect(legacyDetails.hardwareSigner?.kind).toBe('ledger');
        expect(legacyDetails.hardwareSigner?.derivationPath).toBe("44'/501'/0'");
        expect(legacyDetails.hardwareSigner?.payloads[0]?.payloadType).toBe('transaction');
        const signedLegacy = deserialize(await legacyPromise) as VersionedTransaction;
        expect(
            nacl.sign.detached.verify(
                signedLegacy.message.serialize(),
                signedLegacy.signatures[0]!,
                ledgerKeypair.publicKey.toBytes()
            )
        ).toBe(true);

        // 2. V0 Transaction
        const v0Message = new TransactionMessage({
            payerKey: ledgerKeypair.publicKey,
            recentBlockhash: SAMPLE_BLOCKHASH,
            instructions: [
                SystemProgram.transfer({
                    fromPubkey: ledgerKeypair.publicKey,
                    toPubkey: recipient,
                    lamports: 25_000,
                }),
            ],
        }).compileToV0Message();
        const v0Tx = new VersionedTransaction(v0Message);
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
        await approveLatestWithLedger(ledgerKeypair);
        const signedV0 = deserialize(await v0Promise) as VersionedTransaction;
        expect(signedV0.version).toBe(0);
        expect(
            nacl.sign.detached.verify(
                signedV0.message.serialize(),
                signedV0.signatures[0]!,
                ledgerKeypair.publicKey.toBytes()
            )
        ).toBe(true);

        // 3. V1 Transaction
        const v1Compiled = compileTransaction(
            pipe(
                createTransactionMessage({ version: 1 }),
                (m) => setTransactionMessageFeePayer(address(ledgerKeypair.publicKey.toBase58()), m),
                (m) => setTransactionMessageLifetimeUsingBlockhash({ blockhash: blockhash(SAMPLE_BLOCKHASH), lastValidBlockHeight: 100n }, m),
                (m) => setTransactionMessageConfig({ computeUnitLimit: 200_000 }, m),
                (m) =>
                    appendTransactionMessageInstructions(
                        [
                            {
                                programAddress: address('MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr'),
                                accounts: [],
                                data: new TextEncoder().encode('ledger-v1'),
                            },
                        ],
                        m
                    )
            )
        );
        const v1Bytes = Array.from(getTransactionEncoder().encode(v1Compiled));
        const v1Promise = sendRuntimeMessage<number[]>(
            {
                type: 'provider-request',
                request: {
                    channel: 'paranoid:page',
                    id: 'v1',
                    method: 'signTransaction',
                    params: { transaction: v1Bytes },
                },
            },
            pageSender
        );
        await approveLatestWithLedger(ledgerKeypair);
        const signedV1 = deserialize(await v1Promise) as V1Transaction;
        expect(signedV1).toBeInstanceOf(V1Transaction);
        expect(
            nacl.sign.detached.verify(
                signedV1.messageBytes,
                signedV1.signatures[0]!,
                ledgerKeypair.publicKey.toBytes()
            )
        ).toBe(true);

        // 4. V2 Transaction
        const v2Tx = V2Transaction.create({
            feePayer: ledgerKeypair.publicKey,
            recentBlockhash: SAMPLE_BLOCKHASH,
            instructions: [
                SystemProgram.transfer({
                    fromPubkey: ledgerKeypair.publicKey,
                    toPubkey: recipient,
                    lamports: 42_000,
                }),
            ],
            config: { computeUnitLimit: 200_000 },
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
        await approveLatestWithLedger(ledgerKeypair);
        const signedV2 = deserialize(await v2Promise) as V2Transaction;
        expect(signedV2).toBeInstanceOf(V2Transaction);
        expect(
            nacl.sign.detached.verify(
                signedV2.messageBytes,
                signedV2.signatures[0]!,
                ledgerKeypair.publicKey.toBytes()
            )
        ).toBe(true);
    });

    test('provider signAllTransactions signs multiple transactions in a single Ledger approval', async () => {
        await addHardwareAddress({
            kind: 'ledger',
            address: ledgerKeypair.publicKey.toBase58(),
            derivationPath: "44'/501'/0'/0'",
            transport: 'usb',
        });
        const pageSender: chrome.runtime.MessageSender = {
            tab: { url: 'https://dapp.example/batch' } as chrome.tabs.Tab,
        };
        const recipient = (await Keypair.generate()).publicKey;
        const makeTxBytes = async (lamports: number) => {
            const tx = new Transaction({
                feePayer: ledgerKeypair.publicKey,
                recentBlockhash: SAMPLE_BLOCKHASH,
            }).add(
                SystemProgram.transfer({
                    fromPubkey: ledgerKeypair.publicKey,
                    toPubkey: recipient,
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
        const details = await approveLatestWithLedger(ledgerKeypair);
        expect(details.hardwareSigner?.kind).toBe('ledger');
        expect(details.hardwareSigner?.payloads).toHaveLength(2);

        const signedBatch = await batchPromise;
        expect(signedBatch).toHaveLength(2);
        for (const raw of signedBatch) {
            const tx = deserialize(raw) as VersionedTransaction;
            expect(
                nacl.sign.detached.verify(
                    tx.message.serialize(),
                    tx.signatures[0]!,
                    ledgerKeypair.publicKey.toBytes()
                )
            ).toBe(true);
        }
    });

    test('signSavedTransaction routes Ledger hardware accounts through approval window before broadcasting', async () => {
        const genesisHash = 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG';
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
        await addHardwareAddress({
            kind: 'ledger',
            address: ledgerKeypair.publicKey.toBase58(),
            derivationPath: "44'/501'/2'/0'",
            deviceModel: 'Ledger Nano S Plus',
            transport: 'usb',
        });

        const savedRecipient = (await Keypair.generate()).publicKey;
        const tx = new Transaction({
            feePayer: ledgerKeypair.publicKey,
            recentBlockhash: SAMPLE_BLOCKHASH,
        }).add(
            SystemProgram.transfer({
                fromPubkey: ledgerKeypair.publicKey,
                toPubkey: savedRecipient,
                lamports: 5000,
            })
        );
        const saved = await saveTransaction(ledgerKeypair.publicKey.toBase58(), rpc.id, {
            origin: 'https://dapp.example',
            title: 'Saved Ledger transfer',
            lines: ['Network: Solana Devnet'],
            transaction: Array.from(await tx.serialize({ requireAllSignatures: false, verifySignatures: false })),
            method: 'signAndSendTransaction',
        });

        const signSavedPromise = sendRuntimeMessage<{ signature: string }>({
            type: 'saved-transactions:sign',
            id: saved.id,
        });
        const details = await approveLatestWithLedger(ledgerKeypair);
        expect(details.hardwareSigner?.kind).toBe('ledger');
        expect(details.hardwareSigner?.derivationPath).toBe("44'/501'/2'/0'");
        expect(details.hardwareSigner?.address).toBe(ledgerKeypair.publicKey.toBase58());
        expect(details.hardwareSigner?.payloads[0]?.messageBase64).toBe(
            bytesToBase64(transactionMessageBytes(tx))
        );

        const result = await signSavedPromise;
        expect(result.signature).toBe(expectedTxSig);
    });

    test('sendSol routes Ledger hardware accounts through approval window and refreshes hardware payload on blockhash refresh', async () => {
        const genesisHash = 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG';
        const refreshedBlockhash = (await Keypair.generate()).publicKey.toBase58();
        const expectedTxSig = '8'.repeat(88);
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
        await addHardwareAddress({
            kind: 'ledger',
            address: ledgerKeypair.publicKey.toBase58(),
            derivationPath: "44'/501'/0'/0'",
            deviceModel: 'Ledger Nano X',
            transport: 'usb',
        });
        const recipient = (await Keypair.generate()).publicKey.toBase58();

        const sendPromise = sendRuntimeMessage<{ signature: string }>({
            type: 'wallet:send-sol',
            recipient,
            amount: '0.001',
            publicKey: ledgerKeypair.publicKey.toBase58(),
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
        expect(initialDetails.hardwareSigner?.kind).toBe('ledger');
        expect(initialDetails.hardwareSigner?.derivationPath).toBe("44'/501'/0'/0'");
        const initialPayload = initialDetails.hardwareSigner?.payloads[0]?.messageBase64;
        expect(initialPayload).toBeDefined();

        // Trigger blockhash refresh and verify hardwareSigner.payloads updates while keeping Ledger metadata.
        const refreshedDetails = await sendRuntimeMessage<ApprovalDetails>(
            { type: 'approval:refresh-blockhash', id },
            approvalSender
        );
        expect(refreshedDetails.hardwareSigner?.kind).toBe('ledger');
        expect(refreshedDetails.hardwareSigner?.derivationPath).toBe("44'/501'/0'/0'");
        const refreshedPayload = refreshedDetails.hardwareSigner?.payloads[0]?.messageBase64;
        expect(refreshedPayload).toBeDefined();
        expect(refreshedPayload).not.toBe(initialPayload);

        const sig = nacl.sign.detached(base64ToBytes(refreshedPayload!), ledgerKeypair.secretKey);
        await sendRuntimeMessage(
            { type: 'approval:resolve', id, decision: 'approve', signatures: [bytesToBase64(sig)] },
            approvalSender
        );

        const result = await sendPromise;
        expect(result.signature).toBe(expectedTxSig);

        const active = await getActiveAddress();
        expect(active?.type).toBe('hardware-ledger');
        expect(active?.hardware?.kind).toBe('ledger');
    });
});
