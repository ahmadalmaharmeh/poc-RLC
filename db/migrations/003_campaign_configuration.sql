-- Campaign configuration: its own prompt (agent profile version), its own knowledge selection, and its caller ID strategy.

-- ---------------------------------------------------------------------------
-- Caller IDs the platform may dial from (Twilio numbers or verified caller IDs).
-- region = state / province / governorate the number is local to (e.g. 'CA', 'TX', 'Amman'); used by local presence.
-- ---------------------------------------------------------------------------
CREATE TABLE phone_numbers (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  e164        text        NOT NULL UNIQUE CHECK (e164 ~ '^\+[1-9][0-9]{6,14}$'),
  label       text        NOT NULL,
  country     text        CHECK (country IS NULL OR country ~ '^[A-Z]{2}$'),   -- ISO 3166-1 alpha-2
  region      text,
  active      boolean     NOT NULL DEFAULT true,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX idx_phone_numbers_region ON phone_numbers (upper(region)) WHERE active;

-- The lead's state / region (local presence matches it against phone_numbers.region) and country.
ALTER TABLE leads ADD COLUMN region text;
ALTER TABLE leads ADD COLUMN country text CHECK (country IS NULL OR country ~ '^[A-Z]{2}$');

-- fixed: always dial from caller_number_id (or the platform default TWILIO_FROM_NUMBER when NULL).
-- local_presence: per lead, pick the active number in the lead's region, else the closest number by area code,
--                 else caller_number_id, else the platform default.
ALTER TABLE call_batches ADD COLUMN caller_id_mode   text NOT NULL DEFAULT 'fixed' CHECK (caller_id_mode IN ('fixed', 'local_presence'));
ALTER TABLE call_batches ADD COLUMN caller_number_id uuid REFERENCES phone_numbers(id);
-- all: the live library (latest approved version of every topic). selected: ONLY the article versions linked below.
ALTER TABLE call_batches ADD COLUMN knowledge_scope  text NOT NULL DEFAULT 'all' CHECK (knowledge_scope IN ('all', 'selected'));

-- Pinned article versions a 'selected' campaign may answer from (exact versions: publishing a new version of a topic
-- does not silently change what a running campaign says, same as agent profile versions).
CREATE TABLE campaign_knowledge_articles (
  campaign_id  uuid NOT NULL REFERENCES call_batches(id) ON DELETE CASCADE,
  article_id   uuid NOT NULL REFERENCES knowledge_articles(id),
  PRIMARY KEY (campaign_id, article_id)
);

-- Articles written while creating a campaign belong to it: they never change what OTHER campaigns say.
-- NULL = shared library article.
ALTER TABLE knowledge_articles ADD COLUMN campaign_id uuid REFERENCES call_batches(id) ON DELETE CASCADE;
CREATE INDEX idx_knowledge_articles_campaign ON knowledge_articles (campaign_id) WHERE campaign_id IS NOT NULL;

-- Which number a call was actually placed from (audit + the transfer reuses it as caller ID).
ALTER TABLE call_sessions ADD COLUMN caller_number text;
