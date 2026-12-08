use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::{Path, PathBuf};

use crate::error::{Error, Result};

const OPENVIKING_CLI_CONFIG_ENV: &str = "OPENVIKING_CLI_CONFIG_FILE";
pub const DEFAULT_CUSTOM_PORT: &str = "1933";
pub const DEFAULT_CUSTOM_URL: &str = "http://127.0.0.1:1933";
pub const GATEWAY_TOKEN_HEADER: &str = "X-Gateway-Token";

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct PackConfig {
    /// Download cap in decimal MB/s. Zero means unlimited.
    #[serde(default)]
    pub max_download_mbps: f64,
}

impl PackConfig {
    fn is_default(&self) -> bool {
        self.max_download_mbps == 0.0
    }
}

pub(crate) fn validate_download_mbps(value: f64) -> std::result::Result<(), String> {
    if !value.is_finite()
        || value < 0.0
        || (value > 0.0
            && (!(value * 1_000_000.0).is_finite()
                || std::time::Duration::try_from_secs_f64(65_536.0 / (value * 1_000_000.0))
                    .is_err()))
    {
        return Err("max_download_mbps must be a finite, non-negative MB/s rate within the supported range (0 = unlimited)".into());
    }
    Ok(())
}

pub(crate) fn parse_download_mbps(value: &str) -> std::result::Result<f64, String> {
    let rate = value.parse::<f64>().map_err(|e| e.to_string())?;
    validate_download_mbps(rate)?;
    Ok(rate)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UploadConfig {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ignore_dirs: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub include: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub exclude: Option<String>,
}

impl UploadConfig {
    fn is_default(&self) -> bool {
        self.ignore_dirs.is_none() && self.include.is_none() && self.exclude.is_none()
    }
}

impl Default for UploadConfig {
    fn default() -> Self {
        Self {
            ignore_dirs: None,
            include: None,
            exclude: None,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Config {
    #[serde(default = "default_url", skip_serializing_if = "is_default_url")]
    pub url: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub api_key: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub root_api_key: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub account: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub user: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub actor_peer_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub agent_id: Option<String>,
    #[serde(
        default = "default_timeout",
        skip_serializing_if = "is_default_timeout"
    )]
    pub timeout: f64,
    #[serde(
        default = "default_output_format",
        skip_serializing_if = "is_default_output"
    )]
    pub output: String,
    #[serde(
        default = "default_echo_command",
        skip_serializing_if = "is_default_echo_command"
    )]
    pub echo_command: bool,
    #[serde(
        default = "default_show_progress",
        skip_serializing_if = "is_default_show_progress"
    )]
    pub show_progress: bool,
    #[serde(
        default = "default_verbose",
        skip_serializing_if = "is_default_verbose"
    )]
    pub verbose: bool,
    #[serde(default, skip_serializing_if = "is_default_profile")]
    pub profile: bool,
    #[serde(default, skip_serializing_if = "UploadConfig::is_default")]
    pub upload: UploadConfig,
    #[serde(default, skip_serializing_if = "PackConfig::is_default")]
    pub pack: PackConfig,
    #[serde(
        default,
        alias = "extra_header",
        skip_serializing_if = "Option::is_none"
    )]
    pub extra_headers: Option<HashMap<String, String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub gateway_token: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub auth_mode: Option<String>,
    /// LDAP username for authentication.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ldap_username: Option<String>,
    /// LDAP password for authentication.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ldap_password: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub oidc_token: Option<String>,
}

