//! Run each override in its own process: never mutate the test runner's environment.
use serde_json::{Value, json};
use std::{
    fs,
    io::ErrorKind,
    process::{Command, Output, Stdio},
};

const REF_CONFIG: &str = r#"{"url":"${OV_TEST_URL}","api_key":"${OV_TEST_KEY}"}"#;
const TEST_KEY: &str = "placeholder#sandbox#test";
const CHAT: &[&str] = &["chat", "-m", "test", "-s", "test"];

fn command(dir: &std::path::Path, selected: &str) -> Command {
    let home = dir.join("home");
    let settings_dir = home.join(".openviking");
    fs::create_dir_all(&settings_dir).unwrap();
    fs::write(
        settings_dir.join("ovcli.settings.conf"),
        json!({"language": "en"}).to_string(),
    )
    .unwrap();
    let mut command = Command::new(env!("CARGO_BIN_EXE_ov"));
    command
        .current_dir(dir)
        .env("HOME", &home)
        .env("USERPROFILE", &home)
        .env("OPENVIKING_CLI_CONFIG_FILE", selected)
        .env("OPENVIKING_LANG", "en")
        .env_remove("OV_TEST_URL")
        .env_remove("OV_TEST_KEY")
        .env_remove("OV_TEST_UNSET")
        .env_remove("OPENVIKING_URL")
        .env_remove("VIKINGBOT_ENDPOINT")
        .env_remove("VIKINGBOT_API_KEY")
        .env("NO_COLOR", "1")
        .stdin(Stdio::null());
    command
}

fn run(dir: &std::path::Path, selected: &str, args: &[&str]) -> Output {
    command(dir, selected).args(args).output().unwrap()
}

fn seed(dir: &std::path::Path, name: &str, url: &str) {
    fs::write(
        dir.join(name),
        json!({"url": url, "output": "table"}).to_string(),
    )
    .unwrap();
}

#[test]
fn explicit_language_env_satisfies_startup_without_saved_settings() {
    let dir = tempfile::tempdir().unwrap();
    let home = dir.path().join("home");
    fs::create_dir(&home).unwrap();
    let settings = home.join(".openviking/ovcli.settings.conf");

    for (language, expected_code) in [
        (Some("en"), 0),
        (Some("zh-CN"), 0),
        (Some("zh_CN.UTF-8"), 0),
        (Some(""), 2),
        (Some("invalid"), 2),
        (Some("fr_FR.UTF-8"), 2),
        (None, 2),
    ] {
        let mut command = Command::new(env!("CARGO_BIN_EXE_ov"));
        command
            .current_dir(dir.path())
            .env("HOME", &home)
            .env("USERPROFILE", &home)
            .env("LANG", "en_US.UTF-8")
            .env_remove("LC_ALL")
            .env_remove("LC_MESSAGES")
            .env_remove("OPENVIKING_LANG")
            .env("NO_COLOR", "1")
            .stdin(Stdio::null())
            .arg("--version");
        if let Some(language) = language {
            command.env("OPENVIKING_LANG", language);
        }
        let result = command.output().unwrap();
        assert_eq!(
            result.status.code(),
            Some(expected_code),
            "OPENVIKING_LANG={language:?}: {result:?}"
        );
        if expected_code == 0 {
            assert!(String::from_utf8_lossy(&result.stdout).contains("openviking"));
        } else {
            assert!(
                String::from_utf8_lossy(&result.stderr)
                    .contains("needs a display language before running commands")
            );
        }
        assert!(!settings.exists(), "startup must not persist a language");
    }
}

#[test]
fn status_and_config_list_identify_the_selected_file() {
    let dir = tempfile::tempdir().unwrap();
    seed(dir.path(), "ovcli.conf", "http://default.invalid");
    seed(dir.path(), "ovcli.conf.aaa", "http://127.0.0.1:9");
    seed(dir.path(), "ovcli.conf.selected", "http://127.0.0.1:9");
    let selected = dir.path().join("ovcli.conf.selected");
    let result = run(dir.path(), selected.to_str().unwrap(), &["status"]);
    let text = String::from_utf8_lossy(&result.stdout);
    assert!(result.status.success(), "{result:?}");
    assert!(text.contains("selected"), "{text}");
    assert!(text.contains("127.0.0.1:9"), "{text}");
    assert!(text.contains(dir.path().to_str().unwrap()), "{text}");
    assert!(!text.contains("default.invalid"), "{text}");
    let result = run(
        dir.path(),
        "ovcli.conf.selected",
        &["config", "list", "-o", "json"],
    );
    assert!(result.status.success(), "{result:?}");
    let data: Value = serde_json::from_slice(&result.stdout).unwrap();
    let entries = data["result"].as_array().unwrap();
    assert_eq!(entries.iter().filter(|e| e["active"] == true).count(), 1);
    assert!(
        entries
            .iter()
            .any(|e| e["name"] == "selected" && e["active"] == true)
    );
}

