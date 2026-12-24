-- Apply before upgrading the kernel. Replace ov_compile with the configured table prefix.
ALTER TABLE ov_compile_configs
    ADD COLUMN schedule_interval_hours SMALLINT NULL;
