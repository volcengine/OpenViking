-- Add exclude_patterns to an existing OpenViking MySQL Compile store.
-- Applies to tables created from openviking/service/sql/compile_store_init.sql
-- before exclude globs were introduced. For a custom table prefix, replace
-- ov_compile_configs with {prefix}_configs.
-- MySQL 5.7 cannot add a non-NULL JSON column with a default in one step.

ALTER TABLE `ov_compile_configs`
    ADD COLUMN exclude_patterns JSON NULL AFTER instruction;

UPDATE `ov_compile_configs`
SET exclude_patterns = CAST('[]' AS JSON)
WHERE exclude_patterns IS NULL;

ALTER TABLE `ov_compile_configs`
    MODIFY COLUMN exclude_patterns JSON NOT NULL;
