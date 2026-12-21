import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { IDBFactory } from 'fake-indexeddb';
import {
    AccountRole,
    address,
    appendTransactionMessageInstructions,
    blockhash,
    compileTransaction,
    createTransactionMessage,
    generateKeyPairSigner,
    getTransactionDecoder,
    getTransactionEncoder,
    pipe,
    setTransactionMessageConfig,
    setTransactionMessageFeePayer,
    setTransactionMessageLifetimeUsingBlockhash,
    type V1TransactionConfig,
} from '@solana/kit';
import {
    ComputeBudgetProgram,
    Connection,
    FALCON_512,
    Keypair,
    ML_DSA_44,
    MlDsa44Keypair,
    SystemProgram,
    Transaction,
    TransactionMessage,
    TransactionV2,
    VersionedTransaction,
} from '@solana/web3.js';
import type { WindowRegisterWalletEvent } from '@wallet-standard/base';
import nacl from 'tweetnacl';
import { setupBackground } from '@/extension/background';
import {
    buildInstructionTree,
    replaceRecentBlockhash,
    sign,
    transactionLines,
    transactionMessageBase64,
} from '@/extension/background/transactions';
import { setupContent } from '@/extension/page/content';
import { setupInpage } from '@/extension/page/inpage';
import { signerFromSecretKey, signerFromTypedSeed, type GeneratedWalletSigner } from '@/extension/shared/signer';
import * as keypairs from '@/extension/storage/keypairs';
import * as rpcs from '@/extension/storage/rpcs';
import { listSavedTransactions } from '@/extension/storage/saved-transactions';
import { deserializeTransaction, isV2TransactionId } from '@/lib/solana';
import { V1Transaction } from '@/lib/transaction-v1';
import { V2Transaction } from '@/lib/transaction-v2';
import { createSchemeDescriptor, registerTypedSignerScheme } from '@/lib/typed-signer-schemes';
import { Wallet } from '@/lib/wallet';
import type { ParanoidProvider } from '@/lib/window';

const pqPayer = await MlDsa44Keypair.generate();
const edCosigner = await Keypair.generate();
const lifetime = blockhash((await Keypair.generate()).publicKey.toBase58());

function v2Fixture(
    feePayerAddress = pqPayer.signerAddress.toBase58(),
    cosignerAddress: string | null = edCosigner.publicKey.toBase58(),
    dataSize = 100,
    config: V1TransactionConfig = {
        computeUnitLimit: 30000,
        loadedAccountsDataSizeLimit: 65536,
        priorityFeeLamports: 5000n,
    }
): Uint8Array {
    const message = pipe(
        createTransactionMessage({ version: 2 }),
        (m) => setTransactionMessageFeePayer(address(feePayerAddress), m),
        (m) => setTransactionMessageLifetimeUsingBlockhash({ blockhash: lifetime, lastValidBlockHeight: 100n }, m),
        (m) => setTransactionMessageConfig(config, m),
        (m) =>
            appendTransactionMessageInstructions(
                [
                    {
                        programAddress: address('MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr'),
                        accounts: cosignerAddress
                            ? [{ address: address(cosignerAddress), role: AccountRole.READONLY_SIGNER }]
                            : undefined,
                        data: new Uint8Array(dataSize).fill(42),
                    },
                    {
                        programAddress: address(ComputeBudgetProgram.programId.toBase58()),
                        data: ComputeBudgetProgram.setComputeUnitLimit({ units: 123 }).data,
                    },
                ],
                m
            )
    );
    return new Uint8Array(getTransactionEncoder().encode(compileTransaction(message)));
}

