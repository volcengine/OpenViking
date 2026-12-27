// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0
//! `ov_svr_python.volcengine` submodule: Signature V4 signing and the pooled
//! HTTP transport over the `ov_svr_volcengine` core.
//!
//! The friendly API is `openviking.pysvr.volcengine` on the Python side; this
//! layer only flattens arguments and translates errors. Network failures raise
//! [`ConnectionError`] (converted by the Python wrapper into
//! `openviking.storage.errors.ConnectionError`); invalid inputs raise
//! [`InvalidRequestError`].

use chrono::{NaiveDateTime, Utc};
use ov_svr_volcengine::http::{AuthMode, HttpClient as CoreHttpClient, HttpError, RequestSpec};
use ov_svr_volcengine::{Credential, SignedRequest, sign_at};
use pyo3::create_exception;
use pyo3::exceptions::{PyTypeError, PyValueError};
use pyo3::prelude::*;
use pyo3::types::{PyAny, PyBytes, PyDict};

create_exception!(
    volcengine,
    ConnectionError,
    pyo3::exceptions::PyRuntimeError,
    "Network-level transport failure (connect/timeout/send); always retryable."
);
create_exception!(
    volcengine,
    InvalidRequestError,
    pyo3::exceptions::PyValueError,
    "Invalid request input (e.g. unsupported HTTP method or wrong types)."
);

/// `X-Date` format shared with the Rust core and the Python wrapper.
const X_DATE_FORMAT: &str = "%Y%m%dT%H%M%SZ";

/// Sign one Volcengine API request; returns the headers the signer wrote
/// (`X-Date`, `X-Content-Sha256`, `X-Security-Token` when using STS,
/// `Authorization`, and the default `Content-Type` when one was injected).
///
/// `x_date` (format `%Y%m%dT%H%M%SZ`) pins the signing instant for
/// reproducibility; `None` signs at the current UTC time. `body` may be
/// `None`, `str` (UTF-8), or `bytes`. Query values may be `str` or a list of
/// `str` (multi-value keys keep list order).
#[pyfunction]
// Flat argument list is intentional: this is a thin binding whose friendly
// keyword API lives in openviking.pysvr.volcengine.
#[allow(clippy::too_many_arguments)]
#[pyo3(signature = (method, host, path, query, headers, body, access_key, secret_key, service, region, session_token, x_date=None))]
pub(crate) fn sign_request<'py>(
    py: Python<'py>,
    method: String,
    host: String,
    path: String,
    query: &Bound<'py, PyDict>,
    headers: &Bound<'py, PyDict>,
    body: &Bound<'py, PyAny>,
    access_key: String,
    secret_key: String,
    service: String,
    region: String,
    session_token: String,
    x_date: Option<String>,
) -> PyResult<Bound<'py, PyDict>> {
    let mut request = SignedRequest::new(&method, &host, &path);

    // Header names keep their original case: the signer's whitelist is
    // case-sensitive by design (byte-exact parity with the Python SDK).
    let mut had_content_type = false;
    for (name, value) in headers.iter() {
        let name: String = name.extract()?;
        let value: String = value.extract()?;
        if name == "Content-Type" {
            had_content_type = true;
        }
        request.set_header(&name, &value);
    }
    for (key, value) in parse_query(query)? {
        request.add_query(&key, &value);
    }

    if let Some(bytes) = parse_body(body)? {
        request.set_body(bytes);
    }

    let now = match x_date.as_deref() {
        Some(x_date) => NaiveDateTime::parse_from_str(x_date, X_DATE_FORMAT)
            .map_err(|err| {
                PyValueError::new_err(format!(
                    "invalid x_date {x_date:?}: expected format {X_DATE_FORMAT}: {err}"
                ))
            })?
            .and_utc(),
        None => Utc::now(),
    };

    let credential = Credential::new(&access_key, &secret_key, &service, &region)
        .with_session_token(&session_token);
    sign_at(&mut request, &credential, now);

    let result = PyDict::new(py);
    for name in [
        "X-Date",
        "X-Content-Sha256",
        "X-Security-Token",
        "Authorization",
    ] {
        if let Some(value) = request.header_value(name) {
            result.set_item(name, value)?;
        }
    }
    // Report the injected default so callers can merge it into their headers.
    if !had_content_type && let Some(value) = request.header_value("Content-Type") {
        result.set_item("Content-Type", value)?;
    }
    Ok(result)
}

/// Pooled synchronous HTTP client; one instance per Python client object so
/// keep-alive connections are reused across `do_req` calls, exactly like the
/// pooled `requests.Session` it replaces.
#[pyclass]
pub(crate) struct HttpClient {
    inner: CoreHttpClient,
}

#[pymethods]
impl HttpClient {
    #[new]
    fn new() -> Self {
        Self {
            inner: CoreHttpClient::new(),
        }
    }

