use crate::cli::ItemSearchArgs;
use super::render_utils::{append_profile_lines, wrap_display_text};
use crate::client::HttpClient;
use crate::error::Result;
use crate::output::{OutputFormat, output_success};
use crate::theme;
use colored::Colorize;
use serde_json::{Map, Value};
use std::io::IsTerminal;
use unicode_width::UnicodeWidthStr;

const SEARCH_TEXT_WIDTH: usize = 96;
const SEARCH_MIN_TEXT_WIDTH: usize = 32;
const SEARCH_MAX_ABSTRACT_LINES: usize = 2;
const SEARCH_MAX_URI_LINES: usize = 2;
const SEARCH_INDENT: &str = "   ";
const SEARCH_RESULT_COLLECTION_KEYS: &[&str] =
    &["memories", "resources", "skills", "tools", "results", "items"];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SearchRenderMode {
    Find,
    Search,
    SkillsList,
    SkillsFind,
    McpFind,
}

#[derive(Debug, Clone, Copy)]
struct SearchRenderContext {
    mode: SearchRenderMode,
    node_limit: i32,
    show_tags: bool,
}

impl SearchRenderContext {
    fn find(node_limit: i32) -> Self {
        Self {
            mode: SearchRenderMode::Find,
            node_limit,
            show_tags: false,
        }
    }

    fn search(node_limit: i32) -> Self {
        Self {
            mode: SearchRenderMode::Search,
            node_limit,
            show_tags: false,
        }
    }

    fn with_tags(mut self, show_tags: bool) -> Self {
        self.show_tags = show_tags;
        self
    }

    fn skills_list() -> Self {
        Self {
            mode: SearchRenderMode::SkillsList,
            node_limit: 0,
            show_tags: false,
        }
    }

    fn skills_find(node_limit: i32) -> Self {
        Self {
            mode: SearchRenderMode::SkillsFind,
            node_limit,
            show_tags: false,
        }
    }

    fn mcp_find(node_limit: i32) -> Self {
        Self {
            mode: SearchRenderMode::McpFind,
            node_limit,
            show_tags: false,
        }
    }

    fn hides_level_and_score(self) -> bool {
        matches!(
            self.mode,
            SearchRenderMode::SkillsList | SearchRenderMode::SkillsFind | SearchRenderMode::McpFind
        )
    }

    fn splits_name_and_description(self) -> bool {
        matches!(
            self.mode,
            SearchRenderMode::SkillsList | SearchRenderMode::SkillsFind | SearchRenderMode::McpFind
        )
    }

    fn item_noun(self) -> (&'static str, &'static str) {
        match self.mode {
            SearchRenderMode::SkillsList | SearchRenderMode::SkillsFind => ("skill", "skills"),
            SearchRenderMode::McpFind => ("tool", "tools"),
            _ => ("result", "results"),
        }
    }

    fn shows_ranking_line(self) -> bool {
        !matches!(self.mode, SearchRenderMode::SkillsList)
    }
}

pub(super) fn output_skills_list_results(
    result: &Value,
    output_format: OutputFormat,
    compact: bool,
) {
    let context = SearchRenderContext::skills_list();
    if let Some(rendered) =
        render_search_output_for_table_with_context(result, output_format, Some(context))
    {
        println!("{rendered}");
    } else {
        output_success(result, output_format, compact);
    }
}

pub(super) fn output_skills_find_results(
    result: &Value,
    output_format: OutputFormat,
    compact: bool,
    node_limit: i32,
) {
    let context = SearchRenderContext::skills_find(node_limit);
    if let Some(rendered) =
        render_search_output_for_table_with_context(result, output_format, Some(context))
    {
        println!("{rendered}");
    } else {
        output_success(result, output_format, compact);
    }
}

pub(super) fn output_mcp_find_results(
    result: &Value,
    output_format: OutputFormat,
    compact: bool,
    node_limit: i32,
) {
    let context = SearchRenderContext::mcp_find(node_limit);
    if let Some(rendered) =
        render_search_output_for_table_with_context(result, output_format, Some(context))
    {
        println!("{rendered}");
    } else {
        output_success(result, output_format, compact);
    }
}

pub async fn find(
    client: &HttpClient,
    query: &str,
    uri: &str,
    image: Option<String>,
    node_limit: i32,
    threshold: Option<f64>,
    since: Option<&str>,
    until: Option<&str>,
    time_field: Option<&str>,
    level: Option<Vec<i32>>,
    context_type: Option<Vec<String>>,
    tags: Option<Vec<String>>,
    extra_fields: Option<Vec<String>>,
    read_content: bool,
    events_time_decay_protection: Option<String>,
    item: ItemSearchArgs,
    args: Option<Map<String, Value>>,
    output_format: OutputFormat,
    compact: bool,
) -> Result<()> {
    let show_tags = extra_fields
        .as_ref()
        .is_some_and(|items| items.iter().any(|item| item == "tags"));
    let result = client
        .find(
            query.to_string(),
            uri.to_string(),
            image,
            node_limit,
            threshold,
            since.map(|s| s.to_string()),
            until.map(|s| s.to_string()),
            time_field.map(|s| s.to_string()),
            level,
            context_type,
            tags,
            extra_fields,
            read_content,
            events_time_decay_protection,
            item.filter.as_ref(),
            item.search_as_item,
            item.search_args(args).as_ref(),
        )
        .await?;
    output_search_results(
        &result,
        output_format,
        compact,
        SearchRenderContext::find(node_limit).with_tags(show_tags),
    );
    Ok(())
}

