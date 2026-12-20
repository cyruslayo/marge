/**
 * Curated Supertonic-3 natural reading voices (`open-world-group/Supertonic-3-ONNX`,
 * 44.1 kHz studio audio, 31 languages).
 *
 * All 10 voices share ONE cached ONNX model (~200 MB once). Switching voices only
 * downloads a tiny 52 KB style embedding — zero model redownload or re-init.
 */

export const KOKORO_VOICE_PREFIX = 'supertonic:';

export type KokoroVoiceId =
  | 'F1'
  | 'F2'
  | 'F3'
  | 'F4'
  | 'F5'
  | 'M1'
  | 'M2'
  | 'M3'
  | 'M4'
  | 'M5';

export interface KokoroVoice {
  id: KokoroVoiceId;
  uri: string;
  name: string;
  subtitle: string;
  lang: 'en';
}

export const KOKORO_VOICES: readonly KokoroVoice[] = [
  { id: 'F1', uri: `${KOKORO_VOICE_PREFIX}F1`, name: 'Clara', subtitle: 'Soft · Warm', lang: 'en' },
  { id: 'F2', uri: `${KOKORO_VOICE_PREFIX}F2`, name: 'Elena', subtitle: 'Calm · Clear', lang: 'en' },
  { id: 'F3', uri: `${KOKORO_VOICE_PREFIX}F3`, name: 'Maya', subtitle: 'Gentle · Bright', lang: 'en' },
  { id: 'F4', uri: `${KOKORO_VOICE_PREFIX}F4`, name: 'Nora', subtitle: 'Deep · Smooth', lang: 'en' },
  { id: 'F5', uri: `${KOKORO_VOICE_PREFIX}F5`, name: 'Sofia', subtitle: 'Soft · Airy', lang: 'en' },
  { id: 'M1', uri: `${KOKORO_VOICE_PREFIX}M1`, name: 'Arthur', subtitle: 'Warm · Calm', lang: 'en' },
  { id: 'M2', uri: `${KOKORO_VOICE_PREFIX}M2`, name: 'Julian', subtitle: 'Deep · Steady', lang: 'en' },
  { id: 'M3', uri: `${KOKORO_VOICE_PREFIX}M3`, name: 'Leo', subtitle: 'Natural · Clear', lang: 'en' },
  { id: 'M4', uri: `${KOKORO_VOICE_PREFIX}M4`, name: 'Miles', subtitle: 'Soft · Grounded', lang: 'en' },
  { id: 'M5', uri: `${KOKORO_VOICE_PREFIX}M5`, name: 'Theo', subtitle: 'Crisp · Even', lang: 'en' },
];

export const DEFAULT_KOKORO_VOICE_URI = `${KOKORO_VOICE_PREFIX}F1`;

const VOICE_MAP = new Map<KokoroVoiceId, KokoroVoice>(
  KOKORO_VOICES.map((voice) => [voice.id, voice])
);

export function isKokoroVoiceURI(uri: string): boolean {
  return kokoroVoiceIdFromURI(uri) !== null;
}

export function kokoroVoiceIdFromURI(uri: string): KokoroVoiceId | null {
  if (!uri.startsWith(KOKORO_VOICE_PREFIX)) return null;
  const id = uri.slice(KOKORO_VOICE_PREFIX.length) as KokoroVoiceId;
  return VOICE_MAP.has(id) ? id : null;
}

export function kokoroVoiceMeta(id: KokoroVoiceId): KokoroVoice {
  return VOICE_MAP.get(id) ?? KOKORO_VOICES[0];
}
