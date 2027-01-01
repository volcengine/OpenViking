-- For a custom Task table prefix, replace ov_tasks consistently.
ALTER TABLE ov_tasks_works ADD COLUMN IF NOT EXISTS token_usage JSONB NULL;