/// Every top-level key `Config` models, deserialization aliases included.
///
/// `Config` has no catch-all, so serializing it over ovcli.conf silently drops
/// any key it does not declare — including the `plugin` section the memory
/// plugins read. The config writers carry the keys missing from this list over
/// from the file they replace. `extra_header` is listed because it deserializes
/// into `extra_headers` and is written back under the new spelling; preserving
/// the old one would duplicate it.
pub(crate) const KNOWN_CONFIG_KEYS: &[&str] = &[
    "url",
    "api_key",
    "root_api_key",
    "account",
    "user",
    "actor_peer_id",
    "agent_id",
    "timeout",
    "output",
    "echo_command",
    "show_progress",
    "verbose",
    "profile",
    "upload",
    "pack",
    "extra_headers",
    "extra_header",
    "gateway_token",
    "auth_mode",
    "ldap_username",
    "ldap_password",
    "oidc_token",
];

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct EffectiveAuth {
    pub api_key: Option<String>,
    pub account: Option<String>,
    pub user: Option<String>,
}

fn default_url() -> String {
    DEFAULT_CUSTOM_URL.to_string()
}

fn default_timeout() -> f64 {
    60.0
}

pub(crate) fn timeout_is_valid(timeout: f64) -> bool {
    timeout > 0.0 && std::time::Duration::try_from_secs_f64(timeout).is_ok()
}

fn default_output_format() -> String {
    "table".to_string()
}

fn default_echo_command() -> bool {
    true
}

fn default_show_progress() -> bool {
    false
}

fn default_verbose() -> bool {
    false
}

fn is_default_url(value: &str) -> bool {
    value == default_url()
}

fn is_default_timeout(value: &f64) -> bool {
    (*value - default_timeout()).abs() < f64::EPSILON
}

fn is_default_output(value: &str) -> bool {
    value == default_output_format()
}

fn is_default_echo_command(value: &bool) -> bool {
    *value == default_echo_command()
}

fn is_default_show_progress(value: &bool) -> bool {
    *value == default_show_progress()
}

fn is_default_verbose(value: &bool) -> bool {
    *value == default_verbose()
}

fn is_default_profile(value: &bool) -> bool {
    !*value
}

impl Default for Config {
    fn default() -> Self {
        Self {
            url: DEFAULT_CUSTOM_URL.to_string(),
            api_key: None,
            root_api_key: None,
            account: None,
            user: None,
            actor_peer_id: None,
            agent_id: None,
            timeout: 60.0,
            output: "table".to_string(),
            echo_command: true,
            show_progress: false,
            verbose: false,
            profile: false,
            upload: UploadConfig::default(),
            pack: PackConfig::default(),
            extra_headers: None,
            gateway_token: None,
            auth_mode: None,
            ldap_username: None,
            ldap_password: None,
            oidc_token: None,
        }
    }
}

fn normalize_csv_option(value: Option<String>) -> Vec<String> {
    value
        .unwrap_or_default()
        .split(',')
        .map(str::trim)
        .filter(|token| !token.is_empty())
        .map(ToString::to_string)
        .collect()
}

pub fn merge_csv_options(
    config_value: Option<String>,
    cli_value: Option<String>,
) -> Option<String> {
    let mut merged = normalize_csv_option(config_value);
    merged.extend(normalize_csv_option(cli_value));

    if merged.is_empty() {
        None
    } else {
        Some(merged.join(","))
    }
}

impl Config {
    /// Load config from default location or create default
    pub fn load() -> Result<Self> {
        Self::load_default()
    }

    pub fn load_required() -> Result<Self> {
        Self::load_required_from_path(&effective_config_path()?)
    }

    pub fn load_default() -> Result<Self> {
        Self::load_default_from_path(&effective_config_path()?)
    }

    pub fn load_required_from_path(path: &Path) -> Result<Self> {
        if path.exists() {
            Self::from_file(&path.to_string_lossy())
        } else {
            Err(Error::MissingConfig)
        }
    }

    pub fn load_default_from_path(path: &Path) -> Result<Self> {
        if path.exists() {
            Self::from_file(&path.to_string_lossy())
        } else {
            Ok(Self::default())
        }
    }

    pub fn from_file(path: &str) -> Result<Self> {
        let content = std::fs::read_to_string(path)
            .map_err(|e| Error::Config(format!("Failed to read config file: {}", e)))?;
        let config: Config = serde_json::from_str(&content)
            .map_err(|e| Error::Config(format!("Failed to parse config file: {}", e)))?;
        config.validate_identity_mode()?;
        validate_download_mbps(config.pack.max_download_mbps).map_err(Error::Config)?;
        Ok(config)
    }

