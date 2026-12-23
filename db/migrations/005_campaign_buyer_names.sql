-- What the AI calls each buyer (transfer target) in ONE campaign, e.g. "our mortgage specialist" instead of the
-- buyer's default display name. Buyers and routing stay global; only the spoken name changes, and only when set.
CREATE TABLE campaign_buyer_names (
  campaign_id   uuid NOT NULL REFERENCES call_batches(id) ON DELETE CASCADE,
  buyer_id      uuid NOT NULL REFERENCES buyers(id) ON DELETE CASCADE,
  display_name  text NOT NULL CHECK (length(btrim(display_name)) BETWEEN 1 AND 120),
  PRIMARY KEY (campaign_id, buyer_id)
);
