use futures::StreamExt;
use serde::de::DeserializeOwned;
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use std::env;
use std::path::{Path, PathBuf};
use tokio::io::AsyncWriteExt;

use base64::{Engine as _, engine::general_purpose::STANDARD as BASE64_STANDARD};

pub use crate::base_client::{BaseClient, FileUploader, TimeoutConfig};

use crate::base_client::ProgressGuard;
use crate::error::{Error, Result};

mod full_pack;
mod pack_download;
use pack_download::{DownloadLimiter, validate_download_mbps};
pub(crate) use pack_download::parse_download_mbps;

const TASK_POLL_MAX_CONSECUTIVE_FAILURES: u32 = 10;

fn is_transient_task_poll_error(error: &Error) -> bool {
    matches!(
        error,
        Error::Timeout(_)
            | Error::Network(_)
            | Error::Api {
                status: Some(429 | 502 | 503 | 504),
                ..
            }
    )
}

struct TaskPollRetry {
    interval: std::time::Duration,
    delay: std::time::Duration,
    failures: u32,
}

impl TaskPollRetry {
    fn new(interval: std::time::Duration) -> Self {
        Self {
            interval,
            delay: interval,
            failures: 0,
        }
    }

    fn reset(&mut self) {
        self.delay = self.interval;
        self.failures = 0;
    }

    fn delay_after(&mut self, error: &Error) -> Option<std::time::Duration> {
        if !is_transient_task_poll_error(error) {
            return None;
        }
        self.failures += 1;
        if self.failures >= TASK_POLL_MAX_CONSECUTIVE_FAILURES {
            return None;
        }
        let delay = self.delay;
        self.delay = (delay * 2).min(self.interval * 5);
        Some(delay)
    }
}

/// Drop null-valued keys (and an empty `args` object) from a request body before
/// sending it. Older, stricter servers use `extra="forbid"` and reject any field
/// they do not yet define, so unconditionally attaching optional fields (even as
/// `null`/`{}`) breaks against instances that predate that field. Omitting them is
/// safe for read/create routes where a missing optional field and an explicit
/// `null` are equivalent — do NOT use this for update/PATCH bodies where `null`
/// may mean "clear this field".
fn compact_request_body(body: &mut Value) {
    let Some(obj) = body.as_object_mut() else {
        return;
    };
    obj.retain(|key, value| {
        if value.is_null() {
            return false;
        }
        // `args` is always attached by the CLI but absent from pre-#2549 models;
        // only forward it when the caller actually provided arguments.
        if key == "args" {
            if let Some(map) = value.as_object() {
                return !map.is_empty();
            }
        }
        if key == "processing_mode" {
            return value != "semantic_and_vectors";
        }
        if key == "search_type" {
            return value != "semantic";
        }
        true
    });
}

fn pattern_search_scope(uris: &[String]) -> Value {
    match uris {
        [uri] => json!(uri),
        _ => json!(uris),
    }
}

fn add_resource_tag_fields(body: &mut Value, tags: &[String], tag_mode: &str) {
    if tags.is_empty() && tag_mode != "clear" {
        return;
    }
    let obj = body
        .as_object_mut()
        .expect("add_resource request body must be an object");
    if !tags.is_empty() {
        obj.insert("tags".to_string(), serde_json::json!(tags));
    }
    obj.insert("tag_mode".to_string(), serde_json::json!(tag_mode));
}

fn normalize_image_input(image: Option<String>) -> Result<Option<String>> {
    let Some(value) = image else {
        return Ok(None);
    };
    if value.starts_with("data:image/")
        || value.starts_with("http://")
        || value.starts_with("https://")
        || value.starts_with("viking://")
    {
        return Ok(Some(value));
    }

    let path = Path::new(&value);
    if path.is_file() {
        let bytes = std::fs::read(path)?;
        let mime = mime_guess::from_path(path).first_or_octet_stream();
        return Ok(Some(format!(
            "data:{};base64,{}",
            mime,
            BASE64_STANDARD.encode(bytes)
        )));
    }

    Ok(Some(value))
}

#[derive(serde::Serialize)]
pub struct SnapshotCommitReq {
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub paths: Option<Vec<String>>,
    pub branch: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub author_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub author_email: Option<String>,
}

/// Wire formats accepted by the snapshot restore endpoint for a tree or a single file.
#[derive(serde::Serialize)]
#[serde(untagged)]
pub enum SnapshotRestoreReq {
    Tree {
        #[serde(skip_serializing_if = "Option::is_none")]
        project_dir: Option<String>,
        source_commit: String,
        branch: String,
        dry_run: bool,
        #[serde(skip_serializing_if = "Option::is_none")]
        message: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        author_name: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        author_email: Option<String>,
    },
    File {
        path: String,
        restore_commit_id: String,
        /// Last observed file commit on main. Omission permits an unconditional restore.
        #[serde(skip_serializing_if = "Option::is_none")]
        current_commit_id: Option<String>,
        dry_run: bool,
    },
}

pub enum SnapshotShowResult {
    Metadata(Value),
    Blob {
        oid: String,
        size: u64,
        bytes: Vec<u8>,
    },
}

/// An accepted execution uses the generic task query and cancellation APIs.
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct CompileAccepted {
    pub task_id: String,
    pub status: String,
    #[serde(default)]
    pub task_type: Option<String>,
    #[serde(default)]
    pub stage: Option<String>,
    #[serde(default)]
    pub resource_id: Option<String>,
}

/// Persistent configuration identity; saving configuration does not start a task.
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct CompileCreated {
    pub compile_name: String,
}

#[derive(serde::Serialize)]
struct CompileCreateRequest<'a> {
    // Only saved configurations carry a name; independent executions omit it.
    #[serde(skip_serializing_if = "Option::is_none")]
    compile_name: Option<&'a str>,
    #[serde(rename = "from")]
    from_uris: &'a [String],
    to: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    skill: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    instruction: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    args: Option<&'a serde_json::Map<String, Value>>,
}

// ============ HttpClient ============

/// High-level HTTP client for OpenViking API
#[derive(Clone)]
pub struct HttpClient {
    base: BaseClient,
    pack_download_http: Option<reqwest::Client>,
    pack_download_bytes_per_second: Option<f64>,
    timeout: std::time::Duration,
}

impl HttpClient {
    pub fn new(
        base_url: impl Into<String>,
        api_key: Option<String>,
        account: Option<String>,
        user: Option<String>,
        actor_peer_id: Option<String>,
        timeout_secs: f64,
        profile_enabled: bool,
        extra_headers: Option<std::collections::HashMap<String, String>>,
    ) -> Self {
        Self {
            pack_download_http: None,
            pack_download_bytes_per_second: None,
            timeout: std::time::Duration::from_secs_f64(timeout_secs),
            base: BaseClient::new(
                base_url,
                api_key,
                account,
                user,
                actor_peer_id,
                timeout_secs,
                profile_enabled,
                extra_headers,
            ),
        }
    }

    pub fn with_gateway_token(mut self, gateway_token: Option<String>) -> Self {
        self.base = self.base.with_gateway_token(gateway_token);
        self
    }

    /// Cap backup/export downloads in decimal MB/s; zero restores unlimited downloads.
    pub fn with_pack_download_mbps(mut self, rate: f64) -> Result<Self> {
        validate_download_mbps(rate).map_err(Error::Client)?;
        self.pack_download_bytes_per_second = (rate > 0.0).then_some(rate * 1_000_000.0);
        self.pack_download_http = if rate > 0.0 {
            Some(
                reqwest::Client::builder()
                    .connect_timeout(self.timeout)
                    .build()
                    .map_err(|e| Error::from_reqwest("Failed to build pack download client", e))?,
            )
        } else {
            None
        };
        Ok(self)
    }

    fn pack_http(&self) -> &reqwest::Client {
        self.pack_download_http.as_ref().unwrap_or(&self.base.http)
    }

    async fn send_pack_download(
        &self,
        request: reqwest::RequestBuilder,
    ) -> Result<reqwest::Response> {
        if self.pack_download_http.is_none() {
            return self.base.send_request(request, "HTTP download request failed").await;
        }
        // Limit header/server-preparation waits, but exclude deliberate pacing
        // from the download timeout. Each subsequent network read is bounded.
        tokio::time::timeout(
            self.timeout,
            self.base
                .send_request(request, "HTTP download request failed"),
        )
        .await
        .map_err(|_| Error::Timeout("Waiting for OVPack response headers".into()))?
    }

    pub fn with_auth_mode(mut self, auth_mode: Option<String>) -> Self {
        self.base = self.base.with_auth_mode(auth_mode);
        self
    }

    pub fn with_ldap_username(mut self, username: Option<String>) -> Self {
        self.base = self.base.with_ldap_username(username);
        self
    }

    pub fn with_ldap_password(mut self, password: Option<String>) -> Self {
        self.base = self.base.with_ldap_password(password);
        self
    }

    pub fn with_oidc_token(mut self, token: Option<String>) -> Self {
        self.base = self.base.with_oidc_token(token);
        self
    }

    pub fn user_id(&self) -> Option<&str> {
        self.base.user_id()
    }

    pub fn actor_peer_id(&self) -> Option<&str> {
        self.base.actor_peer_id()
    }

    pub fn api_key(&self) -> Option<&str> {
        self.base.api_key()
    }

    /// Match the server's credential selection after custom headers are applied.
    pub(crate) fn request_api_key(&self) -> Option<String> {
        let headers = self.base.build_headers();
        headers
            .get("X-API-Key")
            .and_then(|value| value.to_str().ok())
            .filter(|value| !value.is_empty())
            .or_else(|| {
                headers
                    .get(reqwest::header::AUTHORIZATION)
                    .and_then(|value| value.to_str().ok())
                    .and_then(|value| value.strip_prefix("Bearer "))
            })
            .map(str::to_owned)
    }

    fn upload_mode(&self) -> Option<String> {
        match env::var("OPENVIKING_UPLOAD_MODE") {
            Ok(value) => {
                let normalized = value.trim().to_ascii_lowercase();
                if normalized == "shared" || normalized == "local" {
                    Some(normalized)
                } else {
                    None
                }
            }
            Err(_) => None,
        }
    }

    // ============ HTTP Methods ============