pub async fn search(
    client: &HttpClient,
    query: &str,
    uri: &str,
    image: Option<String>,
    search_type: &str,
    mode: &str,
    session_id: Option<String>,
    node_limit: i32,
    threshold: Option<f64>,
    since: Option<&str>,
    until: Option<&str>,
    time_field: Option<&str>,
    level: Option<Vec<i32>>,
    context_type: Option<Vec<String>>,
    tags: Option<Vec<String>>,
    extra_fields: Option<Vec<String>>,
    read_content: bool,
    events_time_decay_protection: Option<String>,
    item: ItemSearchArgs,
    args: Option<Map<String, Value>>,
    output_format: OutputFormat,
    compact: bool,
) -> Result<()> {
    let show_tags = extra_fields
        .as_ref()
        .is_some_and(|items| items.iter().any(|item| item == "tags"));
    let result = client
        .search(
            query.to_string(),
            uri.to_string(),
            image,
            search_type.to_string(),
            mode.to_string(),
            session_id,
            node_limit,
            threshold,
            since.map(|s| s.to_string()),
            until.map(|s| s.to_string()),
            time_field.map(|s| s.to_string()),
            level,
            context_type,
            tags,
            extra_fields,
            read_content,
            events_time_decay_protection,
            item.filter.as_ref(),
            item.search_as_item,
            item.search_args(args).as_ref(),
        )
        .await?;
    if mode == "context" {
        if let Some(rendered) = render_context_output_for_table(&result, output_format) {
            for error in rendered.retrieval_errors {
                eprintln!("Warning: context retrieval failed: {error}");
            }
            if !rendered.text.is_empty() {
                println!("{}", rendered.text);
            }
        } else {
            output_success(&result, output_format, compact);
        }
    } else {
        output_search_results(
            &result,
            output_format,
            compact,
            SearchRenderContext::search(node_limit).with_tags(show_tags),
        );
    }
    Ok(())
}

struct ContextTextOutput {
    text: String,
    retrieval_errors: Vec<String>,
}

fn render_context_output_for_table(
    value: &Value,
    output_format: OutputFormat,
) -> Option<ContextTextOutput> {
    if matches!(output_format, OutputFormat::Json) {
        return None;
    }

    let object = value.as_object()?;
    let result = object
        .get("result")
        .and_then(Value::as_object)
        .unwrap_or(object);
    let profile = result
        .get("profile")
        .filter(|profile| !profile.is_null())
        .or_else(|| object.get("profile").filter(|profile| !profile.is_null()));

    let retrieval_errors: Vec<String> = result
        .get("stats")
        .and_then(|stats| stats.get("retrieval_errors"))
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .filter(|error| !error.trim().is_empty())
        .map(str::to_string)
        .collect();

    let no_relevant = result
        .get("stats")
        .and_then(|stats| stats.get("rewrite"))
        .and_then(Value::as_str)
        == Some("no_relevant");
    let text = if no_relevant {
        None
    } else {
        ["digest", "rendered"].into_iter().find_map(|key| {
            result
                .get(key)
                .and_then(Value::as_str)
                .filter(|text| !text.trim().is_empty())
        })
    };

    let mut lines = match text {
        Some(text) => vec![text.to_string()],
        None if !retrieval_errors.is_empty() => Vec::new(),
        None if no_relevant => vec![theme::muted("No relevant context found.").to_string()],
        None => vec![theme::muted("No context found.").to_string()],
    };
    append_profile_lines(profile, &mut lines);
    Some(ContextTextOutput {
        text: lines.join("\n"),
        retrieval_errors,
    })
}

fn output_search_results(
    result: &Value,
    output_format: OutputFormat,
    compact: bool,
    context: SearchRenderContext,
) {
    if let Some(rendered) =
        render_search_output_for_table_with_context(result, output_format, Some(context))
    {
        println!("{rendered}");
    } else {
        output_success(result, output_format, compact);
    }
}

#[cfg(test)]
fn render_search_output_for_table(value: &Value, output_format: OutputFormat) -> Option<String> {
    render_search_output_for_table_with_context(value, output_format, None)
}

fn render_search_output_for_table_with_context(
    value: &Value,
    output_format: OutputFormat,
    context: Option<SearchRenderContext>,
) -> Option<String> {
    if matches!(output_format, OutputFormat::Json) {
        return None;
    }
    render_search_results_for_table_with_context(value, context)
}

#[cfg(test)]
fn render_search_results_for_table(value: &Value) -> Option<String> {
    render_search_results_for_table_with_context(value, None)
}

fn render_search_results_for_table_with_context(
    value: &Value,
    context: Option<SearchRenderContext>,
) -> Option<String> {
    let (items, profile) = search_result_items(value)?;
    let mut lines = Vec::new();
    let text_width = search_card_text_width();

    if items.is_empty() {
        lines.push(theme::muted("No results found.").to_string());
        lines.push(
            theme::body("Try a broader query, lower --threshold, or search a wider --uri.")
                .to_string(),
        );
        return Some(lines.join("\n"));
    }

    let pass_count = search_pass_count(value);
    lines.push(
        theme::heading(search_result_summary(items.len(), context, pass_count))
            .bold()
            .to_string(),
    );
    if context.is_none_or(|context| context.shows_ranking_line()) {
        lines.push(theme::body(search_ranking_line(context, pass_count)).to_string());
    }
    lines.push(String::new());

    let hide_level_and_score = context.is_some_and(|context| context.hides_level_and_score());
    let split_name_description =
        context.is_some_and(|context| context.splits_name_and_description());
    for (index, item) in items.iter().enumerate() {
        if index > 0 {
            lines.push(String::new());
        }
        render_search_result_card(
            index + 1,
            item,
            text_width,
            hide_level_and_score,
            split_name_description,
            context.is_some_and(|context| context.mode == SearchRenderMode::SkillsFind),
            context
                .is_some_and(|context| context.mode == SearchRenderMode::McpFind)
                .then_some("tool"),
            context.is_some_and(|context| context.show_tags),
            &mut lines,
        );
    }

    append_profile_lines(profile, &mut lines);
    Some(lines.join("\n"))
}

fn search_result_summary(
    item_count: usize,
    context: Option<SearchRenderContext>,
    pass_count: Option<usize>,
) -> String {
    let (singular, plural) = context
        .map(SearchRenderContext::item_noun)
        .unwrap_or(("result", "results"));
    let mut summary = format!(
        "{} {}",
        item_count,
        pluralize(item_count as u64, singular, plural)
    );

    if matches!(
        context.map(|context| context.mode),
        Some(SearchRenderMode::Search)
    ) && let Some(pass_count) = pass_count.filter(|count| *count > 1)
    {
        summary.push_str(&format!(
            " from {pass_count} {}",
            pluralize(pass_count as u64, "search pass", "search passes")
        ));
    }

    summary
}

