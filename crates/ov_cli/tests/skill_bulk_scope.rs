//! Bulk Skill commands must discover and mutate packages in the requested parent.
use serde_json::{Value, json};
use std::{collections::HashMap, fs, time::Duration};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpListener,
    process::Command,
    time::timeout,
};

const PARENT: &str = "viking://agent/skills/team/backend";

async fn exercise(command: &str, expected_requests: usize) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async move {
        let mut requests = Vec::new();
        for _ in 0..expected_requests {
            let Ok(Ok((mut stream, _))) = timeout(Duration::from_secs(10), listener.accept()).await
            else {
                break;
            };
            let mut request = Vec::new();
            let mut buffer = [0; 4096];
            let header_end = loop {
                let count = timeout(Duration::from_secs(5), stream.read(&mut buffer))
                    .await
                    .unwrap()
                    .unwrap();
                assert!(count > 0);
                request.extend_from_slice(&buffer[..count]);
                if let Some(end) = request.windows(4).position(|bytes| bytes == b"\r\n\r\n") {
                    let headers = String::from_utf8_lossy(&request[..end]);
                    let length = headers
                        .lines()
                        .filter_map(|line| line.split_once(':'))
                        .find(|(name, _)| name.eq_ignore_ascii_case("content-length"))
                        .map(|(_, value)| value.trim().parse::<usize>().unwrap())
                        .unwrap_or(0);
                    if request.len() >= end + 4 + length {
                        break end + 4;
                    }
                }
            };
            let raw = String::from_utf8(request.clone()).unwrap();
            let mut first = raw.lines().next().unwrap().split_whitespace();
            let method = first.next().unwrap().to_string();
            let uri =
                url::Url::parse(&format!("http://localhost{}", first.next().unwrap())).unwrap();
            let query: HashMap<_, _> = uri.query_pairs().into_owned().collect();
            let payload = if request.len() > header_end {
                serde_json::from_slice::<Value>(&request[header_end..]).unwrap()
            } else {
                Value::Null
            };
            let result = if uri.path() == "/api/v1/skills" {
                let skills = if query.get("target_uri").map(String::as_str) == Some(PARENT) {
                    json!([{"name":"alpha","root_uri":format!("{PARENT}/alpha")},
                           {"name":"beta","root_uri":format!("{PARENT}/beta")}])
                } else {
                    json!([])
                };
                json!({"skills": skills})
            } else if method == "GET" {
                json!({"source":{"type":"git"}})
            } else {
                json!({"name":uri.path().rsplit('/').next().unwrap()})
            };
            requests.push((method, uri, payload));
            let body = json!({"status":"ok","result":result}).to_string();
            let response = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            stream.write_all(response.as_bytes()).await.unwrap();
        }
        requests
    });
    let dir = tempfile::tempdir().unwrap();
    let config = dir.path().join("ovcli.conf");
    fs::write(&config, json!({"url":url,"api_key":"test-key","account":"acme","user":"alice","timeout":5,"echo_command":false}).to_string()).unwrap();
    let mut child = Command::new(env!("CARGO_BIN_EXE_ov"));
    child
        .current_dir(dir.path())
        .env("HOME", dir.path())
        .env("USERPROFILE", dir.path())
        .env("OPENVIKING_CLI_CONFIG_FILE", &config)
        .env("OPENVIKING_LANG", "en")
        .env("NO_COLOR", "1")
        .args(["skills", command]);
    if command == "remove" {
        child.arg("--all");
    }
    let output = timeout(
        Duration::from_secs(20),
        child
            .args(["--yes", "-p", PARENT, "-o", "json"])
            .kill_on_drop(true)
            .output(),
    )
    .await
    .unwrap()
    .unwrap();
    let requests = server.await.unwrap();
    assert!(
        output.status.success(),
        "{output:?}; captured requests: {requests:?}"
    );
    let response: Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(response["result"]["total"], 2, "{response}");
    assert_eq!(requests.len(), expected_requests);
    let actual: Vec<_> = requests
        .iter()
        .map(|(method, uri, _)| (method.as_str(), uri.path()))
        .collect();
    let expected = if command == "update" {
        vec![
            ("GET", "/api/v1/skills"),
            ("GET", "/api/v1/skills/alpha"),
            ("PUT", "/api/v1/skills/alpha"),
            ("GET", "/api/v1/skills/beta"),
            ("PUT", "/api/v1/skills/beta"),
        ]
    } else {
        vec![
            ("GET", "/api/v1/skills"),
            ("DELETE", "/api/v1/skills/alpha"),
            ("DELETE", "/api/v1/skills/beta"),
        ]
    };
    assert_eq!(actual, expected);
    for (method, uri, payload) in requests {
        if method == "PUT" {
            assert_eq!(payload["target_uri"], PARENT);
            assert_eq!(payload["from_source"], true);
        } else {
            let query: HashMap<_, _> = uri.query_pairs().into_owned().collect();
            assert_eq!(query.get("target_uri").map(String::as_str), Some(PARENT));
        }
    }
}

#[tokio::test]
async fn update_all_discovers_the_selected_group() {
    exercise("update", 5).await;
}

#[tokio::test]
async fn remove_all_discovers_the_selected_group() {
    exercise("remove", 3).await;
}
