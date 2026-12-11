-- Stop old consumers and writers before enabling execution fencing.
ALTER TABLE ov_tasks_works
    ADD COLUMN delivery_generation BIGINT NOT NULL DEFAULT 0,
    ADD COLUMN delivery_token VARCHAR(255) COLLATE "C";
