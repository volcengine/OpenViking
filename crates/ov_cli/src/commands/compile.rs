use crate::client::{CompileAccepted, HttpClient};
use crate::error::{Error, Result};
use crate::i18n::{Language, copy};
use crate::output::{OutputFormat, output_success};
use serde_json::{Map, Value};
use std::io::{self, IsTerminal, Write};

/// Sentinel `--skill` value that routes to in-place memory consolidation.
const MEMORY_COMPILE_SKILL: &str = "memory";

/// Submit a compile; when the kernel asks for confirmation to run without the Skill's
/// scripts, ask once and send the request again with `args.confirm_no_shell`.
///
/// `body` builds the request for the arguments it is given.
async fn submit<T, F, B>(
    client: &HttpClient,
    body: F,
    args: Option<Map<String, Value>>,
) -> Result<T>
where
    T: serde::de::DeserializeOwned + 'static,
    B: serde::Serialize,
    F: FnMut(Option<&Map<String, Value>>) -> B,
{
    submit_confirmed(client, body, args, confirm_without_scripts).await
}

async fn submit_confirmed<T, F, B, C>(
    client: &HttpClient,
    mut body: F,
    mut args: Option<Map<String, Value>>,
    confirm: C,
) -> Result<T>
where
    T: serde::de::DeserializeOwned + 'static,
    B: serde::Serialize,
    F: FnMut(Option<&Map<String, Value>>) -> B,
    C: FnOnce() -> Result<bool>,
{
    match client.post("/api/v1/compile", &body(args.as_ref())).await {
        Ok(accepted) => Ok(accepted),
        Err(error) if asks_to_confirm_no_shell(&error) => {
            let language = Language::current();
            eprintln!("{error}");
            if !confirm()? {
                return Err(Error::Client(
                    copy(
                        language,
                        "The compile was not started. To compile without the Skill's scripts, add --args '{\"confirm_no_shell\": true}'.",
                        "未发起编译。如需在不执行 Skill 脚本的情况下编译，请加上 --args '{\"confirm_no_shell\": true}'。",
                    )
                    .to_string(),
                ));
            }
            args.get_or_insert_with(Map::new)
                .insert("confirm_no_shell".into(), Value::Bool(true));
            client.post("/api/v1/compile", &body(args.as_ref())).await
        }
        Err(error) => Err(error),
    }
}

/// Whether an error is the kernel's refusal of a large compile that cannot run the Skill's scripts.
fn asks_to_confirm_no_shell(error: &Error) -> bool {
    matches!(
        error,
        Error::Api {
            code: Some(code),
            details: Some(details),
            ..
        } if code == "FAILED_PRECONDITION"
            && details.get("reason").and_then(Value::as_str) == Some("confirm_no_shell")
    )
}

/// Ask on a terminal; a request that cannot ask is not confirmed.
fn confirm_without_scripts() -> Result<bool> {
    if !(io::stdin().is_terminal() && io::stdout().is_terminal()) {
        return Ok(false);
    }
    print!(
        "{}",
        copy(
            Language::current(),
            "Compile without the Skill's scripts anyway? [y/N]: ",
            "仍要在不执行 Skill 脚本的情况下编译吗？[y/N]: "
        )
    );
    io::stdout().flush()?;
    let mut answer = String::new();
    io::stdin().read_line(&mut answer)?;
    let answer = answer.trim().to_ascii_lowercase();
    Ok(answer == "y" || answer == "yes")
}

/// Normalize complete inputs and either save configuration or queue a full execution.
pub async fn run(
    client: &HttpClient,
    from_uris: Vec<String>,
    to: Option<String>,
    skill: String,
    instruction: Option<String>,
    args: Option<String>,
    compile_name: Option<String>,
    output_format: OutputFormat,
    compact: bool,
) -> Result<()> {
    let skill = skill.trim().to_string();
    let memory_mode = skill == MEMORY_COMPILE_SKILL;
    let to = normalize_target(to, memory_mode)?;
    let sources = normalize_sources(from_uris, memory_mode)?;
    let args = parse_args(args.as_deref())?;
    let instruction = instruction
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty());
    let target = to.trim();
    if let Some(compile_name) = compile_name {
        if memory_mode {
            return Err(Error::Client(
                "memory compilation does not support persistent configurations".into(),
            ));
        }
        // Saving a configuration starts nothing, so it never needs the confirmation.
        let created = client
            .create_compile_task(
                &compile_name,
                &sources,
                target,
                &skill,
                instruction,
                args.as_ref(),
            )
            .await?;
        if matches!(output_format, OutputFormat::Json) {
            output_success(&created, output_format, compact);
        } else {
            println!("compile_name: {}", created.compile_name);
        }
    } else {
        let accepted = submit(
            client,
            |args| HttpClient::compile_inputs_body(None, &sources, target, &skill, instruction, args),
            args,
        )
        .await?;
        if !memory_mode {
            eprintln!(
                "{}",
                copy(
                    Language::current(),
                    "ov compile --from … is no longer recommended. Use ov compile create --compile-name <name> with your inputs, then ov compile --compile-name <name>. Refer to https://docs.openviking.ai/en/getting-started/13-compile#submit-compilation",
                    "ov compile --from … 已不再推荐。请用 ov compile create --compile-name <名称> 保存参数，再用 ov compile --compile-name <名称> 运行。详情可见 https://docs.openviking.ai/zh/getting-started/13-compile#提交编译",
                )
            );
        }
        render_accepted(&accepted, to.trim(), output_format, compact);
    }
    Ok(())
}

