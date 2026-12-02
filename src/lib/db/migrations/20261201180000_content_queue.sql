-- Migration: content_queue
-- Version:   20261201180000 (UTC YYYYMMDDHHMMSS; creation order, not merge order)
-- Created by `npm run db:new-migration`. Guide: docs/ops/DATABASE_GUIDE.md
--
-- Rules:
--   * Idempotent DDL: CREATE TABLE IF NOT EXISTS, CREATE INDEX IF NOT EXISTS,
--     DROP ... IF EXISTS, INSERT OR IGNORE. The runner wraps the file in a transaction.
--   * Do not depend on a migration with a NEWER timestamp: files apply in timestamp
--     order (old 001-241 first, then date-named ones, then ee- ones), so a
--     dependency on a newer file breaks fresh databases.
--   * Regenerate the name only while the migration is not merged. Once merged,
--     never rename or delete it (databases that applied it would run it again):
--     create a new migration instead.
--   * Before opening the PR run: npm run test:migrations:fresh
--     and npm run check:migration-numbering

-- Content queue: web pages and videos waiting to be fetched (web-fetch providers) or
-- described (Video Bridge) and written into memory. Owned by src/lib/db/contentQueue.ts.
CREATE TABLE IF NOT EXISTS content_queue (
  id TEXT PRIMARY KEY,
  source_url TEXT NOT NULL,
  url_hash TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('web', 'video')),
  status TEXT NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued', 'processing', 'done', 'failed', 'cancelled')),
  priority INTEGER NOT NULL DEFAULT 0,
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 3,
  focus_hint TEXT,
  result_memory_id TEXT,
  error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  started_at TEXT,
  finished_at TEXT
);

-- One active (queued/processing) entry per URL; finished entries may repeat.
CREATE UNIQUE INDEX IF NOT EXISTS idx_content_queue_active_url
  ON content_queue (url_hash) WHERE status IN ('queued', 'processing');

CREATE INDEX IF NOT EXISTS idx_content_queue_status_order
  ON content_queue (status, priority DESC, created_at);