    pub fn save_default(&self) -> Result<()> {
        let config_path = effective_config_path()?;
        if let Some(parent) = config_path.parent() {
            std::fs::create_dir_all(parent)
                .map_err(|e| Error::Config(format!("Failed to create config directory: {}", e)))?;
        }
        let content = serde_json::to_string_pretty(self)
            .map_err(|e| Error::Config(format!("Failed to serialize config: {}", e)))?;
        std::fs::write(&config_path, content)
            .map_err(|e| Error::Config(format!("Failed to write config file: {}", e)))?;
        Ok(())
    }

    pub(crate) fn effective_auth(&self, sudo: bool) -> EffectiveAuth {
        self.effective_auth_with_overrides(None, None, None, sudo)
    }

    pub(crate) fn effective_actor_peer_id(&self) -> Option<String> {
        self.actor_peer_id.clone().or_else(|| self.agent_id.clone())
    }

    pub(crate) fn effective_gateway_token(&self) -> Option<String> {
        self.gateway_token
            .as_deref()
            .map(str::trim)
            .filter(|token| !token.is_empty())
            .map(ToString::to_string)
            .or_else(|| {
                self.extra_headers.as_ref().and_then(|headers| {
                    headers
                        .iter()
                        .find(|(key, _)| key.eq_ignore_ascii_case(GATEWAY_TOKEN_HEADER))
                        .map(|(_, value)| value.trim())
                        .filter(|value| !value.is_empty())
                        .map(ToString::to_string)
                })
            })
    }

    pub(crate) fn effective_extra_headers(&self) -> Option<HashMap<String, String>> {
        let mut headers = self.extra_headers.clone().unwrap_or_default();
        headers.retain(|key, _| !key.eq_ignore_ascii_case(GATEWAY_TOKEN_HEADER));
        if headers.is_empty() {
            None
        } else {
            Some(headers)
        }
    }

    fn validate_identity_mode(&self) -> Result<()> {
        if self.actor_peer_id.is_some() && self.agent_id.is_some() {
            return Err(Error::Config(
                "actor_peer_id cannot be used with agent_id".to_string(),
            ));
        }
        Ok(())
    }

    pub(crate) fn validate_runtime_values(&self) -> Result<()> {
        if !timeout_is_valid(self.timeout) {
            return Err(Error::Config(format!(
                "Invalid timeout value {}: timeout must be a positive finite number of seconds",
                self.timeout
            )));
        }
        if !matches!(self.output.as_str(), "table" | "json") {
            return Err(Error::Config(format!(
                "Invalid output value {:?}: expected table or json",
                self.output
            )));
        }
        Ok(())
    }

    pub(crate) fn effective_auth_with_overrides(
        &self,
        api_key_override: Option<String>,
        account_override: Option<String>,
        user_override: Option<String>,
        sudo: bool,
    ) -> EffectiveAuth {
        let api_key = if sudo {
            self.root_api_key.clone()
        } else {
            api_key_override
                .or_else(|| self.api_key.clone())
                .or_else(|| self.root_api_key.clone())
        };
        let account = account_override.or_else(|| self.account.clone());
        let user = user_override.or_else(|| self.user.clone());

        EffectiveAuth {
            api_key,
            account,
            user,
        }
    }
}

/// Resolve the file used by both requests and configuration management.
/// An explicit path stays selected even when it does not exist yet.
pub fn effective_config_path() -> Result<PathBuf> {
    match std::env::var_os(OPENVIKING_CLI_CONFIG_ENV) {
        Some(path) if !path.is_empty() => Ok(PathBuf::from(path)),
        Some(_) => Err(Error::Config(format!(
            "{OPENVIKING_CLI_CONFIG_ENV} must not be empty"
        ))),
        None => default_config_path(),
    }
}

