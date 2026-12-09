import { describe, expect, it } from 'vitest';
import { buildVaultPairingUrl, encodeMatrix, extractVaultFromUrl } from './qrSvg';

describe('ISO-18004 QR Code & Vault pairing URL', () => {
  it('generates a valid scannable QR matrix with standard 7x7 finder corners', () => {
    const url = buildVaultPairingUrl(
      'https://marge.app',
      'vault-abc123',
      'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'
    );
    const matrix = encodeMatrix(url);
    const size = matrix.length;
    expect(size).toBeGreaterThanOrEqual(21);
    expect(matrix[0]).toHaveLength(size);

    // Top-left 7x7 finder pattern outer ring & center 3x3
    expect(matrix[0][0]).toBe(true);
    expect(matrix[0][6]).toBe(true);
    expect(matrix[6][0]).toBe(true);
    expect(matrix[1][1]).toBe(false);
    expect(matrix[3][3]).toBe(true);
  });

  it('round-trips vault pairing URLs cleanly', () => {
    const url = buildVaultPairingUrl(
      'http://localhost:5173',
      'vault-99',
      'BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB'
    );
    const parsed = new URL(url);
    expect(extractVaultFromUrl(parsed.search, parsed.hash)).toEqual({
      vaultId: 'vault-99',
      keyB64: 'BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB',
    });
  });
});