    pub async fn get<T: DeserializeOwned + 'static>(
        &self,
        path: &str,
        params: &[(String, String)],
    ) -> Result<T> {
        self.base.get(path, params).await
    }

    pub async fn post<B: serde::Serialize, T: DeserializeOwned + 'static>(
        &self,
        path: &str,
        body: &B,
    ) -> Result<T> {
        self.base.post(path, body).await
    }

    pub async fn put<B: serde::Serialize, T: DeserializeOwned + 'static>(
        &self,
        path: &str,
        body: &B,
    ) -> Result<T> {
        self.base.put(path, body).await
    }

    pub async fn delete<T: DeserializeOwned + 'static>(
        &self,
        path: &str,
        params: &[(String, String)],
    ) -> Result<T> {
        self.base.delete(path, params).await
    }

    pub async fn delete_with_body<B: serde::Serialize, T: DeserializeOwned + 'static>(
        &self,
        path: &str,
        body: &B,
    ) -> Result<T> {
        self.base.delete_with_body(path, body).await
    }

    pub async fn patch<B: serde::Serialize, T: DeserializeOwned + 'static>(
        &self,
        path: &str,
        body: &B,
        params: &[(String, String)],
    ) -> Result<T> {
        self.base.patch(path, body, params).await
    }

    pub async fn post_with_query<B: serde::Serialize, T: DeserializeOwned + 'static>(
        &self,
        path: &str,
        body: &B,
        params: &[(String, String)],
    ) -> Result<T> {
        self.base.post_with_query(path, body, params).await
    }

    // ============ File Helper Methods ============

    fn create_uploader(&self) -> FileUploader<'_> {
        FileUploader::new(&self.base).with_upload_mode(self.upload_mode())
    }

    fn zip_directory(
        &self,
        dir_path: &Path,
        ignore_dirs: Option<&str>,
    ) -> Result<tempfile::NamedTempFile> {
        self.create_uploader().zip_directory(dir_path, ignore_dirs)
    }

    fn zip_directory_with_progress(
        &self,
        dir_path: &Path,
        verbose: bool,
        ignore_dirs: Option<&str>,
    ) -> Result<tempfile::NamedTempFile> {
        self.create_uploader()
            .zip_directory_with_progress(dir_path, verbose, ignore_dirs)
    }

    async fn upload_temp_file(&self, file_path: &Path) -> Result<String> {
        self.create_uploader().upload_temp_file(file_path).await
    }

    async fn upload_temp_file_with_progress(
        &self,
        file_path: &Path,
        verbose: bool,
    ) -> Result<String> {
        self.create_uploader()
            .upload_temp_file_with_progress(file_path, verbose)
            .await
    }

    // ============ Content Methods ============

    /// Save full inputs and scheduling controls without starting execution.
    pub async fn create_compile_task(
        &self,
        compile_name: &str,
        from_uris: &[String],
        to: &str,
        skill: &str,
        instruction: Option<&str>,
        args: Option<&serde_json::Map<String, Value>>,
    ) -> Result<CompileCreated> {
        self.post(
            "/api/v1/compile/create",
            &CompileCreateRequest {
                compile_name: Some(compile_name),
                from_uris,
                to,
                skill: Some(skill),
                instruction,
                args,
            },
        )
        .await
    }

    /// Run saved inputs; owner_user_id in args does not change the caller.
    pub async fn run_compile(
        &self,
        compile_name: &str,
        args: Option<&serde_json::Map<String, Value>>,
        idempotency_key: Option<&str>,
    ) -> Result<CompileAccepted> {
        let mut body = serde_json::json!({"compile_name": compile_name});
        if let Some(args) = args {
            body["args"] = serde_json::json!(args);
        }
        let Some(key) = idempotency_key else {
            return self.post("/api/v1/compile", &body).await;
        };
        // Override a configured header only for this submission, including gateway retries.
        let mut client = self.base.clone();
        let headers = client.extra_headers.get_or_insert_with(Default::default);
        headers.retain(|name, _| !name.eq_ignore_ascii_case("Idempotency-Key"));
        headers.insert("Idempotency-Key".into(), key.into());
        client.post("/api/v1/compile", &body).await
    }

    pub async fn create_compile(
        &self,
        from_uris: &[String],
        to: &str,
        skill: Option<&str>,
        instruction: Option<&str>,
        args: Option<&serde_json::Map<String, Value>>,
    ) -> Result<CompileAccepted> {
        let body = CompileCreateRequest {
            compile_name: None,
            from_uris,
            to,
            skill,
            instruction,
            args,
        };
        self.post("/api/v1/compile", &body).await
    }

    pub async fn read(&self, uri: &str) -> Result<String> {
        let params = vec![("uri".to_string(), uri.to_string())];
        self.get("/api/v1/content/read", &params).await
    }

    /// Read content and optional profiling data, propagating HTTP errors.
    /// `offset` is zero-based and nonnegative; `limit` is a line count or -1 for EOF.
    pub async fn read_profiled(
        &self,
        uri: &str,
        offset: i64,
        limit: i64,
        with_meta: bool,
    ) -> Result<Value> {
        let mut params = vec![
            ("uri".to_string(), uri.to_string()),
            ("offset".to_string(), offset.to_string()),
            ("limit".to_string(), limit.to_string()),
        ];
        if with_meta {
            params.push(("with_meta".to_string(), "true".to_string()));
        }
        let mut result: Value = self.get("/api/v1/content/read", &params).await?;
        if with_meta {
            if !result.is_object() {
                result = json!({"result": result});
            }
            result
                .as_object_mut()
                .unwrap()
                .entry("meta")
                .or_insert_with(|| json!({"timestamp_version": null}));
        }
        Ok(result)
    }

    pub async fn abstract_content(&self, uri: &str) -> Result<String> {
        let params = vec![("uri".to_string(), uri.to_string())];
        self.get("/api/v1/content/abstract", &params).await
    }

    pub async fn abstract_content_profiled(&self, uri: &str) -> Result<Value> {
        let params = vec![("uri".to_string(), uri.to_string())];
        self.get("/api/v1/content/abstract", &params).await
    }

    pub async fn overview(&self, uri: &str) -> Result<String> {
        let params = vec![("uri".to_string(), uri.to_string())];
        self.get("/api/v1/content/overview", &params).await
    }

    pub async fn overview_profiled(&self, uri: &str) -> Result<Value> {
        let params = vec![("uri".to_string(), uri.to_string())];
        self.get("/api/v1/content/overview", &params).await
    }

    pub async fn write(
        &self,
        uri: &str,
        content: &str,
        mode: &str,
        wait: bool,
        use_snapshot: bool,
        processing_mode: &str,
        defer_processing: bool,
        tags: Vec<String>,
        tag_mode: &str,
        acl: Option<Value>,
        expected_timestamp_version: Option<u64>,
    ) -> Result<serde_json::Value> {
        let mut body = Self::build_write_body(uri, content, mode, wait, processing_mode);
        if use_snapshot {
            body["use_snapshot"] = json!(true);
        }
        if defer_processing {
            body["defer_processing"] = Value::from(true);
        }
        add_resource_tag_fields(&mut body, &tags, tag_mode);
        if let Some(acl) = acl {
            body["acl"] = acl;
        }
        if let Some(version) = expected_timestamp_version {
            body["expected_timestamp_version"] = json!(version);
        }
        self.post("/api/v1/content/write", &body).await
    }

    pub async fn set_tags(
        &self,
        uri: &str,
        tags: Vec<String>,
        mode: &str,
        recursive: bool,
    ) -> Result<serde_json::Value> {
        let body = serde_json::json!({
            "uri": uri,
            "tags": tags,
            "mode": mode,
            "recursive": recursive,
        });
        self.post("/api/v1/fs/attrs/set_tags", &body).await
    }

    pub async fn batch_set_tags(
        &self,
        uris: &[String],
        tags: Vec<String>,
        mode: &str,
        recursive: bool,
    ) -> Result<serde_json::Value> {
        let body = serde_json::json!({
            "uris": uris,
            "tags": tags,
            "mode": mode,
            "recursive": recursive,
        });
        self.post("/api/v1/content/batch_set_tags", &body).await
    }

    pub async fn acl_get(&self, uri: &str) -> Result<Value> {
        self.get("/api/v1/acl", &[("uri".to_string(), uri.to_string())])
            .await
    }

    pub async fn acl_set(
        &self,
        uri: &str,
        entries: Vec<Value>,
        acl_mode: Option<String>,
    ) -> Result<Value> {
        let mut body = serde_json::json!({"uri": uri});
        if !entries.is_empty() {
            body["entries"] = serde_json::Value::Array(entries);
        }
        if let Some(acl_mode) = acl_mode {
            body["acl_mode"] = serde_json::Value::String(acl_mode);
        }
        self.put("/api/v1/acl", &body).await
    }

    pub async fn acl_grant(&self, uri: &str, principal: &str, level: &str) -> Result<Value> {
        self.post(
            "/api/v1/acl/grant",
            &serde_json::json!({"uri": uri, "principal": principal, "level": level}),
        )
        .await
    }

    pub async fn acl_revoke(&self, uri: &str, principal: &str) -> Result<Value> {
        self.post(
            "/api/v1/acl/revoke",
            &serde_json::json!({"uri": uri, "principal": principal}),
        )
        .await
    }

    pub async fn acl_delete(&self, uri: &str) -> Result<Value> {
        self.delete("/api/v1/acl", &[("uri".to_string(), uri.to_string())])
            .await
    }

    fn build_write_body(
        uri: &str,
        content: &str,
        mode: &str,
        wait: bool,
        processing_mode: &str,
    ) -> Value {
        let mut body = serde_json::json!({
            "uri": uri,
            "content": content,
            "mode": mode,
            "wait": wait,
            "processing_mode": processing_mode,
        });
        compact_request_body(&mut body);
        body
    }

    pub async fn reindex(
        &self,
        uri: &str,
        mode: &str,
        wait: bool,
        force: bool,
        tags: Vec<String>,
        tag_mode: &str,
        recursive: bool,
    ) -> Result<serde_json::Value> {
        let mut body = serde_json::json!({
            "uri": uri,
            "mode": mode,
            "wait": wait,
        });
        if force {
            body["force"] = serde_json::json!(true);
        }
        if !recursive {
            body["recursive"] = serde_json::json!(false);
        }
        add_resource_tag_fields(&mut body, &tags, tag_mode);
        self.post("/api/v1/content/reindex", &body).await
    }

    pub async fn consistency(&self, uri: &str) -> Result<serde_json::Value> {
        let body = serde_json::json!({
            "uri": uri,
        });
        self.post("/api/v1/system/consistency", &body).await
    }

    /// Download file as raw bytes
    pub async fn get_bytes(&self, uri: &str) -> Result<Vec<u8>> {
        let url = format!("{}/api/v1/content/download", self.base.base_url);
        let params = vec![
            ("uri".to_string(), uri.to_string()),
            ("profile".to_string(), "0".to_string()),
        ];

        let request = self
            .base
            .http
            .get(&url)
            .headers(self.base.build_headers())
            .query(&params);
        let response = self
            .base
            .send_request(request, "HTTP request failed")
            .await?;

        let status = response.status();
        if !status.is_success() {
            let bytes = response
                .bytes()
                .await
                .map_err(|e| Error::from_reqwest("Failed to read error response", e))?;

            return Err(crate::base_client::api_error_from_body(&bytes, status));
        }

        response
            .bytes()
            .await
            .map(|b| b.to_vec())
            .map_err(|e| Error::from_reqwest("Failed to read response bytes", e))
    }

    // ============ Filesystem Methods ============

    pub async fn ls(
        &self,
        uri: &str,
        simple: bool,
        recursive: bool,
        output: &str,
        abs_limit: i32,
        include_abstract: Option<bool>,
        include_overview: Option<bool>,
        overview_limit: i32,
        show_all_hidden: bool,
        node_limit: i32,
        offset: i32,
        limit: Option<i32>,
        sort_by: Option<&str>,
        sort_order: Option<&str>,
        extra_fields: &[String],
        tags: &[String],
        include_tags: bool,
    ) -> Result<serde_json::Value> {
        let mut params = vec![
            ("uri".to_string(), uri.to_string()),
            ("simple".to_string(), simple.to_string()),
            ("recursive".to_string(), recursive.to_string()),
            ("output".to_string(), output.to_string()),
            ("abs_limit".to_string(), abs_limit.to_string()),
            ("overview_limit".to_string(), overview_limit.to_string()),
            ("show_all_hidden".to_string(), show_all_hidden.to_string()),
            ("node_limit".to_string(), node_limit.to_string()),
        ];
        if let Some(value) = include_abstract {
            params.push(("include_abstract".to_string(), value.to_string()));
        }
        if let Some(value) = include_overview {
            params.push(("include_overview".to_string(), value.to_string()));
        }
        if offset != 0 {
            params.push(("offset".to_string(), offset.to_string()));
        }
        if let Some(limit) = limit {
            params.push(("limit".to_string(), limit.to_string()));
        }
        if let Some(sort_by) = sort_by {
            params.push(("sort_by".to_string(), sort_by.to_string()));
            if let Some(sort_order) = sort_order {
                params.push(("sort_order".to_string(), sort_order.to_string()));
            }
        }
        for field in extra_fields {
            params.push(("extra_fields".to_string(), field.clone()));
        }
        for tag in tags {
            params.push(("tags".to_string(), tag.clone()));
        }
        if include_tags {
            params.push(("include_tags".to_string(), "true".to_string()));
        }
        self.get("/api/v1/fs/ls", &params).await
    }

    pub async fn tree(
        &self,
        uri: &str,
        output: &str,
        abs_limit: i32,
        include_abstract: Option<bool>,
        include_overview: Option<bool>,
        overview_limit: i32,
        show_all_hidden: bool,
        directories_only: bool,
        node_limit: i32,
        level_limit: i32,
        offset: i32,
        limit: Option<i32>,
        extra_fields: &[String],
        tags: &[String],
        include_tags: bool,
    ) -> Result<serde_json::Value> {
        let mut params = vec![
            ("uri".to_string(), uri.to_string()),
            ("output".to_string(), output.to_string()),
            ("abs_limit".to_string(), abs_limit.to_string()),
            ("show_all_hidden".to_string(), show_all_hidden.to_string()),
            ("node_limit".to_string(), node_limit.to_string()),
            ("level_limit".to_string(), level_limit.to_string()),
            ("overview_limit".to_string(), overview_limit.to_string()),
        ];
        if let Some(value) = include_abstract {
            params.push(("include_abstract".to_string(), value.to_string()));
        }
        if let Some(value) = include_overview {
            params.push(("include_overview".to_string(), value.to_string()));
        }
        if directories_only {
            params.push(("directories_only".to_string(), "true".to_string()));
        }
        if offset != 0 {
            params.push(("offset".to_string(), offset.to_string()));
        }
        if let Some(limit) = limit {
            params.push(("limit".to_string(), limit.to_string()));
        }
        for field in extra_fields {
            params.push(("extra_fields".to_string(), field.clone()));
        }
        for tag in tags {
            params.push(("tags".to_string(), tag.clone()));
        }
        if include_tags {
            params.push(("include_tags".to_string(), "true".to_string()));
        }
        self.get("/api/v1/fs/tree", &params).await
    }

    pub async fn mkdir(
        &self,
        uri: &str,
        description: Option<&str>,
        as_item: bool,
        item_attrs: Option<Value>,
        acl: Option<Value>,
    ) -> Result<serde_json::Value> {
        let mut body = match description {
            Some(description) => serde_json::json!({ "uri": uri, "description": description }),
            None => serde_json::json!({ "uri": uri }),
        };
        if let Some(acl) = acl {
            body["acl"] = acl;
        }
        if as_item {
            body["as_item"] = Value::Bool(true);
        }
        if let Some(item_attrs) = item_attrs {
            body["item_attrs"] = item_attrs;
        }
        let result: Value = self.post("/api/v1/fs/mkdir", &body).await?;
        if as_item
            && result
                .get("item_uuid")
                .and_then(Value::as_str)
                .is_none_or(|value| value.trim().is_empty())
        {
            return Err(Error::Api {
                code: Some("FAILED_PRECONDITION".to_string()),
                message: "Server did not confirm the Item declaration. Upgrade the server and check the target URI; an ordinary directory may already have been created.".to_string(),
                details: Some(serde_json::json!({"uri": uri, "stage": "item_declaration_confirmation"})),
                status: None,
            });
        }
        Ok(result)
    }

    pub async fn rm(
        &self,
        uri: &str,
        recursive: bool,
        wait: bool,
    ) -> Result<serde_json::Value> {
        let params = vec![
            ("uri".to_string(), uri.to_string()),
            ("recursive".to_string(), recursive.to_string()),
            ("wait".to_string(), wait.to_string()),
        ];
        self.delete("/api/v1/fs", &params).await
    }

    pub async fn mv(&self, from_uri: &str, to_uri: &str) -> Result<serde_json::Value> {
        let body = serde_json::json!({
            "from_uri": from_uri,
            "to_uri": to_uri,
        });
        self.post("/api/v1/fs/mv", &body).await
    }

    pub async fn cp(
        &self,
        from_uri: &str,
        to_uri: &str,
        recursive: bool,
    ) -> Result<serde_json::Value> {
        let body = serde_json::json!({
            "from_uri": from_uri,
            "to_uri": to_uri,
            "recursive": recursive,
        });
        self.post("/api/v1/fs/cp", &body).await
    }

    pub async fn stat(&self, uri: &str) -> Result<serde_json::Value> {
        let params = vec![("uri".to_string(), uri.to_string())];
        self.get("/api/v1/fs/stat", &params).await
    }

    pub async fn attrs(&self, uri: &str) -> Result<serde_json::Value> {
        let params = vec![("uri".to_string(), uri.to_string())];
        self.get("/api/v1/fs/attrs", &params).await
    }

    // ============ Search Methods ============

    pub async fn find(
        &self,
        query: String,
        uri: String,
        image: Option<String>,
        node_limit: i32,
        threshold: Option<f64>,
        since: Option<String>,
        until: Option<String>,
        time_field: Option<String>,
        level: Option<Vec<i32>>,
        context_type: Option<Vec<String>>,
        tags: Option<Vec<String>>,
        extra_fields: Option<Vec<String>>,
        read_content: bool,
        events_time_decay_protection: Option<String>,
        filter: Option<&Value>,
        search_as_item: bool,
        args: Option<&Map<String, Value>>,
    ) -> Result<serde_json::Value> {
        let image_url = normalize_image_input(image)?;
        let mut body = serde_json::json!({
            "query": query,
            "image_url": image_url,
            "target_uri": uri,
            "limit": node_limit,
            "score_threshold": threshold,
            "since": since,
            "until": until,
            "time_field": time_field,
            "level": level,
            "context_type": context_type,
            "filter": filter,
            "tags": tags,
            "extra_fields": extra_fields,
            "read_content": read_content.then_some(true),
            "events_time_decay_protection": events_time_decay_protection,
            "args": args,
            "search_as_item": search_as_item.then_some(true),
        });
        compact_request_body(&mut body);
        self.post("/api/v1/search/find", &body).await
    }

    pub async fn search(
        &self,
        query: String,
        uri: String,
        image: Option<String>,
        search_type: String,
        mode: String,
        session_id: Option<String>,
        node_limit: i32,
        threshold: Option<f64>,
        since: Option<String>,
        until: Option<String>,
        time_field: Option<String>,
        level: Option<Vec<i32>>,
        context_type: Option<Vec<String>>,
        tags: Option<Vec<String>>,
        extra_fields: Option<Vec<String>>,
        read_content: bool,
        events_time_decay_protection: Option<String>,
        filter: Option<&Value>,
        search_as_item: bool,
        args: Option<&Map<String, Value>>,
    ) -> Result<serde_json::Value> {
        let image_url = normalize_image_input(image)?;
        let mut body = serde_json::json!({
            "query": query,
            "image_url": image_url,
            "search_type": search_type,
            // Preserve the legacy request shape for servers without context mode.
            "mode": (mode != "list").then_some(mode),
            "target_uri": uri,
            "session_id": session_id,
            "limit": node_limit,
            "score_threshold": threshold,
            "since": since,
            "until": until,
            "time_field": time_field,
            "level": level,
            "context_type": context_type,
            "filter": filter,
            "tags": tags,
            "extra_fields": extra_fields,
            "read_content": read_content.then_some(true),
            "events_time_decay_protection": events_time_decay_protection,
            "args": args,
            "search_as_item": search_as_item.then_some(true),
        });
        compact_request_body(&mut body);
        self.post("/api/v1/search/search", &body).await
    }

    pub async fn grep(
        &self,
        uri: &[String],
        exclude_uri: Option<String>,
        pattern: &str,
        ignore_case: bool,
        tags: &[String],
        files_with_matches: bool,
        before_context: i32,
        after_context: i32,
        include_tags: bool,
        extra_fields: Option<&[String]>,
        node_limit: i32,
        level_limit: i32,
        strict: bool,
    ) -> Result<serde_json::Value> {
        let mut body = serde_json::json!({
            "uri": pattern_search_scope(uri),
            "exclude_uri": exclude_uri,
            "pattern": pattern,
            "case_insensitive": ignore_case,
            "tags": (!tags.is_empty()).then(|| tags),
            "files_with_matches": files_with_matches.then_some(true),
            "before_context": (before_context > 0).then_some(before_context),
            "after_context": (after_context > 0).then_some(after_context),
            "include_tags": include_tags.then_some(true),
            "extra_fields": extra_fields,
            "node_limit": node_limit,
            "level_limit": level_limit,
            "strict": strict.then_some(true),
        });
        compact_request_body(&mut body);
        self.post("/api/v1/search/grep", &body).await
    }

    pub async fn glob(
        &self,
        pattern: &str,
        uri: &[String],
        node_limit: i32,
        extra_fields: Option<&[String]>,
        tags: &[String],
        include_tags: bool,
    ) -> Result<serde_json::Value> {
        let mut body = serde_json::json!({
            "pattern": pattern,
            "uri": pattern_search_scope(uri),
            "node_limit": node_limit,
            "tags": (!tags.is_empty()).then(|| tags),
            "include_tags": include_tags.then_some(true),
        });
        if let Some(fields) = extra_fields {
            body["extra_fields"] = serde_json::json!(fields);
        }
        compact_request_body(&mut body);
        self.post("/api/v1/search/glob", &body).await
    }

    // ============ Resource Methods ============

    pub async fn add_resource(
        &self,
        path: &str,
        add_type: Option<String>,
        to: Option<String>,
        parent: Option<String>,
        parent_auto_create: Option<String>,
        reason: &str,
        instruction: &str,
        wait: bool,
        strict: bool,
        ignore_dirs: Option<String>,
        include: Option<String>,
        exclude: Option<String>,
        directly_upload_media: bool,
        watch_interval: f64,
        processing_mode: String,
        resource_args: Option<Map<String, Value>>,
        tags: Vec<String>,
        tag_mode: String,
        as_item: bool,
        item_attrs: Option<Value>,
        acl: Option<Value>,
        show_progress: bool,
        verbose: bool,
    ) -> Result<serde_json::Value> {
        let path_obj = Path::new(path);
        let args = Value::Object(resource_args.unwrap_or_default());

        // Determine effective parent and create_parent flag.
        // Only send create_parent when the user explicitly selected
        // --parent-auto-create, so older servers that do not support the
        // field still accept the request.
        let (effective_parent, create_parent) = match (parent, parent_auto_create) {
            (Some(p), None) => (Some(p), false),
            (None, Some(p)) => (Some(p), true),
            (None, None) => (None, false),
            (Some(_), Some(_)) => unreachable!("handled in cli"),
        };

        let build_body = |base: serde_json::Value| {
            let mut body = base;
            if let Some(acl) = &acl {
                body["acl"] = acl.clone();
            }
            add_resource_tag_fields(&mut body, &tags, &tag_mode);
            if as_item {
                body["as_item"] = Value::Bool(true);
            }
            if let Some(item_attrs) = &item_attrs {
                body["item_attrs"] = item_attrs.clone();
            }
            if create_parent {
                body.as_object_mut()
                    .expect("add_resource request body must be an object")
                    .insert("create_parent".to_string(), serde_json::Value::Bool(true));
            }
            compact_request_body(&mut body);
            body
        };

        // A declared Connector add_type sends the path verbatim as a remote
        // source; never interpret it as a local file to upload.
        let submitted: Value = if add_type.is_none() && path_obj.exists() {
            if path_obj.is_dir() {
                let source_name = path_obj
                    .file_name()
                    .and_then(|n| n.to_str())
                    .map(|s| s.to_string());
                let zip_file = if show_progress {
                    self.zip_directory_with_progress(path_obj, verbose, ignore_dirs.as_deref())?
                } else {
                    self.zip_directory(path_obj, ignore_dirs.as_deref())?
                };
                let temp_file_id = if show_progress {
                    self.upload_temp_file_with_progress(zip_file.path(), verbose)
                        .await?
                } else {
                    self.upload_temp_file(zip_file.path()).await?
                };

                let body = build_body(serde_json::json!({
                    "temp_file_id": temp_file_id,
                    "source_name": source_name,
                    "to": to,
                    "parent": effective_parent,
                    "reason": reason,
                    "instruction": instruction,
                    "wait": false,
                    "strict": strict,
                    "ignore_dirs": ignore_dirs,
                    "include": include,
                    "exclude": exclude,
                    "directly_upload_media": directly_upload_media,
                    "watch_interval": watch_interval,
                    "processing_mode": processing_mode.as_str(),
                    "args": args.clone(),
                }));

                let dynamic_timeout =
                    TimeoutConfig::for_resource_processing().calculate(zip_file.path())?;
                self.base
                    .post_with_timeout("/api/v1/resources", &body, dynamic_timeout)
                    .await
            } else if path_obj.is_file() {
                let source_name = path_obj
                    .file_name()
                    .and_then(|n| n.to_str())
                    .map(|s| s.to_string());
                let temp_file_id = if show_progress {
                    self.upload_temp_file_with_progress(path_obj, verbose)
                        .await?
                } else {
                    self.upload_temp_file(path_obj).await?
                };

                let body = build_body(serde_json::json!({
                    "temp_file_id": temp_file_id,
                    "source_name": source_name,
                    "to": to,
                    "parent": effective_parent,
                    "reason": reason,
                    "instruction": instruction,
                    "wait": false,
                    "strict": strict,
                    "ignore_dirs": ignore_dirs,
                    "include": include,
                    "exclude": exclude,
                    "directly_upload_media": directly_upload_media,
                    "watch_interval": watch_interval,
                    "processing_mode": processing_mode.as_str(),
                    "args": args.clone(),
                }));

                let dynamic_timeout =
                    TimeoutConfig::for_resource_processing().calculate(path_obj)?;
                self.base
                    .post_with_timeout("/api/v1/resources", &body, dynamic_timeout)
                    .await
            } else {
                let body = build_body(serde_json::json!({
                    "path": path,
                    "to": to,
                    "parent": effective_parent,
                    "reason": reason,
                    "instruction": instruction,
                    "wait": false,
                    "strict": strict,
                    "ignore_dirs": ignore_dirs,
                    "include": include,
                    "exclude": exclude,
                    "directly_upload_media": directly_upload_media,
                    "watch_interval": watch_interval,
                    "processing_mode": processing_mode.as_str(),
                    "args": args.clone(),
                }));

                self.post("/api/v1/resources", &body).await
            }
        } else {
            let body = build_body(serde_json::json!({
                "path": path,
                "add_type": add_type,
                "to": to,
                "parent": effective_parent,
                "reason": reason,
                "instruction": instruction,
                "wait": false,
                "strict": strict,
                "ignore_dirs": ignore_dirs,
                "include": include,
                "exclude": exclude,
                "directly_upload_media": directly_upload_media,
                "watch_interval": watch_interval,
                "processing_mode": processing_mode.as_str(),
                "args": args,
            }));

            self.post("/api/v1/resources", &body).await
        }?;

        if !wait {
            return Ok(submitted);
        }
        let task_id = submitted
            .get("task_id")
            .and_then(Value::as_str)
            .filter(|id| !id.is_empty())
            .ok_or_else(|| {
                Error::Client(
                    "Import response has no task_id; cannot wait for completion. \
                     Check 'ov task list' before submitting again."
                        .to_string(),
                )
            })?;
        self.wait_for_resource_task(
            task_id,
            tokio::signal::ctrl_c(),
            std::time::Duration::from_secs(1),
        )
        .await
    }

    /// Wait without an overall deadline. Each status GET retains the ordinary
    /// HTTP timeout. Consecutive observation failures are bounded, and retries
    /// never resubmit the import.
    async fn wait_for_resource_task(
        &self,
        task_id: &str,
        interrupted: impl std::future::Future<Output = std::io::Result<()>>,
        interval: std::time::Duration,
    ) -> Result<Value> {
        tokio::pin!(interrupted);
        let observation_error = |error: Error| {
            let code = Some(error.code().to_string());
            let (message, details, status) = match error {
                Error::Api {
                    message,
                    details,
                    status,
                    ..
                } => (message, details, status),
                other => (other.to_string(), None, None),
            };
            Error::Api {
                code,
                message: format!(
                    "{message}; task continues on the server; check with: ov task status {task_id}"
                ),
                details: Some(json!({"task_id": task_id, "details": details})),
                status,
            }
        };
        let poll = async {
            let mut retry = TaskPollRetry::new(interval);
            loop {
                let task = match self.get_task(task_id).await {
                    Ok(task) => {
                        retry.reset();
                        task
                    }
                    Err(err) => {
                        if let Some(delay) = retry.delay_after(&err) {
                            tokio::time::sleep(delay).await;
                            continue;
                        }
                        return Err(observation_error(err));
                    }
                };
                match task.get("status").and_then(Value::as_str) {
                    Some("completed") => {
                        let mut result = task.get("result").cloned().ok_or_else(|| {
                            observation_error(Error::Parse(format!(
                                "Completed task {task_id} has no result"
                            )))
                        })?;
                        if !result.is_object() {
                            return Err(observation_error(Error::Parse(format!(
                                "Completed task {task_id} has an invalid result"
                            ))));
                        }
                        // Return the task result plus task_id for inspection.
                        // The server's wait=true response omits this extra field.
                        result["task_id"] = json!(task_id);
                        return Ok(result);
                    }
                    Some("cancelled") => {
                        // 服务端取消任务时会清空 result 和 error，需显式保留取消语义。
                        return Err(Error::Api {
                            code: Some("CANCELLED".into()),
                            message: format!(
                                "Task {task_id} cancelled; check with: ov task status {task_id}"
                            ),
                            details: Some(json!({"task_id": task_id, "status": "cancelled"})),
                            status: None,
                        });
                    }
                    Some("failed") => {
                        let result = &task["result"];
                        return Err(Error::Api {
                            code: result["code"].as_str().map(str::to_string),
                            message: format!(
                                "Task {task_id} failed: {}",
                                task["error"]
                                    .as_str()
                                    .unwrap_or("resource processing failed")
                            ),
                            details: Some(json!({
                                "task_id": task_id,
                                "status": "failed",
                                "details": result.get("details"),
                            })),
                            status: None,
                        });
                    }
                    Some("pending" | "running" | "cancelling") => {}
                    _ => {
                        return Err(observation_error(Error::Parse(format!(
                            "Task {task_id} returned an invalid status"
                        ))));
                    }
                }
                tokio::time::sleep(interval).await;
            }
        };
        tokio::select! {
            result = poll => result,
            signal = &mut interrupted => {
                signal.map_err(|error| observation_error(Error::Io(error)))?;
                Err(Error::Api {
                    code: Some("INTERRUPTED".into()),
                    message: format!("Stopped waiting. The server task was not cancelled. Check progress with: ov task status {task_id}"),
                    details: Some(json!({"task_id": task_id})),
                    status: None,
                })
            }
        }
    }

    pub async fn add_skill(
        &self,
        data: &str,
        wait: bool,
        show_progress: bool,
        verbose: bool,
        source_metadata: Option<Value>,
        target_uri: Option<&str>,
        skills: &[String],
        list_only: bool,
    ) -> Result<serde_json::Value> {
        let path = Path::new(data);
        let mut body = json!({"wait": wait});
        if !skills.is_empty() {
            body["skills"] = json!(skills);
        }
        if list_only {
            body["list_only"] = json!(true);
        }
        if let Some(target_uri) = target_uri {
            body["target_uri"] = json!(target_uri);
        }
        if let Some(metadata) = source_metadata {
            body["source_metadata"] = metadata;
        } else if path.exists() {
            body["source_metadata"] = json!({"type": "local", "source": data, "path": data});
        }
        if path.is_dir() || path.is_file() {
            let archive = if path.is_dir() {
                Some(if show_progress {
                    self.zip_directory_with_progress(path, verbose, None)?
                } else {
                    self.zip_directory(path, None)?
                })
            } else {
                None
            };
            let upload = archive.as_ref().map(|file| file.path()).unwrap_or(path);
            let id = if show_progress {
                self.upload_temp_file_with_progress(upload, verbose).await?
            } else {
                self.upload_temp_file(upload).await?
            };
            body["temp_file_id"] = json!(id);
            let dynamic_timeout = TimeoutConfig::for_resource_processing().calculate(upload)?;
            self.base
                .post_with_timeout("/api/v1/skills", &body, dynamic_timeout)
                .await
        } else {
            body["data"] = json!(data);
            self.post("/api/v1/skills", &body).await
        }
    }

    pub async fn skills_list(
        &self,
        node_limit: i32,
        target_uri: Option<&str>,
    ) -> Result<serde_json::Value> {
        let mut params = vec![("node_limit".to_string(), node_limit.to_string())];
        if let Some(target_uri) = target_uri {
            params.push(("target_uri".to_string(), target_uri.to_string()));
        }
        self.get("/api/v1/skills", &params).await
    }

    pub async fn skill_show(
        &self,
        name: &str,
        include_content: bool,
        include_files: bool,
        include_source: bool,
        level: Option<i32>,
        target_uri: Option<&str>,
    ) -> Result<serde_json::Value> {
        let path = format!("/api/v1/skills/{}", name);
        let mut params = vec![
            ("include_content".to_string(), include_content.to_string()),
            ("include_files".to_string(), include_files.to_string()),
            ("include_source".to_string(), include_source.to_string()),
        ];
        if let Some(level) = level {
            params.push(("level".to_string(), level.to_string()));
        }
        if let Some(target_uri) = target_uri {
            params.push(("target_uri".to_string(), target_uri.to_string()));
        }
        self.get(&path, &params).await
    }

    pub async fn skill_find(
        &self,
        query: &str,
        node_limit: i32,
        threshold: Option<f64>,
        level: Option<Vec<i32>>,
        target_uri: Option<&str>,
    ) -> Result<serde_json::Value> {
        let mut body = serde_json::json!({
            "query": query,
            "limit": node_limit,
            "score_threshold": threshold,
            "level": level,
        });
        if let Some(target_uri) = target_uri {
            body["target_uri"] = serde_json::Value::String(target_uri.to_string());
        }
        self.post("/api/v1/skills/find", &body).await
    }

    pub async fn skill_validate(&self, path: &str, strict: bool) -> Result<serde_json::Value> {
        let path_obj = Path::new(path);
        if !path_obj.exists() {
            return Err(Error::Client(format!(
                "Skill path '{}' does not exist.",
                path
            )));
        }

        let skill_file = if path_obj.is_dir() {
            let skill_file = path_obj.join("SKILL.md");
            if !skill_file.is_file() {
                return Err(Error::Client(format!(
                    "SKILL.md not found in '{}'.",
                    path_obj.display()
                )));
            }
            skill_file
        } else if path_obj.is_file() {
            if path_obj.file_name().and_then(|name| name.to_str()) != Some("SKILL.md") {
                return Err(Error::Client(
                    "Validate expects a SKILL.md file or a skill directory.".to_string(),
                ));
            }
            path_obj.to_path_buf()
        } else {
            return Err(Error::Client(format!(
                "Skill path '{}' is not a file or directory.",
                path
            )));
        };

        let content = std::fs::read_to_string(&skill_file).map_err(|e| {
            Error::Client(format!(
                "Failed to read skill file '{}': {}",
                skill_file.display(),
                e
            ))
        })?;
        let skill_dir_name = skill_file
            .parent()
            .and_then(|parent| parent.file_name())
            .and_then(|name| name.to_str())
            .unwrap_or("")
            .to_string();
        let body = serde_json::json!({
            "data": content,
            "strict": strict,
            "source_path": skill_file.to_string_lossy(),
            "skill_dir_name": skill_dir_name,
        });
        self.post("/api/v1/skills/validate", &body).await
    }

    pub async fn skill_update(
        &self,
        name: &str,
        data: &str,
        wait: bool,
        show_progress: bool,
        verbose: bool,
        source_metadata: Option<Value>,
        target_uri: Option<&str>,
    ) -> Result<serde_json::Value> {
        let endpoint = format!("/api/v1/skills/{}", name);
        let path_obj = Path::new(data);
        let attach_target_uri = |body: &mut Value| {
            if let Some(target_uri) = target_uri {
                body["target_uri"] = serde_json::Value::String(target_uri.to_string());
            }
        };

        if path_obj.exists() {
            if path_obj.is_dir() {
                let zip_file = if show_progress {
                    self.zip_directory_with_progress(path_obj, verbose, None)?
                } else {
                    self.zip_directory(path_obj, None)?
                };
                let temp_file_id = if show_progress {
                    self.upload_temp_file_with_progress(zip_file.path(), verbose)
                        .await?
                } else {
                    self.upload_temp_file(zip_file.path()).await?
                };
                let mut body = serde_json::json!({
                    "temp_file_id": temp_file_id,
                    "wait": wait,
                });
                if let Some(source_metadata) = source_metadata.clone() {
                    body["source_metadata"] = source_metadata;
                }
                attach_target_uri(&mut body);
                self.put(&endpoint, &body).await
            } else if path_obj.is_file() {
                let temp_file_id = if show_progress {
                    self.upload_temp_file_with_progress(path_obj, verbose)
                        .await?
                } else {
                    self.upload_temp_file(path_obj).await?
                };
                let mut body = serde_json::json!({
                    "temp_file_id": temp_file_id,
                    "wait": wait,
                });
                if let Some(source_metadata) = source_metadata.clone() {
                    body["source_metadata"] = source_metadata;
                }
                attach_target_uri(&mut body);
                self.put(&endpoint, &body).await
            } else {
                let mut body = serde_json::json!({
                    "data": data,
                    "wait": wait,
                });
                if let Some(source_metadata) = source_metadata.clone() {
                    body["source_metadata"] = source_metadata;
                }
                attach_target_uri(&mut body);
                self.put(&endpoint, &body).await
            }
        } else {
            let mut body = serde_json::json!({
                "data": data,
                "wait": wait,
            });
            if let Some(source_metadata) = source_metadata {
                body["source_metadata"] = source_metadata;
            }
            attach_target_uri(&mut body);
            self.put(&endpoint, &body).await
        }
    }

    pub async fn skill_remove(
        &self,
        name: &str,
        target_uri: Option<&str>,
    ) -> Result<serde_json::Value> {
        let path = format!("/api/v1/skills/{}", name);
        let params: Vec<(String, String)> = if let Some(target_uri) = target_uri {
            vec![("target_uri".to_string(), target_uri.to_string())]
        } else {
            Vec::new()
        };
        self.delete(&path, &params).await
    }

    // ============ Task Methods ============

    pub async fn get_task(&self, task_id: &str) -> Result<serde_json::Value> {
        let path = format!("/api/v1/tasks/{task_id}");
        self.get(&path, &[]).await
    }

    pub async fn cancel_task(&self, task_id: &str) -> Result<serde_json::Value> {
        let path = format!("/api/v1/tasks/{task_id}/cancel");
        self.post(&path, &serde_json::json!({})).await
    }

    pub async fn list_tasks(
        &self,
        task_type: Option<&str>,
        status: Option<&str>,
    ) -> Result<serde_json::Value> {
        let mut params: Vec<(String, String)> = Vec::new();
        if let Some(t) = task_type {
            params.push(("task_type".to_string(), t.to_string()));
        }
        if let Some(s) = status {
            params.push(("status".to_string(), s.to_string()));
        }
        self.get("/api/v1/tasks", &params).await
    }

    pub async fn emit_task(
        &self,
        task_type: &str,
        args: Map<String, Value>,
    ) -> Result<serde_json::Value> {
        let body = json!({
            "task_type": task_type,
            "args": Value::Object(args),
        });
        self.post("/api/v1/tasks/emit", &body).await
    }

    // ============ Pack Methods ============

    async fn stream_response_to_file(
        &self,
        response: reqwest::Response,
        final_path: &Path,
        expected_sha256: Option<&str>,
        limiter: &mut DownloadLimiter,
    ) -> Result<()> {
        let parent = final_path.parent().unwrap_or_else(|| Path::new("."));
        tokio::fs::create_dir_all(parent).await?;
        let file_name = final_path
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("ovpack");
        let temp_path = parent.join(format!(".{file_name}.{}.tmp", uuid::Uuid::new_v4().simple()));

        let write_result: Result<()> = async {
            let mut file = tokio::fs::File::create(&temp_path).await?;
            let mut hasher = expected_sha256.map(|_| Sha256::new());
            let mut stream = response.bytes_stream();
            loop {
                let chunk = if self.pack_download_http.is_some() {
                    tokio::time::timeout(self.timeout, stream.next())
                        .await
                        .map_err(|_| Error::Timeout("Waiting for OVPack response data".into()))?
                } else {
                    stream.next().await
                };
                let Some(chunk) = chunk else { break };
                let bytes =
                    chunk.map_err(|e| Error::from_reqwest("Failed to read response stream", e))?;
                for slice in bytes.chunks(limiter.slice_size()) {
                    limiter.consume(slice.len()).await;
                    if let Some(h) = hasher.as_mut() {
                        h.update(slice);
                    }
                    file.write_all(slice).await?;
                }
            }
            file.flush().await?;
            drop(file);

            if let (Some(expected), Some(h)) = (expected_sha256, hasher) {
                let actual = hex::encode(h.finalize());
                if actual != expected.to_ascii_lowercase() {
                    return Err(Error::Client(format!(
                        "Downloaded OVPack file checksum mismatch for {}: expected {}, got {}",
                        final_path.display(),
                        expected,
                        actual
                    )));
                }
            }
            Ok(())
        }
        .await;

        if let Err(err) = write_result {
            let _ = tokio::fs::remove_file(&temp_path).await;
            return Err(err);
        }

        if let Err(err) = tokio::fs::rename(&temp_path, final_path).await {
            let _ = tokio::fs::remove_file(&temp_path).await;
            return Err(err.into());
        }
        Ok(())
    }

    async fn download_pack_artifact_with_retry(
        &self,
        download_path: &str,
        final_path: &Path,
        expected_sha256: Option<&str>,
        limiter: &mut DownloadLimiter,
    ) -> Result<()> {
        let url = format!("{}{}", self.base.base_url, download_path);
        let mut last_err = None;
        for attempt in 0..3 {
            let request = self
                .pack_http()
                .get(&url)
                .headers(self.base.build_headers())
                .query(&[("profile", "0")]);
            let response = match self.send_pack_download(request).await {
                Ok(resp) => resp,
                Err(err) => {
                    last_err = Some(err);
                    if attempt < 2 {
                        tokio::time::sleep(std::time::Duration::from_millis(200 * (attempt + 1)))
                            .await;
                        continue;
                    }
                    break;
                }
            };
            let status = response.status();
            if !status.is_success() {
                let bytes = tokio::time::timeout(self.timeout, response.bytes())
                    .await
                    .map_err(|_| Error::Timeout("Waiting for OVPack error response".into()))?
                    .map_err(|e| Error::from_reqwest("Failed to read error response", e))?;
                return Err(crate::base_client::api_error_from_body(&bytes, status));
            }
            match self
                .stream_response_to_file(response, final_path, expected_sha256, limiter)
                .await
            {
                Ok(()) => return Ok(()),
                Err(err) => {
                    last_err = Some(err);
                    if attempt < 2 {
                        tokio::time::sleep(std::time::Duration::from_millis(200 * (attempt + 1)))
                            .await;
                        continue;
                    }
                }
            }
        }
        Err(last_err.unwrap_or_else(|| Error::Client("Failed to download OVPack artifact".into())))
    }

    async fn wait_for_pack_task(&self, task_id: &str) -> Result<Value> {
        const POLL_INTERVAL: std::time::Duration = std::time::Duration::from_millis(200);
        let mut retry = TaskPollRetry::new(POLL_INTERVAL);
        loop {
            let task = match self.get_task(task_id).await {
                Ok(task) => {
                    retry.reset();
                    task
                }
                Err(err) => {
                    if let Some(delay) = retry.delay_after(&err) {
                        tokio::time::sleep(delay).await;
                        continue;
                    }
                    return Err(err);
                }
            };
            let status = task["status"].as_str().unwrap_or("");
            match status {
                "completed" => return Ok(task["result"].clone()),
                "failed" | "cancelled" => {
                    let message = task["error"]
                        .as_str()
                        .unwrap_or("OVPack task failed")
                        .to_string();
                    let code = task["result"]["code"].as_str().map(str::to_string);
                    let details = task["result"].get("details").cloned();
                    return Err(Error::Api {
                        code,
                        message,
                        details,
                        status: None,
                    });
                }
                _ => tokio::time::sleep(POLL_INTERVAL).await,
            }
        }
    }

    fn resolve_bundle_child_path(
        base_dir: &Path,
        filename: &str,
        require_contained_file: bool,
    ) -> Result<PathBuf> {
        if filename.is_empty()
            || filename == "."
            || filename == ".."
            || filename.contains('/')
            || filename.contains('\\')
            || filename.contains('\0')
            || filename.contains(':')
        {
            return Err(Error::Client(format!(
                "Invalid OVPack bundle filename: {filename}"
            )));
        }
        let mut components = Path::new(filename).components();
        if !matches!(
            (components.next(), components.next()),
            (Some(std::path::Component::Normal(_)), None)
        ) {
            return Err(Error::Client(format!(
                "Invalid OVPack bundle filename: {filename}"
            )));
        }

        let candidate = base_dir.join(filename);
        if candidate.parent() != Some(base_dir) {
            return Err(Error::Client(format!(
                "OVPack bundle filename escapes target directory: {filename}"
            )));
        }
        if require_contained_file {
            if !candidate.is_file() {
                return Err(Error::Client(format!(
                    "Missing OVPack bundle part file: {}",
                    candidate.display()
                )));
            }
            let canonical_dir = std::fs::canonicalize(base_dir)?;
            let canonical_file = std::fs::canonicalize(&candidate)?;
            if canonical_file.parent() != Some(canonical_dir.as_path()) {
                return Err(Error::Client(format!(
                    "OVPack bundle part escapes bundle directory: {filename}"
                )));
            }
        }
        Ok(candidate)
    }

    async fn request_pack_bundle(
        &self,
        endpoint: &str,
        mut body: Value,
        to: &str,
        show_progress: bool,
    ) -> Result<Value> {
        let out_dir = PathBuf::from(to);
        if out_dir.is_file() {
            return Err(Error::Client(format!(
                "Output path '{}' is an existing file; multi-part OVPack requires a directory path",
                out_dir.display()
            )));
        }
        tokio::fs::create_dir_all(&out_dir).await?;

        body["wait"] = json!(false);
        let progress = show_progress.then(|| {
            ProgressGuard::new("Preparing multi-part OVPack on server", "OVPack download failed")
        });
        let submitted: Value = self.post(endpoint, &body).await?;
        let task_id = submitted["task_id"]
            .as_str()
            .ok_or_else(|| Error::Parse("Missing task_id in OVPack submission response".into()))?;
        let bundle_result = self.wait_for_pack_task(task_id).await?;

        let parts = bundle_result["parts"]
            .as_array()
            .ok_or_else(|| Error::Parse("Missing parts in multi-part OVPack task result".into()))?;
        let total_parts = parts.len();
        let mut downloaded_parts = Vec::with_capacity(total_parts);
        let mut limiter = DownloadLimiter::new(self.pack_download_bytes_per_second);

        for (idx, part) in parts.iter().enumerate() {
            let filename = part["filename"]
                .as_str()
                .ok_or_else(|| Error::Parse("Missing filename in OVPack part".into()))?;
            let download_path = part["download_path"]
                .as_str()
                .ok_or_else(|| Error::Parse("Missing download_path in OVPack part".into()))?;
            let expected_sha = part["sha256"].as_str();
            if let Some(progress) = &progress {
                progress.set_message(format!(
                    "Downloading OVPack part {}/{} ({filename})",
                    idx + 1,
                    total_parts
                ));
            }
            let part_path = Self::resolve_bundle_child_path(&out_dir, filename, false)?;
            self.download_pack_artifact_with_retry(
                download_path,
                &part_path,
                expected_sha,
                &mut limiter,
            )
            .await?;
            downloaded_parts.push(part_path.to_string_lossy().into_owned());
        }

        let manifest_meta = &bundle_result["manifest"];
        let manifest_filename = manifest_meta["filename"].as_str().unwrap_or("manifest.json");
        let manifest_download_path = manifest_meta["download_path"]
            .as_str()
            .ok_or_else(|| Error::Parse("Missing manifest download_path".into()))?;
        let manifest_path = Self::resolve_bundle_child_path(&out_dir, manifest_filename, false)?;
        if let Some(progress) = &progress {
            progress.set_message("Downloading OVPack manifest.json");
        }
        self.download_pack_artifact_with_retry(
            manifest_download_path,
            &manifest_path,
            manifest_meta["sha256"].as_str(),
            &mut limiter,
        )
        .await?;

        if let Some(progress) = progress {
            progress.finish("OVPack download complete");
        }

        Ok(json!({
            "directory": out_dir.to_string_lossy(),
            "manifest": manifest_path.to_string_lossy(),
            "parts": downloaded_parts,
            "total_parts": total_parts,
            "bundle_id": bundle_result["bundle_id"],
            "task_id": task_id,
        }))
    }

    async fn request_pack(
        &self,
        endpoint: &str,
        mut body: Value,
        to: Option<&str>,
        default_name: &str,
        max_part_size: Option<u64>,
        show_progress: bool,
    ) -> Result<Value> {
        if let Some(limit) = max_part_size {
            body["max_part_size"] = json!(limit);
        }
        let Some(to) = to else {
            body["wait"] = json!(false);
            return self.post(endpoint, &body).await;
        };
        if max_part_size.is_some() {
            return self
                .request_pack_bundle(endpoint, body, to, show_progress)
                .await;
        }

        let url = format!("{}{}", self.base.base_url, endpoint);
        let request = self
            .pack_http()
            .post(&url)
            .headers(self.base.build_headers())
            .json(&body)
            .query(&[("profile", "0")]);
        let progress = show_progress.then(|| {
            ProgressGuard::new("Preparing OVPack on server", "OVPack download failed")
        });
        let response = self.send_pack_download(request).await?;

        let status = response.status();
        if !status.is_success() {
            let bytes = tokio::time::timeout(self.timeout, response.bytes())
                .await
                .map_err(|_| Error::Timeout("Waiting for OVPack error response".into()))?
                .map_err(|e| Error::from_reqwest("Failed to read error response", e))?;
            return Err(crate::base_client::api_error_from_body(&bytes, status));
        }

        let to_path = Path::new(to);
        let final_path = if to_path.is_dir() {
            to_path.join(format!("{}.ovpack", default_name))
        } else if !to.ends_with(".ovpack") {
            Path::new(&format!("{}.ovpack", to)).to_path_buf()
        } else {
            to_path.to_path_buf()
        };

        if let Some(progress) = &progress {
            progress.set_message("Downloading OVPack");
        }
        let mut limiter = DownloadLimiter::new(self.pack_download_bytes_per_second);
        self.stream_response_to_file(response, &final_path, None, &mut limiter)
            .await?;

        if let Some(progress) = progress {
            progress.finish("OVPack download complete");
        }

        Ok(json!({"file": final_path.to_string_lossy()}))
    }

    async fn post_pack_operation(
        &self,
        endpoint: &str,
        mut body: Value,
        wait: bool,
        show_progress: bool,
        message: &str,
    ) -> Result<serde_json::Value> {
        if !wait {
            body["wait"] = json!(false);
            return self.post(endpoint, &body).await;
        }
        let processing = show_progress
            .then(|| ProgressGuard::new(message, "OVPack processing failed"));
        let result = self.post(endpoint, &body).await?;
        if let Some(processing) = processing {
            processing.finish("OVPack processing complete");
        }
        Ok(result)
    }

    pub async fn export_ovpack(
        &self,
        uri: &str,
        to: Option<&str>,
        include_vectors: bool,
        max_part_size: Option<u64>,
        show_progress: bool,
    ) -> Result<Value> {
        let body = serde_json::json!({
            "uri": uri,
            "include_vectors": include_vectors,
        });
        let base_name = uri
            .trim_end_matches('/')
            .split('/')
            .last()
            .unwrap_or("export");
        self.request_pack(
            "/api/v1/pack/export",
            body,
            to,
            base_name,
            max_part_size,
            show_progress,
        )
        .await
    }

    pub async fn backup_ovpack(
        &self,
        to: Option<&str>,
        include_vectors: bool,
        max_part_size: Option<u64>,
        show_progress: bool,
    ) -> Result<Value> {
        self.request_pack(
            "/api/v1/pack/backup",
            serde_json::json!({"include_vectors": include_vectors}),
            to,
            "openviking-backup",
            max_part_size,
            show_progress,
        )
        .await
    }

    pub async fn backup_full_dump(&self, max_part_size: Option<u64>) -> Result<Value> {
        let mut body = json!({});
        if let Some(size) = max_part_size {
            body["max_part_size"] = json!(size);
        }
        self.post("/api/v1/admin/full-backup", &body).await
    }

    fn detect_pack_bundle(path: &Path) -> Result<Option<(PathBuf, Vec<PathBuf>)>> {
        if !path.exists() {
            return Err(Error::Client(format!(
                "Local ovpack path not found: {}",
                path.display()
            )));
        }
        let manifest_path = if path.is_dir() {
            let candidate = path.join("manifest.json");
            if !candidate.is_file() {
                return Err(Error::Client(format!(
                    "Missing manifest.json in OVPack bundle directory: {}",
                    path.display()
                )));
            }
            candidate
        } else if path.file_name().and_then(|n| n.to_str()) == Some("manifest.json") {
            path.to_path_buf()
        } else {
            return Ok(None);
        };

        let raw = std::fs::read(&manifest_path)?;
        let manifest: Value = serde_json::from_slice(&raw)
            .map_err(|e| Error::Client(format!("Invalid OVPack bundle manifest.json: {e}")))?;
        if manifest["kind"].as_str() != Some("openviking.ovpack.bundle") {
            return Err(Error::Client(format!(
                "Invalid OVPack bundle manifest kind in {}",
                manifest_path.display()
            )));
        }
        let parts = manifest["parts"]
            .as_array()
            .ok_or_else(|| Error::Client("Missing parts list in OVPack bundle manifest".into()))?;
        if parts.is_empty() {
            return Err(Error::Client("OVPack bundle manifest contains no parts".into()));
        }
        let bundle_dir = manifest_path.parent().unwrap_or_else(|| Path::new("."));
        let mut part_paths = Vec::with_capacity(parts.len());
        for part in parts {
            let filename = part["filename"]
                .as_str()
                .ok_or_else(|| Error::Client("Missing filename in OVPack bundle manifest part".into()))?;
            let part_path = Self::resolve_bundle_child_path(bundle_dir, filename, true)?;
            part_paths.push(part_path);
        }
        Ok(Some((manifest_path, part_paths)))
    }

    async fn upload_pack_input(
        &self,
        path: &Path,
        wait: bool,
        show_progress: bool,
        body: &mut Value,
    ) -> Result<()> {
        let bundle = Self::detect_pack_bundle(path)?;
        if let Some((manifest_path, part_paths)) = bundle {
            let mut uploads = Vec::with_capacity(part_paths.len() + 1);
            for path in std::iter::once(&manifest_path).chain(&part_paths) {
                uploads.push(self.upload_pack_file(path, wait, show_progress).await?);
            }
            return Self::set_pack_bundle_uploads(body, uploads);
        }
        let temp_file_id = self.upload_pack_file(path, wait, show_progress).await?;
        body["temp_file_id"] = json!(temp_file_id);
        Ok(())
    }

    fn set_pack_bundle_uploads(body: &mut Value, uploads: Vec<String>) -> Result<()> {
        let mut uploads = uploads.into_iter();
        body["manifest_temp_file_id"] = json!(uploads.next()
            .ok_or_else(|| Error::Parse("Missing OVPack manifest upload ID".into()))?);
        body["part_temp_file_ids"] = json!(uploads.collect::<Vec<_>>());
        Ok(())
    }

    pub async fn import_ovpack(
        &self,
        file_path: &str,
        parent: &str,
        on_conflict: Option<&str>,
        vector_mode: Option<&str>,
        wait: bool,
        show_progress: bool,
    ) -> Result<serde_json::Value> {
        let conflict_policy = on_conflict.unwrap_or("fail");
        let mut body = serde_json::json!({
            "parent": parent,
            "on_conflict": conflict_policy,
            "vector_mode": vector_mode.unwrap_or("auto"),
        });
        self.upload_pack_input(Path::new(file_path), wait, show_progress, &mut body)
            .await?;
        self.post_pack_operation(
            "/api/v1/pack/import",
            body,
            wait,
            show_progress,
            "Validating and importing OVPack on server",
        )
        .await
    }

    pub async fn restore_ovpack(
        &self,
        file_path: &str,
        on_conflict: Option<&str>,
        vector_mode: Option<&str>,
        wait: bool,
        show_progress: bool,
    ) -> Result<serde_json::Value> {
        let conflict_policy = on_conflict.unwrap_or("fail");
        let mut body = serde_json::json!({
            "on_conflict": conflict_policy,
            "vector_mode": vector_mode.unwrap_or("auto"),
        });
        self.upload_pack_input(Path::new(file_path), wait, show_progress, &mut body)
            .await?;
        self.post_pack_operation(
            "/api/v1/pack/restore",
            body,
            wait,
            show_progress,
            "Validating and restoring OVPack on server",
        )
        .await
    }

    async fn upload_pack_file(
        &self,
        path: &Path,
        wait: bool,
        show_progress: bool,
    ) -> Result<String> {
        if !path.exists() {
            return Err(Error::Client(format!(
                "Local ovpack file not found: {}",
                path.display()
            )));
        }
        if !path.is_file() {
            return Err(Error::Client(format!("Path is not a file: {}", path.display())));
        }

        let uploader = if wait {
            self.create_uploader()
        } else {
            self.create_uploader().with_upload_mode(Some("shared".into()))
        };
        if show_progress {
            uploader.upload_temp_file_with_progress(path, false).await
        } else {
            uploader.upload_temp_file(path).await
        }
    }

    // ============ Admin Methods ============

    pub async fn admin_create_account(
        &self,
        account_id: &str,
        admin_user_id: &str,
        seed: Option<&str>,
        user_config: Option<&Value>,
    ) -> Result<Value> {
        let mut body = Map::new();
        body.insert(
            "account_id".to_string(),
            Value::String(account_id.to_string()),
        );
        body.insert(
            "admin_user_id".to_string(),
            Value::String(admin_user_id.to_string()),
        );
        if let Some(config) = user_config {
            body.insert("user_config".to_string(), config.clone());
        }
        if let Some(seed) = seed {
            body.insert("seed".to_string(), Value::String(seed.to_string()));
        }
        self.post("/api/v1/admin/accounts", &Value::Object(body))
            .await
    }

    pub async fn admin_list_accounts(
        &self,
        name: Option<String>,
        limit: Option<u32>,
        page: u32,
    ) -> Result<Value> {
        let mut params = vec![];
        if let Some(n) = name {
            params.push(("name".to_string(), n));
        }
        if let Some(l) = limit {
            params.push(("limit".to_string(), l.to_string()));
            params.push(("page".to_string(), page.to_string()));
        }
        self.get("/api/v1/admin/accounts", &params).await
    }

    pub async fn admin_delete_account(&self, account_id: &str) -> Result<Value> {
        let path = format!("/api/v1/admin/accounts/{}", account_id);
        self.delete(&path, &[]).await
    }

    pub async fn admin_set_account_acl_enabled(
        &self,
        account_id: &str,
        enabled: bool,
    ) -> Result<Value> {
        let path = format!("/api/v1/admin/accounts/{}/configuration", account_id);
        self.patch(
            &path,
            &serde_json::json!({
                "settings": {
                    "acl": {
                        "enabled": enabled,
                    }
                }
            }),
            &[],
        )
        .await
    }

    pub async fn admin_register_user(
        &self,
        account_id: &str,
        user_id: &str,
        role: &str,
        seed: Option<&str>,
        user_config: Option<&Value>,
    ) -> Result<Value> {
        let path = format!("/api/v1/admin/accounts/{}/users", account_id);
        let mut body = Map::new();
        body.insert("user_id".to_string(), Value::String(user_id.to_string()));
        body.insert("role".to_string(), Value::String(role.to_string()));
        if let Some(config) = user_config {
            body.insert("user_config".to_string(), config.clone());
        }
        if let Some(seed) = seed {
            body.insert("seed".to_string(), Value::String(seed.to_string()));
        }
        self.post(&path, &Value::Object(body)).await
    }

    pub async fn admin_list_users(
        &self,
        account_id: &str,
        limit: Option<u32>,
        name: Option<String>,
        role: Option<String>,
        page: u32,
    ) -> Result<Value> {
        let path = format!("/api/v1/admin/accounts/{}/users", account_id);
        let mut params = vec![];
        if let Some(l) = limit {
            params.push(("limit".to_string(), l.to_string()));
            params.push(("page".to_string(), page.to_string()));
        }
        if let Some(n) = name {
            params.push(("name".to_string(), n));
        }
        if let Some(r) = role {
            params.push(("role".to_string(), r));
        }
        self.get(&path, &params).await
    }

    pub async fn admin_remove_user(&self, account_id: &str, user_id: &str) -> Result<Value> {
        let path = format!("/api/v1/admin/accounts/{}/users/{}", account_id, user_id);
        self.delete(&path, &[]).await
    }

    pub async fn admin_set_role(
        &self,
        account_id: &str,
        user_id: &str,
        role: &str,
    ) -> Result<Value> {
        let path = format!(
            "/api/v1/admin/accounts/{}/users/{}/role",
            account_id, user_id
        );
        let body = serde_json::json!({ "role": role });
        self.put(&path, &body).await
    }

    pub async fn admin_frozen_file(
        &self,
        account_id: &str,
        user_id: &str,
        file_path: &str,
        frozen: Option<bool>,
    ) -> Result<Value> {
        let path = format!(
            "/api/v1/admin/accounts/{}/users/{}/frozen-file",
            account_id, user_id
        );
        match frozen {
            Some(frozen) => {
                self.put(
                    &path,
                    &serde_json::json!({"path": file_path, "frozen": frozen}),
                )
                .await
            }
            None => {
                self.get(&path, &[("path".to_string(), file_path.to_string())])
                    .await
            }
        }
    }

    pub async fn admin_regenerate_key(
        &self,
        account_id: &str,
        user_id: &str,
        seed: Option<&str>,
    ) -> Result<Value> {
        let path = format!(
            "/api/v1/admin/accounts/{}/users/{}/key",
            account_id, user_id
        );
        let body = match seed {
            Some(seed) => serde_json::json!({ "seed": seed }),
            None => serde_json::json!({}),
        };
        self.post(&path, &body).await
    }

    pub async fn admin_create_group(&self, account_id: &str, group_id: &str) -> Result<Value> {
        let path = format!("/api/v1/admin/accounts/{}/groups", account_id);
        self.post(&path, &serde_json::json!({"group_id": group_id}))
            .await
    }

    pub async fn admin_list_groups(&self, account_id: &str) -> Result<Value> {
        let path = format!("/api/v1/admin/accounts/{}/groups", account_id);
        self.get(&path, &[]).await
    }

    pub async fn admin_delete_group(&self, account_id: &str, group_id: &str) -> Result<Value> {
        let path = format!("/api/v1/admin/accounts/{}/groups/{}", account_id, group_id);
        self.delete(&path, &[]).await
    }

    pub async fn admin_list_group_members(
        &self,
        account_id: &str,
        group_id: &str,
    ) -> Result<Value> {
        let path = format!(
            "/api/v1/admin/accounts/{}/groups/{}/members",
            account_id, group_id
        );
        self.get(&path, &[]).await
    }

    pub async fn admin_add_group_member(
        &self,
        account_id: &str,
        group_id: &str,
        user_id: &str,
    ) -> Result<Value> {
        let path = format!(
            "/api/v1/admin/accounts/{}/groups/{}/members",
            account_id, group_id
        );
        self.put(&path, &serde_json::json!({"user_ids": [user_id]}))
            .await
    }

    pub async fn admin_remove_group_member(
        &self,
        account_id: &str,
        group_id: &str,
        user_id: &str,
    ) -> Result<Value> {
        let path = format!(
            "/api/v1/admin/accounts/{}/groups/{}/members",
            account_id, group_id
        );
        self.delete_with_body(&path, &serde_json::json!({"user_ids": [user_id]}))
            .await
    }

    // ============ Debug Vector Methods ============

    /// Get paginated vector records
    pub async fn debug_vector_scroll(
        &self,
        limit: Option<u32>,
        cursor: Option<String>,
        uri_prefix: Option<String>,
    ) -> Result<(Vec<serde_json::Value>, Option<String>)> {
        let mut params = Vec::new();
        if let Some(l) = limit {
            params.push(("limit".to_string(), l.to_string()));
        }
        if let Some(c) = cursor {
            params.push(("cursor".to_string(), c));
        }
        if let Some(u) = uri_prefix {
            params.push(("uri".to_string(), u));
        }

        let result: serde_json::Value = self.get("/api/v1/debug/vector/scroll", &params).await?;
        let records = result["records"]
            .as_array()
            .ok_or_else(|| Error::Parse("Missing records in response".to_string()))?
            .clone();
        let next_cursor = result["next_cursor"].as_str().map(|s| s.to_string());

        Ok((records, next_cursor))
    }

    /// Get count of vector records
    pub async fn debug_vector_count(
        &self,
        filter: Option<&serde_json::Value>,
        uri_prefix: Option<String>,
    ) -> Result<u64> {
        let mut params = Vec::new();
        if let Some(f) = filter {
            params.push(("filter".to_string(), serde_json::to_string(f)?));
        }
        if let Some(u) = uri_prefix {
            params.push(("uri".to_string(), u));
        }

        let result: serde_json::Value = self.get("/api/v1/debug/vector/count", &params).await?;
        let count = result["count"]
            .as_u64()
            .ok_or_else(|| Error::Parse("Missing count in response".to_string()))?;

        Ok(count)
    }

    // ============ Privacy Config Methods ============

    pub async fn privacy_list_categories(&self) -> Result<serde_json::Value> {
        self.get("/api/v1/privacy-configs", &[]).await
    }

    pub async fn privacy_tree(&self, category: Option<&str>) -> Result<serde_json::Value> {
        let params = category
            .map(|value| vec![("category".to_string(), value.to_string())])
            .unwrap_or_default();
        self.get("/api/v1/privacy-configs/tree", &params).await
    }

    pub async fn privacy_list_targets(&self, category: &str) -> Result<serde_json::Value> {
        let path = format!("/api/v1/privacy-configs/{}", category);
        self.get(&path, &[]).await
    }

    pub async fn privacy_get_current(
        &self,
        category: &str,
        target_key: &str,
    ) -> Result<serde_json::Value> {
        let path = format!("/api/v1/privacy-configs/{}/{}", category, target_key);
        self.get(&path, &[]).await
    }

    pub async fn privacy_get_field(
        &self,
        category: &str,
        target_key: &str,
        field: &str,
        reveal: bool,
    ) -> Result<serde_json::Value> {
        let path = format!("/api/v1/privacy-configs/{}/{}/field", category, target_key);
        let mut params = vec![("field".to_string(), field.to_string())];
        if reveal {
            params.push(("reveal".to_string(), "true".to_string()));
        }
        self.get(&path, &params).await
    }

    pub async fn privacy_list_fields(
        &self,
        category: &str,
        target_key: &str,
    ) -> Result<serde_json::Value> {
        let path = format!("/api/v1/privacy-configs/{}/{}/fields", category, target_key);
        self.get(&path, &[]).await
    }

    pub async fn privacy_resolve_selector(
        &self,
        selector: &str,
    ) -> Result<serde_json::Value> {
        self.post(
            "/api/v1/privacy-configs/resolve",
            &serde_json::json!({"selector": selector}),
        )
        .await
    }

    pub async fn privacy_upsert(
        &self,
        category: &str,
        target_key: &str,
        body: &serde_json::Value,
    ) -> Result<serde_json::Value> {
        let path = format!("/api/v1/privacy-configs/{}/{}", category, target_key);
        self.post(&path, body).await
    }

    pub async fn privacy_patch(
        &self,
        category: &str,
        target_key: &str,
        body: &serde_json::Value,
    ) -> Result<serde_json::Value> {
        let path = format!("/api/v1/privacy-configs/{}/{}", category, target_key);
        self.patch(&path, body, &[]).await
    }

    pub async fn privacy_list_versions(
        &self,
        category: &str,
        target_key: &str,
    ) -> Result<serde_json::Value> {
        let path = format!(
            "/api/v1/privacy-configs/{}/{}/versions",
            category, target_key
        );
        self.get(&path, &[]).await
    }

    pub async fn privacy_get_version(
        &self,
        category: &str,
        target_key: &str,
        version: i32,
    ) -> Result<serde_json::Value> {
        let path = format!(
            "/api/v1/privacy-configs/{}/{}/versions/{}",
            category, target_key, version
        );
        self.get(&path, &[]).await
    }

    pub async fn privacy_activate(
        &self,
        category: &str,
        target_key: &str,
        version: i32,
    ) -> Result<serde_json::Value> {
        let path = format!(
            "/api/v1/privacy-configs/{}/{}/activate",
            category, target_key
        );
        let body = serde_json::json!({ "version": version });
        self.post(&path, &body).await
    }

    pub async fn privacy_delete(
        &self,
        category: &str,
        target_key: &str,
    ) -> Result<serde_json::Value> {
        let path = format!("/api/v1/privacy-configs/{}/{}", category, target_key);
        self.delete(&path, &[]).await
    }

    pub async fn privacy_delete_field(
        &self,
        category: &str,
        target_key: &str,
        field: &str,
    ) -> Result<serde_json::Value> {
        let path = format!("/api/v1/privacy-configs/{}/{}/field", category, target_key);
        self.delete(&path, &[("field".to_string(), field.to_string())])
            .await
    }

    pub async fn privacy_delete_selector(
        &self,
        selector: &str,
    ) -> Result<serde_json::Value> {
        self.delete_with_body(
            "/api/v1/privacy-configs/selector",
            &serde_json::json!({"selector": selector}),
        )
        .await
    }

    pub async fn privacy_scan(
        &self,
        body: &serde_json::Value,
    ) -> Result<serde_json::Value> {
        self.post("/api/v1/privacy-configs/scan", body).await
    }

    // ============ Watch Management (RFC #2104) ============

    pub async fn list_watches(&self, active_only: bool) -> Result<serde_json::Value> {
        let mut params = vec![];
        if active_only {
            params.push(("active_only".to_string(), "true".to_string()));
        }
        self.get("/api/v1/watches", &params).await
    }

    pub async fn get_watch_by_id(&self, task_id: &str) -> Result<serde_json::Value> {
        let path = format!("/api/v1/watches/{}", task_id);
        self.get(&path, &[]).await
    }

    pub async fn get_watch_by_uri(&self, to_uri: &str) -> Result<serde_json::Value> {
        let params = vec![("to_uri".to_string(), to_uri.to_string())];
        self.get("/api/v1/watches", &params).await
    }

    pub async fn patch_watch_by_id(
        &self,
        task_id: &str,
        body: &serde_json::Value,
    ) -> Result<serde_json::Value> {
        let path = format!("/api/v1/watches/{}", task_id);
        self.patch(&path, body, &[]).await
    }

    pub async fn patch_watch_by_uri(
        &self,
        to_uri: &str,
        body: &serde_json::Value,
    ) -> Result<serde_json::Value> {
        let params = vec![("to_uri".to_string(), to_uri.to_string())];
        self.patch("/api/v1/watches", body, &params).await
    }

    pub async fn delete_watch_by_id(&self, task_id: &str) -> Result<serde_json::Value> {
        let path = format!("/api/v1/watches/{}", task_id);
        self.delete(&path, &[]).await
    }

    pub async fn delete_watch_by_uri(&self, to_uri: &str) -> Result<serde_json::Value> {
        let params = vec![("to_uri".to_string(), to_uri.to_string())];
        self.delete("/api/v1/watches", &params).await
    }

    pub async fn trigger_watch_by_id(&self, task_id: &str) -> Result<serde_json::Value> {
        let path = format!("/api/v1/watches/{}/trigger", task_id);
        let empty = serde_json::json!({});
        self.post(&path, &empty).await
    }

    pub async fn trigger_watch_by_uri(&self, to_uri: &str) -> Result<serde_json::Value> {
        let params = vec![("to_uri".to_string(), to_uri.to_string())];
        let empty = serde_json::json!({});
        self.post_with_query("/api/v1/watches/trigger", &empty, &params)
            .await
    }

    // ============= Snapshot =============

    pub async fn snapshot_commit(&self, req: &SnapshotCommitReq) -> Result<Value> {
        self.post("/api/v1/snapshot/commit", req).await
    }

    pub async fn snapshot_restore(&self, req: &SnapshotRestoreReq) -> Result<Value> {
        self.post("/api/v1/snapshot/restore", req).await
    }

    pub async fn snapshot_log(
        &self,
        branch: &str,
        limit: u32,
        offset: u32,
        paths: Option<&[String]>,
    ) -> Result<Value> {
        let mut params = vec![
            ("branch".to_string(), branch.to_string()),
            ("limit".to_string(), limit.to_string()),
            ("offset".to_string(), offset.to_string()),
        ];
        if let Some(paths) = paths {
            for path in paths {
                params.push(("paths".to_string(), path.to_string()));
            }
        }
        self.get("/api/v1/snapshot/log", &params).await
    }

    pub async fn snapshot_diff(
        &self,
        path: &str,
        from_ref: Option<&str>,
        to_ref: &str,
    ) -> Result<Value> {
        let mut params = vec![
            ("path".to_string(), path.to_string()),
            ("to".to_string(), to_ref.to_string()),
        ];
        if let Some(from_ref) = from_ref {
            params.push(("from".to_string(), from_ref.to_string()));
        }
        self.get("/api/v1/snapshot/diff", &params).await
    }

    /// Return one stable page of source-file changes; no base compares an empty tree.
    pub async fn snapshot_diff_paths(
        &self,
        paths: &[String],
        from_ref: Option<&str>,
        to_ref: &str,
        offset: u32,
        limit: u32,
    ) -> Result<Value> {
        let mut params = vec![
            ("to".to_string(), to_ref.to_string()),
            ("offset".to_string(), offset.to_string()),
            ("limit".to_string(), limit.to_string()),
        ];
        params.extend(paths.iter().map(|path| ("paths".to_string(), path.clone())));
        if let Some(from_ref) = from_ref {
            params.push(("from".to_string(), from_ref.to_string()));
        }
        self.get("/api/v1/snapshot/diff-paths", &params).await
    }

    pub async fn snapshot_ignore_get(&self) -> Result<Value> {
        self.get("/api/v1/snapshot/ignore", &[]).await
    }

    pub async fn snapshot_ignore_set(&self, content: &str) -> Result<Value> {
        self.put(
            "/api/v1/snapshot/ignore",
            &serde_json::json!({ "content": content }),
        )
        .await
    }

    pub async fn snapshot_ignore_delete(&self) -> Result<Value> {
        self.delete("/api/v1/snapshot/ignore", &[]).await
    }

    pub async fn snapshot_show(
        &self,
        target_ref: &str,
        path: Option<&str>,
    ) -> Result<SnapshotShowResult> {
        let url = format!("{}/api/v1/snapshot/show", self.base.base_url);
        let mut query: Vec<(String, String)> =
            vec![("target_ref".to_string(), target_ref.to_string())];
        if let Some(p) = path {
            query.push(("path".to_string(), p.to_string()));
        }

        let request = self
            .base
            .http
            .get(&url)
            .headers(self.base.build_headers())
            .query(&query);
        let response = self
            .base
            .send_request(request, "HTTP request failed")
            .await?;

        let status = response.status();
        let content_type = response
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .to_string();

        if path.is_some()
            && status.is_success()
            && content_type.starts_with("application/octet-stream")
        {
            let oid = response
                .headers()
                .get("x-snapshot-oid")
                .and_then(|v| v.to_str().ok())
                .unwrap_or("")
                .to_string();
            let size: u64 = response
                .headers()
                .get("x-snapshot-size")
                .and_then(|v| v.to_str().ok())
                .and_then(|s| s.parse().ok())
                .unwrap_or(0);
            let bytes = response
                .bytes()
                .await
                .map_err(|e| Error::from_reqwest("Failed to read blob bytes", e))?
                .to_vec();
            return Ok(SnapshotShowResult::Blob { oid, size, bytes });
        }

        let bytes = response
            .bytes()
            .await
            .map_err(|e| Error::from_reqwest("Failed to read response body", e))?;

        if !status.is_success() {
            return Err(crate::base_client::api_error_from_body(&bytes, status));
        }

        let json: Value = match serde_json::from_slice(&bytes) {
            Ok(v) => v,
            Err(e) => {
                let body_str = String::from_utf8_lossy(&bytes);
                return Err(Error::Parse(format!(
                    "Failed to parse JSON response: {}\n\nRaw response body:\n{}",
                    e, body_str
                )));
            }
        };

        if let Some(error) = json.get("error") {
            if !error.is_null() {
                return Err(crate::base_client::api_error_from_envelope(&json, status));
            }
        }

        let result = json.get("result").cloned().unwrap_or(Value::Null);
        Ok(SnapshotShowResult::Metadata(result))
    }
}