#[test]
fn missing_override_never_loads_another_profile() {
    let dir = tempfile::tempdir().unwrap();
    seed(dir.path(), "ovcli.conf", "http://default.invalid");
    let result = run(dir.path(), "missing.json", &["config", "show"]);
    assert!(!result.status.success());
    assert!(!String::from_utf8_lossy(&result.stdout).contains("default.invalid"));
    let result = run(dir.path(), "missing.json", &["status"]);
    assert!(!result.status.success());
}

#[test]
fn empty_override_is_rejected() {
    let dir = tempfile::tempdir().unwrap();
    let result = run(dir.path(), "", &["config", "list"]);
    assert!(!result.status.success());
    assert!(String::from_utf8_lossy(&result.stderr).contains("must not be empty"));
}

#[test]
fn config_preserves_references_and_rejects_managed_url_changes() {
    let dir = tempfile::tempdir().unwrap();
    let selected = "ovcli.conf.cloud";
    let path = dir.path().join(selected);
    fs::write(&path, REF_CONFIG).unwrap();
    let managed = "https://api.vikingdb.cn-beijing.volces.com/openviking";
    let byteplus = "https://api.vikingdb.ap-southeast-1.bytepluses.com/openviking/";
    let edit = &["config", "edit", "cloud", "--url", "http://127.0.0.1:1"][..];
    for (args, url, code, expected) in [
        (&["config", "show"][..], Some(managed), 0, "${OV_TEST_URL}"),
        (edit, Some(managed), 2, "fixed server URL"),
        (edit, Some(byteplus), 2, "fixed server URL"),
        (edit, None, 2, "OV_TEST_URL"),
    ] {
        let mut cmd = command(dir.path(), selected);
        cmd.env("OV_TEST_KEY", TEST_KEY);
        if let Some(url) = url {
            cmd.env("OV_TEST_URL", url);
        }
        let out = cmd.args(args).output().unwrap();
        assert_eq!(out.status.code(), Some(code), "{out:?}");
        let stdout = String::from_utf8_lossy(&out.stdout);
        let stderr = String::from_utf8_lossy(&out.stderr);
        let report = if code == 0 { &stdout } else { &stderr };
        assert!(report.contains(expected), "{out:?}");
        assert!(!stdout.contains(TEST_KEY) && !stderr.contains(TEST_KEY));
        assert_eq!(fs::read_to_string(&path).unwrap(), REF_CONFIG);
    }
}

#[test]
fn invalid_references_report_only_the_variable_and_exit_with_config_error() {
    let dir = tempfile::tempdir().unwrap();
    let config = json!({
        "url": "${OV_TEST_URL}", "api_key": "${OV_TEST_KEY}",
        "root_api_key": "no-fallback", "output": "json"
    });
    fs::write(dir.path().join("ovcli.conf"), config.to_string()).unwrap();
    let url = "OV_TEST_URL";
    let key = "OV_TEST_KEY";
    let system = &["system", "status"][..];
    for (args, name, value) in [
        (CHAT, url, None),
        (&["config", "validate"], key, None),
        (&["status"], key, None),
        (&["system", "status", "-o", "table"], url, None),
        (system, url, None),
        (system, url, Some("")),
        (system, url, Some("   ")),
        (system, url, Some("test-secret")),
        (system, url, Some("https:///test-secret")),
        (system, url, Some("http://127.0.0.1:1/?test-secret")),
        (system, url, Some("https://test-secret@localhost")),
        (system, key, None),
        (system, key, Some("")),
        (system, key, Some("   ")),
        (system, key, Some(" test-secret")),
        (system, key, Some("test-secret\t")),
        (system, key, Some("test-secret\n")),
    ] {
        let mut cmd = command(dir.path(), "ovcli.conf");
        cmd.env(url, "http://127.0.0.1:1")
            .env(key, "test-secret")
            .env_remove(name);
        if let Some(value) = value {
            cmd.env(name, value);
        }
        if args[0] == "config" {
            cmd.env("OPENVIKING_LANG", "zh-CN");
        }
        let out = cmd.args(args).output().unwrap();
        assert_eq!(out.status.code(), Some(2), "{args:?} {value:?}: {out:?}");
        assert!(out.stdout.is_empty(), "{out:?}");
        let report = String::from_utf8(out.stderr).unwrap();
        assert!(report.contains(name), "{args:?}: {report}");
        assert!(!report.contains("test-secret") && !report.contains("no-fallback"));
        let json = serde_json::from_str::<Value>(&report);
        if args.contains(&"table") {
            assert!(json.is_err());
        } else {
            assert_eq!(json.unwrap()["error"]["code"], "FAILED_PRECONDITION");
        }
    }
}