fn search_ranking_line(context: Option<SearchRenderContext>, pass_count: Option<usize>) -> String {
    let Some(context) = context.filter(|context| context.node_limit > 0) else {
        return "Ranked by relevance".to_string();
    };

    let suffix = match context.mode {
        SearchRenderMode::Find => format!(
            "limit {} final {}",
            context.node_limit,
            pluralize(context.node_limit as u64, "result", "results")
        ),
        SearchRenderMode::SkillsFind => format!(
            "limit {} final {}",
            context.node_limit,
            pluralize(context.node_limit as u64, "skill", "skills")
        ),
        SearchRenderMode::McpFind => format!(
            "limit {} final {}",
            context.node_limit,
            pluralize(context.node_limit as u64, "tool", "tools")
        ),
        SearchRenderMode::Search if pass_count.is_some_and(|count| count > 1) => {
            format!("limit {} per pass", context.node_limit)
        }
        SearchRenderMode::Search => format!("limit {} per search pass", context.node_limit),
        SearchRenderMode::SkillsList => return "Ranked by relevance".to_string(),
    };

    format!("Ranked by relevance · {suffix}")
}

fn search_pass_count(value: &Value) -> Option<usize> {
    fn count_from_object(object: &serde_json::Map<String, Value>) -> Option<usize> {
        object
            .get("query_plan")?
            .get("queries")?
            .as_array()
            .map(Vec::len)
    }

    let object = value.as_object()?;
    count_from_object(object).or_else(|| {
        object
            .get("result")
            .and_then(Value::as_object)
            .and_then(count_from_object)
    })
}

fn search_result_items(value: &Value) -> Option<(Vec<&Value>, Option<&Value>)> {
    if let Some(items) = value.as_array() {
        return Some((items.iter().collect(), None));
    }

    let object = value.as_object()?;
    let profile = object.get("profile").filter(|profile| !profile.is_null());

    if let Some(items) = object.get("result").and_then(Value::as_array) {
        return Some((items.iter().collect(), profile));
    }

    if let Some(result_object) = object.get("result").and_then(Value::as_object) {
        let nested_profile = result_object
            .get("profile")
            .filter(|profile| !profile.is_null())
            .or(profile);
        return collect_search_result_collections(result_object, nested_profile);
    }

    collect_search_result_collections(object, profile)
}

fn collect_search_result_collections<'a>(
    object: &'a serde_json::Map<String, Value>,
    profile: Option<&'a Value>,
) -> Option<(Vec<&'a Value>, Option<&'a Value>)> {
    let mut saw_collection = false;
    let mut items = Vec::new();

    for key in SEARCH_RESULT_COLLECTION_KEYS {
        if let Some(collection) = object.get(*key).and_then(Value::as_array) {
            saw_collection = true;
            items.extend(collection.iter());
        }
    }

    if saw_collection {
        Some((items, profile))
    } else {
        None
    }
}

fn render_search_result_card(
    rank: usize,
    item: &Value,
    text_width: usize,
    hide_level_and_score: bool,
    split_name_and_description: bool,
    prefer_root_uri: bool,
    kind_override: Option<&str>,
    show_tags: bool,
    lines: &mut Vec<String>,
) {
    let object = item.as_object();
    let mut metadata = vec![
        theme::heading(kind_override.unwrap_or_else(|| search_result_kind(object)))
            .bold()
            .to_string(),
    ];

    if !hide_level_and_score {
        if let Some(level) = search_result_level(object) {
            metadata.push(theme::value(level).bold().to_string());
        }

        for score in search_result_scores(object) {
            metadata.push(theme::warning(score).bold().to_string());
        }
    }

    lines.push(format!(
        "{}. {}",
        theme::command(rank.to_string()).bold(),
        metadata.join(" · ")
    ));

    let root_uri = object
        .filter(|_| prefer_root_uri)
        .and_then(|object| object.get("root_uri"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|uri| !uri.is_empty());
    if let Some(uri) = root_uri.or_else(|| search_result_uri(object)) {
        for line in wrap_display_text(uri, text_width, SEARCH_MAX_URI_LINES) {
            lines.push(format!("{SEARCH_INDENT}{}", theme::sky_value(line).bold()));
        }
    }

    render_file_size(object, lines);

    if render_item_search_details(object, text_width, lines) {
        return;
    }

    if split_name_and_description && render_skill_name_and_description(object, text_width, lines) {
        return;
    }

    let abstract_text = search_result_text(item, object);
    let wrapped = wrap_display_text(&abstract_text, text_width, SEARCH_MAX_ABSTRACT_LINES);
    if wrapped.is_empty() {
        lines.push(format!(
            "{SEARCH_INDENT}{}",
            theme::muted("No abstract available.")
        ));
    } else {
        for line in wrapped {
            lines.push(format!("{SEARCH_INDENT}{}", theme::body(line)));
        }
    }

    render_extra_attrs(object, show_tags, lines);

    if let Some(content) = object
        .and_then(|object| object.get("content"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|content| !content.is_empty())
    {
        lines.push(String::new());
        for line in content.lines() {
            lines.push(format!("{SEARCH_INDENT}{}", theme::body(line)));
        }
    }
}

fn render_file_size(object: Option<&serde_json::Map<String, Value>>, lines: &mut Vec<String>) {
    if let Some(size) = object
        .and_then(|object| object.get("size"))
        .and_then(Value::as_u64)
    {
        lines.push(format!(
            "{SEARCH_INDENT}{}",
            theme::muted(format!("size: {size} bytes"))
        ));
    }
}

fn render_item_search_details(
    object: Option<&serde_json::Map<String, Value>>,
    text_width: usize,
    lines: &mut Vec<String>,
) -> bool {
    let Some(item) = object.filter(|item| item.contains_key("item_uuid")) else {
        return false;
    };
    let mut attrs: Vec<String> = item
        .get("item_attrs")
        .and_then(Value::as_object)
        .into_iter()
        .flatten()
        .map(|(key, value)| format!("{key}={}", value.as_str().unwrap_or_default()))
        .collect();
    attrs.sort_unstable();
    let attrs = if attrs.is_empty() { "{}".to_owned() } else { attrs.join(", ") };
    let uuid = item["item_uuid"].as_str().unwrap_or_default().trim();
    let count = item
        .get("item_extra_info")
        .and_then(|info| info["candidate_members_count"].as_u64());
    let values = [
        ("item_uuid:", uuid.to_owned()),
        ("item_attrs:", attrs),
        (
            "candidate_members:",
            count.map(|n| n.to_string()).unwrap_or_default(),
        ),
    ];
    for (label, value) in values {
        let wrapped = wrap_display_text(&value, text_width, SEARCH_MAX_ABSTRACT_LINES);
        if let Some((first, rest)) = wrapped.split_first() {
            lines.push(format!(
                "{SEARCH_INDENT}{} {}",
                theme::heading(label).bold(),
                theme::body(first)
            ));
            lines.extend(
                rest.iter()
                    .map(|line| format!("{SEARCH_INDENT}{}", theme::body(line))),
            );
        }
    }
    true
}

fn render_skill_name_and_description(
    object: Option<&serde_json::Map<String, Value>>,
    text_width: usize,
    lines: &mut Vec<String>,
) -> bool {
    let Some(object) = object else {
        return false;
    };

    let name = object
        .get("name")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty());
    let description = object
        .get("description")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .or_else(|| extract_field_from_abstract(object, "description"));
    let name = name.or_else(|| extract_field_from_abstract(object, "name"));

    if name.is_none() && description.is_none() {
        return false;
    }

    if let Some(name) = name {
        let label = theme::heading("name:").bold().to_string();
        let value = theme::body(name).to_string();
        lines.push(format!("{SEARCH_INDENT}{label} {value}"));
    }

    if let Some(description) = description {
        let label = theme::heading("description:").bold().to_string();
        let wrapped = wrap_display_text(description, text_width, SEARCH_MAX_ABSTRACT_LINES);
        if let Some((first, rest)) = wrapped.split_first() {
            lines.push(format!("{SEARCH_INDENT}{label} {}", theme::body(first)));
            for line in rest {
                lines.push(format!("{SEARCH_INDENT}{}", theme::body(line)));
            }
        } else {
            lines.push(format!(
                "{SEARCH_INDENT}{label} {}",
                theme::body(description)
            ));
        }
    }

    true
}

fn extract_field_from_abstract<'a>(
    object: &'a serde_json::Map<String, Value>,
    field: &str,
) -> Option<&'a str> {
    let raw = object
        .get("abstract")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())?;
    let needle = format!("{field}:");
    let start = raw.find(&needle)? + needle.len();
    let rest = raw[start..].trim_start();
    let end = ["name:", "description:", "tags:", "allowed_tools:"]
        .iter()
        .filter(|key| !key.eq_ignore_ascii_case(&format!("{field}:")))
        .filter_map(|key| rest.find(key))
        .min()
        .unwrap_or(rest.len());
    let value = rest[..end].trim().trim_end_matches(',');
    if value.is_empty() { None } else { Some(value) }
}