#[cfg(test)]
mod resource_wait_tests;

#[cfg(test)]
mod tests {
    use super::{HttpClient, TimeoutConfig};
    use crate::base_client::{spawn_test_response, take_test_progress};
    use serde_json::{Map, json};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;
    use tokio::sync::oneshot;

    #[tokio::test]
    async fn full_dump_backup_and_restore_submit_without_polling() {
        use std::io::Write;

        for max_part_size in [None, Some(2048)] {
            let (base_url, request_rx) = spawn_request_capture_server().await;
            let client = HttpClient::new(base_url, None, None, None, None, 5.0, false, None);
            client.backup_full_dump(max_part_size).await.unwrap();
            let request = request_rx.await.unwrap();
            assert!(request.starts_with("POST /api/v1/admin/full-backup HTTP/1.1\r\n"));
            let (_, body) = request.split_once("\r\n\r\n").unwrap();
            let mut expected = json!({});
            if let Some(size) = max_part_size {
                expected["max_part_size"] = json!(size);
            }
            assert_eq!(
                serde_json::from_str::<serde_json::Value>(body).unwrap(),
                expected
            );
        }

        let dir = tempfile::tempdir().unwrap();
        let dump = dir.path().join("dump");
        let part_name = "accounts/acme/data/part-0001.ovpack";
        let manifest = json!({"kind": "openviking.full-dump", "version": 3, "files": {(part_name): {"size": 12}}}).to_string();
        std::fs::create_dir_all(dump.join("accounts/acme/data")).unwrap();
        let archive = dir.path().join("dump.ovpack");
        let mut zip = zip::ZipWriter::new(std::fs::File::create(&archive).unwrap());
        let stored = zip::write::SimpleFileOptions::default()
            .compression_method(zip::CompressionMethod::Stored)
            .large_file(true);
        zip.set_zip64_comment(Some("ZIP64 regression"));
        for (name, bytes) in [("full-dump.json", manifest.as_bytes()), (part_name, b"account data")] {
            std::fs::write(dump.join(name), bytes).unwrap();
            zip.start_file(name, stored).unwrap();
            zip.write_all(bytes).unwrap();
        }
        zip.finish().unwrap();

        for source in [archive, dump.join("full-dump.json"), dump] {
            let responses = [
                r#"{"status":"ok","result":{"temp_file_id":"shared_m"}}"#,
                r#"{"status":"ok","result":{"temp_file_id":"shared_p"}}"#,
                r#"{"status":"ok","result":{"task_id":"restore","status":"accepted"}}"#,
            ]
            .map(|body| (body.as_bytes().to_vec(), std::time::Duration::ZERO));
            let (url, server) = spawn_pack_download_server(responses.into()).await;
            let client = HttpClient::new(url, Some("root-key".into()), None, None, None, 5.0, false, None);
            assert_eq!(
                client.restore_full_dump(source.to_str().unwrap()).await.unwrap(),
                json!({"task_id": "restore", "status": "accepted"})
            );
            server.await.unwrap();
        }
    }

