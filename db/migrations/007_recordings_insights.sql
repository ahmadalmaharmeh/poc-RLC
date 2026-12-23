-- Call recordings in S3/MinIO (Temporal-archived) + AI call insights (summary, sentiment, scorecard, evidence).

-- When Twilio started recording: lets the UI line transcript turns up with the audio timeline.
ALTER TABLE call_recordings
  ADD COLUMN IF NOT EXISTS started_at   timestamptz,
  ADD COLUMN IF NOT EXISTS channels     integer,
  ADD COLUMN IF NOT EXISTS size_bytes   bigint,
  ADD COLUMN IF NOT EXISTS stored_at    timestamptz;

CREATE INDEX IF NOT EXISTS call_recordings_session_idx ON call_recordings (call_session_id, created_at DESC);

-- One row per call. Re-analysis overwrites it in place (attempts / analyzed_at record the history).
-- Never feeds lead or queue decisions: insights are read-only intelligence for operators.
CREATE TABLE IF NOT EXISTS call_insights (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  call_session_id  uuid        NOT NULL UNIQUE REFERENCES call_sessions(id),
  status           text        NOT NULL DEFAULT 'pending'
                   CHECK (status IN ('pending', 'processing', 'completed', 'skipped', 'failed')),
  model_id         text,
  prompt_version   text,
  headline         text,
  summary          text,
  sentiment        text CHECK (sentiment IS NULL OR sentiment IN ('positive', 'neutral', 'negative', 'mixed')),
  overall_score    numeric(3, 1),
  insights         jsonb,                     -- validated structured output (see insights.schema.ts)
  validation_flags jsonb       NOT NULL DEFAULT '[]',
  skip_reason      text,
  attempts         integer     NOT NULL DEFAULT 0,
  error_message    text,
  input_tokens     integer,
  output_tokens    integer,
  latency_ms       integer,
  analyzed_at      timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS call_insights_status_idx ON call_insights (status);
