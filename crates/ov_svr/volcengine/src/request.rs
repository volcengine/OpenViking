// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0
//! Signing-target request, mirroring `volcengine.base.Request` restricted to the
//! fields the V4 signer reads (`schema`, `form`, and timeouts are not needed).

/// The request being signed; `signer::sign_at` fills `X-Date`, `X-Content-Sha256`,
/// `X-Security-Token`, and `Authorization` onto it as a side effect.
///
/// Headers keep their original case and insertion order, like the Python
/// `OrderedDict`: the signer's whitelist matches names case-sensitively (see
/// [`crate::signer`]), so preserving case matters for byte-exact parity.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct SignedRequest {
    /// HTTP method, e.g. `"POST"`. Compared to `"GET"` exactly, like Python.
    pub method: String,
    /// Host without scheme, e.g. `"vikingdb.cn-beijing.volcengineapi.com"`.
    pub host: String,
    /// Request path; empty string is normalized to `"/"` while signing.
    pub path: String,
    /// Insertion-ordered, original-case header pairs.
    pub headers: Vec<(String, String)>,
    /// Insertion-ordered query pairs. Repeated keys mirror Python's list-valued
    /// query entries; the signer groups by key and sorts keys.
    pub query: Vec<(String, String)>,
    /// Raw request body; hashed as-is (Python hashes the UTF-8 body string).
    pub body: Vec<u8>,
}

impl SignedRequest {
    /// A request with no headers, no query, and an empty body.
    pub fn new(
        method: impl Into<String>,
        host: impl Into<String>,
        path: impl Into<String>,
    ) -> Self {
        Self {
            method: method.into(),
            host: host.into(),
            path: path.into(),
            headers: Vec::new(),
            query: Vec::new(),
            body: Vec::new(),
        }
    }

    /// Insert or replace a header, mirroring Python dict assignment: an
    /// exact-case name match replaces the value in place, anything else appends.
    /// Lookup is case-sensitive, unlike real HTTP headers.
    pub fn set_header(&mut self, name: &str, value: &str) {
        if let Some(entry) = self
            .headers
            .iter_mut()
            .find(|(existing, _)| existing == name)
        {
            entry.1 = value.to_string();
        } else {
            self.headers.push((name.to_string(), value.to_string()));
        }
    }

    /// Exact-case header lookup (mirrors Python `request.headers[name]`).
    pub fn header_value(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(existing, _)| existing == name)
            .map(|(_, value)| value.as_str())
    }

    /// Append a query pair; calling twice with the same key builds a multi-value
    /// entry whose values keep insertion order, like a Python list value.
    pub fn add_query(&mut self, key: &str, value: &str) {
        self.query.push((key.to_string(), value.to_string()));
    }

    /// Set the raw body (UTF-8 bytes of the payload string in the Python client).
    pub fn set_body(&mut self, body: impl AsRef<[u8]>) {
        self.body = body.as_ref().to_vec();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn set_header_replaces_exact_case_in_place() {
        let mut request = SignedRequest::new("POST", "h", "/");
        request.set_header("Content-Type", "application/json");
        request.set_header("Content-Type", "text/plain");
        request.set_header("content-type", "other");
        assert_eq!(request.headers.len(), 2, "lowercase variant is a new entry");
        assert_eq!(request.header_value("Content-Type"), Some("text/plain"));
        assert_eq!(request.header_value("content-type"), Some("other"));
        assert_eq!(request.header_value("Accept"), None);
    }

    #[test]
    fn add_query_keeps_duplicate_key_order() {
        let mut request = SignedRequest::new("POST", "h", "/");
        request.add_query("Tag", "beta");
        request.add_query("Tag", "alpha");
        assert_eq!(
            request.query,
            vec![
                ("Tag".to_string(), "beta".to_string()),
                ("Tag".to_string(), "alpha".to_string()),
            ]
        );
    }
}
