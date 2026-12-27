// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0
//! Volcengine Signature V4, a step-by-step mirror of
//! `volcengine.auth.SignerV4` (volcengine 1.0.216).
//!
//! Reference: <https://www.volcengine.com/docs/api-signature-call-guide/signature-method>.
//! The API gateway only mandates `host` and `x-date` in SignedHeaders; this
//! implementation always signs the same set the Python SDK does, so signatures
//! are byte-identical and can be cross-checked against Python directly.
//!
//! Mirrored Python quirks (do not "fix" without regenerating the golden vectors):
//! - The whitelist matches header names **case-sensitively**: exactly
//!   `Content-Type`, `Content-Md5`, `Host`, or any `X-`-prefixed name. A
//!   lowercase `content-type` header is therefore *not* signed, and a lowercase
//!   `x-date` would not match the `X-` prefix either.
//! - Default ports are stripped from the canonical `host` value (`:80`/`:443`)
//!   but the header itself is left untouched.
//! - Only a method of exactly `GET` skips the `Content-Type` default; any other
//!   method without one gets `application/x-www-form-urlencoded; charset=utf-8`.

use std::collections::BTreeMap;

use chrono::{DateTime, Utc};
use hmac::{Hmac, Mac};
use sha2::{Digest, Sha256};

use crate::credentials::Credential;
use crate::request::SignedRequest;

/// Signature algorithm identifier, also the Authorization prefix.
pub const ALGORITHM: &str = "HMAC-SHA256";

/// Content type injected for non-GET requests missing one (Python: `SignerV4.sign`).
const DEFAULT_CONTENT_TYPE: &str = "application/x-www-form-urlencoded; charset=utf-8";

/// `X-Date` format, `%Y%m%dT%H%M%SZ` (Python: `get_current_format_date`).
const X_DATE_FORMAT: &str = "%Y%m%dT%H%M%SZ";

/// Sign `request` in place with the current UTC time.
pub fn sign(request: &mut SignedRequest, credentials: &Credential) {
    sign_at(request, credentials, Utc::now());
}

/// Sign `request` in place at a fixed time (injectable clock for reproducible
/// signatures and tests).
pub fn sign_at(request: &mut SignedRequest, credentials: &Credential, now: DateTime<Utc>) {
    // Python SignerV4.sign: normalize path and default Content-Type.
    if request.path.is_empty() {
        request.path.push('/');
    }
    if request.method != "GET" && request.header_value("Content-Type").is_none() {
        request.set_header("Content-Type", DEFAULT_CONTENT_TYPE);
    }

    let x_date = now.format(X_DATE_FORMAT).to_string();
    request.set_header("X-Date", &x_date);
    if !credentials.session_token.is_empty() {
        request.set_header("X-Security-Token", &credentials.session_token);
    }
    let body_hash = sha256_hex(&request.body);
    request.set_header("X-Content-Sha256", &body_hash);

    // Python hashed_canonical_request_v4: whitelist scan into a lowercased,
    // sorted map (BTreeMap iteration is already sorted, like Python's sorted()).
    let mut signed: BTreeMap<String, String> = BTreeMap::new();
    for (name, value) in &request.headers {
        if is_signed_header_name(name) {
            signed.insert(name.to_ascii_lowercase(), value.clone());
        }
    }
    if let Some(host) = signed.get_mut("host") {
        strip_default_port(host);
    }

    let signed_headers = signed.keys().cloned().collect::<Vec<_>>().join(";");
    let mut canonical_headers = String::new();
    for (name, value) in &signed {
        canonical_headers.push_str(name);
        canonical_headers.push(':');
        canonical_headers.push_str(value);
        canonical_headers.push('\n');
    }

    // Python joins [method, norm_uri, norm_query, signed_str, signed_headers,
    // body_hash] with '\n'; signed_str already ends with '\n', producing a blank
    // line before signed_headers. The format below reproduces that exactly.
    let canonical_request = format!(
        "{}\n{}\n{}\n{}\n{}\n{}",
        request.method,
        norm_uri(&request.path),
        norm_query(&request.query),
        canonical_headers,
        signed_headers,
        body_hash,
    );

    // Python get_current_format_date() is always 16 chars; the first 8 are YYYYMMDD.
    let short_date = &x_date[..8];
    let credential_scope = format!(
        "{short_date}/{}/{}/request",
        credentials.region, credentials.service
    );
    let string_to_sign = format!(
        "{ALGORITHM}\n{x_date}\n{credential_scope}\n{}",
        sha256_hex(canonical_request.as_bytes())
    );

    let signing_key = signing_secret_key_v4(
        &credentials.secret_key,
        short_date,
        &credentials.region,
        &credentials.service,
    );
    let signature = hex_encode(&hmac_sha256(&signing_key, string_to_sign.as_bytes()));
    request.set_header(
        "Authorization",
        &format!(
            "{ALGORITHM} Credential={}/{credential_scope}, \
             SignedHeaders={signed_headers}, Signature={signature}",
            credentials.access_key
        ),
    );
}

