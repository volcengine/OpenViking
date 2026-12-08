// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0
//! Synchronous HTTP transport for the VikingDB API planes, replacing the
//! Python `requests`-based clients (`vikingdb_clients.py`,
//! `volcengine_clients.py`) with a pooled [`ureq`] agent.
//!
//! Behavior mirrors the Python clients:
//! - one long-lived agent (keep-alive pool, `pool_max_idle_per_host = 32`)
//!   so repeated calls reuse connections, like the pooled `requests.Session`
//!   did;
//! - 30 s total timeout (`DEFAULT_TIMEOUT_SECONDS`);
//! - base headers `Accept`/`Content-Type: application/json`/`Host`/
//!   `User-Agent` with caller-supplied extra headers overriding by exact
//!   name, then auth applied on top;
//! - [`AuthMode::SignatureV4`] reuses the golden-vector-pinned [`crate::signer`],
//!   and the outgoing URL's query string is built with the same
//!   [`crate::signer`] canonicalization that was signed, so the bytes on the
//!   wire are exactly the bytes that were signed (the Python stack encoded
//!   queries differently for signing vs. sending);
//! - response bodies are gzip-negotiated and decoded transparently, and read
//!   without a size cap, like the Python clients' `response.content`;
//! - network-level failures are [`HttpError::Connection`] and map to the
//!   Python-side `openviking.storage.errors.ConnectionError` with
//!   `error_type="connection_error"`, `retryable=True`.
//!
//! [`ureq`] is chosen over `reqwest::blocking` deliberately: it has no
//! background async runtime, so requests run directly on the calling
//! (Python) thread — the same blocking semantics `requests` had, without the
//! runtime-thread stalls observed with `reqwest::blocking` inside the
//! pyo3-embedded process.

use std::time::Duration;

use chrono::Utc;
use ureq::Agent;
use ureq::http::{Method as HttpMethod, Request as HttpRequest, Response};

use crate::credentials::Credential;
use crate::request::SignedRequest;
use crate::signer::{self, norm_query};

/// Request timeout in seconds, mirroring the Python `DEFAULT_TIMEOUT`.
pub const DEFAULT_TIMEOUT_SECONDS: u64 = 30;

/// Keep-alive pool size per host, mirroring the Python `_POOL_MAXSIZE`.
const POOL_MAX_IDLE_PER_HOST: usize = 32;

/// Redirect budget, mirroring `requests`' default follow behavior.
const MAX_REDIRECTS: u32 = 10;

/// One HTTP request to execute.
pub struct RequestSpec<'a> {
    /// HTTP method, e.g. `"POST"`.
    pub method: &'a str,
    /// `"http"` or `"https"`; the Volcengine cloud planes are always https,
    /// private deployments may use either.
    pub scheme: &'a str,
    /// Host with optional port, no scheme, e.g. `"host.example.com:8443"`.
    pub host: &'a str,
    /// Request path starting with `/`.
    pub path: &'a str,
    /// Query pairs; encoded with the signer's canonicalization.
    pub query: &'a [(String, String)],
    /// Extra headers applied on top of the base set, overriding by exact name.
    pub extra_headers: &'a [(String, String)],
    /// `User-Agent` value (the caller supplies the openviking version).
    pub user_agent: &'a str,
    /// Raw request body; `None` sends no body.
    pub body: Option<&'a [u8]>,
}

/// How the request authenticates, one variant per Python client class.
pub enum AuthMode<'a> {
    /// `VikingDBClient` (private deployment): only the caller's extra headers.
    CustomHeaders,
    /// `ClientForConsoleApi` / `ClientForDataApi`: Volcengine Signature V4.
    SignatureV4 {
        access_key: &'a str,
        secret_key: &'a str,
        region: &'a str,
        /// Empty string means permanent AK/SK (no STS token).
        session_token: &'a str,
        /// Service name, e.g. `"vikingdb"`.
        service: &'a str,
    },
    /// `ClientForDataApiWithApiKey`: `Authorization: Bearer <token>`.
    Bearer { token: &'a str },
}

/// Minimal response surface used by the collection layers.
#[derive(Debug)]
pub struct HttpResponse {
    pub status_code: u16,
    pub body: Vec<u8>,
}

/// Transport-level failure modes.
#[derive(Debug)]
pub enum HttpError {
    /// Network failure (connect/timeout/send/recv). Always retryable,
    /// mirroring the Python clients' blanket `retryable=True`.
    Connection { message: String },
    /// Caller input is invalid (e.g. unknown HTTP method).
    InvalidInput { message: String },
}