describe('SIMD-0759 V2 transaction and post-quantum typed signer support', () => {
    test('round-trips V2 transactions, signs mixed ML-DSA-44 + Ed25519 signers, and matches web3.js TransactionV2', async () => {
        const bytes = v2Fixture();
        expect(bytes[0]).toBe(0x82);

        const transaction = deserializeTransaction(bytes) as V2Transaction;
        expect(transaction).toBeInstanceOf(V2Transaction);
        expect(transaction.version).toBe(2);
        expect(transaction.serialize()).toEqual(bytes);
        expect(isV2TransactionId(transaction.id)).toBe(true);

        const messageBytes = transaction.messageBytes;
        expect(messageBytes[0]).toBe(0x82);

        // Co-sign first with Ed25519, then sign with ML-DSA-44 fee payer.
        await transaction.sign([edCosigner]);
        const edSignature = transaction.signatures[1]!.slice();
        expect(edSignature).toHaveLength(64);

        await transaction.sign([pqPayer]);
        expect(transaction.messageBytes).toEqual(messageBytes);
        expect(transaction.signatures[1]).toEqual(edSignature);
        expect(transaction.signatures[0]).toHaveLength(3734);

        // Verify with both V2Transaction and @solana/web3.js TransactionV2.from().
        expect(await transaction.verifySignatures(true)).toBe(true);
        const encoded = transaction.serialize();
        const web3Tx = await TransactionV2.from(encoded);
        expect(web3Tx.id).toBe(transaction.id);
        expect(await web3Tx.verifySignatures(true)).toBe(true);

        // Verify raw ML-DSA-44 signature directly with address context per SIMD-0759.
        const typedSig = transaction.signatures[0]!;
        expect(typedSig[0]).toBe(0x01);
        expect(typedSig[1]).toBe(pqPayer.bump);
        const inlinePk = typedSig.slice(2, 2 + 1312);
        const inlineSig = typedSig.slice(2 + 1312);
        expect(inlinePk).toEqual(pqPayer.mlDsaPublicKey);
        expect(inlineSig).toHaveLength(2420);
        expect(await ML_DSA_44.verify(inlineSig, messageBytes, inlinePk, pqPayer.signerAddress.toBytes())).toBe(true);

        // Kit decoder decodes the signed V2 transaction cleanly.
        const kitDecoded = getTransactionDecoder().decode(encoded);
        expect(kitDecoded.messageBytes).toEqual(messageBytes);
        expect(deserializeTransaction(encoded).serialize()).toEqual(encoded);

        // Rejects non-signer keys without mutating transaction.
        await expect(transaction.sign([await MlDsa44Keypair.generate()])).rejects.toThrow();
        await expect(transaction.sign([await Keypair.generate()])).rejects.toThrow();
        expect(transaction.serialize()).toEqual(encoded);
    });

    test('supports non-extractable WebCrypto Ed25519 fee payer + ML-DSA-44 co-signer in a V2 transaction', async () => {
        const generated = await generateKeyPairSigner();
        const generatedSigner: GeneratedWalletSigner = {
            source: 'generated',
            addressKind: 'ed25519',
            publicKey: new (await import('@solana/web3.js')).PublicKey(generated.address),
            keyPair: generated.keyPair,
        };
        const pqSigner = await signerFromTypedSeed('ml-dsa-44', pqPayer.seed);

        const tx = new V2Transaction(v2Fixture(generated.address, pqPayer.signerAddress.toBase58()));
        await sign(tx, generatedSigner);
        await sign(tx, pqSigner);

        expect(tx.signatures[0]).toHaveLength(64);
        expect(tx.signatures[1]).toHaveLength(3734);
        expect(await tx.verifySignatures(true)).toBe(true);
        expect(nacl.sign.detached.verify(tx.messageBytes, tx.signatures[0]!, generatedSigner.publicKey.toBytes())).toBe(
            true
        );
    });

    test('rejects signing legacy, V0, and V1 transactions with an ML-DSA-44 typed signer', async () => {
        const pqSigner = await signerFromTypedSeed('ml-dsa-44', pqPayer.seed);
        const recipient = (await Keypair.generate()).publicKey;

        const legacy = new Transaction({ feePayer: pqSigner.address, recentBlockhash: lifetime }).add(
            SystemProgram.transfer({ fromPubkey: pqSigner.address, toPubkey: recipient, lamports: 1 })
        );
        await expect(sign(legacy, pqSigner)).rejects.toThrow('can only sign v2 transactions');

        const v0 = new VersionedTransaction(
            new TransactionMessage({
                payerKey: pqSigner.address,
                recentBlockhash: lifetime,
                instructions: [
                    SystemProgram.transfer({ fromPubkey: pqSigner.address, toPubkey: recipient, lamports: 1 }),
                ],
            }).compileToV0Message()
        );
        await expect(sign(v0, pqSigner)).rejects.toThrow('can only sign v2 transactions');

        const v1Bytes = new Uint8Array(
            getTransactionEncoder().encode(
                compileTransaction(
                    pipe(
                        createTransactionMessage({ version: 1 }),
                        (m) => setTransactionMessageFeePayer(address(pqSigner.address.toBase58()), m),
                        (m) =>
                            setTransactionMessageLifetimeUsingBlockhash(
                                { blockhash: lifetime, lastValidBlockHeight: 100n },
                                m
                            )
                    )
                )
            )
        );
        const v1 = new V1Transaction(v1Bytes);
        await expect(sign(v1, pqSigner)).rejects.toThrow('can only sign v2 transactions');
    });

    test('displays V2 metadata, refreshes recent blockhash, and rejects malformed/trailing V2 payloads', async () => {
        const tx = new V2Transaction(
            v2Fixture(pqPayer.signerAddress.toBase58(), null, 50, {
                computeUnitLimit: 40000,
                loadedAccountsDataSizeLimit: 32768,
                priorityFeeLamports: 9007199254740993n,
            })
        );
        const lines = transactionLines(tx, 'Devnet');
        expect(lines).toContain('Version: 2');
        expect(lines).toContain(`Transaction ID: ${tx.id}`);
        expect(lines).toContain('Compute unit limit: 40000 CU');
        expect(lines).toContain('Loaded accounts data size limit: 32768 bytes');
        expect(lines).toContain('Priority fee (total): 9007199254740993 lamports');
        expect(buildInstructionTree(tx, tx.message.staticAccountKeys, [])).toHaveLength(2);
        expect(Buffer.from(transactionMessageBase64(tx), 'base64')).toEqual(Buffer.from(tx.messageBytes));

        await tx.sign([pqPayer]);
        const previousId = tx.id;
        const nextBlockhash = (await Keypair.generate()).publicKey.toBase58();
        replaceRecentBlockhash(tx, nextBlockhash);
        expect(tx.message.recentBlockhash).toBe(nextBlockhash);
        expect(tx.id).not.toBe(previousId);
        expect(tx.signatures.every((sig) => sig.length === 64 && sig.every((byte) => byte === 0))).toBe(true);
        expect(tx.config.priorityFeeLamports).toBe(9007199254740993n);

        const serialized = tx.serialize();
        expect(() => deserializeTransaction(serialized.slice(0, -1))).toThrow();
        expect(() => deserializeTransaction(new Uint8Array([...serialized, 0]))).toThrow();
        expect(() => deserializeTransaction(new Uint8Array([0x82]))).toThrow();
    });

    test('Wallet Standard advertises V2 and decodes 64-char hex V2 TransactionId into 32 bytes on send', async () => {
        const pqSigner = await signerFromTypedSeed('ml-dsa-44', pqPayer.seed);
        const v2Bytes = v2Fixture(pqPayer.signerAddress.toBase58(), null);
        const expectedTx = new V2Transaction(v2Bytes);
        const signFn = async <T extends VersionedTransaction>(transaction: T) => {
            await sign(transaction, pqSigner);
            return transaction;
        };
        const provider = {
            publicKey: pqPayer.signerAddress,
            on() {},
            off() {},
            signTransaction: signFn,
            signAllTransactions: (transactions: VersionedTransaction[]) => Promise.all(transactions.map(signFn)),
            async signAndSendTransaction(transaction: VersionedTransaction) {
                await signFn(transaction);
                expect(transaction.serialize()[0]).toBe(0x82);
                return { signature: expectedTx.id };
            },
        } as unknown as ParanoidProvider;

        const wallet = new Wallet(provider);
        const signFeature = wallet.features['solana:signTransaction'];
        const sendFeature = wallet.features['solana:signAndSendTransaction'];
        expect(signFeature.supportedTransactionVersions).toEqual(['legacy', 0, 1, 2]);
        expect(sendFeature.supportedTransactionVersions).toEqual(['legacy', 0, 1, 2]);

        const input = { transaction: v2Bytes, account: wallet.accounts[0]!, chain: 'solana:devnet' };
        const [signedOut] = await signFeature.signTransaction(input);
        const verified = new V2Transaction(signedOut!.signedTransaction);
        expect(await verified.verifySignatures(true)).toBe(true);

        const [sentOut] = await sendFeature.signAndSendTransaction(input);
        expect(sentOut!.signature).toHaveLength(32);
        expect(Buffer.from(sentOut!.signature).toString('hex')).toBe(expectedTx.id);
    });

    test('V2Transaction supports dynamically registered signature schemes alongside Ed25519 and ML-DSA-44', async () => {
        const unregister = registerTypedSignerScheme(
            createSchemeDescriptor({
                id: 'falcon-512',
                wireId: 0x02,
                label: 'Falcon-512',
                shortLabel: 'Falcon-512 (PQ)',
                standard: 'NIST Round 3',
                postQuantum: true,
                derivationPrefix: 'solana-falcon-512-key-derive-v1',
                scheme: FALCON_512,
            })
        );
        try {
            const falconSeed = new Uint8Array(FALCON_512.seedLength).fill(9);
            const falconSigner = await signerFromTypedSeed('falcon-512', falconSeed);
            const mlSigner = await signerFromTypedSeed('ml-dsa-44', pqPayer.seed);

            // Build a V2 transaction with Falcon-512 fee payer + ML-DSA-44 co-signer + Ed25519 co-signer.
            const message = pipe(
                createTransactionMessage({ version: 2 }),
                (m) => setTransactionMessageFeePayer(address(falconSigner.address.toBase58()), m),
                (m) =>
                    setTransactionMessageLifetimeUsingBlockhash({ blockhash: lifetime, lastValidBlockHeight: 100n }, m),
                (m) => setTransactionMessageConfig({ computeUnitLimit: 50000, loadedAccountsDataSizeLimit: 65536 }, m),
                (m) =>
                    appendTransactionMessageInstructions(
                        [
                            {
                                programAddress: address('MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr'),
                                accounts: [
                                    {
                                        address: address(mlSigner.address.toBase58()),
                                        role: AccountRole.READONLY_SIGNER,
                                    },
                                    {
                                        address: address(edCosigner.publicKey.toBase58()),
                                        role: AccountRole.READONLY_SIGNER,
                                    },
                                ],
                                data: new Uint8Array([1, 2, 3, 4]),
                            },
                        ],
                        m
                    )
            );
            const unsignedWire = new Uint8Array(getTransactionEncoder().encode(compileTransaction(message)));
            const tx = new V2Transaction(unsignedWire);

            await sign(tx, falconSigner);
            await sign(tx, mlSigner);
            await sign(tx, await signerFromSecretKey(edCosigner.secretKey));

            const signedWire = tx.serialize();
            const reparsed = new V2Transaction(signedWire);
            expect(
                Object.fromEntries(reparsed.typedSignatures.map(({ address, scheme }) => [address, scheme]))
            ).toEqual({
                [falconSigner.address.toBase58()]: 'falcon-512',
                [mlSigner.address.toBase58()]: 'ml-dsa-44',
                [edCosigner.publicKey.toBase58()]: 'ed25519',
            });
            expect(await reparsed.verifySignatures(true)).toBe(true);
            expect(reparsed.id).toBe(tx.id);
        } finally {
            unregister();
        }
    });
});

