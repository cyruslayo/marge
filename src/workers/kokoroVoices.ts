/**
 * Curated soft-reading Piper TTS (VITS ONNX) voices shipped from Hugging Face
 * (`rhasspy/piper-voices`, ~63 MB each, 22.05 kHz, runs faster than real-time
 * on single-threaded CPU WASM).
 *
 * Neural voices share the `marge:read-aloud-voice` localStorage key with
 * system `SpeechSynthesisVoice.voiceURI` entries using the `piper:` prefix.
 */

export const KOKORO_VOICE_PREFIX = 'piper:';

export type KokoroVoiceId =
  | 'en_US-amy-medium'
  | 'en_US-lessac-medium'
  | 'en_GB-alba-medium'
  | 'en_US-ryan-medium';

export interface KokoroVoice {
  id: KokoroVoiceId;
  uri: string;
  name: string;
  subtitle: string;
  lang: 'en-us' | 'en-gb';
  modelPath: string;
}

export const KOKORO_VOICES: readonly KokoroVoice[] = [
  {
    id: 'en_US-amy-medium',
    uri: `${KOKORO_VOICE_PREFIX}en_US-amy-medium`,
    name: 'Amy',
    subtitle: 'Soft US',
    lang: 'en-us',
    modelPath: 'en/en_US/amy/medium/en_US-amy-medium',
  },
  {
    id: 'en_US-lessac-medium',
    uri: `${KOKORO_VOICE_PREFIX}en_US-lessac-medium`,
    name: 'Lessac',
    subtitle: 'Warm US',
    lang: 'en-us',
    modelPath: 'en/en_US/lessac/medium/en_US-lessac-medium',
  },
  {
    id: 'en_GB-alba-medium',
    uri: `${KOKORO_VOICE_PREFIX}en_GB-alba-medium`,
    name: 'Alba',
    subtitle: 'Soft UK',
    lang: 'en-gb',
    modelPath: 'en/en_GB/alba/medium/en_GB-alba-medium',
  },
  {
    id: 'en_US-ryan-medium',
    uri: `${KOKORO_VOICE_PREFIX}en_US-ryan-medium`,
    name: 'Ryan',
    subtitle: 'Calm US',
    lang: 'en-us',
    modelPath: 'en/en_US/ryan/medium/en_US-ryan-medium',
  },
];

export const DEFAULT_KOKORO_VOICE_URI = `${KOKORO_VOICE_PREFIX}en_US-amy-medium`;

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
