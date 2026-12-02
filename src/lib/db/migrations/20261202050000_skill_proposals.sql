-- Migration 20261202050000: skill_proposals — approval queue for skill (and later agent) installs.
--
-- The install routes (/api/skills/install, /api/skills/marketplace/install,
-- /api/skills/skillssh/install) write one row here with status 'pending' instead of
-- registering the skill. The skill is registered only when an operator approves the
-- row from the dashboard. payload holds the exact registry input, so what gets
-- installed is what was reviewed. kind is 'skill' today; 'agent' is reserved for the
-- agent-proposal follow-up. Rows are kept after a decision as an audit trail.

CREATE TABLE IF NOT EXISTS skill_proposals (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL DEFAULT 'skill',
  source TEXT NOT NULL,
  name TEXT NOT NULL,
  version TEXT NOT NULL,
  description TEXT,
  payload TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  requested_by TEXT,
  decided_by TEXT,
  decision_note TEXT,
  installed_skill_id TEXT,
  error TEXT,
  created_at TEXT NOT NULL,
  decided_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_skill_proposals_status_created
  ON skill_proposals(status, created_at);
