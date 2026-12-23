import type { Db } from '../../db/pool.js';
import type { Gender } from '../nova/voices.js';

/**
 * Agent profiles: a stable identity (agent_profiles) with immutable versions (agent_profile_versions).
 * A version is everything that defines WHO is calling: name, gender, voice and persona prompt.
 * Campaigns pin a version, so editing a profile never changes a running campaign behind its back.
 */
export interface AgentProfileVersion {
  id: string;
  profileId: string;
  version: number;
  name: string;
  gender: Gender;
  voiceId: string;
  description: string | null;
  systemPrompt: string;
  isActive: boolean;
  latest: boolean;
  createdAt: string;
}
/** What the call runtime needs from a version. */
export type AgentProfileSnapshot = Pick<AgentProfileVersion, 'id' | 'name' | 'gender' | 'voiceId' | 'systemPrompt'>;

export interface AgentVersionInput {
  name: string;
  gender: Gender;
  voiceId: string;
  description: string | null;
  systemPrompt: string;
}

type R = Record<string, any>;
const toVersion = (r: R): AgentProfileVersion => ({
  id: r.id, profileId: r.profile_id, version: r.version, name: r.name, gender: r.gender, voiceId: r.voice_id,
  description: r.description ?? null, systemPrompt: r.system_prompt, isActive: r.is_active, latest: r.latest,
  createdAt: new Date(r.created_at).toISOString(),
});
const SELECT = `
  SELECT v.*, v.version = max(v.version) OVER (PARTITION BY v.profile_id) AS latest
    FROM agent_profile_versions v`;

export class AgentProfileRepository {
  async list(db: Db, p: { profileId?: string } = {}): Promise<AgentProfileVersion[]> {
    const { rows } = await db.query(
      `SELECT * FROM (${SELECT} WHERE $1::uuid IS NULL OR v.profile_id = $1) x ORDER BY lower(name), profile_id, version DESC`,
      [p.profileId ?? null],
    );
    return rows.map(toVersion);
  }

  async get(db: Db, versionId: string): Promise<AgentProfileVersion | null> {
    const { rows } = await db.query(
      `SELECT * FROM (${SELECT} WHERE v.profile_id = (SELECT profile_id FROM agent_profile_versions WHERE id = $1)) x WHERE id = $1`,
      [versionId],
    );
    return rows[0] ? toVersion(rows[0]) : null;
  }

  async latest(db: Db, profileId: string): Promise<AgentProfileVersion | null> {
    const versions = await this.list(db, { profileId });
    return versions[0] ?? null;
  }

  async snapshot(db: Db, versionId: string): Promise<AgentProfileSnapshot | null> {
    const { rows } = await db.query(`SELECT id, name, gender, voice_id, system_prompt FROM agent_profile_versions WHERE id = $1`, [versionId]);
    const r = rows[0];
    return r ? { id: r.id, name: r.name, gender: r.gender, voiceId: r.voice_id, systemPrompt: r.system_prompt } : null;
  }

  /** A new profile with its first version. */
  async createProfile(db: Db, v: AgentVersionInput): Promise<AgentProfileVersion> {
    const { rows } = await db.query<{ id: string }>(`INSERT INTO agent_profiles DEFAULT VALUES RETURNING id`);
    return this.createVersion(db, rows[0]!.id, v);
  }

  /** The next version of a profile; the profile row is locked so concurrent edits get distinct version numbers. */
  async createVersion(db: Db, profileId: string, v: AgentVersionInput): Promise<AgentProfileVersion> {
    await db.query(`SELECT 1 FROM agent_profiles WHERE id = $1 FOR UPDATE`, [profileId]);
    const { rows } = await db.query<{ id: string }>(
      `INSERT INTO agent_profile_versions (profile_id, version, name, gender, voice_id, description, system_prompt)
       VALUES ($1, (SELECT COALESCE(max(version), 0) + 1 FROM agent_profile_versions WHERE profile_id = $1), $2, $3, $4, $5, $6)
       RETURNING id`,
      [profileId, v.name, v.gender, v.voiceId, v.description, v.systemPrompt],
    );
    return (await this.get(db, rows[0]!.id))!;
  }

  /** Campaigns per version, for "used by" in the console. */
  async usage(db: Db): Promise<{ versionId: string; campaignId: string; campaignName: string; status: string }[]> {
    const { rows } = await db.query(
      `SELECT agent_profile_version_id AS version_id, id AS campaign_id, name AS campaign_name, status FROM call_batches ORDER BY created_at DESC`,
    );
    return rows.map((r) => ({ versionId: r.version_id, campaignId: r.campaign_id, campaignName: r.campaign_name, status: r.status }));
  }
}
