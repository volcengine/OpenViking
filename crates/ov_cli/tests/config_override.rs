//! Run each override in its own process: never mutate the test runner's environment.
use serde_json::{Value, json};
use std::{
    fs,
    process::{Command, Output, Stdio},
};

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
fn invalid_override_and_env_references_are_rejected() {
    let dir = tempfile::tempdir().unwrap();
    seed(dir.path(), "ovcli.conf", "http://default.invalid");
    let missing = run(dir.path(), "missing.json", &["config", "show"]);
    assert!(!missing.status.success());
    assert!(!String::from_utf8_lossy(&missing.stdout).contains("default.invalid"));
    assert!(
        !run(dir.path(), "missing.json", &["status"])
            .status
            .success()
    );

    let empty = run(dir.path(), "", &["config", "list"]);
    assert!(!empty.status.success());
    assert!(String::from_utf8_lossy(&empty.stderr).contains("must not be empty"));

    let path = dir.path().join("ovcli.conf");
    let config = json!({
        "url": "${OV_TEST_URL}",
        "api_key": "${OV_TEST_KEY}",
        "root_api_key": "no-fallback",
        "output": "json",
    })
    .to_string();
    fs::write(&path, &config).unwrap();

    for (args, name, value) in [
        (
            &["system", "status"][..],
            "OV_TEST_URL",
            Some("https://test-secret@localhost"),
        ),
        (&["system", "status"], "OV_TEST_KEY", Some(" test-secret")),
        (&["config", "validate"], "OV_TEST_KEY", None),
    ] {
        let mut cmd = command(dir.path(), "ovcli.conf");
        cmd.env("OV_TEST_URL", "http://127.0.0.1:1")
            .env("OV_TEST_KEY", "test-secret")
            .env_remove(name);
        if let Some(value) = value {
            cmd.env(name, value);
        }
        let out = cmd.args(args).output().unwrap();
        assert_eq!(out.status.code(), Some(1), "{args:?}: {out:?}");
        assert!(out.stdout.is_empty());
        let report = String::from_utf8(out.stderr).unwrap();
        assert!(
            report.contains(name)
                && !report.contains("test-secret")
                && !report.contains("no-fallback"),
            "{report}"
        );
        assert_eq!(
            serde_json::from_str::<Value>(&report).unwrap()["error"]["code"],
            "FAILED_PRECONDITION"
        );
    }
    assert_eq!(fs::read_to_string(path).unwrap(), config);
}

#[test]
fn add_ov_service_uses_the_selected_provider_url() {
    const VOLCENGINE_URL: &str = "https://api.vikingdb.cn-beijing.volces.com/openviking";
    const BYTEPLUS_URL: &str = "https://api.vikingdb.ap-southeast-1.bytepluses.com/openviking";

    let dir = tempfile::tempdir().unwrap();
    seed(dir.path(), "ovcli.conf", "http://default.invalid");
    // Re-adding an identical saved config returns before any network validation.
    for (name, url) in [("volcengine", VOLCENGINE_URL), ("byteplus", BYTEPLUS_URL)] {
        fs::write(
            dir.path().join(format!("ovcli.conf.{name}")),
            json!({"url": url, "api_key": "test-key"}).to_string(),
        )
        .unwrap();
    }

    for (name, provider, url) in [
        ("volcengine", None, VOLCENGINE_URL),
        ("volcengine", Some("volcengine"), VOLCENGINE_URL),
        ("byteplus", Some("byteplus"), BYTEPLUS_URL),
    ] {
        let mut args = vec!["config", "add", "ov-service", "--name", name];
        args.extend(["--api-key-env", "OV_TEST_KEY", "-o", "json"]);
        if let Some(provider) = provider {
            args.extend(["--provider", provider]);
        }
        let result = command(dir.path(), "ovcli.conf")
            .env("OV_TEST_KEY", "test-key")
            .args(&args)
            .output()
            .unwrap();
        assert!(result.status.success(), "{result:?}");
        let data: Value = serde_json::from_slice(&result.stdout).unwrap();
        assert_eq!(data["result"]["url"], url, "{data}");
    }
}

#[test]
fn connected_status_uses_the_selected_config_and_command_identity() {
    use std::collections::HashMap;
    use std::io::{BufRead, BufReader, Write};

    let dir = tempfile::tempdir().unwrap();
    seed(dir.path(), "ovcli.conf", "http://default.invalid");
    let selected = "ovcli.conf.selected";
    type RequestCase<'a> = (Value, &'a [&'a str], [Option<&'a str>; 4]);
    let cases: [RequestCase<'_>; 4] = [
        (
            json!({
                "url": "${OV_TEST_URL}", "api_key": "${OV_TEST_KEY}", "root_api_key": "${OV_TEST_UNSET}",
                "account": "acme", "user": "alice", "actor_peer_id": "peer-a", "profile": true,
                "gateway_token": "gateway-secret",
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
                "api_key": "${OV_TEST_UNSET}", "root_api_key": "${OV_TEST_KEY}", "account": "old",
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
            let mut reader = BufReader::new(&mut stream);
            loop {
                let start = request.len();
                assert!(reader.read_line(&mut request).unwrap() > 0);
                if &request[start..] == "\r\n" {
                    break;
                }
            }
            let body = r#"{"status":"ok","result":{}}"#;
            write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).unwrap();
            request
        });

        let sudo = args.contains(&"--sudo");
        let result = command(dir.path(), selected)
            .env("OV_TEST_URL", format!("{url}/openviking"))
            .env("OV_TEST_KEY", if sudo { "root-key" } else { "user-key" })
            .args(args)
            .output()
            .unwrap();
        assert!(result.status.success(), "{result:?}");
        assert_eq!(fs::read_to_string(path).unwrap(), config.to_string());
        if sudo {
            let output: Value = serde_json::from_slice(&result.stdout).unwrap();
            assert_eq!(output["ok"], true);
        } else {
            let text = String::from_utf8_lossy(&result.stdout);
            assert!(text.contains("selected") && text.contains(&url), "{text}");
            assert!(!text.contains("Unreachable"), "{text}");
        }
        let request = server.join().unwrap();
        let mut lines = request.lines();
        let expected_path = if sudo {
            "GET /api/v1/system/status HTTP/1.1"
        } else if config["url"] == "${OV_TEST_URL}" {
            "GET /openviking/api/v1/observer/system?profile=1 HTTP/1.1"
        } else {
            "GET /api/v1/observer/system HTTP/1.1"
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