pub fn default_config_path() -> Result<PathBuf> {
    let home = dirs::home_dir()
        .ok_or_else(|| Error::Config("Could not determine home directory".to_string()))?;
    Ok(home.join(".openviking").join("ovcli.conf"))
}

pub fn display_config_home() -> String {
    let path = effective_config_path().ok().and_then(|path| {
        path.parent().map(|parent| {
            if parent.as_os_str().is_empty() {
                PathBuf::from(".")
            } else {
                parent.to_path_buf()
            }
        })
    });
    let Some(path) = path else {
        return "~/.openviking".to_string();
    };
    let Some(home) = dirs::home_dir() else {
        return path.display().to_string();
    };
    if let Ok(stripped) = path.strip_prefix(&home) {
        return format!("~/{}", stripped.display());
    }
    path.display().to_string()
}

/// Get a unique machine ID using machine-uid crate.
///
/// Uses the system's machine ID, falls back to "default" if unavailable.
pub fn get_or_create_machine_id() -> Result<String> {
    match machine_uid::get() {
        Ok(id) => Ok(id),
        Err(_) => Ok("default".to_string()),
    }
}

#[cfg(test)]
mod tests {
    use crate::error::Error;

    use super::{Config, KNOWN_CONFIG_KEYS, UploadConfig, merge_csv_options};