impl HttpError {
    pub fn retryable(&self) -> bool {
        matches!(self, HttpError::Connection { .. })
    }
}

/// Pooled synchronous HTTP agent; create once per Python client instance and
/// reuse across requests.
pub struct HttpClient {
    agent: Agent,
}

impl Default for HttpClient {
    fn default() -> Self {
        Self::new()
    }
}

impl HttpClient {
    /// Build a pooled agent with the Python-parity defaults.
    pub fn new() -> Self {
        let timeout = Duration::from_secs(DEFAULT_TIMEOUT_SECONDS);
        let config = ureq::config::Config::builder()
            // Per-stage timeouts mirror requests' per-operation semantics
            // (`timeout=30` applied to the connect and to each read): a
            // slow-but-progressing large response body is not cut off by a
            // global end-to-end budget.
            .timeout_connect(Some(timeout))
            .timeout_recv_response(Some(timeout))
            .timeout_recv_body(Some(timeout))
            // 4xx/5xx must come back as responses, not errors (requests semantics).
            .http_status_as_error(false)
            // gzip is advertised and decoded transparently (ureq's default),
            // like the Python clients' `requests`/httpx stacks; without it,
            // large vector result sets travel uncompressed.
            .max_idle_connections_per_host(POOL_MAX_IDLE_PER_HOST)
            // Keep idle connections longer than ureq's 15s default: the
            // previous requests pool had no idle cap and servers typically
            // keep connections alive for 60-75s, so this avoids TCP+TLS
            // re-handshakes under sparse traffic.
            .max_idle_age(Duration::from_secs(75))
            .max_redirects(MAX_REDIRECTS)
            .build();
        Self {
            agent: Agent::new_with_config(config),
        }
    }

    /// Execute one request. The returned [`HttpResponse`] carries whatever
    /// status the server produced; only transport failures are errors.
    pub fn execute(
        &self,
        spec: &RequestSpec<'_>,
        auth: &AuthMode<'_>,
    ) -> Result<HttpResponse, HttpError> {
        let method = HttpMethod::from_bytes(spec.method.as_bytes()).map_err(|err| {
            HttpError::InvalidInput {
                message: format!("invalid HTTP method {:?}: {err}", spec.method),
            }
        })?;

        // Base headers mirror Python prepare_request: Accept, Content-Type,
        // Host, User-Agent; extra headers override by exact name.
        let mut headers = merged_headers(spec);

        match auth {
            AuthMode::CustomHeaders => {}
            AuthMode::SignatureV4 {
                access_key,
                secret_key,
                region,
                session_token,
                service,
            } => {
                // Sign through the same SignedRequest the golden vectors pin;
                // the signer fills X-Date / X-Content-Sha256 / X-Security-Token
                // / Authorization onto the request and we send exactly that.
                let mut signed = SignedRequest::new(spec.method, spec.host, spec.path);
                for (name, value) in &headers {
                    signed.set_header(name, value);
                }
                for (key, value) in spec.query {
                    signed.add_query(key, value);
                }
                if let Some(body) = spec.body {
                    signed.set_body(body);
                }
                let credential = Credential::new(*access_key, *secret_key, *service, *region)
                    .with_session_token(*session_token);
                signer::sign_at(&mut signed, &credential, Utc::now());
                headers = signed.headers;
            }
            AuthMode::Bearer { token } => {
                headers.push(("Authorization".to_string(), format!("Bearer {token}")));
            }
        }

        let url = build_url(spec.scheme, spec.host, spec.path, spec.query);
        let mut builder = HttpRequest::builder().method(method).uri(url.as_str());
        for (name, value) in &headers {
            builder = builder.header(name.as_str(), value.as_str());
        }
        // `()` also implements AsSendBody, but keeping one body type (Vec<u8>)
        // avoids diverging Request<S> types across the None/Some cases.
        let body_bytes = spec.body.map(<[u8]>::to_vec).unwrap_or_default();
        let request = builder
            .body(body_bytes)
            .map_err(|err| HttpError::InvalidInput {
                message: format!("invalid request for {path}: {err}", path = spec.path),
            })?;

        let response: Response<ureq::Body> =
            self.agent
                .run(request)
                .map_err(|err| HttpError::Connection {
                    message: format_transport_error(&err, spec.path),
                })?;
        let status_code = response.status().as_u16();
        // `Body::read_to_vec()` caps bodies at ureq's 10 MiB default and the
        // cap surfaces as a retryable error, so a deterministic large result
        // fails identically on every retry. Read uncapped, like the Python
        // clients' `response.content`.
        let body = response
            .into_body()
            .into_with_config()
            .limit(u64::MAX)
            .read_to_vec()
            .map_err(|err| HttpError::Connection {
                message: format_transport_error(&err, spec.path),
            })?;
        Ok(HttpResponse { status_code, body })
    }
}

