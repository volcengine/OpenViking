//! Run the real CLI against an isolated config and a local JSON server.

use serde_json::{Value, json};
use std::{
    fs,
    io::{BufRead, BufReader, Read, Write},
    net::{TcpListener, TcpStream},
    process::{Command, Output},
    thread,
    time::Duration,
};

#[derive(Debug)]
struct Request {
    method: String,
    path: String,
    headers: String,
    body: Value,
}

fn run(args: &[&str], responses: Vec<(u16, Value)>) -> (Output, Vec<Request>) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = listener.local_addr().unwrap();
    let server = thread::spawn(move || {
        let mut requests = Vec::new();
        for stream in listener.incoming() {
            let mut stream = stream.unwrap();
            stream
                .set_read_timeout(Some(Duration::from_secs(5)))
                .unwrap();
            let mut reader = BufReader::new(&stream);
            let mut line = String::new();
            if reader.read_line(&mut line).unwrap() == 0 {
                break;
            }
            let mut parts = line.split_whitespace();
            let method = parts.next().unwrap().to_owned();
            let path = parts.next().unwrap().to_owned();
            let mut headers = String::new();
            while reader.read_line(&mut headers).unwrap() > 2 {}
            assert!(
                headers
                    .lines()
                    .any(|line| line.eq_ignore_ascii_case("X-API-Key: placeholder#test#id"))
            );
            let length = headers
                .lines()
                .filter_map(|line| line.split_once(':'))
                .find(|(key, _)| key.eq_ignore_ascii_case("content-length"))
                .map_or(0, |(_, value)| value.trim().parse().unwrap());
            let mut data = vec![0; length];
            reader.read_exact(&mut data).unwrap();
            let body = if data.is_empty() {
                Value::Null
            } else {
                serde_json::from_slice(&data).unwrap()
            };
            let (status, response) = responses
                .get(requests.len())
                .unwrap_or_else(|| panic!("Unexpected request: {method} {path}"));
            requests.push(Request {
                method,
                path,
                headers,
                body,
            });
            let body = response.to_string();
            write!(stream, "HTTP/1.1 {status} Test\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).unwrap();
        }
        requests
    });
    let dir = tempfile::tempdir().unwrap();
    let config = dir.path().join("ovcli.conf");
    fs::write(
        &config,
        json!({
            "url": "${OPENVIKING_URL}", "api_key": "${OPENVIKING_API_KEY}",
            "account": "acme", "user": "alice", "timeout": 5, "echo_command": true
        })
        .to_string(),
    )
    .unwrap();
    let output = Command::new(env!("CARGO_BIN_EXE_ov"))
        .current_dir(dir.path())
        .env("HOME", dir.path())
        .env("USERPROFILE", dir.path())
        .env("OPENVIKING_CLI_CONFIG_FILE", config)
        .env("OPENVIKING_LANG", "en")
        .env("OPENVIKING_URL", format!("http://{addr}"))
        .env("OPENVIKING_API_KEY", "placeholder#test#id")
        .env("NO_COLOR", "1")
        .env("NO_PROXY", "127.0.0.1")
        .args(args)
        .output()
        .unwrap();
    // Wake accept even when argument validation stopped the command before any request.
    drop(TcpStream::connect(addr));
    (output, server.join().unwrap())
}

fn ok(result: &Value) -> (u16, Value) {
    (200, json!({"status": "ok", "result": result}))
}

#[test]
fn command_echo_preserves_table_output_and_keeps_json_parseable() {
    let results = json!({"resources": [], "memories": [], "skills": []});
    let (table, _) = run(&["find", "example", "-o", "table"], vec![ok(&results)]);
    assert!(table.status.success(), "{table:?}");
    assert!(table.stdout.starts_with(b"cmd: ov find "));

    let entries = json!([]);
    let matches = json!({"matches": [], "count": 0});
    for (command, result) in [
        ("find example", &results),
        ("search example", &results),
        ("ls viking://resources", &entries),
        ("tree viking://resources", &entries),
        ("grep example --uri viking://resources", &matches),
        ("glob *.md", &matches),
    ] {
        let mut args: Vec<_> = command.split_whitespace().collect();
        args.extend(["-o", "json"]);
        let (output, _) = run(&args, vec![ok(result)]);
        assert!(output.status.success(), "{command}: {output:?}");
        let data: Value = serde_json::from_slice(&output.stdout)
            .unwrap_or_else(|err| panic!("{command}: {err}: {output:?}"));
        assert_eq!(data, json!({"ok": true, "result": result}), "{command}");
    }
}

