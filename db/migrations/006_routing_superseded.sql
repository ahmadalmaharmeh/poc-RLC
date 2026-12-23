-- A routing decision can be overtaken before it is used: its tool call ran past the time limit
-- (the model already got a "took too long" answer) or the call ended first. Such a decision is
-- kept for the audit trail but marked 'superseded' so it is never mistaken for a live transfer.
ALTER TABLE call_routing_decisions DROP CONSTRAINT call_routing_decisions_status_check;
ALTER TABLE call_routing_decisions ADD CONSTRAINT call_routing_decisions_status_check
  CHECK (status IN ('decided', 'transferring', 'connected', 'buyer_no_answer', 'failed', 'callback_requested', 'skipped', 'superseded'));
