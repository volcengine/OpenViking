use super::render_utils::wrap_display_text;
use crate::client::HttpClient;
use crate::error::Result;
use crate::output::{OutputFormat, output_success};
use crate::theme;
use chrono::{DateTime, Local};
use colored::Colorize;
use serde_json::{Map, Value};
use std::io::IsTerminal;
use unicode_width::UnicodeWidthStr;

const TASK_ENTRY_INDENT: &str = "   ";
const TASK_TEXT_WIDTH: usize = 96;
const TASK_MIN_TEXT_WIDTH: usize = 32;
const TASK_FIELD_MAX_LINES: usize = 2;

pub async fn status(
    client: &HttpClient,
    task_id: &str,
    output_format: OutputFormat,
    compact: bool,
) -> Result<()> {
    let result = client.get_task(task_id).await?;
    output_success(&result, output_format, compact);
    Ok(())
}

pub async fn cancel(
    client: &HttpClient,
    task_id: &str,
    output_format: OutputFormat,
    compact: bool,
) -> Result<()> {
    let result = client.cancel_task(task_id).await?;
    output_success(&result, output_format, compact);
    Ok(())
}

pub async fn list(
    client: &HttpClient,
    task_type: Option<&str>,
    status: Option<&str>,
    output_format: OutputFormat,
    compact: bool,
) -> Result<()> {
    let result = client.list_tasks(task_type, status).await?;
    if matches!(output_format, OutputFormat::Table)
        && let Some(rendered) = render_task_list_for_table(&result)
    {
        println!("{rendered}");
        return Ok(());
    }
    output_success(&result, output_format, compact);
    Ok(())
}

pub async fn emit(
    client: &HttpClient,
    task_type: &str,
    args: Map<String, Value>,
    output_format: OutputFormat,
    compact: bool,
) -> Result<()> {
    let result = client.emit_task(task_type, args).await?;
    output_success(&result, output_format, compact);
    Ok(())
}

fn task_items(value: &Value) -> Option<Vec<&Value>> {
    let items = match value {
        Value::Array(items) => items,
        Value::Object(object) => object.get("result").and_then(Value::as_array)?,
        _ => return None,
    };
    items
        .iter()
        .all(Value::is_object)
        .then(|| items.iter().collect())
}

fn render_task_list_for_table(value: &Value) -> Option<String> {
    let items = task_items(value)?;
    if items.is_empty() {
        return Some(theme::muted("(empty)").to_string());
    }

    let text_width = task_text_width();
    let mut lines = Vec::new();
    for (index, task) in items.iter().enumerate() {
        if index > 0 {
            lines.push(String::new());
        }
        render_task_entry(index + 1, task, text_width, &mut lines);
    }
    Some(lines.join("\n"))
}

fn render_task_entry(rank: usize, task: &Value, text_width: usize, lines: &mut Vec<String>) {
    let object = task.as_object();
    let task_type = task_string(object, "task_type").unwrap_or("task");
    let status = task_string(object, "status").unwrap_or("unknown");
    let mut metadata = vec![
        theme::heading(task_type).bold().to_string(),
        style_task_status(status),
    ];
    if let Some(seconds) =
        task_number(object, "processing_seconds").filter(|seconds| *seconds >= 0.0)
    {
        metadata.push(theme::muted(format!("{seconds:.2}s")).to_string());
    }
    if let Some(created_at) = task_created_at(object) {
        metadata.push(theme::muted(created_at).to_string());
    }
    lines.push(format!(
        "{}. {}",
        theme::command(rank.to_string()).bold(),
        metadata.join(" · ")
    ));

    if let Some(task_id) = task_string(object, "task_id") {
        push_task_field(
            lines,
            "task_id",
            task_id,
            text_width,
            TASK_FIELD_MAX_LINES,
            TaskFieldStyle::Identifier,
        );
    }

    if let Some(stage) = task_string(object, "stage")
        && stage != status
    {
        push_task_field(lines, "stage", stage, text_width, 1, TaskFieldStyle::Body);
    }
    if let Some(resource_id) = task_string(object, "resource_id") {
        push_task_field(
            lines,
            "resource_id",
            resource_id,
            text_width,
            TASK_FIELD_MAX_LINES,
            TaskFieldStyle::Identifier,
        );
    }
    if let Some(meta) = object
        .and_then(|object| object.get("meta"))
        .filter(|value| task_value_present(value))
    {
        push_task_field(
            lines,
            "meta",
            &task_json_text(meta),
            text_width,
            TASK_FIELD_MAX_LINES,
            TaskFieldStyle::Body,
        );
    }
    if let Some(result) = object
        .and_then(|object| object.get("result"))
        .filter(|value| task_value_present(value))
    {
        push_task_field(
            lines,
            "result",
            &task_json_text(result),
            text_width,
            TASK_FIELD_MAX_LINES,
            TaskFieldStyle::Body,
        );
    }
    if let Some(error) = task_string(object, "error") {
        push_task_field(
            lines,
            "error",
            error,
            text_width,
            TASK_FIELD_MAX_LINES,
            TaskFieldStyle::Error,
        );
    }
}

fn task_text_width() -> usize {
    if std::io::stdout().is_terminal()
        && let Ok((columns, _)) = crossterm::terminal::size()
    {
        return usize::from(columns)
            .saturating_sub(TASK_ENTRY_INDENT.len())
            .clamp(TASK_MIN_TEXT_WIDTH, TASK_TEXT_WIDTH);
    }
    TASK_TEXT_WIDTH
}

