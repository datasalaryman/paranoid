import { expect, test } from 'bun:test';
import { formatWalletType } from '@/extension/shared/format';

test('formatWalletType formats every wallet flag', () => {
    expect(formatWalletType('generated')).toBe('Generated');
    expect(formatWalletType('seed-phrase')).toBe('Seed phrase');
    expect(formatWalletType('keypair-file')).toBe('Keypair JSON');
    expect(formatWalletType('imported')).toBe('Imported');
});
