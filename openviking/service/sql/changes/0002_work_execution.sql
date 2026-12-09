-- Stop old QueueFS consumers and Task writers before migrating the shared domain.
-- MySQL: apply after 0001_task_store_service_name.sql.
ALTER TABLE ov_tasks_works
    ADD COLUMN delivery_generation BIGINT NOT NULL DEFAULT 0,
    ADD COLUMN delivery_token VARCHAR(255) CHARACTER SET ascii COLLATE ascii_bin NULL;