/// Python whitelist: exact-case `Content-Type` / `Content-Md5` / `Host`, or any
/// name starting with a capital `X-`.
fn is_signed_header_name(name: &str) -> bool {
    matches!(name, "Content-Type" | "Content-Md5" | "Host") || name.starts_with("X-")
}

/// Strip a trailing `:80` or `:443` from the canonical host value in place.
fn strip_default_port(host: &mut String) {
    if let Some(colon) = host.find(':') {
        let port = &host[colon + 1..];
        if port == "80" || port == "443" {
            host.truncate(colon);
        }
    }
}

/// `Util.norm_uri`: quote(path) with Python's default safe set `/`.
///
/// Python's follow-up `.replace('%2F', '/').replace('+', '%20')` are no-ops on
/// quote() output (`%` is escaped to `%25`, space becomes `%20`, `/` is safe).
fn norm_uri(path: &str) -> String {
    percent_encode(path, b"/")
}

/// `Util.norm_query`: keys sorted (values keep insertion order), each name and
/// value percent-encoded with safe set `-_.~` (Python's always-safe set), joined
/// with `&`. Python's trailing `.replace('+', '%20')` is a no-op here as well.
///
/// Also used by [`crate::http`] to build the outgoing URL so the bytes on the
/// wire are exactly the bytes that were signed.
pub(crate) fn norm_query(query: &[(String, String)]) -> String {
    let mut grouped: BTreeMap<&str, Vec<&str>> = BTreeMap::new();
    for (key, value) in query {
        grouped
            .entry(key.as_str())
            .or_default()
            .push(value.as_str());
    }
    let mut parts: Vec<String> = Vec::new();
    for (key, values) in &grouped {
        for value in values {
            parts.push(format!(
                "{}={}",
                percent_encode(key, b""),
                percent_encode(value, b"")
            ));
        }
    }
    parts.join("&")
}