fn search_card_text_width() -> usize {
    if std::io::stdout().is_terminal()
        && let Ok((columns, _)) = crossterm::terminal::size()
    {
        return usize::from(columns)
            .saturating_sub(SEARCH_INDENT.width())
            .clamp(SEARCH_MIN_TEXT_WIDTH, SEARCH_TEXT_WIDTH);
    }

    SEARCH_TEXT_WIDTH
}

fn search_result_kind(object: Option<&serde_json::Map<String, Value>>) -> &str {
    object
        .and_then(|object| object.get("context_type").or_else(|| object.get("type")))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or("result")
}

fn search_result_level(object: Option<&serde_json::Map<String, Value>>) -> Option<String> {
    let value = object?.get("level")?;
    if let Some(level) = value.as_i64() {
        return Some(format!("Level {level}"));
    }
    value.as_str().and_then(|level| {
        let level = level.trim();
        if level.is_empty() {
            None
        } else {
            Some(format!("Level {}", normalize_level_value(level)))
        }
    })
}

fn normalize_level_value(level: &str) -> &str {
    level
        .strip_prefix("Level ")
        .or_else(|| level.strip_prefix("level "))
        .or_else(|| level.strip_prefix('L'))
        .or_else(|| level.strip_prefix('l'))
        .unwrap_or(level)
        .trim()
}

fn search_result_score(object: Option<&serde_json::Map<String, Value>>) -> Option<String> {
    parse_score(object?.get("score")?).map(|score| format!("score {score:.3}"))
}

fn search_result_scores(object: Option<&serde_json::Map<String, Value>>) -> Vec<String> {
    let Some(object) = object else {
        return Vec::new();
    };
    if !object.contains_key("origin_score") && !object.contains_key("time_score") {
        return search_result_score(Some(object)).into_iter().collect();
    }

    [
        ("semantic", object.get("origin_score")),
        ("time", object.get("time_score")),
        ("final", object.get("score")),
    ]
    .into_iter()
    .map(|(label, value)| {
        let value = value
            .and_then(parse_score)
            .map(|score| format!("{score:.3}"))
            .unwrap_or_else(|| "not provided".to_string());
        format!("{label} {value}")
    })
    .collect()
}

fn parse_score(value: &Value) -> Option<f64> {
    let score = value.as_f64().or_else(|| {
        value
            .as_str()
            .and_then(|value| value.trim().parse::<f64>().ok())
    })?;
    Some(score)
}

fn search_result_uri(object: Option<&serde_json::Map<String, Value>>) -> Option<&str> {
    object?
        .get("uri")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
}

fn search_result_text(item: &Value, object: Option<&serde_json::Map<String, Value>>) -> String {
    for key in ["abstract", "description", "snippet", "content", "text"] {
        if let Some(text) = object
            .and_then(|object| object.get(key))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty())
        {
            return text.to_string();
        }
    }

    if object.is_some() {
        return "No abstract available.".to_string();
    }

    match item {
        Value::String(value) => value.clone(),
        other => other.to_string(),
    }
}

