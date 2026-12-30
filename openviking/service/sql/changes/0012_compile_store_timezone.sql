-- Apply before upgrading the kernel. Replace ov_compile with the configured table prefix.
ALTER TABLE `ov_compile_configs`
    ADD COLUMN `schedule_timezone` VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NULL;
