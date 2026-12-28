-- Add exclude_patterns to an existing OpenViking Postgres Compile store.
-- Applies to tables created from openviking/service/sql/compile_store_postgres_init.sql
-- before exclude globs were introduced. For a custom table prefix, replace
-- ov_compile_configs with {prefix}_configs.

ALTER TABLE ov_compile_configs
    ADD COLUMN exclude_patterns JSONB NOT NULL DEFAULT '[]'::jsonb;