pub async fn grep(
    client: &HttpClient,
    uri: &[String],
    exclude_uri: Option<String>,
    pattern: &str,
    ignore_case: bool,
    tags: &[String],
    files_with_matches: bool,
    before_context: i32,
    after_context: i32,
    fields: Option<Vec<String>>,
    node_limit: i32,
    level_limit: i32,
    strict: bool,
    output_format: OutputFormat,
    compact: bool,
) -> Result<()> {
    let show_tags = fields.as_ref().is_some_and(|items| items.iter().any(|item| item == "tags"));
    let result = client
        .grep(
            uri,
            exclude_uri,
            pattern,
            ignore_case,
            tags,
            files_with_matches,
            before_context,
            after_context,
            false,
            fields.as_deref(),
            node_limit,
            level_limit,
            strict,
        )
        .await?;
    if files_with_matches && !result.get("files").is_some_and(Value::is_array) {
        return Err(crate::error::Error::Client(
            "The server did not return matching files. Update the server to support files_with_matches.".to_string(),
        ));
    }
    output_grep_results(&result, output_format, compact, show_tags);
    Ok(())
}

fn output_grep_results(
    result: &Value,
    output_format: OutputFormat,
    compact: bool,
    show_tags: bool,
) {
    if let Some(rendered) = render_grep_output_for_table_with_tags(result, output_format, show_tags)
    {
        if !rendered.is_empty() {
            println!("{rendered}");
        }
    } else {
        output_success(result, output_format, compact);
    }
}

#[cfg(test)]
fn render_grep_output_for_table(value: &Value, output_format: OutputFormat) -> Option<String> {
    render_grep_output_for_table_with_tags(value, output_format, false)
}

fn render_grep_output_for_table_with_tags(
    value: &Value,
    output_format: OutputFormat,
    show_tags: bool,
) -> Option<String> {
    if matches!(output_format, OutputFormat::Json) {
        return None;
    }

    let object = value.as_object()?;
    if let Some(files) = object.get("files").and_then(Value::as_array) {
        let mut lines = Vec::new();
        if let Some(notice) = object
            .get("notice")
            .and_then(Value::as_str)
            .filter(|notice| !notice.trim().is_empty())
        {
            lines.push(theme::warning(notice).to_string());
        }
        lines.extend(files.iter().filter_map(Value::as_str).map(str::to_owned));
        append_profile_lines(
            object.get("profile").filter(|profile| !profile.is_null()),
            &mut lines,
        );
        return Some(lines.join("\n"));
    }
    let matches = object.get("matches")?.as_array()?;
    let profile = object.get("profile").filter(|profile| !profile.is_null());
    let mut lines = Vec::new();
    let text_width = search_card_text_width();

    let notice = object
        .get("notice")
        .and_then(Value::as_str)
        .filter(|notice| !notice.trim().is_empty());
    if let Some(notice) = notice {
        lines.push(theme::warning(notice).to_string());
        lines.push(String::new());
    }

    if matches.is_empty() {
        if notice.is_some() {
            lines.push(theme::muted("No matches returned.").to_string());
        } else {
            lines.push(theme::muted("No matches found.").to_string());
            lines.push(theme::body("Try a broader pattern or search a wider --uri.").to_string());
        }
        append_profile_lines(profile, &mut lines);
        return Some(lines.join("\n"));
    }

    let match_count = object
        .get("match_count")
        .or_else(|| object.get("count"))
        .and_then(Value::as_u64)
        .unwrap_or(matches.len() as u64);
    let files_scanned = object.get("files_scanned").and_then(Value::as_u64);
    let mut summary = format!(
        "{match_count} {}",
        pluralize(match_count, "match", "matches")
    );
    if let Some(files_scanned) = files_scanned {
        summary.push_str(&format!(
            " · {files_scanned} {} scanned",
            pluralize(files_scanned, "file", "files")
        ));
    }
    lines.push(theme::heading(summary).bold().to_string());

    for (index, item) in matches.iter().enumerate() {
        lines.push(String::new());
        render_grep_match_card(index + 1, item, text_width, show_tags, &mut lines);
    }

    append_profile_lines(profile, &mut lines);
    Some(lines.join("\n"))
}