    #[tokio::test]
    async fn grep_matching_files_preserves_request_compatibility() {
        for files_with_matches in [false, true] {
            let (base_url, request_rx) = spawn_request_capture_server().await;
            let client = HttpClient::new(base_url, None, None, None, None, 5.0, false, None);
            client
                .grep(
                    &["viking://resources".to_string()],
                    None,
                    "needle",
                    false,
                    &[],
                    files_with_matches,
                    3,
                    4,
                    true,
                    None,
                    2,
                    10,
                    false,
                )
                .await
                .unwrap();
            let request = request_rx.await.unwrap();
            assert!(request.starts_with("POST /api/v1/search/grep "));
            let (_, body) = request.split_once("\r\n\r\n").unwrap();
            let body: serde_json::Value = serde_json::from_str(body).unwrap();
            assert_eq!(
                body.get("files_with_matches"),
                files_with_matches.then_some(json!(true)).as_ref()
            );
            assert!(body.get("strict").is_none());
            assert_eq!(body["node_limit"], 2);
            assert_eq!(body["before_context"], 3);
            assert_eq!(body["after_context"], 4);
            assert_eq!(body["include_tags"], true);
        }
    }

    #[tokio::test]
    async fn admin_group_members_send_singleton_json_to_collection_route() {
        for method in ["PUT", "DELETE"] {
            let (base_url, request_rx) = spawn_request_capture_server().await;
            let client = HttpClient::new(base_url, None, None, None, None, 5.0, false, None);
            if method == "PUT" {
                client
                    .admin_add_group_member("acme", "engineering", "alice")
                    .await
            } else {
                client
                    .admin_remove_group_member("acme", "engineering", "alice")
                    .await
            }
            .expect("membership request should succeed");
            let request = request_rx.await.expect("request should be captured");
            assert!(request.starts_with(&format!(
                "{method} /api/v1/admin/accounts/acme/groups/engineering/members HTTP/1.1\r\n"
            )));
            let (headers, body) = request.split_once("\r\n\r\n").expect("request body");
            assert!(
                headers
                    .to_ascii_lowercase()
                    .contains("content-type: application/json")
            );
            assert_eq!(
                serde_json::from_str::<serde_json::Value>(body).unwrap(),
                json!({"user_ids": ["alice"]})
            );
        }
    }