    #[test]
    fn pack_download_config_defaults_roundtrips_and_rejects_invalid_rates() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("ovcli.conf");
        for (input, expected) in [
            ("{}", Some(0.0)),
            (r#"{"pack":{"max_download_mbps":1.5}}"#, Some(1.5)),
            (r#"{"pack":{"max_download_mbps":0}}"#, Some(0.0)),
            (r#"{"pack":{"max_download_mbps":-1}}"#, None),
            (r#"{"pack":{"max_download_mbps":1e-300}}"#, None),
            (r#"{"pack":{"max_download_mbps":1e308}}"#, None),
        ] {
            std::fs::write(&path, input).unwrap();
            let result = Config::from_file(path.to_str().unwrap());
            if let Some(rate) = expected {
                let config = result.unwrap();
                assert_eq!(config.pack.max_download_mbps, rate);
                let roundtrip: Config =
                    serde_json::from_value(serde_json::to_value(config).unwrap()).unwrap();
                assert_eq!(roundtrip.pack.max_download_mbps, rate);
            } else {
                assert!(result.is_err(), "{input}");
            }
        }
        for invalid in [f64::NAN, f64::INFINITY, -1.0] {
            assert!(super::validate_download_mbps(invalid).is_err());
        }
    }

    // A field added to `Config` but missing from KNOWN_CONFIG_KEYS would be
    // treated as somebody else's key and restored from the file being replaced,
    // making it impossible to clear.
    #[test]
    fn known_config_keys_covers_every_serialized_field() {
        let config = Config {
            url: "http://not-the-default".to_string(),
            api_key: Some("k".into()),
            root_api_key: Some("k".into()),
            account: Some("a".into()),
            user: Some("u".into()),
            actor_peer_id: Some("p".into()),
            agent_id: Some("g".into()),
            timeout: 1.0,
            output: "json".to_string(),
            echo_command: false,
            show_progress: true,
            verbose: true,
            profile: true,
            upload: UploadConfig {
                ignore_dirs: Some("d".into()),
                include: Some("i".into()),
                exclude: Some("e".into()),
            },
            pack: super::PackConfig {
                max_download_mbps: 20.0,
            },
            extra_headers: Some(std::collections::HashMap::new()),
            gateway_token: Some("t".into()),
            auth_mode: Some("m".into()),
            ldap_username: Some("n".into()),
            ldap_password: Some("w".into()),
            oidc_token: Some("o".into()),
        };

        let value = serde_json::to_value(&config).expect("config should serialize");
        let serialized: Vec<&str> = value
            .as_object()
            .expect("config serializes to an object")
            .keys()
            .map(String::as_str)
            .collect();

        for key in &serialized {
            assert!(
                KNOWN_CONFIG_KEYS.contains(key),
                "Config serializes `{key}` but KNOWN_CONFIG_KEYS omits it",
            );
        }
        for key in KNOWN_CONFIG_KEYS {
            // `extra_header` is a deserialization alias, never serialized.
            assert!(
                serialized.contains(key) || *key == "extra_header",
                "KNOWN_CONFIG_KEYS lists `{key}` but Config never serializes it",
            );
        }
    }

    #[test]
    fn missing_config_differs_for_server_commands_and_setup() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("ovcli.conf");
        let error = Config::load_required_from_path(&path).unwrap_err();
        assert!(matches!(error, Error::MissingConfig));
        let message = error.to_string();
        assert!(message.contains("No ovcli.conf detected"));
        assert!(message.contains("ov config"));
        assert!(!message.contains("setup-cli"));

        let defaults = Config::load_default_from_path(&path).unwrap();
        assert_eq!(defaults.url, "http://127.0.0.1:1933");
        assert!(defaults.extra_headers.is_none());
        assert!(defaults.upload.is_default());
    }

    #[test]
    fn config_file_rejects_mixed_actor_peer_and_agent_id() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("ovcli.conf");
        std::fs::write(
            &path,
            r#"{"actor_peer_id":"peer-a","agent_id":"legacy-agent"}"#,
        )
        .unwrap();

        let error = Config::load_required_from_path(&path).unwrap_err();
        assert!(error.to_string().contains("actor_peer_id cannot be used"));
    }

    #[test]
    fn runtime_validation_rejects_invalid_timeout_values() {
        for timeout in [-1.0, 0.0, f64::INFINITY, f64::NAN, 1e300] {
            let config = Config {
                timeout,
                ..Config::default()
            };
            let error = config.validate_runtime_values().unwrap_err();
            assert!(
                error.to_string().contains("Invalid timeout value"),
                "{timeout}"
            );
        }
    }

    #[test]
    fn invalid_runtime_options_can_still_be_loaded_for_repair() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("ovcli.conf");
        for (document, expected) in [
            (r#"{"timeout":-1}"#, "Invalid timeout value -1"),
            (r#"{"output":"yaml"}"#, "Invalid output value \"yaml\""),
        ] {
            std::fs::write(&path, document).unwrap();
            let config = Config::load_required_from_path(&path).unwrap();
            let error = config.validate_runtime_values().unwrap_err();
            assert!(error.to_string().contains(expected), "{error}");
        }
    }

    #[test]
    fn upload_filters_combine_config_file_and_cli_options() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("ovcli.conf");
        std::fs::write(
            &path,
            r#"{"upload":{"ignore_dirs":" node_modules, ,dist ","include":"*.md,*.pdf","exclude":"*.tmp,*.log"}}"#,
        ).unwrap();
        let upload = Config::load_required_from_path(&path).unwrap().upload;
        for (configured, flag, expected) in [
            (
                upload.ignore_dirs,
                Some(" build, ,out "),
                Some("node_modules,dist,build,out"),
            ),
            (upload.include, None, Some("*.md,*.pdf")),
            (upload.exclude, Some("*.bak"), Some("*.tmp,*.log,*.bak")),
            (None, Some("*.md,*.pdf"), Some("*.md,*.pdf")),
            (Some(" , ".into()), Some(""), None),
            (None, None, None),
        ] {
            let merged = merge_csv_options(configured, flag.map(str::to_owned));
            assert_eq!(merged.as_deref(), expected);
        }
    }

    #[test]
    fn config_reserves_gateway_tokens_for_the_challenge() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("ovcli.conf");
        for document in [
            r#"{"gateway_token":"gateway-secret"}"#,
            r#"{"extra_header":{"x-Gateway-Token":"gateway-secret"}}"#,
        ] {
            std::fs::write(&path, document).unwrap();
            let config = Config::load_required_from_path(&path).unwrap();
            assert_eq!(
                config.effective_gateway_token().as_deref(),
                Some("gateway-secret")
            );
            assert!(config.effective_extra_headers().is_none());
        }
    }
}
