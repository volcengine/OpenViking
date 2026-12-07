-- User authorization metadata: at most ten canonical file URIs as JSON.
-- Apply before starting an upgraded MySQL or PostgreSQL account-store runtime.
ALTER TABLE ov_accounts_users ADD COLUMN frozen_files TEXT;
