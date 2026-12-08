CREATE TABLE api_keys (
  id          bigserial PRIMARY KEY,
  name        text NOT NULL,
  key_hash    char(64) NOT NULL UNIQUE,
  created_at  timestamptz NOT NULL DEFAULT now(),
  revoked_at  timestamptz
);

-- One multi-step agent run. `state` is the reducer's output after the last event, kept so appends validate
-- without replaying the log; the log in run_events stays the source of truth (replay recomputes from it).
CREATE TABLE runs (
  id                 bigserial PRIMARY KEY,
  api_key_id         bigint NOT NULL REFERENCES api_keys(id),
  title              text NOT NULL,
  agent              text NOT NULL,
  status             text NOT NULL CHECK (status IN ('running', 'waiting_approval', 'completed', 'failed', 'cancelled')),
  state              jsonb NOT NULL,
  last_seq           int NOT NULL DEFAULT 0,
  last_hash          char(64) NOT NULL,
  pending_approvals  int NOT NULL DEFAULT 0,
  waiting_since      timestamptz,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX runs_owner_idx ON runs (api_key_id, id DESC);
CREATE INDEX runs_owner_status_idx ON runs (api_key_id, status, id DESC);
CREATE INDEX runs_waiting_idx ON runs (waiting_since) WHERE pending_approvals > 0;

-- Append-only event log. Each row's hash covers the previous row's hash, so any edit or deletion breaks the chain.
-- client_id lets an agent resend a batch after a timeout without duplicating events.
CREATE TABLE run_events (
  run_id      bigint NOT NULL REFERENCES runs(id),
  seq         int NOT NULL,
  type        text NOT NULL,
  actor       text NOT NULL CHECK (actor IN ('agent', 'human')),
  data        jsonb NOT NULL,
  client_id   text,
  created_at  timestamptz NOT NULL,
  prev_hash   char(64) NOT NULL,
  hash        char(64) NOT NULL,
  PRIMARY KEY (run_id, seq),
  UNIQUE (run_id, client_id)
);

-- Stored responses for Idempotency-Key retries on create endpoints; rows older than 24 h are replaced on reuse.
CREATE TABLE idempotency_keys (
  api_key_id    bigint NOT NULL REFERENCES api_keys(id),
  key           text NOT NULL,
  request_hash  char(64) NOT NULL,
  status_code   int,
  response      jsonb,
  created_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (api_key_id, key)
);
CREATE INDEX idempotency_keys_created_idx ON idempotency_keys (created_at);