    /// Private-deployment transport (`VikingDBClient`): caller headers only.
    #[pyo3(signature = (method, scheme, host, path, query, headers, user_agent, body))]
    #[allow(clippy::too_many_arguments)]
    fn execute_custom_headers<'py>(
        &self,
        py: Python<'py>,
        method: String,
        scheme: String,
        host: String,
        path: String,
        query: &Bound<'py, PyDict>,
        headers: &Bound<'py, PyDict>,
        user_agent: String,
        body: &Bound<'py, PyAny>,
    ) -> PyResult<(u16, Bound<'py, PyBytes>)> {
        self.run(
            py,
            method,
            scheme,
            host,
            path,
            query,
            headers,
            user_agent,
            body,
            AuthMode::CustomHeaders,
        )
    }

    /// Volcengine OpenAPI transport (`ClientForConsoleApi`/`ClientForDataApi`):
    /// Signature V4 with AK/SK (and optional STS session token).
    #[pyo3(signature = (method, scheme, host, path, query, headers, user_agent, body, access_key, secret_key, region, session_token, service))]
    #[allow(clippy::too_many_arguments)]
    fn execute_signature_v4<'py>(
        &self,
        py: Python<'py>,
        method: String,
        scheme: String,
        host: String,
        path: String,
        query: &Bound<'py, PyDict>,
        headers: &Bound<'py, PyDict>,
        user_agent: String,
        body: &Bound<'py, PyAny>,
        access_key: String,
        secret_key: String,
        region: String,
        session_token: String,
        service: String,
    ) -> PyResult<(u16, Bound<'py, PyBytes>)> {
        self.run(
            py,
            method,
            scheme,
            host,
            path,
            query,
            headers,
            user_agent,
            body,
            AuthMode::SignatureV4 {
                access_key: &access_key,
                secret_key: &secret_key,
                region: &region,
                session_token: &session_token,
                service: &service,
            },
        )
    }

    /// API-key data-plane transport (`ClientForDataApiWithApiKey`):
    /// `Authorization: Bearer <token>`.
    #[pyo3(signature = (method, scheme, host, path, query, headers, user_agent, body, token))]
    #[allow(clippy::too_many_arguments)]
    fn execute_bearer<'py>(
        &self,
        py: Python<'py>,
        method: String,
        scheme: String,
        host: String,
        path: String,
        query: &Bound<'py, PyDict>,
        headers: &Bound<'py, PyDict>,
        user_agent: String,
        body: &Bound<'py, PyAny>,
        token: String,
    ) -> PyResult<(u16, Bound<'py, PyBytes>)> {
        self.run(
            py,
            method,
            scheme,
            host,
            path,
            query,
            headers,
            user_agent,
            body,
            AuthMode::Bearer { token: &token },
        )
    }
}

impl HttpClient {
    #[allow(clippy::too_many_arguments)]
    fn run<'py>(
        &self,
        py: Python<'py>,
        method: String,
        scheme: String,
        host: String,
        path: String,
        query: &Bound<'py, PyDict>,
        headers: &Bound<'py, PyDict>,
        user_agent: String,
        body: &Bound<'py, PyAny>,
        auth: AuthMode<'_>,
    ) -> PyResult<(u16, Bound<'py, PyBytes>)> {
        let query = parse_query(query)?;
        let headers = parse_headers(headers)?;
        let body = parse_body(body)?;
        let spec = RequestSpec {
            method: &method,
            scheme: &scheme,
            host: &host,
            path: &path,
            query: &query,
            extra_headers: &headers,
            user_agent: &user_agent,
            body: body.as_deref(),
        };
        // Release the GIL while the transport blocks on network I/O: the
        // previous requests-based clients released it too (CPython blocking
        // socket I/O), so other Python threads keep running during waits.
        // The spec/auth borrows only Rust-owned data copied out above.
        let result = py.detach(|| self.inner.execute(&spec, &auth));
        match result {
            Ok(response) => Ok((response.status_code, PyBytes::new(py, &response.body))),
            Err(HttpError::Connection { message }) => Err(ConnectionError::new_err(message)),
            Err(HttpError::InvalidInput { message }) => Err(InvalidRequestError::new_err(message)),
        }
    }
}

/// Query dict → pairs; `str` or list-of-`str` values, list order preserved.
fn parse_query(query: &Bound<'_, PyDict>) -> PyResult<Vec<(String, String)>> {
    let mut pairs = Vec::new();
    for (key, value) in query.iter() {
        let key: String = key.extract()?;
        if let Ok(single) = value.extract::<String>() {
            pairs.push((key, single));
        } else if let Ok(multi) = value.extract::<Vec<String>>() {
            for item in multi {
                pairs.push((key.clone(), item));
            }
        } else {
            return Err(PyTypeError::new_err(format!(
                "query[{key:?}] must be a string or a list of strings"
            )));
        }
    }
    Ok(pairs)
}

/// Headers dict → original-case pairs, insertion order preserved.
fn parse_headers(headers: &Bound<'_, PyDict>) -> PyResult<Vec<(String, String)>> {
    let mut pairs = Vec::new();
    for (name, value) in headers.iter() {
        let name: String = name.extract()?;
        let value: String = value.extract()?;
        pairs.push((name, value));
    }
    Ok(pairs)
}

/// `None` / `str` (UTF-8) / `bytes` → optional body bytes.
fn parse_body(body: &Bound<'_, PyAny>) -> PyResult<Option<Vec<u8>>> {
    if body.is_none() {
        return Ok(None);
    }
    if let Ok(text) = body.extract::<String>() {
        return Ok(Some(text.into_bytes()));
    }
    if let Ok(bytes) = body.extract::<Vec<u8>>() {
        return Ok(Some(bytes));
    }
    Err(PyTypeError::new_err("body must be str, bytes, or None"))
}