/// Format a ureq error with its full cause chain; the top-level Display
/// alone hides the underlying connect/timeout reason.
fn format_transport_error(err: &ureq::Error, path: &str) -> String {
    let mut message = format!("Request to {path} failed: {err}");
    let mut source = std::error::Error::source(err);
    while let Some(error) = source {
        message.push_str(&format!(": {error}"));
        source = error.source();
    }
    message
}

/// Base headers (`Accept`/`Content-Type`/`Host`/`User-Agent`) with extra
/// headers overriding by exact-case name, mirroring the Python dict update.
pub(crate) fn merged_headers(spec: &RequestSpec<'_>) -> Vec<(String, String)> {
    let mut headers: Vec<(String, String)> = vec![
        ("Accept".to_string(), "application/json".to_string()),
        ("Content-Type".to_string(), "application/json".to_string()),
        ("Host".to_string(), spec.host.to_string()),
        ("User-Agent".to_string(), spec.user_agent.to_string()),
    ];
    for (name, value) in spec.extra_headers {
        if let Some(entry) = headers.iter_mut().find(|(existing, _)| existing == name) {
            entry.1 = value.clone();
        } else {
            headers.push((name.clone(), value.clone()));
        }
    }
    headers
}

/// Build the request URL with the signer's canonical query encoding so the
/// bytes on the wire are exactly the bytes that were signed.
pub(crate) fn build_url(
    scheme: &str,
    host: &str,
    path: &str,
    query: &[(String, String)],
) -> String {
    let mut url = format!("{scheme}://{host}{path}");
    let encoded = norm_query(query);
    if !encoded.is_empty() {
        url.push('?');
        url.push_str(&encoded);
    }
    url
}

#[cfg(test)]
mod tests {
    use super::*;

    fn spec<'a>(
        method: &'a str,
        host: &'a str,
        path: &'a str,
        extra_headers: &'a [(String, String)],
        user_agent: &'a str,
    ) -> RequestSpec<'a> {
        RequestSpec {
            method,
            scheme: "https",
            host,
            path,
            query: &[],
            extra_headers,
            user_agent,
            body: None,
        }
    }

    #[test]
    fn build_url_encodes_query_like_the_signer() {
        let query = vec![
            ("Action".to_string(), "Search".to_string()),
            ("Filter".to_string(), "name:文档库 tag:a b".to_string()),
            ("Tag".to_string(), "beta".to_string()),
            ("Tag".to_string(), "alpha".to_string()),
        ];
        assert_eq!(
            build_url(
                "https",
                "h.example.com",
                "/api/vikingdb/data/search/vector",
                &query
            ),
            "https://h.example.com/api/vikingdb/data/search/vector\
             ?Action=Search&Filter=name%3A%E6%96%87%E6%A1%A3%E5%BA%93%20tag%3Aa%20b&Tag=beta&Tag=alpha"
        );
    }

    #[test]
    fn build_url_omits_empty_query() {
        assert_eq!(build_url("http", "h:8080", "/", &[]), "http://h:8080/");
    }

    #[test]
    fn base_headers_mirror_python_and_extra_overrides() {
        let extra = vec![("X-Custom".to_string(), "v".to_string())];
        let request = spec("POST", "h.example.com", "/", &extra, "openviking/1.0");
        assert_eq!(
            merged_headers(&request),
            vec![
                ("Accept".to_string(), "application/json".to_string()),
                ("Content-Type".to_string(), "application/json".to_string()),
                ("Host".to_string(), "h.example.com".to_string()),
                ("User-Agent".to_string(), "openviking/1.0".to_string()),
                ("X-Custom".to_string(), "v".to_string()),
            ]
        );

        let override_ = vec![
            ("Content-Type".to_string(), "text/plain".to_string()),
            ("Host".to_string(), "other.example.com".to_string()),
        ];
        let request = spec("POST", "h.example.com", "/", &override_, "openviking/1.0");
        let headers = merged_headers(&request);
        assert_eq!(
            headers
                .iter()
                .find(|(name, _)| name == "Content-Type")
                .map(|(_, value)| value.as_str()),
            Some("text/plain")
        );
        // Extra headers override by exact name, mirroring the private-
        // deployment clients' `headers.update(self.headers)` semantics.
        assert_eq!(
            headers
                .iter()
                .find(|(name, _)| name == "Host")
                .map(|(_, value)| value.as_str()),
            Some("other.example.com")
        );
    }
}
