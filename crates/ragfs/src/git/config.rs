//! Git module config types loaded from the [git] section of the binding TOML.

use serde::Deserialize;

#[derive(Debug, Clone, Deserialize)]
pub struct GitConfig {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default = "default_backend")]
    pub backend: String,
    #[serde(default = "default_branch")]
    pub default_branch: String,
    #[serde(default = "default_author_name")]
    pub author_name: String,
    #[serde(default = "default_author_email")]
    pub author_email: String,

    #[serde(default)]
    pub local: Option<GitLocalConfig>,
    #[serde(default)]
    pub s3: Option<GitS3ConfigPy>,

    #[serde(default)]
    pub tuning: GitTuningConfig,
    /// Snapshot feature configuration.
    #[serde(default)]
    pub snapshot: GitSnapshotConfig,
}

#[derive(Debug, Clone, Deserialize)]
pub struct GitLocalConfig {
    pub base_dir: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct GitS3ConfigPy {
    pub bucket: String,
    #[serde(default = "default_s3_prefix")]
    pub prefix: String,
    pub region: String,
    #[serde(default)]
    pub endpoint: String,
    #[serde(default)]
    pub access_key: Option<String>,
    #[serde(default)]
    pub secret_key: Option<String>,
    #[serde(default = "default_cas_mode")]
    pub cas_mode: String,
    #[serde(default)]
    pub redis_lock_url: Option<String>,
    #[serde(default = "default_true")]
    pub use_path_style: bool,
}

#[derive(Debug, Clone, Deserialize)]
pub struct GitTuningConfig {
    /// Enable Fast Path 1: skip read+SHA-1 for files whose `(size, mtime_ns)`
    /// match the previous commit's persisted index. Defaults to `true`; set
    /// to `false` to force the slow path on every commit (useful for tests
    /// and for environments with unreliable mtimes).
    #[serde(default = "default_true")]
    pub commit_index_enabled: bool,
    /// Enable Fast Path 3: on the commit slow path, run an `exists()` precheck
    /// before compressing and putting a blob, skipping the write when the
    /// object already exists. Defaults to `true`. `put` is idempotent, so this
    /// only affects backend call counts, never commit results.
    #[serde(default = "default_true")]
    pub blob_exists_precheck_enabled: bool,
}

/// Snapshot feature configuration.
#[derive(Debug, Clone, Deserialize)]
pub struct GitSnapshotConfig {
    #[serde(default)]
    /// Physical snapshot reclamation settings.
    pub gc: GitGcConfig,
    /// Path-filtered log acceleration settings.
    #[serde(default)]
    pub log: GitSnapshotLogConfig,
}

/// Shortest grace period accepted by any collector.
pub(crate) const MIN_GC_GRACE_SECONDS: u64 = 600;

/// Physical snapshot GC settings.
#[derive(Debug, Clone, Deserialize)]
#[serde(default)]
pub struct GitGcConfig {
    /// Schedule and run physical collection on this node.
    pub enabled: bool,
    #[serde(deserialize_with = "parse_gc_grace")]
    /// Minimum age in seconds for object reclamation.
    pub grace_seconds: u64,
}
impl Default for GitGcConfig {
    fn default() -> Self {
        Self {
            enabled: true,
            grace_seconds: 3600,
        }
    }
}
fn parse_gc_grace<'de, D: serde::Deserializer<'de>>(de: D) -> Result<u64, D::Error> {
    let seconds = u64::deserialize(de)?;
    if seconds < MIN_GC_GRACE_SECONDS {
        Err(serde::de::Error::custom(
            "git.snapshot.gc.grace_seconds must be at least 600",
        ))
    } else {
        Ok(seconds)
    }
}

/// Snapshot path history index configuration.
#[derive(Debug, Clone, Deserialize)]
pub struct GitSnapshotLogConfig {
    /// SnapshotLog provider: `none`, `sqlite`, `mysql`, or `postgres`.
    #[serde(default = "default_snapshot_log_provider")]
    pub provider: String,
    /// SQLite provider settings.
    #[serde(default)]
    pub sqlite: GitSnapshotLogSqliteConfig,
    /// MySQL provider settings.
    #[serde(default)]
    pub mysql: Option<GitSnapshotLogMySqlConfig>,
    /// PostgreSQL provider settings.
    #[serde(default)]
    pub postgres: Option<GitSnapshotLogPostgresConfig>,
}

/// SQLite SnapshotLog provider configuration.
#[derive(Debug, Clone, Deserialize)]
pub struct GitSnapshotLogSqliteConfig {
    /// Absolute SQLite database path.
    #[serde(default)]
    pub path: Option<String>,
}

/// MySQL SnapshotLog provider configuration.
#[derive(Debug, Clone, Deserialize)]
pub struct GitSnapshotLogMySqlConfig {
    /// Environment variable that contains the MySQL DSN.
    pub dsn_env: String,
    /// Maximum MySQL pool connections.
    #[serde(default = "default_mysql_max_connections")]
    pub max_connections: u32,
    /// MySQL connect timeout in milliseconds.
    #[serde(default = "default_mysql_connect_timeout_ms")]
    pub connect_timeout_ms: u64,
}

/// PostgreSQL SnapshotLog provider configuration.
#[derive(Debug, Clone, Deserialize)]
pub struct GitSnapshotLogPostgresConfig {
    /// Environment variable that contains a PostgreSQL URL, including TLS settings.
    pub dsn_env: String,
    /// Maximum PostgreSQL pool connections.
    #[serde(default = "default_postgres_max_connections")]
    pub max_connections: u32,
    /// Pool connection acquisition timeout in milliseconds.
    #[serde(default = "default_mysql_connect_timeout_ms")]
    pub connect_timeout_ms: u64,
    /// Deadline for initialization and each complete index operation.
    #[serde(default = "default_mysql_connect_timeout_ms")]
    pub operation_timeout_ms: u64,
}

impl Default for GitTuningConfig {
    fn default() -> Self {
        Self {
            commit_index_enabled: default_true(),
            blob_exists_precheck_enabled: default_true(),
        }
    }
}

impl Default for GitSnapshotLogConfig {
    fn default() -> Self {
        Self {
            provider: default_snapshot_log_provider(),
            sqlite: GitSnapshotLogSqliteConfig::default(),
            mysql: None,
            postgres: None,
        }
    }
}

impl Default for GitSnapshotConfig {
    /// Return the default snapshot feature configuration.
    fn default() -> Self {
        Self {
            log: GitSnapshotLogConfig::default(),
            gc: GitGcConfig::default(),
        }
    }
}

impl Default for GitSnapshotLogSqliteConfig {
    fn default() -> Self {
        Self { path: None }
    }
}

fn default_backend() -> String {
    "local".to_string()
}
fn default_branch() -> String {
    "main".to_string()
}
fn default_author_name() -> String {
    "openviking-bot".to_string()
}
fn default_author_email() -> String {
    "bot@openviking.local".to_string()
}
fn default_s3_prefix() -> String {
    ".ovgit".to_string()
}
fn default_cas_mode() -> String {
    "native".to_string()
}
fn default_true() -> bool {
    true
}
fn default_snapshot_log_provider() -> String {
    "sqlite".to_string()
}
fn default_mysql_max_connections() -> u32 {
    16
}
fn default_postgres_max_connections() -> u32 {
    32
}
fn default_mysql_connect_timeout_ms() -> u64 {
    3_000
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_minimal_local_config() {
        let toml_src = r#"
            enabled = true
            backend = "local"

            [local]
            base_dir = "/tmp/ov-git"
        "#;
        let cfg: GitConfig = toml::from_str(toml_src).unwrap();
        assert!(cfg.enabled);
        assert_eq!(cfg.backend, "local");
        assert_eq!(cfg.default_branch, "main");
        assert_eq!(cfg.author_name, "openviking-bot");
        assert_eq!(cfg.author_email, "bot@openviking.local");
        assert_eq!(cfg.local.as_ref().unwrap().base_dir, "/tmp/ov-git");
        assert!(cfg.s3.is_none());
        assert!(cfg.tuning.commit_index_enabled);
        assert!(cfg.tuning.blob_exists_precheck_enabled);
        assert_eq!(cfg.snapshot.log.provider, "sqlite");
        assert!(cfg.snapshot.log.sqlite.path.is_none());
    }

    #[test]
    fn parses_s3_config_with_overrides() {
        let toml_src = r#"
            enabled = true
            backend = "s3"
            default_branch = "trunk"
            author_name = "alice"
            author_email = "alice@example.com"

            [s3]
            bucket = "ov-bucket"
            region = "us-west-2"
            endpoint = "https://s3.example.com"
            access_key = "AKxxx"
            secret_key = "SKxxx"

        "#;
        let cfg: GitConfig = toml::from_str(toml_src).unwrap();
        assert_eq!(cfg.backend, "s3");
        assert_eq!(cfg.default_branch, "trunk");
        let s3 = cfg.s3.as_ref().unwrap();
        assert_eq!(s3.bucket, "ov-bucket");
        assert_eq!(s3.prefix, ".ovgit");
        assert_eq!(s3.region, "us-west-2");
        assert_eq!(s3.cas_mode, "native");
        assert!(cfg.tuning.commit_index_enabled);
    }

    #[test]
    fn defaults_when_section_minimal() {
        let cfg: GitConfig = toml::from_str("").unwrap();
        assert!(!cfg.enabled);
        assert_eq!(cfg.backend, "local");
        assert_eq!(cfg.snapshot.log.provider, "sqlite");
    }

    #[test]
    fn parses_snapshot_log_overrides() {
        let toml_src = r#"
            [snapshot.log]
            provider = "mysql"

            [snapshot.log.mysql]
            dsn_env = "SNAPSHOT_DSN"
            max_connections = 4
            connect_timeout_ms = 1000
        "#;
        let cfg: GitConfig = toml::from_str(toml_src).unwrap();
        assert_eq!(cfg.snapshot.log.provider, "mysql");
        let mysql = cfg.snapshot.log.mysql.unwrap();
        assert_eq!(mysql.dsn_env, "SNAPSHOT_DSN");
        assert_eq!(mysql.max_connections, 4);
        assert_eq!(mysql.connect_timeout_ms, 1000);
    }

    #[test]
    fn parses_postgres_snapshot_log_config() {
        let cfg: GitConfig = toml::from_str(
            r#"
            [snapshot.log]
            provider = "postgres"
            [snapshot.log.postgres]
            dsn_env = "SNAPSHOT_PG_DSN"
        "#,
        )
        .unwrap();
        let postgres = cfg.snapshot.log.postgres.unwrap();
        assert_eq!(postgres.dsn_env, "SNAPSHOT_PG_DSN");
        assert_eq!(postgres.max_connections, 32);
        assert_eq!(postgres.connect_timeout_ms, 3000);
        assert_eq!(postgres.operation_timeout_ms, 3000);
    }
}