fn style_task_status(status: &str) -> String {
    let styled = match status.to_ascii_lowercase().as_str() {
        "completed" | "done" | "success" | "healthy" | "ok" => theme::success(status).bold(),
        "failed" | "error" | "cancelled" | "canceled" | "timeout" | "timed_out" | "unreachable" => {
            theme::error(status).bold()
        }
        "pending" | "running" | "cancelling" | "queued" | "processing" | "in_progress"
        | "in-progress" => theme::warning(status).bold(),
        "unknown" => theme::muted(status),
        _ => theme::body(status).bold(),
    };
    styled.to_string()
}

fn task_string<'a>(object: Option<&'a Map<String, Value>>, key: &str) -> Option<&'a str> {
    object?
        .get(key)?
        .as_str()
        .map(str::trim)
        .filter(|value| !value.is_empty())
}

fn task_number(object: Option<&Map<String, Value>>, key: &str) -> Option<f64> {
    object?.get(key)?.as_f64()
}

fn task_created_at(object: Option<&Map<String, Value>>) -> Option<String> {
    let value = task_string(object, "created_at_iso")?;
    Some(
        DateTime::parse_from_rfc3339(value)
            .map(|datetime| {
                datetime
                    .with_timezone(&Local)
                    .format("%Y-%m-%d %H:%M:%S")
                    .to_string()
            })
            .unwrap_or_else(|_| value.to_string()),
    )
}

fn task_value_present(value: &Value) -> bool {
    !value.is_null()
        && !matches!(value, Value::String(text) if text.trim().is_empty())
        && !matches!(value, Value::Array(items) if items.is_empty())
        && !matches!(value, Value::Object(object) if object.is_empty())
}

fn task_json_text(value: &Value) -> String {
    match value {
        Value::String(text) => text.clone(),
        _ => serde_json::to_string(value).unwrap_or_else(|_| value.to_string()),
    }
}

#[derive(Clone, Copy)]
enum TaskFieldStyle {
    Body,
    Identifier,
    Error,
}

fn push_task_field(
    lines: &mut Vec<String>,
    label: &str,
    value: &str,
    text_width: usize,
    max_lines: usize,
    style: TaskFieldStyle,
) {
    let prefix_width = label.width() + 2;
    let available_width = text_width.saturating_sub(prefix_width).max(16);
    let wrapped = wrap_display_text(value, available_width, max_lines);
    for (index, line) in wrapped.into_iter().enumerate() {
        let rendered = match style {
            TaskFieldStyle::Body => theme::body(line).to_string(),
            TaskFieldStyle::Identifier => theme::sky_value(line).bold().to_string(),
            TaskFieldStyle::Error => theme::error(line).to_string(),
        };
        if index == 0 {
            lines.push(format!(
                "{TASK_ENTRY_INDENT}{} {rendered}",
                theme::muted(format!("{label}:"))
            ));
        } else {
            lines.push(format!(
                "{TASK_ENTRY_INDENT}{}{rendered}",
                " ".repeat(prefix_width)
            ));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::render_task_list_for_table;
    use serde_json::json;

    fn strip_ansi(input: &str) -> String {
        let mut output = String::with_capacity(input.len());
        let mut chars = input.chars().peekable();
        while let Some(ch) = chars.next() {
            if ch == '\u{1b}' && chars.peek() == Some(&'[') {
                chars.next();
                for next in chars.by_ref() {
                    if next == 'm' {
                        break;
                    }
                }
            } else {
                output.push(ch);
            }
        }
        output
    }

    #[test]
    fn task_list_table_output_renders_numbered_entries() {
        let result = json!([
            {
                "task_id": "63806b0d-6eca-4f3e-b74a-7d6f5e26a811",
                "task_type": "directory_expire",
                "status": "completed",
                "created_at": 1797575509.168399,
                "updated_at": 1797575510.954031,
                "processing_seconds": 1.6078941822052002,
                "resource_id": "directory_task",
                "meta": {
                    "scope": "user",
                    "target": "sessions",
                    "older_than": "7d",
                    "older_than_days": 7,
                    "cutoff_ms": 1796970709168u64
                },
                "stage": "completed",
                "result": {
                    "scope": "user",
                    "target": "sessions",
                    "older_than_days": 7,
                    "cutoff_ms": 1796970709168u64,
                    "targets": {
                        "sessions": {
                            "scanned": 48,
                            "deleted": 48,
                            "skipped": 0,
                            "failed": 0
                        }
                    }
                },
                "error": null,
                "created_at_iso": "2026-12-18T06:31:49.168399+00:00",
                "updated_at_iso": "2026-12-18T06:31:50.954031+00:00"
            }
        ]);

        let rendered = strip_ansi(&render_task_list_for_table(&result).expect("task list"));
        assert!(rendered.contains("1. directory_expire · completed · 1.61s · "));
        assert!(rendered.contains("task_id: 63806b0d-6eca-4f3e-b74a-7d6f5e26a811"));
        assert!(rendered.contains("resource_id: directory_task"));
        assert!(rendered.contains("meta: "));
        assert!(rendered.contains("result: "));
        assert!(rendered.contains("scanned"));
        assert!(!rendered.contains("task_id  task_type  status"));
        for line in rendered.lines() {
            assert!(
                line.chars().count() < 140,
                "line should not sprawl horizontally: {line}"
            );
        }
    }

    #[test]
    fn task_list_table_output_renders_empty_state() {
        let rendered = strip_ansi(&render_task_list_for_table(&json!([])).expect("task list"));
        assert_eq!(rendered, "(empty)");
    }
}