#[test]
fn missing_references_skip_version_probe_and_allow_local_key_generation() {
    let dir = tempfile::tempdir().unwrap();
    fs::write(dir.path().join("ovcli.conf"), REF_CONFIG).unwrap();
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    listener.set_nonblocking(true).unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let out = command(dir.path(), "ovcli.conf")
        .env("OV_TEST_URL", url)
        .arg("version")
        .output()
        .unwrap();
    assert!(out.status.success(), "{out:?}");
    let text = String::from_utf8_lossy(&out.stdout);
    assert!(
        text.starts_with("CLI:") && !text.contains("Server:"),
        "{text}"
    );
    assert_eq!(listener.accept().unwrap_err().kind(), ErrorKind::WouldBlock);

    let args = &["system", "crypto", "init-key", "--output-file", "test.key"];
    let out = run(dir.path(), "ovcli.conf", args);
    assert!(out.status.success(), "{out:?}");
    assert_eq!(fs::metadata(dir.path().join("test.key")).unwrap().len(), 64);
}

#[test]
fn requests_use_the_selected_config_and_command_identity() {
    use std::collections::HashMap;
    use std::io::{BufRead, BufReader, Read, Write};

    let dir = tempfile::tempdir().unwrap();
    seed(dir.path(), "ovcli.conf", "http://default.invalid");
    let selected = "ovcli.conf.selected";
    let refs: Value = serde_json::from_str(REF_CONFIG).unwrap();
    let user = json!({"api_key": "${OV_TEST_KEY}", "root_api_key": "${OV_TEST_UNSET}"});
    let root = json!({"api_key": "${OV_TEST_UNSET}", "root_api_key": "${OV_TEST_KEY}"});
    let unset = json!({"url": "${OV_TEST_UNSET}", "api_key": "${OV_TEST_UNSET}"});
    let key = [Some(TEST_KEY), None, None, None];
    let defaults = [None, Some("default"), Some("default"), None];
    type RequestCase<'a> = (Value, &'a [&'a str], [Option<&'a str>; 4]);
    let cases: [RequestCase<'_>; 12] = [
        (refs.clone(), &["version"], key),
        (refs, &["system", "status", "-o", "json"], key),
        (user, &["status"], key),
        (root, &["system", "status", "--sudo", "-o", "json"], key),
        (unset, CHAT, [Some("bot-key"), None, None, None]),
        (
            json!({}),
            &[
                "config",
                "add",
                "custom",
                "--name",
                "local",
                "--url",
                "${OV_TEST_URL}",
            ],
            defaults,
        ),
        (
            json!({"url": "${OV_TEST_URL}"}),
            &["config", "validate"],
            [None; 4],
        ),
        (
            json!({
                "api_key": "user-key", "root_api_key": "root-key", "account": "acme",
                "user": "alice", "actor_peer_id": "peer-a", "profile": true,
                "extra_headers": {"X-Custom-Header": "custom", "Authorization": "Bearer token"},
            }),
            &["status"],
            [
                Some("user-key"),
                Some("acme"),
                Some("alice"),
                Some("peer-a"),
            ],
        ),
        (
            json!({
                "api_key": "user-key", "root_api_key": "root-key", "account": "old",
                "user": "old", "actor_peer_id": "old",
                "extra_header": {"X-Custom-Header": "custom", "Authorization": "Bearer token"},
            }),
            &[
                "system",
                "status",
                "-o",
                "json",
                "--sudo",
                "--account",
                "acme",
                "--user",
                "alice",
                "--actor-peer-id",
                "peer-b",
            ],
            [
                Some("root-key"),
                Some("acme"),
                Some("alice"),
                Some("peer-b"),
            ],
        ),
        (
            json!({"root_api_key": "root-key", "account": "acme", "user": "alice", "agent_id": "legacy"}),
            &["status"],
            [
                Some("root-key"),
                Some("acme"),
                Some("alice"),
                Some("legacy"),
            ],
        ),
        (
            json!({"account": "acme", "user": "alice"}),
            &["status"],
            [None, Some("acme"), Some("alice"), None],
        ),
        (
            json!({"api_key": "root-key", "gateway_token": "gateway-secret"}),
            &["status"],
            [Some("root-key"), None, None, None],
        ),
    ];

    for (mut config, args, identity) in cases {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        if config.get("url").is_none() {
            config["url"] = json!(url);
        }
        let path = dir.path().join(selected);
        fs::write(&path, config.to_string()).unwrap();

        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            stream
                .set_read_timeout(Some(std::time::Duration::from_secs(5)))
                .unwrap();
            let mut request = String::new();
            let mut content_length = 0;
            let mut reader = BufReader::new(&mut stream);
            loop {
                let start = request.len();
                assert!(reader.read_line(&mut request).unwrap() > 0);
                let line = &request[start..];
                if line == "\r\n" {
                    break;
                }
                if let Some((name, value)) = line.split_once(':')
                    && name.eq_ignore_ascii_case("content-length")
                {
                    content_length = value.trim().parse().unwrap();
                }
            }
            let body = if request.starts_with("POST ") {
                reader.read_exact(&mut vec![0; content_length]).unwrap();
                "data: [DONE]\n\n"
            } else {
                r#"{"status":"ok","result":{"auth_mode":"dev","version":"test-server"}}"#
            };
            write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).unwrap();
            request
        });

        let result = command(dir.path(), selected)
            .env("OV_TEST_URL", format!("{url}/openviking"))
            .env("OV_TEST_KEY", TEST_KEY)
            .env("VIKINGBOT_ENDPOINT", format!("{url}/bot"))
            .env("VIKINGBOT_API_KEY", "bot-key")
            .args(args)
            .output()
            .unwrap();
        assert!(result.status.success(), "{result:?}");
        assert_eq!(fs::read_to_string(path).unwrap(), config.to_string());
        if args.contains(&"json") {
            let output: Value = serde_json::from_slice(&result.stdout).unwrap();
            assert_eq!(output["ok"], true);
        } else if args == ["status"] {
            let text = String::from_utf8_lossy(&result.stdout);
            assert!(text.contains("selected") && text.contains(&url), "{text}");
            assert!(!text.contains("Unreachable"), "{text}");
        } else if args == ["version"] {
            assert!(String::from_utf8_lossy(&result.stdout).contains("test-server"));
        } else if args.starts_with(&["config", "add"]) {
            let saved = fs::read(dir.path().join("ovcli.conf.local")).unwrap();
            let saved: Value = serde_json::from_slice(&saved).unwrap();
            assert_eq!(saved["url"], "${OV_TEST_URL}");
        }
        let request = server.join().unwrap();
        let mut lines = request.lines();
        let expected_path = match args[0] {
            "chat" => "POST /bot/chat/stream HTTP/1.1",
            "config" | "version" => "GET /openviking/health HTTP/1.1",
            "system" if config["url"] == "${OV_TEST_URL}" => {
                "GET /openviking/api/v1/system/status HTTP/1.1"
            }
            "system" => "GET /api/v1/system/status HTTP/1.1",
            _ if config["profile"] == true => "GET /api/v1/observer/system?profile=1 HTTP/1.1",
            _ => "GET /api/v1/observer/system HTTP/1.1",
        };
        assert_eq!(lines.next(), Some(expected_path));
        let headers: HashMap<_, _> = lines
            .filter_map(|line| line.split_once(": "))
            .map(|(name, value)| (name.to_ascii_lowercase(), value))
            .collect();
        for (name, expected) in [
            "x-api-key",
            "x-openviking-account",
            "x-openviking-user",
            "x-openviking-actor-peer",
        ]
        .into_iter()
        .zip(identity)
        {
            assert_eq!(headers.get(name).copied(), expected, "{name}: {config}");
        }
        let has_extra = config
            .get("extra_headers")
            .or_else(|| config.get("extra_header"))
            .is_some();
        assert_eq!(
            headers.get("x-custom-header").copied(),
            has_extra.then_some("custom")
        );
        assert_eq!(
            headers.get("authorization").copied(),
            has_extra.then_some("Bearer token")
        );
        assert!(!headers.contains_key("x-gateway-token"));
    }
}
