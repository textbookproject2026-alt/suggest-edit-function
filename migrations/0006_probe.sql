-- The uptime probe (worker/probe.mjs): its last run, for /api/health, and the alert's
-- state. One row.
CREATE TABLE IF NOT EXISTS probe (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  at INTEGER NOT NULL,              -- when the run started
  ok INTEGER NOT NULL,              -- 1: every step answered under the threshold, without an error
  ms INTEGER NOT NULL,              -- the whole run
  steps TEXT NOT NULL,              -- JSON { me: { ms, status }, books, chapter, portal, book }
  bad_runs INTEGER NOT NULL DEFAULT 0,  -- bad runs in a row
  alerted_at INTEGER,               -- the last "slow or failing" email
  alert_open INTEGER NOT NULL DEFAULT 0 -- 1: that email went and no "back to normal" yet
);
