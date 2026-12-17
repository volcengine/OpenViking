use crate::cli::{CompileConfigCommands, CompilePage, CompileRunCommands};
use crate::client::{CompileAccepted, HttpClient};
use crate::error::{Error, Result};
use crate::i18n::{Language, copy};
use crate::output::{OutputFormat, output_success};
use serde_json::{Map, Value};

/// Sentinel `--skill` value that routes to in-place memory consolidation.
const MEMORY_COMPILE_SKILL: &str = "memory";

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
    let rules_mode = is_rules_target(&to);
    if !memory_mode && !rules_mode && skill.is_empty() {
        return Err(Error::Client(
            "--skill is required unless --skill memory or --to is the rules directory".into(),
        ));
    }
    let sources = normalize_sources(from_uris, memory_mode, rules_mode)?;
    let args = parse_args(args.as_deref())?;
    let instruction = instruction
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty());
    if let Some(compile_name) = compile_name {
        if memory_mode || rules_mode {
            return Err(Error::Client(format!(
                "{} compilation does not support persistent configurations",
                if memory_mode { "memory" } else { "rules" }
            )));
        }
        let created = client
            .create_compile_task(
                &compile_name,
                &sources,
                to.trim(),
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
        let accepted = client
            .create_compile(&sources, to.trim(), &skill, instruction, args.as_ref())
            .await?;
        if !memory_mode && !rules_mode {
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
    idempotency_key: Option<&str>,
    args: Option<String>,
    format: OutputFormat,
    compact: bool,
) -> Result<()> {
    let args = parse_args(args.as_deref())?;
    let accepted = client
        .run_compile(compile_name, args.as_ref(), idempotency_key)
        .await?;
    render_accepted(&accepted, "", format, compact);
    Ok(())
}

/// Only writable fields may be returned to the replacement endpoint. In particular
/// the GET response also contains timestamps and may include request profiling.
#[derive(serde::Deserialize, serde::Serialize)]
struct CompileConfig {
    compile_name: String,
    // Older servers omit the revision and reject unknown request fields.
    #[serde(
        rename(deserialize = "revision"),
        skip_serializing_if = "Option::is_none"
    )]
    expected_revision: Option<String>,
    #[serde(rename = "from")]
    from_uris: Vec<String>,
    // The server preserves omitted target and schedule under its edit lock.
    // Replaying stale values here could undo a concurrent move or schedule change.
    #[serde(skip_deserializing, skip_serializing_if = "Option::is_none")]
    to: Option<String>,
    skill: String,
    instruction: Option<String>,
    args: Option<Map<String, Value>>,
    auto_update: bool,
    #[serde(skip_deserializing, skip_serializing_if = "Option::is_none")]
    update_schedule: Option<Map<String, Value>>,
}

fn query(compile_name: Option<String>, page: Option<CompilePage>) -> Vec<(String, String)> {
    let mut params = Vec::new();
    if let Some(name) = compile_name {
        params.push(("compile_name".into(), name));
    }
    if let Some(page) = page {
        params.push(("limit".into(), page.limit.to_string()));
        if let Some(cursor) = page.cursor {
            params.push(("cursor".into(), cursor));
        }
    }
    params
}

