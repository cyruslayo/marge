import { downloadBlob } from '../workers/syncClient';
import { mediaClient, storageClient } from '../workers/workerClient';

/** Where a voice memo's audio lives on the server: its shared URL, or the key it was uploaded under. */
export function voiceBlobSource(annotationId: string, audioRemoteUrl?: string): string {
  return audioRemoteUrl ?? `voice_${annotationId}.opus`;
}

/**
 * Fetch a voice memo from the server, store it in OPFS, and record the local path.
 * Returns the OPFS path. Throws when the download or the save fails.
 */
export async function cacheVoiceBlob(
  annotationId: string,
  source: string,
  decryptAudio?: (buf: ArrayBuffer) => Promise<ArrayBuffer>
): Promise<string> {
  const rawBuffer = await downloadBlob(source);
  const buffer = decryptAudio ? await decryptAudio(rawBuffer) : rawBuffer;
  const { audio_opfs_path } = await mediaClient.writeAudioBlob(annotationId, buffer);
  await storageClient.markAudioCached({ annotation_id: annotationId, audio_opfs_path });
  return audio_opfs_path;
}
