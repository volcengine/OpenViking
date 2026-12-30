-- Apply after 0001_task_store_service_name.sql. Replace ov_tasks for a custom prefix.
ALTER TABLE `ov_tasks`
    ADD COLUMN watch_task_id VARCHAR(255) CHARACTER SET ascii COLLATE ascii_bin NULL,
    ADD KEY ix_ov_tasks_watch_created (service_name, watch_task_id, created_at, task_id);
