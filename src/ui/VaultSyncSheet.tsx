import { useEffect, useMemo, useState } from 'react';
import {
  decryptJson,
  type EncryptedEnvelope,
  encryptJson,
  generateGroupKey,
  importGroupKey,
} from '../core/e2ee';
import { observeLocalHlc, tickLocalHlc } from '../core/hlc';
import { buildVaultPairingUrl, encodeMatrix } from '../core/qrSvg';
import type { Annotation } from '../core/types';
import { localPassageFields, passageFields, verbatimResolution } from '../core/passage';
import type { PassageLink, VaultConfig } from '../workers/rpcTypes';
import {
  getClientUserId,
  getOwnUserIds,
  type MeResponse,
  pullVaultOps,
  pushVaultOp,
} from '../workers/syncClient';
import { storageClient } from '../workers/workerClient';
import { BottomSheet } from './BottomSheet';
import { downloadTextFile } from './downloadFile';
import { DEFAULT_GROUP_ID } from './readerHelpers';

interface VaultSyncSheetProps {
  open: boolean;
  onClose: () => void;
  onSynced?: () => void;
  me?: MeResponse | null;
  onRequireAuth?: (reason?: string) => void;
}

type SerializedPersonalNote = Omit<Annotation, 'waveform_peaks'> & { waveform_peaks?: number[] };

interface VaultSnapshotPayload {
  kind: 'progress_snapshot';
  documents: Array<{
    cts_hash: string;
    high_water_block: number;
    high_water_offset: number;
  }>;
  personal_notes?: SerializedPersonalNote[];
  passage_links?: PassageLink[];
  updated_at: number;
}

