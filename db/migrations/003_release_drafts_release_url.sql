-- Adds the `release_url` column to `release_drafts` (epic #1, QA1 finding on #2).
--
-- The publish step (workers/publish.ts) persists the created GitHub Release URL
-- back onto the draft row when it flips status to `published`, and the approval
-- page (pages/home.page.json) renders it as the detail `linkField`. The original
-- #2 shape (002_release_drafts.sql) never declared the column, so at runtime the
-- publish UPDATE failed with "no such column: release_url" and the release URL
-- was silently lost. This append-only migration closes that gap without altering
-- 002 (migrations run once, in filename order, tracked in _urban_migrations).
ALTER TABLE release_drafts ADD COLUMN release_url TEXT;
