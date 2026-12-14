use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::{Path, PathBuf};

use crate::error::{Error, Result};
use crate::i18n::Language;

const OPENVIKING_CLI_CONFIG_ENV: &str = "OPENVIKING_CLI_CONFIG_FILE";
pub const DEFAULT_CUSTOM_PORT: &str = "1933";
pub const DEFAULT_CUSTOM_URL: &str = "http://127.0.0.1:1933";
pub const GATEWAY_TOKEN_HEADER: &str = "X-Gateway-Token";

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

// Match a whole field only. Never interpolate the JSON text or expand a value twice.
fn env_reference(value: &str) -> Option<&str> {
    value.strip_prefix("${")?.strip_suffix('}')
}

fn read_env_reference(field: &str, name: &str) -> Result<String> {
    static NAME: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new(r"^[A-Za-z_][A-Za-z0-9_]*$").expect("valid environment variable pattern")
    });
    if !NAME.is_match(name) {
        return Err(Error::ConfigEnv(match Language::current() {
            Language::En => format!("Invalid environment variable reference in {field}"),
            Language::ZhCn => format!("{field} 中的环境变量引用格式无效"),
        }));
    }
    let resolved = std::env::var(name).map_err(|_| {
        Error::ConfigEnv(match Language::current() {
            Language::En => format!("Cannot read environment variable {name} for {field}"),
            Language::ZhCn => format!("无法读取 {field} 引用的环境变量 {name}"),
        })
    })?;
    if resolved.trim().is_empty() {
        return Err(Error::ConfigEnv(match Language::current() {
            Language::En => format!("Environment variable {name} for {field} is empty"),
            Language::ZhCn => format!("{field} 引用的环境变量 {name} 为空"),
        }));
    }
    Ok(resolved)
}

pub(crate) fn resolve_url_reference(value: &str) -> Result<String> {
    let Some(name) = env_reference(value) else {
        return Ok(value.to_owned());
    };
    let url = read_env_reference("url", name)?;
    // Status output shows the server address. Reject credentials and non-URLs before display.
    if !url
        .split_once("://")
        .is_some_and(|(_, host)| !host.starts_with('/'))
        || url.contains(|c: char| c.is_control() || c.is_whitespace() || c == '\\')
        || !url::Url::parse(&url).is_ok_and(|u| {
            matches!(u.scheme(), "http" | "https")
                && u.has_host()
                && u.username().is_empty()
                && u.password().is_none()
                && u.query().is_none()
                && u.fragment().is_none()
        })
    {
        return Err(Error::ConfigEnv(match Language::current() {
            Language::En => format!(
                "Environment variable {name} for url must be an HTTP(S) base URL without credentials, query or fragment"
            ),
            Language::ZhCn => format!(
                "url 引用的环境变量 {name} 应为 HTTP(S) 服务地址，不能含凭据、查询参数或片段"
            ),
        }));
    }
    Ok(url)
}

pub(crate) fn resolve_key_reference(field: &str, value: &str) -> Result<String> {
    let Some(name) = env_reference(value) else {
        return Ok(value.to_owned());
    };
    let key = read_env_reference(field, name)?;
    // HTTP can strip surrounding whitespace after the CLI checks who owns the key.
    if key.trim() != key {
        return Err(Error::ConfigEnv(match Language::current() {
            Language::En => format!(
                "Environment variable {name} for {field} contains leading or trailing whitespace"
            ),
            Language::ZhCn => format!("{field} 引用的环境变量 {name} 首尾不能有空白字符"),
        }));
    }
    if reqwest::header::HeaderValue::from_str(&key).is_err() {
        return Err(Error::ConfigEnv(match Language::current() {
            Language::En => {
                format!("Environment variable {name} for {field} is not a valid HTTP header value")
            }
            Language::ZhCn => format!("{field} 引用的环境变量 {name} 不能用作 HTTP 请求头"),
        }));
    }
    Ok(key)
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
        Ok(config)
    }

    pub(crate) fn resolved_url(&self) -> Result<String> {
        resolve_url_reference(&self.url)
    }

    pub(crate) fn api_key_env(&self) -> Option<&str> {
        self.api_key.as_deref().and_then(env_reference)
    }

    /// Resolve only the request copy. Profile editing and saving must keep the references.
    pub(crate) fn resolve_connection_env(mut self, sudo: bool) -> Result<Self> {
        self.url = self.resolved_url()?;
        if (sudo || self.api_key.is_none())
            && let Some(key) = &self.root_api_key
        {
            self.root_api_key = Some(resolve_key_reference("root_api_key", key)?);
        }
        let oidc_fallback = self.auth_mode.as_deref() == Some("oidc") && self.oidc_token.is_none();
        if (!sudo || oidc_fallback)
            && let Some(key) = &self.api_key
        {
            self.api_key = Some(resolve_key_reference("api_key", key)?);
        }
        Ok(self)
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

    pub(crate) fn effective_auth(&self, sudo: bool) -> EffectiveAuth {
        let api_key = if sudo {
            self.root_api_key.clone()
        } else {
            self.api_key.clone().or_else(|| self.root_api_key.clone())
        };
        EffectiveAuth {
            api_key,
            account: self.account.clone(),
            user: self.user.clone(),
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
