-- Live-call knowledge answers + buyer routing (rules-driven live transfer).

-- Buyers that a live call can be transferred to. phone_e164 may be NULL (not configured): such a buyer is never transferable.
CREATE TABLE buyers (
  id                      uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name                    text        NOT NULL UNIQUE,
  display_name            text        NOT NULL,            -- how the AI refers to them ("our appeals specialist")
  phone_e164              text        CHECK (phone_e164 IS NULL OR phone_e164 ~ '^\+[1-9][0-9]{6,14}$'),
  timezone                text        NOT NULL DEFAULT 'UTC',
  hours_start             integer     NOT NULL DEFAULT 9  CHECK (hours_start BETWEEN 0 AND 23),
  hours_end               integer     NOT NULL DEFAULT 18 CHECK (hours_end BETWEEN 1 AND 24),
  max_concurrent_transfers integer    NOT NULL DEFAULT 1  CHECK (max_concurrent_transfers >= 1),
  active                  boolean     NOT NULL DEFAULT true,
  created_at              timestamptz NOT NULL DEFAULT now()
);

-- Ordered rules. Lowest priority number is evaluated first; conditions are ANDed, absent condition = wildcard.
CREATE TABLE routing_rules (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name            text        NOT NULL UNIQUE,
  priority        integer     NOT NULL,
  conditions      jsonb       NOT NULL DEFAULT '{}',   -- {intents, rejection_codes, locales, min_income, max_income}
  action          text        NOT NULL DEFAULT 'transfer' CHECK (action IN ('transfer', 'callback', 'handled_by_ai')),
  buyer_id        uuid        REFERENCES buyers(id),
  fallback_action text        NOT NULL DEFAULT 'callback' CHECK (fallback_action IN ('callback', 'handled_by_ai')),
  active          boolean     NOT NULL DEFAULT true,
  created_at      timestamptz NOT NULL DEFAULT now(),
  CHECK (action <> 'transfer' OR buyer_id IS NOT NULL)
);
CREATE INDEX idx_routing_rules_active ON routing_rules (active, priority);

-- Approved answers the AI may give. The model never answers policy questions from its own memory.
CREATE TABLE knowledge_articles (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  topic       text        NOT NULL,
  title       text        NOT NULL,
  keywords    text[]      NOT NULL DEFAULT '{}',
  answer      text        NOT NULL,                  -- may contain {{required_monthly_income}} etc., filled from the lead's data
  approved    boolean     NOT NULL DEFAULT true,
  version     integer     NOT NULL DEFAULT 1,
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (topic, version)
);

-- Every routing decision with its full evaluation trace (audit + debugging + analytics).
CREATE TABLE call_routing_decisions (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  call_session_id  uuid        NOT NULL REFERENCES call_sessions(id),
  lead_id          uuid        NOT NULL REFERENCES leads(id),
  intent           text        NOT NULL,
  reason           text,
  rule_id          uuid        REFERENCES routing_rules(id),
  buyer_id         uuid        REFERENCES buyers(id),
  action           text        NOT NULL CHECK (action IN ('transfer', 'callback', 'handled_by_ai')),
  status           text        NOT NULL DEFAULT 'decided'
                   CHECK (status IN ('decided', 'transferring', 'connected', 'buyer_no_answer', 'failed', 'callback_requested', 'skipped')),
  reasons          jsonb       NOT NULL DEFAULT '[]',
  trace            jsonb       NOT NULL DEFAULT '[]',
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX idx_routing_decisions_call ON call_routing_decisions (call_session_id, created_at);
CREATE INDEX idx_routing_decisions_buyer_active ON call_routing_decisions (buyer_id, status) WHERE status = 'transferring';
