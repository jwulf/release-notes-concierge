-- Adds the `release_drafts` table (epic #1, sub-issue #2): the persistent shape
-- of a release draft. One row per release being assembled for a target repo as
-- it moves through collect -> draft -> await approval -> publish (with a
-- request-changes -> revise loop).
--
-- Migrations run once, in filename order, tracked in _urban_migrations. This
-- builds on 001_init.sql without altering it.
CREATE TABLE IF NOT EXISTS release_drafts (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  repo       TEXT NOT NULL,
  since_tag  TEXT,
  head       TEXT,
  status     TEXT NOT NULL DEFAULT 'draft',
  notes_md   TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

-- The approval page and workers look drafts up by repo + status.
CREATE INDEX IF NOT EXISTS idx_release_drafts_repo_status
  ON release_drafts (repo, status);