    #[tokio::test]
    async fn add_resource_preserves_explicit_options_and_omits_legacy_defaults() {
        let cases = [
            ("semantic_and_vectors", None, vec![], "replace", json!({})),
            (
                "vectors_only",
                Some(Map::from_iter([(
                    "parse_mode".to_string(),
                    json!("no_split"),
                )])),
                vec!["team=search".to_string(), "env=test".to_string()],
                "append",
                json!({
                    "processing_mode": "vectors_only",
                    "args": {"parse_mode": "no_split"},
                    "tags": ["team=search", "env=test"],
                    "tag_mode": "append",
                }),
            ),
            (
                "semantic_and_vectors",
                Some(Map::new()),
                vec![],
                "clear",
                json!({"tag_mode": "clear"}),
            ),
        ];
        let source = "https://example.com/manual.pdf";
        for (processing_mode, args, tags, tag_mode, expected_options) in cases {
            let (base_url, request_rx) = spawn_request_capture_server().await;
            let client = HttpClient::new(base_url, None, None, None, None, 5.0, false, None);
            client
                .add_resource(
                    source,
                    None,
                    None,
                    None,
                    None,
                    "",
                    "",
                    false,
                    false,
                    None,
                    None,
                    None,
                    true,
                    0.0,
                    processing_mode.to_string(),
                    args,
                    tags,
                    tag_mode.to_string(),
                    false,
                    None,
                    None,
                    false,
                    false,
                )
                .await
                .unwrap();

            let request = request_rx.await.unwrap();
            assert!(request.starts_with("POST /api/v1/resources "));
            let (_, body) = request.split_once("\r\n\r\n").unwrap();
            let body: serde_json::Value = serde_json::from_str(body).unwrap();
            assert_eq!(body["path"], source);
            assert_eq!(body["wait"], false);
            assert!(body.get("parse_mode").is_none());
            assert!(body.get("parent").is_none());
            assert!(body.get("create_parent").is_none());
            for key in ["processing_mode", "args", "tags", "tag_mode"] {
                assert_eq!(body.get(key), expected_options.get(key), "{key}: {body}");
            }
        }
    }

