import { withTx, type Pool } from '../../db/pool.js';
import { DomainValidationError } from '../../shared/errors.js';
import { defaultVoiceFor, voiceMatchesGender, type Gender } from '../nova/voices.js';
import type { AgentProfileRepository, AgentVersionInput } from './agent-profile.repository.js';

export interface AgentProfileInput {
  name: string;
  gender: Gender;
  voiceId?: string;
  description?: string | null;
  systemPrompt: string;
}

/** Agent profile rules: the voice must match the gender; a new version starts from the latest and changes only what is given. */
export class AgentProfileService {
  constructor(private readonly pool: Pool, private readonly repo: AgentProfileRepository) {}

  async create(input: AgentProfileInput) {
    return withTx(this.pool, (tx) => this.repo.createProfile(tx, resolve(input)));
  }

  /** null when the profile does not exist. */
  async createVersion(profileId: string, patch: Partial<AgentProfileInput>) {
    return withTx(this.pool, async (tx) => {
      const latest = await this.repo.latest(tx, profileId);
      if (!latest) return null;
      const gender = patch.gender ?? latest.gender;
      // Switching gender without naming a voice picks that gender's default voice instead of failing.
      const voiceId = patch.voiceId ?? (gender === latest.gender ? latest.voiceId : undefined);
      return this.repo.createVersion(tx, profileId, resolve({
        name: patch.name ?? latest.name,
        gender,
        voiceId,
        description: patch.description !== undefined ? patch.description : latest.description,
        systemPrompt: patch.systemPrompt ?? latest.systemPrompt,
      }));
    });
  }
}

function resolve(i: AgentProfileInput): AgentVersionInput {
  const voiceId = i.voiceId ?? defaultVoiceFor(i.gender);
  if (!voiceMatchesGender(voiceId, i.gender)) {
    throw new DomainValidationError('voice_gender_mismatch', `voice "${voiceId}" is not a ${i.gender} voice`, { voiceId, gender: i.gender });
  }
  return { name: i.name.trim(), gender: i.gender, voiceId, description: i.description?.trim() || null, systemPrompt: i.systemPrompt };
}
