/**
 * Nova Sonic voices an agent profile may use. One list, used by validation, the API and the console.
 * Add a voice here (with its gender) once it is verified on the configured model.
 */
export const GENDERS = ['male', 'female'] as const;
export type Gender = (typeof GENDERS)[number];

/**
 * English voices of Nova 2 Sonic (https://docs.aws.amazon.com/nova/latest/nova2-userguide/sonic-language-support.html).
 * The product calls in English only, so the other languages' voices are deliberately not offered.
 */
export const VOICES = [
  { id: 'matthew', gender: 'male', label: 'Matthew', accent: 'American English' },
  { id: 'arjun', gender: 'male', label: 'Arjun', accent: 'Indian English' },
  { id: 'tiffany', gender: 'female', label: 'Tiffany', accent: 'American English' },
  { id: 'amy', gender: 'female', label: 'Amy', accent: 'British English' },
  { id: 'olivia', gender: 'female', label: 'Olivia', accent: 'Australian English' },
  { id: 'kiara', gender: 'female', label: 'Kiara', accent: 'Indian English' },
] as const satisfies readonly { id: string; gender: Gender; label: string; accent: string }[];
export type VoiceId = (typeof VOICES)[number]['id'];
export const VOICE_IDS = VOICES.map((v) => v.id) as [VoiceId, ...VoiceId[]];

export const defaultVoiceFor = (gender: Gender): VoiceId => VOICES.find((v) => v.gender === gender)!.id;
export const voiceMatchesGender = (voiceId: string, gender: Gender) => VOICES.some((v) => v.id === voiceId && v.gender === gender);