pub async fn config(
    client: &HttpClient,
    action: CompileConfigCommands,
    format: OutputFormat,
    compact: bool,
) -> Result<()> {
    const CONFIG: &str = "/api/v1/compile/config";
    let result: Value = match action {
        CompileConfigCommands::Get { compile_name } => {
            client.get(CONFIG, &query(Some(compile_name), None)).await?
        }
        CompileConfigCommands::List {
            compile_name,
            scope,
            page,
        } => {
            let mut params = query(compile_name, Some(page));
            params.push(("scope".into(), scope));
            client.get("/api/v1/compile/configs", &params).await?
        }
        CompileConfigCommands::Update {
            compile_name,
            changes,
        } => {
            let args = parse_args(changes.args.as_deref())?;
            if let Some(args) = &args {
                if args.contains_key("auto_update") || args.contains_key("update_schedule") {
                    return Err(Error::Client(
                        "use --auto-update and --update-schedule outside --args".into(),
                    ));
                }
                // GET always reads the caller's configuration, even for GLOBAL users.
                if args.contains_key("owner_user_id") {
                    return Err(Error::Client(
                        "omit args.owner_user_id to update your own configuration".into(),
                    ));
                }
                if changes.unset_args.iter().any(|key| args.contains_key(key)) {
                    return Err(Error::Client(
                        "cannot set and unset the same argument in one update".into(),
                    ));
                }
            }
            let mut saved: CompileConfig = client
                .get(CONFIG, &query(Some(compile_name.clone()), None))
                .await?;
            if saved.compile_name != compile_name {
                return Err(Error::Parse(
                    "unexpected compile_name in configuration".into(),
                ));
            }
            if !changes.from_uris.is_empty() {
                saved.from_uris = normalize_sources(changes.from_uris, false, false)?;
            }
            saved.to = changes.to;
            saved.skill = changes.skill.unwrap_or(saved.skill);
            saved.instruction = changes.instruction.or(saved.instruction);
            for key in changes.unset_args {
                if saved.args.as_mut().and_then(|a| a.remove(&key)).is_none() {
                    return Err(Error::Client(
                        "--unset-arg requires a key shown in the saved args".into(),
                    ));
                }
            }
            if let Some(args) = args {
                saved.args.get_or_insert_with(Map::new).extend(args);
            }
            saved.auto_update = changes.auto_update.unwrap_or(saved.auto_update);
            saved.update_schedule = changes.update_schedule;
            client.post("/api/v1/compile/config/update", &saved).await?
        }
    };
    output_success(result, format, compact);
    Ok(())
}

pub async fn runs(
    client: &HttpClient,
    action: CompileRunCommands,
    format: OutputFormat,
    compact: bool,
) -> Result<()> {
    const RUNS: &str = "/api/v1/compile/runs";
    let (path, name, page) = match action {
        CompileRunCommands::List { compile_name, page } => {
            (RUNS.to_string(), compile_name, Some(page))
        }
        CompileRunCommands::Get {
            compile_name,
            task_id,
        } => (format!("{RUNS}/{task_id}"), compile_name, None),
        CompileRunCommands::Outputs {
            compile_name,
            task_id,
            page,
        } => (
            format!("{RUNS}/{task_id}/outputs"),
            compile_name,
            Some(page),
        ),
    };
    let result: Value = client.get(&path, &query(Some(name), page)).await?;
    output_success(result, format, compact);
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

/// Whether --to addresses the caller's rules root; the server re-validates it.
fn is_rules_target(to: &str) -> bool {
    let Some(path) = to.trim().trim_end_matches('/').strip_prefix("viking://") else {
        return false;
    };
    let parts: Vec<&str> = path.split('/').collect();
    parts == ["~", "memories", "rules"]
        || matches!(parts.as_slice(), ["user", user_id, "memories", "rules"] if !user_id.is_empty())
}

fn normalize_sources(
    values: Vec<String>,
    memory_mode: bool,
    rules_mode: bool,
) -> Result<Vec<String>> {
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
    if result.is_empty() && !rules_mode {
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
    use super::{is_rules_target, normalize_sources, normalize_target, parse_args};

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
            false,
        )
        .expect("sources should be valid");
        assert_eq!(result, vec!["viking://resources/a", "viking://resources/b"]);
    }

    #[test]
    fn rejects_empty_source_items() {
        assert!(normalize_sources(vec!["viking://resources/a,".into()], false, false).is_err());
        let args = parse_args(Some(r#"{"model_name":"endpoint-1"}"#))
            .expect("args should be valid")
            .expect("args should not be empty");
        assert_eq!(args["model_name"], "endpoint-1");
        assert!(parse_args(Some("[]")).is_err());
    }

    #[test]
    fn rules_target_matches_only_rules_roots() {
        assert!(is_rules_target("viking://~/memories/rules"));
        assert!(is_rules_target("viking://user/alice/memories/rules"));
        assert!(!is_rules_target("viking://resources/memories/rules"));
    }

    #[test]
    fn memory_mode_allows_no_sources_but_rejects_any() {
        assert!(
            normalize_sources(vec![], true, false)
                .expect("memory mode allows empty sources")
                .is_empty()
        );
        assert!(normalize_sources(vec!["viking://resources/a".into()], true, false).is_err());
        assert!(normalize_sources(vec![], false, false).is_err());
    }
}