    #[tokio::test]
    async fn search_list_request_preserves_legacy_server_compatibility() {
        let (base_url, request_rx) = spawn_request_capture_server().await;
        let client = HttpClient::new(base_url, None, None, None, None, 5.0, false, None);
        client
            .search(
                "OAuth token".to_string(),
                String::new(),
                None,
                "semantic".to_string(),
                "list".to_string(),
                None,
                10,
                None,
                None,
                None,
                None,
                None,
                None,
                None,
                None,
                false,
                None,
                None,
                false,
                None,
            )
            .await
            .expect("list search should succeed");

        let request = request_rx.await.expect("request should be captured");
        assert!(request.starts_with("POST /api/v1/search/search "));
        let (_, body) = request.split_once("\r\n\r\n").expect("request body");
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(body).unwrap(),
            json!({"query": "OAuth token", "target_uri": "", "limit": 10})
        );
    }

    #[tokio::test]
    async fn search_context_request_preserves_keywords_and_session_options() {
        let (base_url, request_rx) = spawn_request_capture_server().await;
        let client = HttpClient::new(base_url, None, None, None, None, 5.0, false, None);
        client
            .search(
                "OAuth token".to_string(),
                String::new(),
                None,
                "keywords".to_string(),
                "context".to_string(),
                Some("session-1".to_string()),
                3,
                None,
                None,
                None,
                None,
                None,
                Some(vec!["memory".to_string()]),
                Some(vec!["project=openviking".to_string()]),
                None,
                false,
                Some("7d".to_string()),
                None,
                false,
                None,
            )
            .await
            .expect("context search should succeed");

        let request = request_rx.await.expect("request should be captured");
        assert!(request.starts_with("POST /api/v1/search/search "));
        let (_, body) = request.split_once("\r\n\r\n").expect("request body");
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(body).unwrap(),
            json!({
                "query": "OAuth token",
                "target_uri": "",
                "search_type": "keywords",
                "mode": "context",
                "session_id": "session-1",
                "limit": 3,
                "context_type": ["memory"],
                "tags": ["project=openviking"],
                "events_time_decay_protection": "7d"
            })
        );
    }

    #[test]
    fn timeout_config_calculation() {
        let config = TimeoutConfig::new(60, 2.0);

        let temp_file = tempfile::NamedTempFile::new().unwrap();
        temp_file.as_file().set_len(1024 * 1024).unwrap();

        let timeout = config.calculate(temp_file.path()).unwrap();
        assert_eq!(timeout, std::time::Duration::from_secs(60));

        temp_file.as_file().set_len(40 * 1024 * 1024).unwrap();

        let timeout = config.calculate(temp_file.path()).unwrap();
        assert_eq!(timeout, std::time::Duration::from_secs(80));
    }

    #[tokio::test]
    async fn write_omits_legacy_defaults_and_preserves_non_default_processing_mode() {
        let uri = "viking://resources/demo.md";
        for (processing_mode, expected_mode, version) in [
            ("semantic_and_vectors", None, None),
            ("vectors_only", Some(json!("vectors_only")), Some(0)),
            ("semantic_and_vectors", None, Some(123)),
        ] {
            let (base_url, request_rx) = spawn_request_capture_server().await;
            let client = HttpClient::new(base_url, None, None, None, None, 5.0, false, None);
            client
                .write(
                    uri,
                    "updated",
                    "replace",
                    true,
                    false,
                    processing_mode,
                    false,
                    Vec::new(),
                    "replace",
                    None,
                    version,
                )
                .await
                .unwrap();

            let request = request_rx.await.unwrap();
            assert!(request.starts_with("POST /api/v1/content/write "));
            let (_, body) = request.split_once("\r\n\r\n").unwrap();
            let body: serde_json::Value = serde_json::from_str(body).unwrap();
            let mut expected = json!({
                "uri": uri,
                "content": "updated",
                "mode": "replace",
                "wait": true,
            });
            if let Some(mode) = expected_mode {
                expected["processing_mode"] = mode;
            }
            if let Some(version) = version {
                expected["expected_timestamp_version"] = json!(version);
            }
            assert_eq!(body, expected);
        }
    }

    #[tokio::test]
    async fn export_retries_only_gateway_challenges_without_leaking_the_token() {
        let directory = tempfile::tempdir().unwrap();
        let destination = directory.path().join("backup.ovpack");
        std::fs::write(&destination, b"previous export").unwrap();

        for marked in [false, true] {
            let (url, requests) = spawn_gateway_challenge_server(marked).await;
            let client = HttpClient::new(url, None, None, None, None, 5.0, true, None)
                .with_gateway_token(Some("gateway-secret".into()));
            let result = client
                .export_ovpack(
                    "viking://resources",
                    Some(destination.to_str().unwrap()),
                    false,
                    None,
                    false,
                )
                .await;
            let requests = requests.await.unwrap();
            assert_eq!(requests.len(), if marked { 2 } else { 1 });
            for request in &requests {
                assert!(request.starts_with("POST /api/v1/pack/export?profile=0 "));
            }
            assert!(!requests[0].to_ascii_lowercase().contains("x-gateway-token"));
            if marked {
                assert_eq!(result.unwrap()["file"], destination.to_str().unwrap());
                assert_eq!(std::fs::read(&destination).unwrap(), b"exported archive");
                assert!(requests[1].to_ascii_lowercase().contains("x-gateway-token: gateway-secret"));
            } else {
                assert!(matches!(result.unwrap_err(), crate::error::Error::Api { status: Some(401), .. }));
                assert_eq!(std::fs::read(&destination).unwrap(), b"previous export");
            }
        }
    }

    #[tokio::test]
    async fn compile_configuration_creation_and_named_execution() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let compile_name = "research-summary";
        let server = tokio::spawn(async move {
            for create in [true, false] {
                let (mut stream, _) = listener.accept().await.unwrap();
                let mut buffer = vec![0; 4096];
                let read = stream.read(&mut buffer).await.unwrap();
                let request = String::from_utf8_lossy(&buffer[..read]);
                let body = if create {
                    assert!(request.starts_with("POST /api/v1/compile/create "));
                    assert!(request.contains(r#""auto_update":false"#));
                    assert!(request.contains(r#""compile_name":"research-summary""#));
                    format!(r#"{{"status":"ok","result":{{"compile_name":"{compile_name}"}}}}"#)
                } else {
                    assert!(request.starts_with("POST /api/v1/compile "));
                    assert!(request.ends_with(&format!(r#"{{"compile_name":"{compile_name}"}}"#)));
                    r#"{"status":"ok","result":{"task_id":"cmp_2","status":"pending"}}"#.to_string()
                };
                stream.write_all(format!("HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{}", body.len(), body).as_bytes()).await.unwrap();
            }
        });
        let client = HttpClient::new(
            format!("http://{address}"),
            None,
            None,
            None,
            None,
            5.0,
            false,
            None,
        );
        let args = serde_json::json!({"auto_update": false});
        let config = client
            .create_compile_task(
                compile_name,
                &["viking://resources/a".into()],
                "viking://resources/b",
                "viking://agent/skills/wiki",
                None,
                args.as_object(),
            )
            .await
            .unwrap();
        assert_eq!(config.compile_name, compile_name);
        assert_eq!(
            client
                .run_compile(compile_name, None, None)
                .await
                .unwrap()
                .task_id,
            "cmp_2"
        );
        server.await.unwrap();
    }

    #[tokio::test]
    async fn ovpack_download_progress_reports_failure_for_http_error() {
        use sha2::{Digest, Sha256};
        use std::time::Duration;
        use tokio::time::Instant;

        let base_url = spawn_test_response(
            "500 Internal Server Error",
            r#"{"error":{"code":"INTERNAL_ERROR","message":"export failed"}}"#,
        )
        .await;
        let client = HttpClient::new(base_url, None, None, None, None, 5.0, false, None);
        let destination = tempfile::tempdir().expect("download directory should be created");

        let _ = take_test_progress();
        let error = client
            .export_ovpack(
                "viking://resources/demo",
                Some(destination.path().to_str().unwrap()),
                false,
                None,
                true,
            )
            .await
            .expect_err("HTTP error should fail download");
        let progress = take_test_progress().expect("download progress should be recorded");

        assert!(matches!(error, crate::error::Error::Api { status: Some(500), .. }));
        assert!(progress.is_finished());
        assert_eq!(progress.message(), "OVPack download failed");

        // Bundle filename resolution rejects traversal and absolute paths on both upload and download.
        for bad in ["../escape.ovpack", "/etc/passwd", "sub/part-0001.ovpack", r"sub\part.ovpack"] {
            assert!(
                HttpClient::resolve_bundle_child_path(destination.path(), bad, false).is_err(),
                "expected download path rejection for {bad}"
            );
            std::fs::write(
                destination.path().join("manifest.json"),
                serde_json::json!({
                    "kind": "openviking.ovpack.bundle",
                    "format_version": 3,
                    "parts": [{"part_index": 1, "filename": bad}],
                })
                .to_string(),
            )
            .unwrap();
            assert!(
                HttpClient::detect_pack_bundle(destination.path()).is_err(),
                "expected manifest path rejection for {bad}"
            );
        }

        // Capped single download outlasts total timeout, zero restores unlimited,
        // and stalled capped reads time out without clobbering existing files.
        let body = vec![42; 40_000];
        let body2 = vec![43; 40_000];
        let (url, server) = spawn_pack_download_server(vec![
            (body.clone(), Duration::ZERO),
            (body2.clone(), Duration::ZERO),
            (vec![42; 100], Duration::from_millis(350)),
        ])
        .await;
        let single_dir = tempfile::tempdir().unwrap();
        let single_path = single_dir.path().join("backup.ovpack");
        let capped_client = HttpClient::new(url, None, None, None, None, 0.2, false, None)
            .with_pack_download_mbps(0.1)
            .unwrap();
        let start = Instant::now();
        capped_client
            .backup_ovpack(Some(single_path.to_str().unwrap()), false, None, false)
            .await
            .unwrap();
        let capped_elapsed = start.elapsed();
        assert!(capped_elapsed >= Duration::from_millis(400));
        assert_eq!(std::fs::read(&single_path).unwrap(), body);
        assert_eq!(std::fs::read_dir(single_dir.path()).unwrap().count(), 1);

        let start = Instant::now();
        capped_client
            .clone()
            .with_pack_download_mbps(0.0)
            .unwrap()
            .backup_ovpack(Some(single_path.to_str().unwrap()), false, None, false)
            .await
            .unwrap();
        assert!(start.elapsed() < capped_elapsed);
        assert_eq!(std::fs::read(&single_path).unwrap(), body2);

        let error = capped_client
            .backup_ovpack(Some(single_path.to_str().unwrap()), false, None, false)
            .await
            .unwrap_err();
        assert!(matches!(error, crate::error::Error::Timeout(_)));
        assert_eq!(std::fs::read(&single_path).unwrap(), body2);
        assert_eq!(std::fs::read_dir(single_dir.path()).unwrap().count(), 1);
        server.await.unwrap();

        // Capped bundle download shares one limiter across retry, parts, and manifest
        // while preserving checksums.
        let part = vec![7; 12_000];
        let manifest = vec![9; 8_000];
        let sha = |bytes: &[u8]| hex::encode(Sha256::digest(bytes));
        let bundle = json!({
            "status": "completed", "result": {
                "bundle_id": "bundle",
                "parts": [
                    {"filename": "part-0001.ovpack", "download_path": "/part1", "sha256": sha(&part)},
                    {"filename": "part-0002.ovpack", "download_path": "/part2", "sha256": sha(&part)}
                ],
                "manifest": {"filename": "manifest.json", "download_path": "/manifest", "sha256": sha(&manifest)}
            }
        });
        let (url, server) = spawn_pack_download_server(vec![
            (br#"{"task_id":"task"}"#.to_vec(), Duration::ZERO),
            (
                serde_json::to_vec(&json!({"status": "success", "result": bundle})).unwrap(),
                Duration::ZERO,
            ),
            (vec![0; part.len()], Duration::ZERO), // checksum mismatch triggers retry
            (part.clone(), Duration::ZERO),
            (part.clone(), Duration::ZERO),
            (manifest.clone(), Duration::ZERO),
        ])
        .await;
        let bundle_dir = tempfile::tempdir().unwrap();
        let client = HttpClient::new(url, None, None, None, None, 2.0, false, None)
            .with_pack_download_mbps(0.1)
            .unwrap();
        let start = Instant::now();
        let result = client
            .export_ovpack(
                "viking://resources",
                Some(bundle_dir.path().to_str().unwrap()),
                false,
                Some(256_000_000),
                false,
            )
            .await
            .unwrap();
        // 44,000 bytes / 100,000 bytes/s + 200 ms retry backoff.
        assert!(start.elapsed() >= Duration::from_millis(640));
        assert_eq!(result["total_parts"], 2);
        for filename in ["part-0001.ovpack", "part-0002.ovpack"] {
            assert_eq!(std::fs::read(bundle_dir.path().join(filename)).unwrap(), part);
        }
        assert_eq!(
            std::fs::read(bundle_dir.path().join("manifest.json")).unwrap(),
            manifest
        );
        assert_eq!(std::fs::read_dir(bundle_dir.path()).unwrap().count(), 3);
        server.await.unwrap();
    }

    #[tokio::test]
    async fn standard_error_envelope_preserves_status_message_and_details() {
        let base_url = spawn_test_response(
            "500 Internal Server Error",
            r#"{"status":"error","error":{"code":"PROCESSING_ERROR","message":"Parse error: failed","details":{"source":"guide.md"}}}"#,
        ).await;
        let client = HttpClient::new(base_url, None, None, None, None, 5.0, false, None);

        let error = client
            .post::<_, serde_json::Value>(
                "/api/v1/resources",
                &json!({"path": "https://example.com/guide.md"}),
            )
            .await
            .unwrap_err();
        assert!(matches!(
            error,
            crate::error::Error::Api {
                code: Some(code),
                message,
                details: Some(details),
                status: Some(500),
            } if code == "PROCESSING_ERROR" && message == "Parse error: failed"
                && details == json!({"source": "guide.md"})
        ));
    }

    #[tokio::test]
    async fn pack_poll_retries_transient_disconnect_with_backoff() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            crate::base_client::drain_test_request(&mut socket).await;
            drop(socket);
            let (mut socket, _) = listener.accept().await.unwrap();
            crate::base_client::drain_test_request(&mut socket).await;
            let body = r#"{"status":"success","result":{"status":"completed","result":{"ok":true}}}"#;
            let response = format!(
                "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{}",
                body.len(),
                body
            );
            socket.write_all(response.as_bytes()).await.unwrap();
        });
        let client = HttpClient::new(
            format!("http://{address}"),
            None,
            None,
            None,
            None,
            5.0,
            false,
            None,
        );
        let started = std::time::Instant::now();
        let result = client.wait_for_pack_task("task-1").await.unwrap();
        assert_eq!(result, json!({"ok": true}));
        assert!(started.elapsed() >= std::time::Duration::from_millis(200));
        server.await.unwrap();
    }

    async fn spawn_request_capture_server() -> (String, oneshot::Receiver<String>) {
        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .expect("test server should bind");
        let addr = listener.local_addr().expect("test server should have addr");
        let (request_tx, request_rx) = oneshot::channel();

        tokio::spawn(async move {
            let Ok((mut stream, _)) = listener.accept().await else {
                return;
            };
            let mut buffer = vec![0; 4096];
            let Ok(read) = stream.read(&mut buffer).await else {
                return;
            };
            let request = String::from_utf8_lossy(&buffer[..read]).to_string();
            let _ = request_tx.send(request);

            let body = r#"{"status":"ok","result":[]}"#;
            let response = format!(
                "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{}",
                body.len(),
                body
            );
            let _ = stream.write_all(response.as_bytes()).await;
        });

        (format!("http://{addr}"), request_rx)
    }

    async fn spawn_gateway_challenge_server(marked: bool) -> (String, oneshot::Receiver<Vec<String>>) {
        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .expect("test server should bind");
        let addr = listener.local_addr().expect("test server should have addr");
        let (request_tx, request_rx) = oneshot::channel();

        tokio::spawn(async move {
            let mut requests = Vec::new();
            for attempt in 0..if marked { 2 } else { 1 } {
                let Ok((mut stream, _)) = listener.accept().await else {
                    return;
                };
                let mut buffer = vec![0; 4096];
                let Ok(read) = stream.read(&mut buffer).await else {
                    return;
                };
                requests.push(String::from_utf8_lossy(&buffer[..read]).to_string());

                let (status, marker, body) = if attempt == 0 {
                    (
                        "401 Unauthorized",
                        if marked { "X-VikingBot-Gateway: true\r\n" } else { "" },
                        r#"{"detail":"X-Gateway-Token header required"}"#,
                    )
                } else {
                    ("200 OK", "", "exported archive")
                };
                let response = format!(
                    "HTTP/1.1 {status}\r\ncontent-type: application/json\r\n{marker}content-length: {}\r\nconnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = stream.write_all(response.as_bytes()).await;
            }
            let _ = request_tx.send(requests);
        });

        (format!("http://{addr}"), request_rx)
    }

    async fn spawn_pack_download_server(
        responses: Vec<(Vec<u8>, std::time::Duration)>,
    ) -> (String, tokio::task::JoinHandle<()>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let task = tokio::spawn(async move {
            for (body, delay) in responses {
                let (mut socket, _) = listener.accept().await.unwrap();
                crate::base_client::drain_test_request(&mut socket).await;
                let headers = format!(
                    "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    body.len()
                );
                socket.write_all(headers.as_bytes()).await.unwrap();
                tokio::time::sleep(delay).await;
                let _ = socket.write_all(&body).await;
            }
        });
        (url, task)
    }
}
