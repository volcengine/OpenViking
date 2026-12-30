-- Upgrade an existing PostgreSQL Task Store. Replace ov_tasks for a custom prefix.
BEGIN;
ALTER TABLE ov_tasks ADD COLUMN watch_task_id VARCHAR(255) COLLATE "C";
CREATE INDEX ix_ov_tasks_watch_created ON ov_tasks (service_name, watch_task_id, created_at, task_id);
COMMIT;
