-- Agent profiles get a stable identity, and every immutable version carries who the agent IS:
-- name, gender and voice, next to its persona prompt. Campaigns keep their own instructions, separate from the persona.

CREATE TABLE agent_profiles (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at  timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE agent_profile_versions
  ADD COLUMN profile_id  uuid REFERENCES agent_profiles(id),
  ADD COLUMN gender      text,
  ADD COLUMN description text;

-- Versions were grouped by name; a profile is now its own row, so names may repeat (two "Adam"s with different jobs).
ALTER TABLE agent_profile_versions DROP CONSTRAINT agent_profile_versions_name_version_key;

-- Backfill: each legacy family (same name) becomes one profile.
DO $$
DECLARE fam record; pid uuid;
BEGIN
  FOR fam IN SELECT DISTINCT name FROM agent_profile_versions WHERE profile_id IS NULL LOOP
    INSERT INTO agent_profiles DEFAULT VALUES RETURNING id INTO pid;
    UPDATE agent_profile_versions SET profile_id = pid WHERE name = fam.name AND profile_id IS NULL;
  END LOOP;
END $$;

-- Legacy versions: the old family name becomes the description, the persona name is taken from "You are <Name>, ..."
-- when the prompt starts that way. Calls always used the configured voice (default matthew, male), so record exactly that.
UPDATE agent_profile_versions
   SET description = name,
       name        = COALESCE(substring(system_prompt from '^You are ([A-Z][A-Za-z''-]{1,30})\M'), name),
       gender      = 'male',
       voice_id    = 'matthew'
 WHERE gender IS NULL;

ALTER TABLE agent_profile_versions
  ALTER COLUMN profile_id SET NOT NULL,
  ALTER COLUMN gender SET NOT NULL,
  ALTER COLUMN voice_id DROP DEFAULT,
  ADD CONSTRAINT agent_profile_versions_gender_check CHECK (gender IN ('male', 'female')),
  ADD CONSTRAINT agent_profile_versions_profile_version_key UNIQUE (profile_id, version);

-- Campaign-specific instructions (goal, script, offer), layered on top of the agent's persona. NULL = none.
ALTER TABLE call_batches ADD COLUMN instructions text;