/// Percent-encode UTF-8 bytes with uppercase hex, mirroring Python
/// `urllib.parse.quote`: always-safe `[A-Za-z0-9_.-~]` plus the given extras.
fn percent_encode(input: &str, safe: &[u8]) -> String {
    let mut out = String::with_capacity(input.len());
    for &byte in input.as_bytes() {
        let unreserved = byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'.' | b'-' | b'~');
        if unreserved || safe.contains(&byte) {
            out.push(char::from(byte));
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

/// Lowercase hex SHA-256, mirroring `Util.sha256` (hashlib hexdigest).
fn sha256_hex(data: &[u8]) -> String {
    hex_encode(Sha256::digest(data).as_slice())
}

/// `Util.hmac_sha256(key, content)`: HMAC-SHA256 over UTF-8 content bytes.
fn hmac_sha256(key: &[u8], message: &[u8]) -> Vec<u8> {
    let mut mac = Hmac::<Sha256>::new_from_slice(key).expect("HMAC-SHA256 accepts any key size");
    mac.update(message);
    mac.finalize().into_bytes().to_vec()
}

/// `SignerV4.get_signing_secret_key_v4`: SK -> k_date -> k_region -> k_service
/// -> k_signing, each step HMAC-SHA256 with the previous output as key.
fn signing_secret_key_v4(secret_key: &str, date: &str, region: &str, service: &str) -> Vec<u8> {
    let k_date = hmac_sha256(secret_key.as_bytes(), date.as_bytes());
    let k_region = hmac_sha256(&k_date, region.as_bytes());
    let k_service = hmac_sha256(&k_region, service.as_bytes());
    hmac_sha256(&k_service, b"request")
}

/// Lowercase hex encoding, mirroring `Util.to_hex`.
fn hex_encode(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::TimeZone;

    const AK: &str = "AKLTtest";
    const SK: &str = "TESTsecret==";

    fn fixed() -> DateTime<Utc> {
        Utc.with_ymd_and_hms(2026, 12, 7, 12, 34, 56).unwrap()
    }

    fn signed_headers_of(request: &SignedRequest) -> String {
        let authorization = request.header_value("Authorization").unwrap();
        let start = authorization.find("SignedHeaders=").unwrap() + "SignedHeaders=".len();
        let end = authorization[start..].find(", Signature=").unwrap() + start;
        authorization[start..end].to_string()
    }

    fn base_request() -> SignedRequest {
        let mut request = SignedRequest::new("POST", "vikingdb.cn-beijing.volcengineapi.com", "/");
        request.set_header("Accept", "application/json");
        request.set_header("Content-Type", "application/json");
        request.set_header("Host", "vikingdb.cn-beijing.volcengineapi.com");
        request.set_header("User-Agent", "openviking/0.1.0");
        request
    }

    fn credential() -> Credential {
        Credential::new(AK, SK, "vikingdb", "cn-beijing")
    }

    #[test]
    fn post_defaults_content_type_get_does_not() {
        let mut request = SignedRequest::new("POST", "h", "/");
        sign_at(&mut request, &credential(), fixed());
        assert_eq!(
            request.header_value("Content-Type"),
            Some(DEFAULT_CONTENT_TYPE)
        );

        let mut request = SignedRequest::new("GET", "h", "/");
        sign_at(&mut request, &credential(), fixed());
        assert_eq!(request.header_value("Content-Type"), None);
    }

    #[test]
    fn whitelist_mirrors_python_exact_case() {
        let mut request = SignedRequest::new("POST", "h", "/");
        request.set_header("Accept", "application/json"); // not signed
        request.set_header("User-Agent", "ov"); // not signed
        request.set_header("authorization", "ignored"); // not signed
        request.set_header("content-type", "lowercase"); // not signed (case quirk)
        request.set_header("content-md5", "lowercase"); // not signed (case quirk)
        request.set_header("Content-Md5", "uppercase"); // signed
        request.set_header("Content-Type", "application/json"); // signed
        request.set_header("Host", "h"); // signed
        request.set_header("X-Custom", "value"); // signed
        sign_at(&mut request, &credential(), fixed());
        // x-content-sha256 and x-date are added by the signer and signed too.
        assert_eq!(
            signed_headers_of(&request),
            "content-md5;content-type;host;x-content-sha256;x-custom;x-date"
        );
    }

    #[test]
    fn default_ports_stripped_other_ports_kept() {
        let mut with_port = base_request();
        with_port.set_header("Host", "h.example.com:443");
        sign_at(&mut with_port, &credential(), fixed());

        let mut without_port = base_request();
        without_port.set_header("Host", "h.example.com");
        sign_at(&mut without_port, &credential(), fixed());

        assert_eq!(
            with_port.header_value("Authorization"),
            without_port.header_value("Authorization"),
            ":443 must be stripped from the canonical host"
        );
        assert_eq!(
            with_port.header_value("Host"),
            Some("h.example.com:443"),
            "the Host header itself stays untouched"
        );

        let mut custom_port = base_request();
        custom_port.set_header("Host", "h.example.com:8080");
        sign_at(&mut custom_port, &credential(), fixed());
        assert_ne!(
            custom_port.header_value("Authorization"),
            without_port.header_value("Authorization")
        );
    }

    #[test]
    fn empty_path_becomes_root() {
        let mut request = base_request();
        request.path = String::new();
        sign_at(&mut request, &credential(), fixed());
        assert_eq!(request.path, "/");

        let mut root = base_request();
        root.path = "/".to_string();
        sign_at(&mut root, &credential(), fixed());
        assert_eq!(
            request.header_value("Authorization"),
            root.header_value("Authorization")
        );
    }

    #[test]
    fn sts_token_header_only_when_present() {
        let mut without_sts = base_request();
        sign_at(&mut without_sts, &credential(), fixed());
        assert_eq!(without_sts.header_value("X-Security-Token"), None);
        assert!(!signed_headers_of(&without_sts).contains("x-security-token"));

        let mut with_sts = base_request();
        sign_at(
            &mut with_sts,
            &credential().with_session_token("sts-token"),
            fixed(),
        );
        assert_eq!(with_sts.header_value("X-Security-Token"), Some("sts-token"));
        assert!(signed_headers_of(&with_sts).contains("x-security-token"));
    }

    #[test]
    fn deterministic_and_secret_key_scoped() {
        let mut first = base_request();
        sign_at(&mut first, &credential(), fixed());
        let mut second = base_request();
        sign_at(&mut second, &credential(), fixed());
        assert_eq!(
            first.header_value("Authorization"),
            second.header_value("Authorization")
        );

        let mut other_key = base_request();
        sign_at(
            &mut other_key,
            &Credential::new(AK, "different-secret", "vikingdb", "cn-beijing"),
            fixed(),
        );
        assert_ne!(
            other_key.header_value("Authorization"),
            first.header_value("Authorization")
        );
    }

    #[test]
    fn norm_uri_matches_python_quote() {
        // Python: quote("/api/vikingdb/data/search/keywords 检索")
        assert_eq!(
            norm_uri("/api/vikingdb/data/search/keywords 检索"),
            "/api/vikingdb/data/search/keywords%20%E6%A3%80%E7%B4%A2"
        );
        // '%' is escaped, so a pre-encoded value is double-encoded, like Python.
        assert_eq!(norm_uri("/a%20b"), "/a%2520b");
        // Unreserved characters and '/' pass through.
        assert_eq!(norm_uri("/api/v1.0~-_"), "/api/v1.0~-_");
    }

    #[test]
    fn norm_query_sorts_keys_keeps_value_order() {
        let query = vec![
            ("Filter".to_string(), "name:文档库 tag:a b".to_string()),
            ("Tag".to_string(), "beta".to_string()),
            ("Tag".to_string(), "alpha".to_string()),
            ("Action".to_string(), "Search".to_string()),
        ];
        // Python: quote(..., safe='-_.~') per name/value, keys sorted, list
        // values in insertion order.
        assert_eq!(
            norm_query(&query),
            "Action=Search&Filter=name%3A%E6%96%87%E6%A1%A3%E5%BA%93%20tag%3Aa%20b&\
             Tag=beta&Tag=alpha"
        );
        assert_eq!(norm_query(&[]), "");
    }

    #[test]
    fn x_date_uses_injected_clock() {
        let mut request = base_request();
        let now = Utc.with_ymd_and_hms(2026, 12, 7, 12, 34, 56).unwrap();
        sign_at(&mut request, &credential(), now);
        assert_eq!(request.header_value("X-Date"), Some("20261207T123456Z"));
    }
}