export function VaultSyncSheet({
  open,
  onClose,
  onSynced,
  me,
  onRequireAuth,
}: VaultSyncSheetProps) {
  const [config, setConfig] = useState<VaultConfig | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [syncing, setSyncing] = useState(false);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!open) return;
    if (typeof storageClient.getVaultConfig !== 'function') return;
    void storageClient
      .getVaultConfig()
      .then((cfg) => setConfig(cfg))
      .catch(() => {});
  }, [open]);

  const pairingUrl = useMemo(() => {
    if (!config || typeof window === 'undefined') return '';
    return buildVaultPairingUrl(window.location.origin, config.vault_id, config.key_b64);
  }, [config]);

  const qrMatrix = useMemo(() => (pairingUrl ? encodeMatrix(pairingUrl) : []), [pairingUrl]);

  async function handleCreateVault() {
    const { keyB64 } = await generateGroupKey();
    const vaultId = globalThis.crypto.randomUUID().slice(0, 12);
    const saved = await storageClient.saveVaultConfig({
      vault_id: vaultId,
      key_b64: keyB64,
      last_seq: 0,
    });
    setConfig(saved);
    setStatus('Created zero-knowledge personal sync vault.');
  }

  async function handleSyncNow() {
    if (!config) return;
    setSyncing(true);
    setStatus(null);
    try {
      const key = await importGroupKey(config.key_b64);
      const userId = getClientUserId();
      const viewerIds = [userId, ...getOwnUserIds()];
      const docs = await storageClient.listDocuments();
      const allNotes =
        typeof storageClient.listAllNotes === 'function'
          ? await storageClient.listAllNotes({ viewer_ids: viewerIds, debrief: true }).catch(() => [])
          : [];
      const personalNotes: SerializedPersonalNote[] = allNotes
        .filter((n) => n.group_id === DEFAULT_GROUP_ID)
        .map((n) => ({
          id: n.id,
          doc_hash: n.doc_hash,
          group_id: n.group_id,
          author_id: n.author_id,
          type: n.type,
          anchor: n.anchor,
          ...passageFields(n),
          body_text: n.body_text,
          transcript_text: n.transcript_text,
          reactions: n.reactions,
          parent_id: n.parent_id,
          hlc: n.hlc,
          created_at: n.created_at,
          updated_at: n.updated_at,
          waveform_peaks: n.waveform_peaks ? Array.from(n.waveform_peaks) : undefined,
        }));
      const passageLinks =
        typeof storageClient.listPassageLinks === 'function'
          ? await storageClient.listPassageLinks({}).catch(() => [])
          : [];

      const snapshot: VaultSnapshotPayload = {
        kind: 'progress_snapshot',
        documents: docs.map((d) => ({
          cts_hash: d.cts_hash,
          high_water_block: d.high_water_block,
          high_water_offset: d.high_water_offset,
        })),
        personal_notes: personalNotes,
        passage_links: passageLinks,
        updated_at: Date.now(),
      };
      const env = await encryptJson(key, snapshot);
      const hlc = tickLocalHlc();
      await pushVaultOp(config.vault_id, {
        op_id: `prog:${userId}`,
        hlc,
        ciphertext_json: JSON.stringify(env),
      });

      const { ops, latest_seq } = await pullVaultOps(config.vault_id, config.last_seq);
      const localDocHashes = new Set(docs.map((d) => d.cts_hash));
      let applied = 0;
      let notesMerged = 0;
      let linksMerged = 0;
      for (const op of ops) {
        try {
          const parsedEnv = JSON.parse(op.ciphertext_json) as EncryptedEnvelope;
          const plain = await decryptJson<VaultSnapshotPayload>(key, parsedEnv);
          observeLocalHlc(op.hlc);
          if (plain.kind === 'progress_snapshot') {
            for (const d of plain.documents) {
              await storageClient
                .updateProgress({
                  cts_hash: d.cts_hash,
                  high_water_block: d.high_water_block,
                  high_water_offset: d.high_water_offset,
                })
                .catch(() => {});
            }
            for (const note of plain.personal_notes ?? []) {
              if (!localDocHashes.has(note.doc_hash)) continue;
              await storageClient
                .saveAnnotation({
                  ...note,
                  waveform_peaks: note.waveform_peaks ? new Uint8Array(note.waveform_peaks) : undefined,
                  sync_status: 'synced',
                  local_doc_hash: note.doc_hash,
                  ...localPassageFields(verbatimResolution(note.anchor, note.continuation)),
                })
                .catch(() => {});
              notesMerged++;
            }
            if (typeof storageClient.createPassageLink === 'function') {
              for (const link of plain.passage_links ?? []) {
                await storageClient.createPassageLink(link).catch(() => {});
                linksMerged++;
              }
            }
            applied++;
          }
        } catch {
          // Ignore unreadable op
        }
      }
      await storageClient.setVaultCursor({ last_seq: latest_seq });
      setConfig((prev) => (prev ? { ...prev, last_seq: latest_seq } : prev));
      setStatus(
        `Synced (${applied} snapshot(s), ${notesMerged} personal note(s), ${linksMerged} link(s)).`
      );
      onSynced?.();
    } catch (err) {
      setStatus(err instanceof Error ? err.message : 'Sync failed');
    } finally {
      setSyncing(false);
    }
  }

  async function copyLink() {
    if (!pairingUrl) return;
    try {
      await navigator.clipboard.writeText(pairingUrl);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      setStatus('Could not copy automatically — copy the link below.');
    }
  }

  function handleSaveRecoveryKey() {
    if (!config) return;
    const body = [
      'Marge Personal Sync Vault Recovery Key',
      '======================================',
      'Keep this file in a safe place (e.g. password manager).',
      'Anyone with this key can decrypt your personal sync vault.',
      '',
      `Vault ID: ${config.vault_id}`,
      `Sync Key (Base64): ${config.key_b64}`,
      `Pairing URL: ${pairingUrl}`,
      '',
    ].join('\n');
    downloadTextFile('marge-vault-recovery.txt', body, 'text/plain');
    setStatus('Saved marge-vault-recovery.txt.');
  }

  return (
    <BottomSheet
      open={open}
      onClose={onClose}
      title="Sync My Devices"
      subtitle="Passwordless end-to-end encrypted personal vault"
    >
      <div className="space-y-4">
        {!me?.user ? (
          <div className="space-y-3 rounded-2xl border border-amber-200 bg-amber-50 p-4 text-sm leading-relaxed text-amber-950">
            <p className="marge-serif text-lg font-semibold">Sync is a Free-account feature</p>
            <p>
              Sign in free to pair your phone and laptop through your own end-to-end encrypted
              vault. Your reading progress and personal notes are encrypted on this device before they
              go into it.
            </p>
            <button
              type="button"
              onClick={() =>
                onRequireAuth?.('Sign in free to sync your devices with a personal QR vault.')
              }
              className="min-h-[44px] w-full rounded-xl bg-stone-900 px-4 text-sm font-medium text-white cursor-pointer"
            >
              Sign in free to sync
            </button>
          </div>
        ) : !config ? (
          <div className="space-y-3 rounded-2xl border border-stone-200 bg-white p-4">
            <p className="text-xs leading-relaxed text-stone-600">
              Pair your phone and laptop without accounts or passwords. Your reading progress and
              personal highlights are encrypted on this device before leaving it.
            </p>
            <button
              type="button"
              onClick={() => void handleCreateVault()}
              className="min-h-[44px] w-full rounded-xl bg-stone-900 px-4 text-sm font-medium text-white cursor-pointer"
            >
              Enable Personal Sync Vault
            </button>
          </div>
        ) : (
          <div className="space-y-4">
            <div className="flex flex-col items-center gap-2 rounded-2xl border border-stone-200 bg-white p-4">
              {qrMatrix.length > 0 && (
                <svg
                  viewBox={`0 0 ${qrMatrix.length} ${qrMatrix.length}`}
                  className="h-40 w-40 rounded-lg border border-stone-100 bg-white p-2"
                  aria-label="Device pairing QR code"
                >
                  {qrMatrix.map((row, r) =>
                    row.map((on, c) =>
                      on ? (
                        <rect key={`${r}-${c}`} x={c} y={r} width={1} height={1} fill="#1C1917" />
                      ) : null
                    )
                  )}
                </svg>
              )}
              <p className="text-[11px] text-stone-500 text-center">
                Open this pairing link on your second device to connect it to this vault.
              </p>
              <div className="flex w-full gap-2">
                <input
                  type="text"
                  readOnly
                  value={pairingUrl}
                  onFocus={(e) => e.currentTarget.select()}
                  className="min-h-[40px] flex-1 rounded-xl border border-stone-200 bg-stone-50 px-3 font-mono text-[11px] text-stone-800"
                />
                <button
                  type="button"
                  onClick={() => void copyLink()}
                  className="min-h-[40px] shrink-0 rounded-xl border border-stone-300 bg-white px-3 text-xs font-medium text-stone-800 cursor-pointer"
                >
                  {copied ? 'Copied' : 'Copy'}
                </button>
              </div>
            </div>

            <div className="flex flex-col gap-2 sm:flex-row">
              <button
                type="button"
                disabled={syncing}
                onClick={() => void handleSyncNow()}
                className="min-h-[44px] flex-1 rounded-xl bg-stone-900 px-4 text-sm font-medium text-white disabled:opacity-50 cursor-pointer"
              >
                {syncing ? 'Syncing…' : 'Sync Now'}
              </button>
              <button
                type="button"
                onClick={handleSaveRecoveryKey}
                className="min-h-[44px] rounded-xl border border-stone-300 bg-white px-4 text-sm font-medium text-stone-800 hover:bg-stone-50 cursor-pointer"
              >
                Save Recovery Key
              </button>
            </div>

            {status && (
              <p className="rounded-xl bg-stone-100 px-3 py-2 text-xs text-stone-700">{status}</p>
            )}
          </div>
        )}
      </div>
    </BottomSheet>
  );
}
