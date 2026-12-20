import { expect, test } from 'bun:test';
import { formatSignerScheme, formatWalletType } from '@/extension/shared/format';

test('formatWalletType formats every wallet flag', () => {
    expect(formatWalletType('generated')).toBe('Generated');
    expect(formatWalletType('seed-phrase')).toBe('Seed phrase');
    expect(formatWalletType('keypair-file')).toBe('Keypair JSON');
    expect(formatWalletType('imported')).toBe('Imported');
});

test('formatSignerScheme defaults to Ed25519 when no scheme is specified', () => {
    expect(formatSignerScheme('ml-dsa-44')).toBe('ML-DSA-44');
    expect(formatSignerScheme('ed25519')).toBe('Ed25519');
    expect(formatSignerScheme(undefined)).toBe('Ed25519');
});