#[test]
fn reads_config_and_history_with_encoded_names_and_cursors() {
    let cursor = "viking://resources/报告/a+b & #1.md";
    let cases = [
        (
            vec!["get", "周 报"],
            None,
            "config",
            json!({"compile_name":"周_报"}),
            json!({"compile_name":"周_报", "last_run_time": 100}),
        ),
        (
            vec!["list"],
            None,
            "configs",
            json!({"limit":"20", "scope":"user"}),
            json!({"configs":[]}),
        ),
        (
            vec![
                "list",
                "--limit",
                "2",
                "--scope",
                "account",
                "--compile-name",
                "周 报",
            ],
            Some("日报:alice"),
            "configs",
            json!({"compile_name":"周_报", "limit":"2", "cursor":"日报:alice", "scope":"account"}),
            json!({"configs":[], "next_cursor":"周_报:alice"}),
        ),
        (
            vec!["runs", "list", "周 报"],
            Some("cmp_1a"),
            "runs",
            json!({"compile_name":"周_报", "limit":"20", "cursor":"cmp_1a"}),
            json!({"runs":[{"task_id":"cmp_0a"}], "next_cursor":"cmp_0a"}),
        ),
        (
            vec!["runs", "get", "周 报", "cmp_1a"],
            None,
            "runs/cmp_1a",
            json!({"compile_name":"周_报"}),
            json!({"task_id":"cmp_1a", "params":{"to":"viking://resources/wiki"}}),
        ),
        (
            vec!["runs", "outputs", "周 报", "cmp_1a", "--limit", "1"],
            Some(cursor),
            "runs/cmp_1a/outputs",
            json!({"compile_name":"周_报", "limit":"1", "cursor":cursor}),
            json!({"outputs":[{"uri":cursor, "change_type":"added"}], "next_cursor":cursor}),
        ),
    ];
    for (args, cursor, suffix, query, result) in cases {
        let mut cmd = vec!["-o", "json", "--compact=false", "compile"];
        cmd.extend(args);
        if let Some(cursor) = cursor {
            cmd.extend(["--cursor", cursor]);
        }
        let (output, requests) = run(&cmd, vec![ok(&result)]);
        assert!(output.status.success(), "{output:?}");
        assert_eq!(
            serde_json::from_slice::<Value>(&output.stdout).unwrap(),
            result
        );
        let req = &requests[0];
        assert_eq!(req.method, "GET");
        let url = url::Url::parse(&format!("http://localhost{}", req.path)).unwrap();
        assert_eq!(url.path(), format!("/api/v1/compile/{suffix}"));
        let actual = url
            .query_pairs()
            .collect::<std::collections::HashMap<_, _>>();
        assert_eq!(json!(actual), query);
    }
}

#[test]
fn reads_configurations_named_like_commands() {
    for name in ["list", "runs", "memory", "help"] {
        let (output, requests) = run(
            &["compile", "get", name],
            vec![ok(&json!({"compile_name":name}))],
        );
        assert!(output.status.success(), "{output:?}");
        assert_eq!(requests[0].method, "GET");
        assert_eq!(
            requests[0].path,
            format!("/api/v1/compile/config?compile_name={name}")
        );
    }
}

#[test]
fn updating_arguments_and_pausing_preserves_other_inputs_and_omits_read_only_fields() {
    let saved = json!({
        "compile_name":"weekly", "from":["viking://resources/in"], "to":"viking://resources/out",
        "skill":"viking://agent/skills/wiki", "instruction":"retain references",
        "args":{"model_name":"original", "options":{"format":"md"}, "style":"old"},
        "auto_update":true, "update_schedule":{"frequency":"weekly", "weekday":2, "hour":9, "minute":0},
        "last_run_time":123, "next_triggered_slot":456
    });
    let (output, requests) = run(
        &[
            "compile",
            "update",
            "weekly",
            "--auto-update",
            "false",
            "--args",
            r#"{"model_name":"new"}"#,
            "--unset-arg",
            "style",
        ],
        vec![ok(&saved), ok(&json!({"compile_name":"weekly"}))],
    );
    assert!(output.status.success(), "{output:?}");
    assert_eq!(requests[0].method, "GET");
    assert_eq!(
        requests[0].path,
        "/api/v1/compile/config?compile_name=weekly"
    );
    assert_eq!(requests[1].method, "POST");
    assert_eq!(requests[1].path, "/api/v1/compile/config/update");
    assert_eq!(
        requests[1].body,
        json!({
            "compile_name":"weekly", "from":saved["from"],
            "skill":saved["skill"], "instruction":saved["instruction"],
            "args":{"model_name":"new", "options":{"format":"md"}},
            "auto_update":false
        })
    );
}

#[test]
fn update_removes_selected_args_and_does_not_retry_a_stale_revision() {
    let saved = json!({
        "compile_name":"weekly", "from":["viking://resources/in"],
        "skill":"viking://agent/skills/wiki", "auto_update":false,
        "args":{"language":"zh", "style":"old", "limit":5}, "revision":"v1"
    });
    let (output, requests) = run(
        &[
            "compile",
            "update",
            "weekly",
            "--unset-arg",
            "style",
            "--unset-arg",
            "limit",
        ],
        vec![
            ok(&saved),
            (
                409,
                json!({"status":"error","error":{"code":"CONFLICT","message":"stale"}}),
            ),
        ],
    );
    assert!(!output.status.success());
    assert_eq!(requests.len(), 2);
    assert_eq!(requests[1].body["expected_revision"], "v1");
    assert_eq!(requests[1].body["args"], json!({"language":"zh"}));
}