fn render_grep_match_card(
    rank: usize,
    item: &Value,
    text_width: usize,
    show_tags: bool,
    lines: &mut Vec<String>,
) {
    let object = item.as_object();
    let line_number = object
        .and_then(|object| object.get("line"))
        .and_then(Value::as_i64)
        .map(|line| line.to_string())
        .unwrap_or_else(|| "?".to_string());

    lines.push(format!(
        "{}. {} {}",
        theme::command(rank.to_string()).bold(),
        theme::heading("line").bold(),
        theme::value(line_number).bold()
    ));

    if let Some(uri) = object
        .and_then(|object| object.get("uri"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        for line in wrap_display_text(uri, text_width, SEARCH_MAX_URI_LINES) {
            lines.push(format!("{SEARCH_INDENT}{}", theme::sky_value(line).bold()));
        }
    }

    render_file_size(object, lines);

    let has_context = object.is_some_and(|object| {
        object.contains_key("before_context") || object.contains_key("after_context")
    });
    if has_context {
        render_grep_context_lines(object, "before_context", '-', text_width, lines);
        render_grep_result_line(object, ':', text_width, true, lines);
        render_grep_context_lines(object, "after_context", '-', text_width, lines);
    } else if let Some(content) = object
        .and_then(|object| object.get("content"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        for line in wrap_display_text(content, text_width, SEARCH_MAX_ABSTRACT_LINES) {
            lines.push(format!("{SEARCH_INDENT}{}", theme::body(line)));
        }
    }
    render_extra_attrs(object, show_tags, lines);
}

fn render_extra_attrs(
    object: Option<&serde_json::Map<String, Value>>,
    show_tags: bool,
    lines: &mut Vec<String>,
) {
    if show_tags {
        let tags = object
            .and_then(|object| object.get("tags"))
            .and_then(Value::as_array)
            .map(|items| {
                items
                    .iter()
                    .filter_map(Value::as_str)
                    .collect::<Vec<_>>()
                    .join(", ")
            })
            .filter(|tags| !tags.is_empty())
            .unwrap_or_else(|| "-".to_string());
        lines.push(format!(
            "{SEARCH_INDENT}{}",
            theme::muted(format!("tags: {tags}"))
        ));
    }
    if let Some(meta) = object
        .and_then(|object| object.get("metadata"))
        .and_then(Value::as_object)
        .filter(|meta| !meta.is_empty())
    {
        let rendered_meta = Value::Object(meta.clone()).to_string();
        lines.push(format!(
            "{SEARCH_INDENT}{}",
            theme::muted(format!("metadata: {rendered_meta}"))
        ));
    }
}

fn render_grep_context_lines(
    object: Option<&serde_json::Map<String, Value>>,
    key: &str,
    separator: char,
    text_width: usize,
    lines: &mut Vec<String>,
) {
    if let Some(context) = object
        .and_then(|object| object.get(key))
        .and_then(Value::as_array)
    {
        for item in context {
            render_grep_result_line(item.as_object(), separator, text_width, false, lines);
        }
    }
}

fn render_grep_result_line(
    object: Option<&serde_json::Map<String, Value>>,
    separator: char,
    text_width: usize,
    is_match: bool,
    lines: &mut Vec<String>,
) {
    let Some(object) = object else {
        return;
    };
    let Some(line_number) = object.get("line").and_then(Value::as_i64) else {
        return;
    };
    let content = object.get("content").and_then(Value::as_str).unwrap_or("");
    let text = format!("{line_number}{separator}{content}");
    for line in wrap_display_text(&text, text_width, SEARCH_MAX_ABSTRACT_LINES) {
        let styled = if is_match {
            theme::body(line)
        } else {
            theme::muted(line)
        };
        lines.push(format!("{SEARCH_INDENT}{styled}"));
    }
}

fn pluralize<'a>(count: u64, singular: &'a str, plural: &'a str) -> &'a str {
    if count == 1 { singular } else { plural }
}

pub async fn glob(
    client: &HttpClient,
    pattern: &str,
    uri: &[String],
    node_limit: i32,
    output_format: OutputFormat,
    compact: bool,
    simple: bool,
    fields: Option<Vec<String>>,
    tags: &[String],
) -> Result<()> {
    let has_fields = fields.is_some();
    let extra: Option<&[String]> = if has_fields {
        fields.as_deref()
    } else {
        None
    };
    let result = client
        .glob(pattern, uri, node_limit, extra, tags, false)
        .await?;
    if simple && !has_fields && tags.is_empty() {
        super::filesystem::print_uri_blob_per_line(&result);
        return Ok(());
    }
    if has_fields || simple {
        let effective_fields = fields.or_else(|| Some(vec!["uri".to_string()]));
        super::filesystem::output_entry_list(
            &result,
            output_format,
            compact,
            simple,
            effective_fields.as_deref(),
        );
    } else {
        output_success(&result, output_format, compact);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn search_result_cards_render_ranked_scannable_rows() {
        let results = json!([
            {
                "context_type": "memory",
                "uri": "viking://user/default/memories/entities/.overview.md",
                "level": 1,
                "score": 0.3805481195449829,
                "origin_score": 0.8,
                "time_score": 0.5,
                "size": 16384,
                "abstract": "Entity memories from user's world. Each entity has its own subdirectory including projects, people, concepts, etc."
            }
        ]);

        let rendered = strip_ansi(&render_search_results_for_table(&results).expect("cards"));

        assert!(rendered.starts_with("1 result\nRanked by relevance\n\n"));
        assert!(rendered.contains("1. memory · Level 1 · semantic 0.800 · time 0.500 · final 0.381"));
        assert!(rendered.contains("viking://user/default/memories/entities/.overview.md"));
        assert!(rendered.contains("size: 16384 bytes"));
        assert!(rendered.contains("Entity memories from user's world."));
        assert!(!rendered.contains("peop\n   le"));
        assert!(!rendered.contains("context_type  uri"));
    }

    #[test]
    fn search_result_cards_wrap_and_truncate_long_mixed_language_abstracts() {
        let results = json!([
            {
                "type": "resource",
                "uri": "viking://resources/openviking-conversation-2026-06-01.md",
                "score": 0.37084102630615234,
                "abstract": "本资源包含大量 OpenViking CLI 设置和调试记录，涵盖配置、认证、错误提示、命令输出和用户体验改进。This document is intentionally long enough to require wrapping and truncation in terminal output."
            }
        ]);

        let rendered = strip_ansi(&render_search_results_for_table(&results).expect("cards"));
        let abstract_lines: Vec<&str> = rendered
            .lines()
            .filter(|line| {
                line.trim_start().starts_with("本资源") || line.trim_start().starts_with("This")
            })
            .collect();

        assert!(!abstract_lines.is_empty());
        assert!(!rendered.contains("size:"));
        assert!(rendered.contains("..."));
        for line in rendered.lines() {
            assert!(
                line.chars().count() < 140,
                "line should not sprawl horizontally: {line}"
            );
        }
    }

    #[test]
    fn search_result_cards_show_full_inlined_content_after_the_abstract() {
        let results = json!([
            {
                "context_type": "resource",
                "uri": "viking://resources/deploy.md",
                "abstract": "Deployment summary.",
                "content": "# Deploy\n\nStep one.\nStep two.\nStep three."
            }
        ]);

        let rendered = strip_ansi(&render_search_results_for_table(&results).expect("cards"));

        assert!(rendered.contains("Deployment summary."));
        for line in ["# Deploy", "Step one.", "Step two.", "Step three."] {
            assert!(
                rendered.contains(line),
                "missing inlined content line: {line}"
            );
        }
    }

    #[test]
    fn search_result_cards_handle_missing_optional_fields() {
        let results = json!([
            {"uri": "viking://resources/only-uri.md"}
        ]);

        let rendered = strip_ansi(&render_search_results_for_table(&results).expect("cards"));

        assert!(rendered.contains("1. result"));
        assert!(rendered.contains("viking://resources/only-uri.md"));
        assert!(rendered.contains("No abstract available."));
        assert!(!rendered.contains("score"));
        assert!(!rendered.contains("Level 0"));
    }

    #[test]
    fn search_result_cards_expand_compact_string_levels() {
        let results = json!([
            {
                "context_type": "memory",
                "uri": "viking://user/default/memories/events/.abstract.md",
                "level": "l0",
                "score": 0.42,
                "abstract": "User event records."
            },
            {
                "context_type": "memory",
                "uri": "viking://user/default/memories/.overview.md",
                "level": "Level 1",
                "score": 0.41,
                "abstract": "User memory overview."
            }
        ]);

        let rendered = strip_ansi(&render_search_results_for_table(&results).expect("cards"));

        assert!(rendered.starts_with("2 results\nRanked by relevance\n\n"));
        assert!(rendered.contains("1. memory · Level 0 · score 0.420"));
        assert!(rendered.contains("2. memory · Level 1 · score 0.410"));
        assert!(!rendered.contains(" L0 "));
        assert!(!rendered.contains(" L1 "));
    }

    #[test]
    fn search_result_cards_explain_multi_pass_search_limits() {
        let results = json!({
            "query_plan": {
                "queries": [
                    {"query": "codename", "context_type": "memory"},
                    {"query": "codename", "context_type": "resource"}
                ]
            },
            "memories": [
                {
                    "context_type": "memory",
                    "uri": "viking://user/default/memories/entities/.overview.md",
                    "level": 1,
                    "score": 0.452,
                    "abstract": "Entity memories from user's world."
                }
            ],
            "resources": [
                {
                    "context_type": "resource",
                    "uri": "viking://resources/reference.md",
                    "level": 0,
                    "score": 0.401,
                    "abstract": "Reference resource."
                }
            ]
        });

        let rendered = strip_ansi(
            &render_search_results_for_table_with_context(
                &results,
                Some(SearchRenderContext::search(10)),
            )
            .expect("cards"),
        );

        assert!(rendered.starts_with(
            "2 results from 2 search passes\nRanked by relevance · limit 10 per pass\n\n"
        ));
    }

    #[test]
    fn search_result_cards_explain_search_limit_without_query_plan() {
        let results = json!([
            {
                "context_type": "memory",
                "uri": "viking://user/default/memories/entities/.overview.md",
                "level": 1,
                "score": 0.452,
                "abstract": "Entity memories from user's world."
            }
        ]);

        let rendered = strip_ansi(
            &render_search_results_for_table_with_context(
                &results,
                Some(SearchRenderContext::search(10)),
            )
            .expect("cards"),
        );

        assert!(
            rendered.starts_with("1 result\nRanked by relevance · limit 10 per search pass\n\n")
        );
    }

    #[test]
    fn find_result_cards_explain_final_result_limit() {
        let results = json!([
            {
                "context_type": "memory",
                "uri": "viking://user/default/memories/entities/.overview.md",
                "level": 1,
                "score": 0.452,
                "abstract": "Entity memories from user's world.",
                "tags": ["team=search"],
                "metadata": {"doc_id": "m1"}
            }
        ]);

        let rendered = strip_ansi(
            &render_search_results_for_table_with_context(
                &results,
                Some(SearchRenderContext::find(10).with_tags(true)),
            )
            .expect("cards"),
        );

        assert!(rendered.starts_with("1 result\nRanked by relevance · limit 10 final results\n\n"));
        assert!(rendered.contains("tags: team=search"));
        assert!(rendered.contains(r#"metadata: {"doc_id":"m1"}"#));
    }

    #[test]
    fn search_result_cards_show_empty_state() {
        let rendered = strip_ansi(&render_search_results_for_table(&json!([])).expect("empty"));

        assert!(rendered.contains("No results found."));
        assert!(
            rendered.contains("Try a broader query, lower --threshold, or search a wider --uri.")
        );
    }

    #[test]
    fn search_output_preserves_content_profile_and_retrieval_failures() {
        let results = json!({
            "result": [
                {
                    "context_type": "memory",
                    "uri": "viking://user/default/memories/events/.abstract.md",
                    "abstract": "User event records.",
                }
            ],
            "profile": ["vector search: 12ms"]
        });

        let rendered = strip_ansi(&render_search_results_for_table(&results).expect("cards"));

        assert!(rendered.contains("1. memory"));
        assert!(rendered.contains("viking://user/default/memories/events/.abstract.md"));
        assert!(rendered.contains("profile"));
        assert!(rendered.contains("vector search: 12ms"));

        let text = format!(
            "<memory>\n  {}\n\nFinal line.\n</memory>",
            "Full context. ".repeat(100)
        );
        let mut context = json!({
            "rendered": text,
            "digest": "",
            "stats": {"rewrite": "off", "retrieval_errors": ["RuntimeError: index unavailable"]},
            "profile": ["vector search: 12ms"]
        });
        let output = render_context_output_for_table(&context, OutputFormat::Table)
            .expect("context with partial retrieval failure");
        assert_eq!(
            strip_ansi(&output.text),
            format!("{text}\n\nprofile\nvector search: 12ms")
        );
        assert_eq!(output.retrieval_errors, ["RuntimeError: index unavailable"]);
        assert!(render_context_output_for_table(&context, OutputFormat::Json).is_none());

        context["digest"] = json!("Concise context.");
        context["stats"]["rewrite"] = json!("ok");
        let output = render_context_output_for_table(&context, OutputFormat::Table)
            .expect("rewritten context");
        assert_eq!(
            strip_ansi(&output.text),
            "Concise context.\n\nprofile\nvector search: 12ms"
        );
        assert_eq!(output.retrieval_errors, ["RuntimeError: index unavailable"]);

        context["rendered"] = json!("");
        context["digest"] = json!("");
        context["stats"]["rewrite"] = json!("off");
        context.as_object_mut().unwrap().remove("profile");
        let output = render_context_output_for_table(&context, OutputFormat::Table)
            .expect("total retrieval failure");
        assert!(
            output.text.is_empty(),
            "retrieval failure must not look like no matches"
        );
        assert_eq!(output.retrieval_errors, ["RuntimeError: index unavailable"]);
    }

    #[test]
    fn search_result_cards_render_categorized_find_response() {
        let results = json!({
            "memories": [
                {
                    "context_type": "memory",
                    "uri": "viking://user/default/memories/entities/football_player/cristiano_ronaldo.md",
                    "level": 2,
                    "score": 0.5194366574287415,
                    "size": 0,
                    "abstract": "- 8 major individual awards\n- 35 career trophies"
                }
            ],
            "resources": [],
            "skills": [],
            "total": 1
        });

        let rendered = strip_ansi(&render_search_results_for_table(&results).expect("cards"));

        assert!(rendered.contains("1. memory · Level 2 · score 0.519"));
        assert!(rendered.contains("size: 0 bytes"));
        assert!(rendered.contains(
            "viking://user/default/memories/entities/football_player/cristiano_ronaldo.md"
        ));
        assert!(rendered.contains("- 8 major individual awards - 35 career trophies"));
        assert!(!rendered.contains("context_type  uri"));
    }

    #[test]
    fn search_result_cards_wrap_long_uris() {
        let long_uri = format!(
            "viking://resources/{}",
            "very-long-path-segment-".repeat(10)
        );
        let results = json!([
            {
                "type": "resource",
                "uri": long_uri,
                "abstract": "Short result."
            }
        ]);

        let rendered = strip_ansi(&render_search_results_for_table(&results).expect("cards"));

        assert!(rendered.contains("..."));
        for line in rendered.lines() {
            assert!(
                line.chars().count() < 140,
                "line should not sprawl horizontally: {line}"
            );
        }
    }

    #[test]
    fn search_result_renderer_skips_json_output() {
        let results = json!([
            {"uri": "viking://resources/raw.md", "abstract": "raw"}
        ]);

        assert!(render_search_output_for_table(&results, OutputFormat::Json).is_none());
    }

    #[test]
    fn grep_table_output_renders_match_cards() {
        let result = json!({
            "matches": [
                {
                    "line": 1,
                    "size": 16384,
                    "uri": "viking://user/haozhe/memories/events/2026/05/26/gent_canoeing.md",
                    "content": "On 2026-05-26, user Haozhe provided a temporary codename and recorded a travel activity of canoeing in Ghent. The assistant noted these details and inquired whether this activity was part of Haozhe's 2025 European trip after Sweden."
                },
                {
                    "line": 14,
                    "size": null,
                    "uri": "viking://user/haozhe/memories/events/2026/05/26/gent_canoeing.md",
                    "content": "\"event_name\": \"gent_canoeing\","
                }
            ],
            "count": 2,
            "match_count": 2,
            "files_scanned": 1
        });

        let rendered =
            strip_ansi(&render_grep_output_for_table(&result, OutputFormat::Table).expect("grep"));

        assert!(rendered.contains("2 matches · 1 file scanned"));
        assert!(rendered.contains("1. line 1"));
        assert!(rendered.contains("size: 16384 bytes"));
        assert!(!rendered.contains("size: unknown"));
        assert_eq!(rendered.matches("size:").count(), 1);
        assert!(
            rendered.contains("viking://user/haozhe/memories/events/2026/05/26/gent_canoeing.md")
        );
        assert!(rendered.contains("2. line 14"));
        assert!(!rendered.contains("line  uri"));
        for line in rendered.lines() {
            assert!(
                line.chars().count() < 140,
                "line should not sprawl horizontally: {line}"
            );
        }
    }

    #[test]
    fn grep_file_output_lists_uris_without_line_content() {
        let result =
            json!({"files": ["viking://resources/a.md", "viking://resources/b.md"], "count": 2});
        assert_eq!(
            render_grep_output_for_table(&result, OutputFormat::Table).unwrap(),
            "viking://resources/a.md\nviking://resources/b.md"
        );
        assert!(render_grep_output_for_table(&result, OutputFormat::Json).is_none());
        let empty = json!({"files": [], "count": 0});
        assert_eq!(
            render_grep_output_for_table(&empty, OutputFormat::Table).unwrap(),
            ""
        );
        let indexed = json!({"files": ["viking://resources/a.md"], "notice": "index-based candidate retrieval"});
        let rendered =
            strip_ansi(&render_grep_output_for_table(&indexed, OutputFormat::Table).unwrap());
        assert!(rendered.starts_with("index-based candidate retrieval"));
        assert!(rendered.ends_with("viking://resources/a.md"));
    }

    #[test]
    fn grep_table_output_shows_requested_tags() {
        let result = json!({
            "matches": [{
                "line": 1,
                "uri": "viking://resources/a.md",
                "content": "needle",
                "size": 0,
                "tags": ["env=prod", "team=search"]
            }],
            "count": 1,
            "match_count": 1,
            "files_scanned": 1
        });

        let rendered = strip_ansi(
            &render_grep_output_for_table_with_tags(&result, OutputFormat::Table, true)
                .expect("grep"),
        );

        assert!(rendered.contains("tags: env=prod, team=search"));
        assert!(rendered.contains("size: 0 bytes"));
    }

    #[test]
    fn grep_table_output_distinguishes_matches_from_context() {
        let result = json!({
            "matches": [{
                "line": 3,
                "uri": "viking://resources/a.md",
                "content": "needle",
                "before_context": [
                    {"line": 1, "content": "line one"},
                    {"line": 2, "content": "line two"}
                ],
                "after_context": [
                    {"line": 4, "content": "line four"}
                ]
            }],
            "count": 1
        });

        let rendered =
            strip_ansi(&render_grep_output_for_table(&result, OutputFormat::Table).expect("grep"));

        assert!(rendered.contains("1-line one"));
        assert!(rendered.contains("2-line two"));
        assert!(rendered.contains("3:needle"));
        assert!(rendered.contains("4-line four"));
    }

    #[test]
    fn grep_table_output_handles_empty_matches() {
        let result = json!({
            "matches": [],
            "count": 0,
            "match_count": 0,
            "files_scanned": 3
        });

        let rendered =
            strip_ansi(&render_grep_output_for_table(&result, OutputFormat::Table).expect("grep"));

        assert!(rendered.contains("No matches found."));
        assert!(rendered.contains("Try a broader pattern or search a wider --uri."));
    }

    #[test]
    fn grep_table_output_shows_notice_for_empty_and_nonempty_matches() {
        let notice = "This search used index-based candidate retrieval, so results may be incomplete. For strict search, call grep again with the same parameters and set strict=true.";
        for matches in [json!([]), json!([{"line": 1, "content": "needle"}])] {
            let result = json!({"matches": matches, "notice": notice});
            let rendered = strip_ansi(
                &render_grep_output_for_table(&result, OutputFormat::Table).expect("grep"),
            );
            assert!(rendered.starts_with(notice));
            assert_eq!(rendered.matches(notice).count(), 1);
            if matches.as_array().unwrap().is_empty() {
                assert!(rendered.contains("No matches returned."));
                assert!(!rendered.contains("Try a broader pattern"));
            }
        }
    }

    #[test]
    fn grep_renderer_skips_json_output() {
        let result = json!({"matches": []});

        assert!(render_grep_output_for_table(&result, OutputFormat::Json).is_none());
    }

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
}