/// Queue a named run with the client's identity and print its task ID.
pub async fn run_saved(
    client: &HttpClient,
    compile_name: &str,
    args: Option<String>,
    format: OutputFormat,
    compact: bool,
) -> Result<()> {
    let args = parse_args(args.as_deref())?;
    let accepted = submit(
        client,
        |args| HttpClient::compile_run_body(compile_name, args),
        args,
    )
    .await?;
    render_accepted(&accepted, "", format, compact);
    Ok(())
}

/// Return the explicit target or memory root; other skills require an explicit target.
fn normalize_target(value: Option<String>, memory_mode: bool) -> Result<String> {
    match value {
        Some(value) => Ok(value),
        None if memory_mode => Ok("viking://~/memories".to_string()),
        None => Err(Error::Client(
            "--to is required unless --skill memory".into(),
        )),
    }
}

pub(crate) fn parse_args(value: Option<&str>) -> Result<Option<Map<String, Value>>> {
    let Some(value) = value else {
        return Ok(None);
    };
    let parsed: Value = serde_json::from_str(value)
        .map_err(|err| Error::Client(format!("--args must be valid JSON: {err}")))?;
    let Value::Object(args) = parsed else {
        return Err(Error::Client("--args must be a JSON object".into()));
    };
    Ok((!args.is_empty()).then_some(args))
}

fn normalize_sources(values: Vec<String>, memory_mode: bool) -> Result<Vec<String>> {
    let mut result = Vec::new();
    for value in values {
        for item in value.split(',') {
            let item = item.trim();
            if item.is_empty() {
                return Err(Error::Client("--from contains an empty directory".into()));
            }
            if !result.iter().any(|existing| existing == item) {
                result.push(item.to_string());
            }
        }
    }
    if memory_mode {
        if !result.is_empty() {
            return Err(Error::Client(
                "--skill memory consolidates --to in place and takes no --from".into(),
            ));
        }
        return Ok(result);
    }
    if result.is_empty() {
        return Err(Error::Client(
            "at least one --from directory is required".into(),
        ));
    }
    Ok(result)
}