#[test]
fn replaces_sources_and_schedule_with_top_level_fields() {
    let saved = json!({
        "compile_name":"daily", "from":["viking://resources/in"], "to":"viking://resources/out",
        "skill":"viking://agent/skills/wiki", "args":{"mode_name":"report"},
        "auto_update":true, "update_schedule":{"frequency":"weekly","weekday":3}
    });
    let (output, requests) = run(
        &[
            "compile",
            "update",
            "daily",
            "--from",
            "viking://resources/a,viking://resources/b",
            "--from",
            "viking://resources/a",
            "--to",
            "viking://resources/new-output",
            "--instruction",
            "include links",
            "--update-schedule",
            r#"{"frequency":"daily","hour":8}"#,
        ],
        vec![ok(&saved), ok(&json!({"compile_name":"daily"}))],
    );
    assert!(output.status.success(), "{output:?}");
    let body = &requests[1].body;
    assert_eq!(
        body["from"],
        json!(["viking://resources/a", "viking://resources/b"])
    );
    assert_eq!(body["instruction"], "include links");
    assert_eq!(body["to"], "viking://resources/new-output");
    assert_eq!(body["args"], saved["args"]);
    assert_eq!(body["auto_update"], true);
    assert_eq!(
        body["update_schedule"],
        json!({"frequency":"daily", "hour":8})
    );
}

#[test]
fn unsuccessful_config_read_never_submits_an_update() {
    let args = ["compile", "update", "missing", "--auto-update", "false"];
    for response in [
        (
            404,
            json!({"status":"error", "error":{"code":"NOT_FOUND","message":"missing"}}),
        ),
        ok(&json!({"compile_name":"missing"})),
    ] {
        let (output, requests) = run(&args, vec![response]);
        assert!(!output.status.success());
        assert_eq!(requests.len(), 1);
        assert_eq!(requests[0].method, "GET");
    }
}

#[test]
fn named_execution_uses_idempotency_header_and_preserves_runtime_arguments() {
    let key = "weekly:retry_1234.5-abc";
    let (output, requests) = run(
        &[
            "compile",
            "--compile-name",
            "runs",
            "--args",
            r#"{"loop_turn":4}"#,
            "--idempotency-key",
            key,
        ],
        vec![(
            202,
            json!({"status":"ok","result":{"task_id":"cmp_1a","status":"pending"}}),
        )],
    );
    assert!(output.status.success(), "{output:?}");
    let req = &requests[0];
    assert_eq!(req.method, "POST");
    assert_eq!(req.path, "/api/v1/compile");
    assert!(
        req.headers
            .lines()
            .any(|line| line == format!("idempotency-key: {key}"))
    );
    assert_eq!(
        req.body,
        json!({"compile_name":"runs","args":{"loop_turn":4}})
    );
    assert!(String::from_utf8_lossy(&output.stdout).contains("cmp_1a"));
}

#[test]
fn rules_shortcut_forwards_inputs_to_the_rules_root() {
    let source = "viking://resources/standards";
    let text = "Require tests";
    let args = ["compile", "rules", "--from", source, "--instruction", text];
    let task = json!({"task_id":"rul_1a","status":"pending"});
    let (output, requests) = run(&args, vec![ok(&task)]);
    assert!(output.status.success(), "{output:?}");
    assert_eq!(requests[0].path, "/api/v1/compile");
    assert_eq!(
        requests[0].body,
        json!({"to":"viking://~/memories/rules","from":[source],"instruction":text})
    );
}

#[test]
fn compile_diagnostics_do_not_echo_private_arguments() {
    for private in [
        vec!["--args", r#"{"api_key":"private-fixture"}"#],
        vec![r#"--args={"api_key":"private-fixture"}"#],
    ] {
        let mut args = vec!["compile", "update", "private"];
        args.extend(private);
        let (output, requests) = run(&args, vec![(404, json!({"error":{"message":"not found"}}))]);
        assert!(!output.status.success());
        assert_eq!(requests.len(), 1);
        assert!(!String::from_utf8_lossy(&output.stderr).contains("private-fixture"));
    }
}

#[test]
fn invalid_invocations_never_send_requests() {
    for args in [
        "compile --compile-name wiki --idempotency-key short",
        "compile --idempotency-key 1234567890123456",
        "compile --skill memory --idempotency-key 1234567890123456",
        "compile rules",
        "compile rules --instruction x --to viking://~/memories/rules",
        "compile get",
        "compile get -weekly",
        "compile update wiki",
        r#"compile update wiki --args {"auto_update":true}"#,
        r#"compile update wiki --args {"owner_user_id":"bob"}"#,
        r#"compile update wiki --args {"style":"new"} --unset-arg style"#,
        "compile update wiki --update-schedule []",
        "compile list --limit 0",
        "compile runs list",
        "compile runs list wiki --limit 101",
        "compile runs get cmp_1a wiki",
        "compile runs outputs wiki",
        "compile runs get wiki cmp_1/../other",
    ] {
        let (output, requests) = run(&args.split_whitespace().collect::<Vec<_>>(), vec![]);
        assert!(!output.status.success(), "{args:?}");
        assert!(requests.is_empty());
    }
}
