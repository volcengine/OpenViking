-- Apply before upgrading the kernel. Replace ov_compile with the configured table prefix.
ALTER TABLE `ov_compile_configs`
    MODIFY COLUMN `schedule_frequency` ENUM('daily', 'weekly', 'hourly') NULL,
    ADD COLUMN `schedule_interval_hours` TINYINT UNSIGNED NULL;
