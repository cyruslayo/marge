/**
 * Curated soft-reading Kokoro-82M voices shipped from Hugging Face
 * (`onnx-community/Kokoro-82M-v1.0-ONNX`).
 *
 * Neural voices share the `marge:read-aloud-voice` localStorage key with
 * system `SpeechSynthesisVoice.voiceURI` entries using the `kokoro:` prefix.
 */

export const KOKORO_VOICE_PREFIX = 'kokoro:';

export type KokoroVoiceId =
  | 'af_heart'
  | 'af_nicole'
  | 'af_bella'
  | 'bf_emma'
  | 'am_michael'
  | 'bm_george';

export interface KokoroVoice {
  id: KokoroVoiceId;
  uri: string;
  name: string;
  subtitle: string;
  lang: 'en-us' | 'en-gb';
}

export const KOKORO_VOICES: readonly KokoroVoice[] = [
  {
    id: 'af_heart',
    uri: `${KOKORO_VOICE_PREFIX}af_heart`,
    name: 'Heart',
    subtitle: 'Soft US',
    lang: 'en-us',
  },
  {
    id: 'af_nicole',
    uri: `${KOKORO_VOICE_PREFIX}af_nicole`,
    name: 'Nicole',
    subtitle: 'Whisper US',
    lang: 'en-us',
  },
  {
    id: 'af_bella',
    uri: `${KOKORO_VOICE_PREFIX}af_bella`,
    name: 'Bella',
    subtitle: 'Warm US',
    lang: 'en-us',
  },
  {
    id: 'bf_emma',
    uri: `${KOKORO_VOICE_PREFIX}bf_emma`,
    name: 'Emma',
    subtitle: 'Calm UK',
    lang: 'en-gb',
  },
  {
    id: 'am_michael',
    uri: `${KOKORO_VOICE_PREFIX}am_michael`,
    name: 'Michael',
    subtitle: 'Warm US',
    lang: 'en-us',
  },
  {
    id: 'bm_george',
    uri: `${KOKORO_VOICE_PREFIX}bm_george`,
    name: 'George',
    subtitle: 'Calm UK',
    lang: 'en-gb',
  },
];

export const DEFAULT_KOKORO_VOICE_URI = `${KOKORO_VOICE_PREFIX}af_heart`;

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
