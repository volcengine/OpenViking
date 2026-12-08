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

#[test]
fn loopback_request_roundtrip() {
    let listener = TcpListener::bind("127.0.0.1:0").expect("bind loopback");
    let addr = listener.local_addr().expect("local addr");
    let server = std::thread::spawn(move || {
        let (mut stream, _) = listener.accept().expect("accept");
        let mut buf = [0u8; 4096];
        let n = stream.read(&mut buf).expect("read request");
        let request = String::from_utf8_lossy(&buf[..n]).to_string();
        let response = b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok";
        stream.write_all(response).expect("write response");
        stream.flush().expect("flush");
        request
    });

    let client = HttpClient::new();
    let spec = RequestSpec {
        method: "GET",
        scheme: "http",
        host: &addr.to_string(),
        path: "/",
        query: &[],
        extra_headers: &[],
        user_agent: "loopback-smoke/1",
        body: None,
    };
    let response = client
        .execute(&spec, &AuthMode::CustomHeaders)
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
