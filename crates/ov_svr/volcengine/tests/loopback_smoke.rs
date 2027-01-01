// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0
//! Real-socket smoke test for the HTTP transport core.
//!
//! Unit tests elsewhere cover URL building and header merging without any
//! networking; this test drives one full request through the pooled agent
//! against a loopback listener, pinning the connect → request → response
//! path (method line, base headers, status and body parsing).

use ov_svr_volcengine::http::{AuthMode, HttpClient, RequestSpec};
use std::io::{Read, Write};
use std::net::TcpListener;

/// Serve exactly one request on a loopback listener: capture the request
/// head, reply with the raw HTTP/1.1 `response`, and return the dialed
/// `host:port` plus a handle yielding the captured request text.
fn spawn_responder(response: Vec<u8>) -> (String, std::thread::JoinHandle<String>) {
    let listener = TcpListener::bind("127.0.0.1:0").expect("bind loopback");
    let addr = listener.local_addr().expect("local addr").to_string();
    let server = std::thread::spawn(move || {
        let (mut stream, _) = listener.accept().expect("accept");
        let mut buf = [0u8; 4096];
        let n = stream.read(&mut buf).expect("read request");
        stream.write_all(&response).expect("write response");
        stream.flush().expect("flush");
        String::from_utf8_lossy(&buf[..n]).to_string()
    });
    (addr, server)
}

fn get_spec(host: &str) -> RequestSpec<'_> {
    RequestSpec {
        method: "GET",
        scheme: "http",
        host,
        path: "/",
        query: &[],
        extra_headers: &[],
        user_agent: "loopback-smoke/1",
        body: None,
    }
}

#[test]
fn loopback_request_roundtrip() {
    let (host, server) =
        spawn_responder(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok".to_vec());

    let response = HttpClient::new()
        .execute(&get_spec(&host), &AuthMode::CustomHeaders)
        .expect("execute loopback request");

    assert_eq!(response.status_code, 200);
    assert_eq!(response.body, b"ok");
    let request = server.join().expect("server thread");
    assert!(request.starts_with("GET / HTTP/1.1"), "{request}");
    // Base headers mirror the Python clients. The http crate lowercases
    // header names on the wire, which is protocol-legal and matches the
    // signer's lowercase SignedHeaders list.
    assert!(request.contains("host: 127.0.0.1:"), "{request}");
    assert!(
        request.contains("content-type: application/json"),
        "{request}"
    );
    assert!(
        request.contains("user-agent: loopback-smoke/1"),
        "{request}"
    );
}

// Large batched vector fetches exceed ureq's 10 MiB `read_to_vec()` default;
// the Python clients' `response.content` never capped bodies, and a capped
// read surfaces as a retryable error that fails identically on every retry.
#[test]
fn loopback_reads_bodies_larger_than_ureq_default_limit() {
    let body = vec![b'x'; 11 * 1024 * 1024];
    let mut response =
        format!("HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\n", body.len()).into_bytes();
    response.extend_from_slice(&body);
    let (host, server) = spawn_responder(response);

    let response = HttpClient::new()
        .execute(&get_spec(&host), &AuthMode::CustomHeaders)
        .expect("read body larger than 10 MiB");

    assert_eq!(response.status_code, 200);
    assert!(
        response.body == body,
        "expected {} bytes, got {}",
        body.len(),
        response.body.len()
    );
    server.join().expect("server thread");
}

// The Python clients' `requests`/httpx stacks advertise gzip and decode it
// transparently; the transport must too, or large result sets travel
// uncompressed.
#[test]
fn loopback_negotiates_and_decodes_gzip() {
    use flate2::Compression;
    use flate2::write::GzEncoder;

    let original = vec![b'x'; 512 * 1024];
    let mut encoder = GzEncoder::new(Vec::new(), Compression::default());
    encoder.write_all(&original).expect("gzip encode");
    let compressed = encoder.finish().expect("gzip finish");
    assert!(compressed.len() < original.len() / 10);

    let mut response = format!(
        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Encoding: gzip\r\nContent-Length: {}\r\n\r\n",
        compressed.len()
    )
    .into_bytes();
    response.extend_from_slice(&compressed);
    let (host, server) = spawn_responder(response);

    let response = HttpClient::new()
        .execute(&get_spec(&host), &AuthMode::CustomHeaders)
        .expect("decode gzip body");

    assert_eq!(response.status_code, 200);
    assert!(
        response.body == original,
        "expected {} decoded bytes, got {}",
        original.len(),
        response.body.len()
    );
    let request = server.join().expect("server thread");
    assert!(request.contains("accept-encoding: gzip"), "{request}");
}
