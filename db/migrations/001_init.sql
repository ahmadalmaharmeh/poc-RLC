-- AI Rejected Leads Calling — initial schema.
-- All timestamps are timestamptz (stored UTC). The four state dimensions are kept in separate columns/tables:
--   call status (call_sessions.status), recording status (call_recordings.status),
--   analysis status (call_analysis.processing_status), qualification outcome (lead_qualification_results.qualification_status).

-- ---------------------------------------------------------------------------
-- Stand-ins for entities that already exist in the host platform.
-- In the real system replace with the existing lead service via LeadRepository.
-- ---------------------------------------------------------------------------
CREATE TABLE agent_profile_versions (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name          text        NOT NULL,
  version       integer     NOT NULL,
  system_prompt text        NOT NULL,   -- template with {{placeholders}}
  voice_id      text        NOT NULL DEFAULT 'tiffany',
  is_active     boolean     NOT NULL DEFAULT true,
  created_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (name, version)
);

CREATE TABLE leads (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  buyer_id            uuid,
  first_name          text        NOT NULL,
  full_name           text        NOT NULL,
  phone_e164          text        NOT NULL CHECK (phone_e164 ~ '^\+[1-9][0-9]{6,14}$'),
  locale              text        NOT NULL DEFAULT 'en-US',
  timezone            text        NOT NULL DEFAULT 'UTC',
  rejection_code      text        NOT NULL,              -- drives the qualification rule
  rejection_reason    text        NOT NULL,
  rejection_criteria  jsonb       NOT NULL DEFAULT '{}', -- e.g. {"required_monthly_income": 1500}
  reported_data       jsonb       NOT NULL DEFAULT '{}', -- e.g. {"monthly_income": 1200}
  status              text        NOT NULL DEFAULT 'rejected',
  do_not_call         boolean     NOT NULL DEFAULT false,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------------
-- Calling domain
-- ---------------------------------------------------------------------------
CREATE TABLE call_batches (
  id                        uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name                      text        NOT NULL,
  created_by                text        NOT NULL,
  agent_profile_version_id  uuid        NOT NULL REFERENCES agent_profile_versions(id),
  status                    text        NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused', 'completed', 'cancelled')),
  policy_json               jsonb       NOT NULL,
  created_at                timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE call_queue_items (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  batch_id            uuid        NOT NULL REFERENCES call_batches(id),
  lead_id             uuid        NOT NULL REFERENCES leads(id),
  buyer_id            uuid,
  status              text        NOT NULL DEFAULT 'pending'
                      CHECK (status IN ('pending', 'claimed', 'calling', 'awaiting_analysis', 'completed', 'exhausted', 'manual_review', 'cancelled')),
  attempts            integer     NOT NULL DEFAULT 0,
  next_attempt_at_utc timestamptz NOT NULL DEFAULT now(),
  last_outcome        text,
  locked_by           text,
  locked_until        timestamptz,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  UNIQUE (batch_id, lead_id)
);
CREATE INDEX idx_queue_due ON call_queue_items (status, next_attempt_at_utc);

CREATE TABLE call_sessions (
  id                     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  queue_item_id          uuid        NOT NULL REFERENCES call_queue_items(id),
  lead_id                uuid        NOT NULL REFERENCES leads(id),
  attempt_number         integer     NOT NULL,
  twilio_call_sid        text,
  twilio_stream_sid      text,
  nova_session_id        text,
  status                 text        NOT NULL DEFAULT 'initiated'
                         CHECK (status IN ('initiated', 'ringing', 'in_progress', 'completed', 'no_answer', 'busy', 'failed', 'cancelled')),
  recording_enabled      boolean     NOT NULL DEFAULT false,
  transcript_status      text        NOT NULL DEFAULT 'open' CHECK (transcript_status IN ('open', 'complete', 'incomplete')),
  collected_information  jsonb       NOT NULL DEFAULT '{}',
  started_at             timestamptz,           -- call answered
  ended_at               timestamptz,
  duration_seconds       integer,
  termination_reason     text,
  stream_closed_at       timestamptz,
  finalized_at           timestamptz,           -- set exactly once by CallFinalizer
  created_at             timestamptz NOT NULL DEFAULT now(),
  updated_at             timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX uq_call_sessions_sid ON call_sessions (twilio_call_sid) WHERE twilio_call_sid IS NOT NULL;
CREATE INDEX idx_call_sessions_lead ON call_sessions (lead_id, created_at);
CREATE INDEX idx_call_sessions_unfinalized ON call_sessions (updated_at) WHERE finalized_at IS NULL;

CREATE TABLE call_transcripts (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  call_session_id   uuid        NOT NULL REFERENCES call_sessions(id),
  sequence_number   integer     NOT NULL,
  speaker           text        NOT NULL CHECK (speaker IN ('USER', 'ASSISTANT')),
  message           text        NOT NULL,
  generation_stage  text        NOT NULL DEFAULT 'FINAL',
  occurred_at_utc   timestamptz NOT NULL,
  created_at        timestamptz NOT NULL DEFAULT now(),
  UNIQUE (call_session_id, sequence_number)
);

CREATE TABLE call_recordings (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  call_session_id      uuid        NOT NULL REFERENCES call_sessions(id),
  twilio_recording_sid text        NOT NULL UNIQUE,
  source_url           text,
  s3_bucket            text,
  s3_key               text,
  content_type         text,
  duration_seconds     integer,
  status               text        NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'stored', 'failed')),
  attempts             integer     NOT NULL DEFAULT 0,
  error_message        text,
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE call_analysis (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  call_session_id   uuid        NOT NULL REFERENCES call_sessions(id),
  analysis_version  integer     NOT NULL DEFAULT 1,       -- idempotency key = (call_session_id, analysis_version)
  model_id          text,
  prompt_version    text,
  analysis_json     jsonb,                                -- raw, validated model output (never the final decision)
  validation_flags  jsonb       NOT NULL DEFAULT '[]',
  processing_status text        NOT NULL DEFAULT 'pending'
                    CHECK (processing_status IN ('pending', 'processing', 'completed', 'retrying', 'failed')),
  attempts          integer     NOT NULL DEFAULT 0,
  started_at        timestamptz,                          -- processing lease start
  enqueued_at       timestamptz,                          -- last SQS publish (outbox-style)
  error_message     text,
  analyzed_at       timestamptz,
  created_at        timestamptz NOT NULL DEFAULT now(),
  UNIQUE (call_session_id, analysis_version)
);
CREATE INDEX idx_call_analysis_status ON call_analysis (processing_status, created_at);

CREATE TABLE lead_qualification_results (
  id                       uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  call_session_id          uuid        NOT NULL UNIQUE REFERENCES call_sessions(id),
  lead_id                  uuid        NOT NULL REFERENCES leads(id),
  qualification_status     text        NOT NULL
                           CHECK (qualification_status IN ('potentially_qualified', 'still_rejected', 'follow_up_required', 'requires_verification', 'not_interested', 'insufficient_information')),
  rejection_reason_resolved boolean    NOT NULL,
  verification_required    boolean     NOT NULL,
  next_action              text        NOT NULL,
  decision_metadata        jsonb       NOT NULL DEFAULT '{}',   -- rule id, inputs, model recommendation vs decision
  created_at               timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE follow_up_jobs (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  lead_id          uuid        NOT NULL REFERENCES leads(id),
  call_session_id  uuid        NOT NULL UNIQUE REFERENCES call_sessions(id),  -- at most one follow-up per call
  kind             text        NOT NULL,
  due_at           timestamptz NOT NULL,
  status           text        NOT NULL DEFAULT 'scheduled' CHECK (status IN ('scheduled', 'done', 'cancelled')),
  created_at       timestamptz NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------------
-- Cross-cutting
-- ---------------------------------------------------------------------------
-- Webhook de-duplication: a provider event is processed at most once.
CREATE TABLE webhook_events (
  provider     text        NOT NULL,
  event_key    text        NOT NULL,
  received_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (provider, event_key)
);

-- Append-only audit trail for every state change that matters.
CREATE TABLE audit_events (
  id               bigserial PRIMARY KEY,
  lead_id          uuid,
  call_session_id  uuid,
  event_type       text        NOT NULL,
  payload          jsonb       NOT NULL DEFAULT '{}',
  created_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX idx_audit_call ON audit_events (call_session_id, created_at);