fn render_accepted(
    value: &CompileAccepted,
    requested_to: &str,
    format: OutputFormat,
    compact: bool,
) {
    if matches!(format, OutputFormat::Json) {
        output_success(value, format, compact);
    } else {
        println!("task_id: {}", value.task_id);
        println!("status: {}", value.status);
        if !requested_to.is_empty() {
            println!("to: {requested_to}");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{
        asks_to_confirm_no_shell, normalize_sources, normalize_target, parse_args, CompileAccepted,
        HttpClient,
    };
    use crate::error::Error;
    use serde_json::{Map, Value, json};

    #[test]
    fn only_the_no_shell_refusal_asks_for_confirmation() {
        let api = |code: &str, details: serde_json::Value| Error::Api {
            code: Some(code.into()),
            message: "This compile reads at least 100 source files".into(),
            details: Some(details),
            status: Some(412),
        };
        let refusal = api("FAILED_PRECONDITION", json!({"reason": "confirm_no_shell", "file_count": 100}));
        assert!(asks_to_confirm_no_shell(&refusal));
        assert!(!asks_to_confirm_no_shell(&api(
            "FAILED_PRECONDITION",
            json!({"reason": "other"})
        )));
        assert!(!asks_to_confirm_no_shell(&api(
            "INVALID_ARGUMENT",
            json!({"reason": "confirm_no_shell"})
        )));
        assert!(!asks_to_confirm_no_shell(&Error::Client("x".into())));
    }

    /// Answer one request with the kernel's refusal and the next with acceptance; return
    /// both request bodies.
    async fn spawn_refusing_server() -> (String, tokio::sync::oneshot::Receiver<Vec<String>>) {
        use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let (sent, requests) = tokio::sync::oneshot::channel();
        tokio::spawn(async move {
            let mut bodies = Vec::new();
            for refused in [true, false] {
                let Ok((stream, _)) = listener.accept().await else {
                    return;
                };
                let mut stream = stream;
                let mut reader = BufReader::new(&mut stream);
                let mut length = 0usize;
                loop {
                    let mut line = String::new();
                    if reader.read_line(&mut line).await.unwrap() == 0 {
                        return;
                    }
                    if line == "\r\n" {
                        break;
                    }
                    if let Some(value) = line.to_ascii_lowercase().strip_prefix("content-length:") {
                        length = value.trim().parse().unwrap();
                    }
                }
                let mut body = vec![0; length];
                reader.read_exact(&mut body).await.unwrap();
                bodies.push(String::from_utf8(body).unwrap());
                let (status, text) = if refused {
                    ("412 Precondition Failed", r#"{"status":"error","error":{"code":"FAILED_PRECONDITION","message":"This compile reads at least 100 source files","details":{"reason":"confirm_no_shell","file_count":100}}}"#)
                } else {
                    ("200 OK", r#"{"status":"ok","result":{"task_id":"cmp_1","status":"accepted"}}"#)
                };
                let response = format!(
                    "HTTP/1.1 {status}\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{text}",
                    text.len()
                );
                stream.write_all(response.as_bytes()).await.unwrap();
            }
            let _ = sent.send(bodies);
        });
        (url, requests)
    }

    #[tokio::test]
    async fn a_confirmed_compile_is_sent_again_with_the_confirmation() {
        let (url, requests) = spawn_refusing_server().await;
        let client = HttpClient::new(url, None, None, None, None, 5.0, false, None);
        let mut args = Map::new();
        args.insert("loop_turn".into(), json!(5));

        let accepted: CompileAccepted = super::submit_confirmed(
            &client,
            |args| HttpClient::compile_run_body("research", args),
            Some(args),
            || Ok(true),
        )
        .await
        .unwrap();

        assert_eq!(accepted.task_id, "cmp_1");
        let bodies = requests.await.unwrap();
        let first: Value = serde_json::from_str(&bodies[0]).unwrap();
        let second: Value = serde_json::from_str(&bodies[1]).unwrap();
        assert_eq!(first["compile_name"], "research");
        assert_eq!(first["args"], json!({"loop_turn": 5}));
        // The caller's other arguments are kept; the confirmation is added.
        assert_eq!(second["args"], json!({"loop_turn": 5, "confirm_no_shell": true}));
    }

    #[tokio::test]
    async fn a_declined_compile_is_not_sent_again() {
        let (url, mut requests) = spawn_refusing_server().await;
        let client = HttpClient::new(url, None, None, None, None, 5.0, false, None);

        let error = super::submit_confirmed::<CompileAccepted, _, serde_json::Value, _>(
            &client,
            |args| HttpClient::compile_inputs_body(
                None,
                &["viking://resources/a".into()],
                "viking://resources/wiki",
                "viking://system/compile/example-skills/llm-wiki",
                None,
                args,
            ),
            None,
            || Ok(false),
        )
        .await
        .unwrap_err();

        assert!(error.to_string().contains("was not started"), "{error}");
        assert!(requests.try_recv().is_err(), "only one request must be sent");
    }

    #[test]
    fn only_memory_mode_defaults_the_target() {
        assert_eq!(normalize_target(None, true).unwrap(), "viking://~/memories");
        assert!(normalize_target(None, false).is_err());
        let target = "viking://resources/wiki";
        assert_eq!(
            normalize_target(Some(target.into()), false).unwrap(),
            target
        );
    }

    #[test]
    fn expands_comma_separated_and_repeated_sources_stably() {
        let result = normalize_sources(
            vec![
                "viking://resources/a,viking://resources/b".into(),
                "viking://resources/a".into(),
            ],
            false,
        )
        .expect("sources should be valid");
        assert_eq!(result, vec!["viking://resources/a", "viking://resources/b"]);
    }

    #[test]
    fn rejects_empty_source_items() {
        assert!(normalize_sources(vec!["viking://resources/a,".into()], false).is_err());
        let args = parse_args(Some(r#"{"model_name":"endpoint-1"}"#))
            .expect("args should be valid")
            .expect("args should not be empty");
        assert_eq!(args["model_name"], "endpoint-1");
        assert!(parse_args(Some("[]")).is_err());
    }

    #[test]
    fn memory_mode_allows_no_sources_but_rejects_any() {
        assert!(
            normalize_sources(vec![], true)
                .expect("memory mode allows empty sources")
                .is_empty()
        );
        assert!(normalize_sources(vec!["viking://resources/a".into()], true).is_err());
        assert!(normalize_sources(vec![], false).is_err());
    }
}
