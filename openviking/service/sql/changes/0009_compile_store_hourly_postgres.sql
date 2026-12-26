-- Apply before upgrading the kernel. Replace ov_compile with the configured table prefix.
ALTER TABLE ov_compile_configs
    ADD COLUMN schedule_interval_hours SMALLINT NULL,
    ADD COLUMN last_task_id VARCHAR(68) COLLATE "C" NULL,
    ADD COLUMN last_task_status VARCHAR(16) COLLATE "C" NULL;

-- Omit any ADD COLUMN clause for an existing run column.
ALTER TABLE ov_compile_runs
    ADD COLUMN token_usage JSONB NULL,
    ADD COLUMN model_id TEXT NULL,
    ADD COLUMN error_code TEXT NULL;
