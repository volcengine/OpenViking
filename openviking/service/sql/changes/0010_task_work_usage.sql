-- For a custom Task table prefix, replace ov_tasks consistently.
ALTER TABLE `ov_tasks_works` ADD COLUMN token_usage JSON NULL;