describe('end-to-end inpage, background Send SOL, and saved workflows for ML-DSA-44 typed signers', () => {
    let previousWindow: PropertyDescriptor | undefined;
    let previousChrome: typeof chrome;
    let originalIndexedDB: PropertyDescriptor | undefined;
    let listener: Parameters<typeof chrome.runtime.onMessage.addListener>[0];
    let spies: Array<{ mockRestore(): void }>;

    class Page extends EventTarget {
        paranoid!: ParanoidProvider;

        postMessage(data: unknown): void {
            const copy = structuredClone(data);
            queueMicrotask(() => {
                const event = new Event('message');
                Object.defineProperties(event, { data: { value: copy }, source: { value: this } });
                this.dispatchEvent(event);
            });
        }
    }

    beforeEach(() => {
        previousWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
        previousChrome = globalThis.chrome;
        originalIndexedDB = Object.getOwnPropertyDescriptor(globalThis, 'indexedDB');
        Object.defineProperty(globalThis, 'indexedDB', { configurable: true, value: new IDBFactory() });
        spies = [];
    });

    afterEach(() => {
        spies.forEach((spy) => spy.mockRestore());
        globalThis.chrome = previousChrome;
        if (previousWindow) Object.defineProperty(globalThis, 'window', previousWindow);
        else Reflect.deleteProperty(globalThis, 'window');
        if (originalIndexedDB) Object.defineProperty(globalThis, 'indexedDB', originalIndexedDB);
        else Reflect.deleteProperty(globalThis, 'indexedDB');
    });

    test('inpage bridge signs web3.js TransactionV2 with active ML-DSA-44 typed signer and rejects legacy/v0', async () => {
        const page = new Page();
        Object.defineProperty(globalThis, 'window', { configurable: true, value: page });
        let registeredWallet: Wallet | undefined;
        page.addEventListener('wallet-standard:register-wallet', (event) => {
            (event as WindowRegisterWalletEvent).detail({
                register(value) {
                    registeredWallet = value as Wallet;
                    return () => {};
                },
            });
        });
        const approvalSender = { id: 'paranoid', url: 'chrome-extension://paranoid/approval.html?id=test' };
        globalThis.chrome = {
            storage: {
                local: {
                    async get() {
                        return { trustedOrigins: ['https://dapp.example'] };
                    },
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
                sendMessage(message: unknown) {
                    return new Promise((resolve) =>
                        listener(message, { tab: { url: 'https://dapp.example/' } as chrome.tabs.Tab }, resolve)
                    );
                },
            },
            windows: {
                onRemoved: { addListener() {} },
                async create({ url }: { url: string }) {
                    const id = new URL(url).searchParams.get('id')!;
                    listener({ type: 'approval:resolve', id, decision: 'approve' }, approvalSender, () => {});
                    return {};
                },
            },
        } as unknown as typeof chrome;

        const rpcSpy = spyOn(rpcs, 'getActiveRpc').mockResolvedValue({
            id: 'sign-only',
            name: 'Sign Only',
            kind: 'sign-only',
            chain: null,
            url: '',
        });
        const signerSpy = spyOn(keypairs, 'getActiveSigner').mockImplementation(async () =>
            signerFromTypedSeed('ml-dsa-44', pqPayer.seed)
        );
        spies.push(rpcSpy, signerSpy);

        setupBackground();
        setupContent();
        setupInpage();

        const connected = await page.paranoid.connect();
        expect(connected.publicKey.equals(pqPayer.signerAddress)).toBe(true);
        expect(registeredWallet?.accounts[0]?.address).toBe(pqPayer.signerAddress.toBase58());

        // Sign a native @solana/web3.js TransactionV2 through window.paranoid.
        const recipient = (await Keypair.generate()).publicKey;
        const txV2 = new TransactionV2({ feePayer: pqPayer.signerAddress, recentBlockhash: lifetime })
            .setConfig({ computeUnitLimit: 200_000, loadedAccountsDataSizeLimit: 65536 })
            .add(SystemProgram.transfer({ fromPubkey: pqPayer.signerAddress, toPubkey: recipient, lamports: 10n }));

        const signedTx = await page.paranoid.signTransaction(txV2);
        expect(signedTx).toBeInstanceOf(TransactionV2);
        expect(signedTx.id).toBe(txV2.id);
        expect(await signedTx.verifySignatures(true)).toBe(true);
        expect(signedTx.signatures[0]?.signature?.scheme).toBe('ml-dsa-44');

        // Rejects legacy Transaction fail-fast when ML-DSA-44 typed signer is active.
        const legacy = new Transaction({ feePayer: pqPayer.signerAddress, recentBlockhash: lifetime }).add(
            SystemProgram.transfer({ fromPubkey: pqPayer.signerAddress, toPubkey: recipient, lamports: 1n })
        );
        await expect(page.paranoid.signTransaction(legacy)).rejects.toThrow('can only sign v2 transactions');
    });

    test('Send SOL from an ML-DSA-44 typed signer builds, approves, refreshes, signs, and broadcasts a V2 transaction', async () => {
        const recipient = (await MlDsa44Keypair.generate()).signerAddress;
        const nextBlockhash = blockhash((await Keypair.generate()).publicKey.toBase58());
        const pqAccount = {
            name: 'Amber Falcon',
            address: pqPayer.signerAddress.toBase58(),
            publicKey: pqPayer.signerAddress.toBase58(),
            scheme: 'ml-dsa-44' as const,
            type: 'generated' as const,
            bump: pqPayer.bump,
            signerPublicKeyLength: 1312,
            createdAt: 0,
        };
        const rpc: rpcs.ActiveRpc = {
            id: 'devnet',
            name: 'Devnet',
            kind: 'devnet',
            chain: 'solana:devnet',
            url: 'https://api.devnet.solana.com',
        };
        let approvalId = '';
        let approvalReady: () => void = () => {};
        globalThis.chrome = {
            windows: {
                onRemoved: { addListener() {} },
                async create({ url }: { url: string }) {
                    approvalId = new URL(url).searchParams.get('id')!;
                    approvalReady();
                    return {};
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
        } as unknown as typeof chrome;

        const rpcSpy = spyOn(rpcs, 'getActiveRpc').mockResolvedValue(rpc);
        const accountSpy = spyOn(keypairs, 'getActiveKeypair').mockResolvedValue(pqAccount);
        const signerSpy = spyOn(keypairs, 'getActiveSigner').mockImplementation(async () =>
            signerFromTypedSeed('ml-dsa-44', pqPayer.seed)
        );
        const genesisSpy = spyOn(Connection.prototype, 'getGenesisHash').mockResolvedValue(
            'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG'
        );
        const latestSpy = spyOn(Connection.prototype, 'getLatestBlockhash').mockResolvedValue({
            blockhash: lifetime,
            lastValidBlockHeight: 100n,
        });
        const validSpy = spyOn(Connection.prototype, 'isBlockhashValid').mockResolvedValue({
            context: { slot: 1n },
            value: true,
        });
        const accountsSpy = spyOn(Connection.prototype, 'getMultipleAccountsInfo').mockResolvedValue([
            null,
            null,
            null,
        ]);
        const simSpy = spyOn(Connection.prototype, 'simulateTransaction').mockResolvedValue({
            context: { slot: 1n },
            value: { err: null, logs: [], accounts: [null, null, null] },
        });
        const broadcastSpy = spyOn(Connection.prototype, 'sendRawTransaction').mockImplementation(async (raw) => {
            const tx = new V2Transaction(new Uint8Array(raw));
            return tx.id;
        });
        spies.push(rpcSpy, accountSpy, signerSpy, genesisSpy, latestSpy, validSpy, accountsSpy, simSpy, broadcastSpy);

        setupBackground();
        const popup = { id: 'paranoid', url: 'chrome-extension://paranoid/popup.html' };
        const approvalSender = {
            id: 'paranoid',
            tab: {} as chrome.tabs.Tab,
            url: 'chrome-extension://paranoid/approval.html?id=test',
        };
        const send = (message: unknown, from: chrome.runtime.MessageSender = popup) =>
            new Promise<any>((resolve) => listener(message, from, resolve));

        const ready = new Promise<void>((resolve) => {
            approvalReady = resolve;
        });
        const resultPromise = send({
            type: 'wallet:send-sol',
            recipient: recipient.toBase58(),
            amount: '0.5',
            publicKey: pqAccount.address,
            rpcId: rpc.id,
            allowOffCurve: true,
        });
        await ready;

        const details = await send({ type: 'approval:get', id: approvalId }, approvalSender);
        expect(details.lines).toContain('Version: 2 (ML-DSA-44 Typed Signer)');
        expect(Buffer.from(details.transactionMessage, 'base64')[0]).toBe(0x82);

        latestSpy.mockResolvedValueOnce({ blockhash: nextBlockhash, lastValidBlockHeight: 200n });
        const refreshed = await send({ type: 'approval:refresh-blockhash', id: approvalId }, approvalSender);
        expect(refreshed.transactionMessage).not.toBe(details.transactionMessage);

        await send({ type: 'approval:resolve', id: approvalId, decision: 'approve' }, approvalSender);
        const result = await resultPromise;
        expect(isV2TransactionId(result.signature)).toBe(true);

        const [broadcastBytes] = broadcastSpy.mock.calls[0]!;
        const broadcastTx = await TransactionV2.from(new Uint8Array(broadcastBytes));
        expect(broadcastTx.recentBlockhash).toBe(nextBlockhash);
        expect(broadcastTx.id).toBe(result.signature);
        expect(await broadcastTx.verifySignatures(true)).toBe(true);
        expect(broadcastTx.signatures[0]?.signature?.scheme).toBe('ml-dsa-44');
    });

    test('saved V2 transaction workflow saves, refreshes blockhash, signs with ML-DSA-44, and broadcasts', async () => {
        const nextBlockhash = blockhash((await Keypair.generate()).publicKey.toBase58());
        const pqAccount = {
            name: 'Green Otter',
            address: pqPayer.signerAddress.toBase58(),
            publicKey: pqPayer.signerAddress.toBase58(),
            scheme: 'ml-dsa-44' as const,
            type: 'generated' as const,
            bump: pqPayer.bump,
            signerPublicKeyLength: 1312,
            createdAt: 0,
        };
        const rpc: rpcs.ActiveRpc = {
            id: 'devnet',
            name: 'Devnet',
            kind: 'devnet',
            chain: 'solana:devnet',
            url: 'https://api.devnet.solana.com',
        };
        const approvalPage = { id: 'paranoid', url: 'chrome-extension://paranoid/approval.html?id=test' };
        globalThis.chrome = {
            storage: {
                local: {
                    async get() {
                        return { trustedOrigins: ['https://dapp.example'] };
                    },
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
                async create({ url }: { url: string }) {
                    const id = new URL(url).searchParams.get('id')!;
                    listener({ type: 'approval:resolve', id, decision: 'save-for-later' }, approvalPage, () => {});
                    return {};
                },
            },
        } as unknown as typeof chrome;

        const rpcSpy = spyOn(rpcs, 'getActiveRpc').mockResolvedValue(rpc);
        const accountSpy = spyOn(keypairs, 'getActiveKeypair').mockResolvedValue(pqAccount);
        const signerSpy = spyOn(keypairs, 'getActiveSigner').mockImplementation(async () =>
            signerFromTypedSeed('ml-dsa-44', pqPayer.seed)
        );
        const genesisSpy = spyOn(Connection.prototype, 'getGenesisHash').mockResolvedValue(
            'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG'
        );
        const accountsSpy = spyOn(Connection.prototype, 'getMultipleAccountsInfo').mockImplementation(async (keys) =>
            keys.map(() => null)
        );
        const simSpy = spyOn(Connection.prototype, 'simulateTransaction').mockImplementation(async (_tx, cfg) => ({
            context: { slot: 1n },
            value: { err: null, logs: [], accounts: cfg?.accounts?.addresses.map(() => null) ?? [null, null] },
        }));
        const validSpy = spyOn(Connection.prototype, 'isBlockhashValid').mockResolvedValue({
            context: { slot: 1n },
            value: true,
        });
        const latestSpy = spyOn(Connection.prototype, 'getLatestBlockhash').mockResolvedValue({
            blockhash: nextBlockhash,
            lastValidBlockHeight: 200n,
        });
        const broadcastSpy = spyOn(Connection.prototype, 'sendRawTransaction').mockImplementation(async (raw) => {
            return new V2Transaction(new Uint8Array(raw)).id;
        });
        spies.push(rpcSpy, accountSpy, signerSpy, genesisSpy, accountsSpy, simSpy, validSpy, latestSpy, broadcastSpy);

        setupBackground();
        const popup = { id: 'paranoid', url: 'chrome-extension://paranoid/popup.html' };
        const send = (message: unknown, from: chrome.runtime.MessageSender = popup) =>
            new Promise<any>((resolve) => listener(message, from, resolve));

        const bytes = v2Fixture(pqAccount.address, null);
        const saveRes = await send(
            {
                type: 'provider-request',
                request: {
                    channel: 'paranoid:page',
                    id: 'req-1',
                    method: 'signTransaction',
                    params: { transaction: [...bytes] },
                },
            },
            { tab: { url: 'https://dapp.example/' } as chrome.tabs.Tab }
        );
        expect(saveRes.__error).toBe('Transaction saved for later');

        const stored = (await listSavedTransactions(pqAccount.address, rpc.id))[0]!;
        expect(await send({ type: 'saved-transactions:refresh-blockhash', id: stored.id })).toBe(true);

        const signedRes = await send({ type: 'saved-transactions:sign', id: stored.id });
        expect(isV2TransactionId(signedRes.signature)).toBe(true);

        const [broadcastBytes] = broadcastSpy.mock.calls[0]!;
        const verified = await TransactionV2.from(new Uint8Array(broadcastBytes));
        expect(verified.recentBlockhash).toBe(nextBlockhash);
        expect(await verified.verifySignatures(true)).toBe(true);
        expect(await listSavedTransactions(pqAccount.address, rpc.id)).toEqual([]);
    });
});
