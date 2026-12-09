import QRCode from 'qrcode';

export function buildVaultPairingUrl(origin: string, vaultId: string, keyB64: string): string {
  return `${origin}/?vault=${encodeURIComponent(vaultId)}#k=${encodeURIComponent(keyB64)}`;
}

export function extractVaultFromUrl(
  search: string,
  hash: string
): { vaultId: string; keyB64: string } | null {
  const sp = new URLSearchParams(search);
  const vaultId = sp.get('vault');
  if (!vaultId) return null;
  const rawHash = hash.startsWith('#') ? hash.slice(1) : hash;
  const hp = new URLSearchParams(rawHash);
  const keyB64 = hp.get('k');
  if (!keyB64 || keyB64.length < 32) return null;
  return { vaultId, keyB64 };
}

/**
 * Generates a standard ISO-18004 Reed-Solomon scannable QR matrix.
 */
export function encodeMatrix(text: string): boolean[][] {
  const qr = QRCode.create(text, { errorCorrectionLevel: 'M' });
  const size = qr.modules.size;
  const data = qr.modules.data;
  const grid: boolean[][] = [];
  for (let r = 0; r < size; r++) {
    const row: boolean[] = [];
    for (let c = 0; c < size; c++) {
      row.push(data[r * size + c] === 1);
    }
    grid.push(row);
  }
  return grid;
}
