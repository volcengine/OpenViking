-- Apply before upgrading the kernel. Replace ov_compile with the configured table prefix.
ALTER TABLE `ov_compile_configs`
    MODIFY COLUMN `schedule_frequency` ENUM('daily', 'weekly', 'hourly') NULL,
    ADD COLUMN `schedule_interval_hours` TINYINT UNSIGNED NULL,
    ADD COLUMN `last_task_id` VARCHAR(68) CHARACTER SET ascii COLLATE ascii_bin NULL,
    ADD COLUMN `last_task_status` VARCHAR(16) NULL;

-- If the configuration columns already exist, apply only this statement.
ALTER TABLE `ov_compile_runs`
    ADD COLUMN `token_usage` JSON NULL;
