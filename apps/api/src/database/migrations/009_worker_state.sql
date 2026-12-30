CREATE TABLE IF NOT EXISTS worker_usage (
  bucket TEXT PRIMARY KEY,
  used BIGINT NOT NULL CHECK (used >= 0)
);

CREATE TABLE IF NOT EXISTS worker_state (
  singleton BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (singleton),
  pending_run TEXT,
  previous_deployment TEXT
);

INSERT INTO worker_state (singleton) VALUES (TRUE)
ON CONFLICT (singleton) DO NOTHING;
