//! Resource attributes, ACL, view, and compile shortcut arguments.

use clap::Subcommand;
use std::path::PathBuf;

#[derive(Subcommand)]
pub(crate) enum AttrsCommands {
    /// Get logical extended attributes
    Get {
        /// Viking URI to get attributes for
        #[arg(value_name = "uri")]
        uri: String,
        /// Optional attrs key, for example tags, memory, or memory.tags
        #[arg(value_name = "key")]
        key: Option<String>,
    },
    /// Update explicit retrieval tags metadata for a file or directory
    SetTags {
        /// Viking URI
        uri: String,
        /// Comma-separated k=v tags, e.g. env=prod,team=search
        #[arg(long = "tags", value_delimiter = ',')]
        tags: Vec<String>,
        /// Tag update mode: replace, append, or clear; append supports k=v, k+=number, k-=number
        #[arg(long, default_value = "replace")]
        mode: String,
        /// Recursively update descendant files and semantic nodes when target is a directory
        #[arg(long, default_value = "false")]
        recursive: bool,
    },
    /// Update explicit retrieval tags metadata for multiple URIs
    BatchSetTags {
        /// Viking URIs
        #[arg(value_name = "uri", required = true, num_args = 1..)]
        uris: Vec<String>,
        /// Comma-separated tag updates
        #[arg(long = "tags", value_delimiter = ',')]
        tags: Vec<String>,
        /// Tag update mode: replace, append, or clear; append supports k=v, k+=number, k-=number
        #[arg(long, default_value = "replace")]
        mode: String,
        /// Recursively update descendant files and semantic nodes for directory targets
        #[arg(long, default_value = "false")]
        recursive: bool,
    },
}

#[derive(Subcommand)]
pub(crate) enum AclCommands {
    Get {
        uri: String,
    },
    Set {
        uri: String,
        #[arg(long = "entry")]
        entries: Vec<String>,
        /// Whether this node uses inherited grants or direct grants only
        #[arg(long, value_parser = ["inherit", "restricted"])]
        acl_mode: Option<String>,
    },
    Grant {
        uri: String,
        #[arg(long)]
        principal: String,
        #[arg(long)]
        level: String,
    },
    Revoke {
        uri: String,
        #[arg(long)]
        principal: String,
    },
    Rm {
        uri: String,
    },
}

#[derive(Subcommand)]
pub(crate) enum ViewCommands {
    /// Create or replace a personal view from a JSON definition. Every mount needs From and To
    Create {
        /// Path to the JSON view definition file
        #[arg(short, long, value_name = "path")]
        file: PathBuf,
        /// Read a source user's API key from an environment variable. Repeat per source user
        #[arg(long, value_name = "env")]
        source_key_env: Vec<String>,
    },
    /// List personal views
    List,
    /// Show a personal view definition
    Get {
        /// View name
        name: String,
    },
    /// Delete a personal view definition without touching source data
    Delete {
        /// View name
        name: String,
    },
}

/// Manage saved configurations, inspect runs, consolidate memories, or compile rules.
#[derive(Subcommand)]
pub(crate) enum CompileCommands {
    /// Save a persistent configuration without executing it; scheduling controls belong in --args
    Create {
        /// Configuration name unique to the current user within the account
        #[arg(long, value_name = "name", allow_hyphen_values = true, value_parser = super::parse_compile_name)]
        compile_name: String,
        #[arg(
            long = "from",
            value_delimiter = ',',
            value_name = "uri",
            required = true
        )]
        from_uris: Vec<String>,
        #[arg(long, value_name = "uri")]
        to: String,
        #[arg(long, value_name = "uri")]
        skill: String,
        #[arg(long, value_name = "text")]
        instruction: Option<String>,
        #[arg(long, value_name = "json")]
        args: Option<String>,
    },
    #[command(flatten)]
    Config(Box<CompileConfigCommands>),
    /// Inspect run history and changed output files
    #[command(subcommand)]
    Runs(CompileRunCommands),
    /// Consolidate existing memories in place without external sources
    Memory {
        /// Existing writable memory directory; ~ identifies the current request user
        #[arg(long, value_name = "uri", default_value = "viking://~/memories")]
        to: String,
        /// Additional instructions for memory consolidation
        #[arg(long, value_name = "text")]
        instruction: Option<String>,
        /// Provider arguments as JSON
        #[arg(long, value_name = "json")]
        args: Option<String>,
    },
    /// Compile rules into viking://~/memories/rules from an instruction, sources, or both
    #[group(required = true, multiple = true)]
    Rules {
        /// Existing text resource URI (file or directory), e.g. viking://resources/standards.
        /// Repeat the flag or separate URIs with commas.
        #[arg(long = "from", value_delimiter = ',', value_name = "uri")]
        from_uris: Vec<String>,
        /// Rule text or instructions for updating the current user's rules
        #[arg(long, value_name = "text")]
        instruction: Option<String>,
    },
}

#[derive(clap::Args)]
pub(crate) struct CompilePage {
    /// Page size (1–100)
    #[arg(long, default_value_t = 20, value_parser = clap::value_parser!(u8).range(1..=100))]
    pub(crate) limit: u8,
    /// Pass the previous page's next_cursor unchanged
    #[arg(long)]
    pub(crate) cursor: Option<String>,
}

#[derive(Subcommand)]
pub(crate) enum CompileConfigCommands {
    /// List saved configurations
    List {
        /// Filter by configuration name
        #[arg(long, value_name = "name", value_parser = super::parse_compile_name)]
        compile_name: Option<String>,
        /// Account scope requires ADMIN
        #[arg(long, default_value = "user", value_parser = ["user", "account"])]
        scope: String,
        #[command(flatten)]
        page: CompilePage,
    },
    /// Show saved inputs and scheduling details
    Get {
        #[arg(value_name = "name", value_parser = super::parse_compile_name)]
        compile_name: String,
    },
    /// Update selected fields of your configuration without starting a run
    Update {
        #[arg(value_name = "name", value_parser = super::parse_compile_name)]
        compile_name: String,
        #[command(flatten)]
        changes: CompileChanges,
    },
}

#[derive(clap::Args)]
#[group(required = true, multiple = true)]
pub(crate) struct CompileChanges {
    /// Replace all sources. Repeat the flag or separate entries with commas
    #[arg(long = "from", value_delimiter = ',', value_name = "uri")]
    pub(crate) from_uris: Vec<String>,
    /// Switch target directory and reset the incremental baseline
    #[arg(long, value_name = "uri")]
    pub(crate) to: Option<String>,
    #[arg(long, value_name = "uri")]
    pub(crate) skill: Option<String>,
    /// Replace the instruction, or pass an empty string to clear it
    #[arg(long, value_name = "text")]
    pub(crate) instruction: Option<String>,
    /// JSON object replacing only the supplied top-level argument keys
    #[arg(long, value_name = "json")]
    pub(crate) args: Option<String>,
    /// Remove a top-level key shown in the saved args. Repeat for multiple keys
    #[arg(long = "unset-arg", value_name = "key")]
    pub(crate) unset_args: Vec<String>,
    /// Enable or disable automatic updates. Enabling a disabled schedule requires --update-schedule
    #[arg(long)]
    pub(crate) auto_update: Option<bool>,
    /// Replace the schedule with an hourly, daily, or weekly JSON object (UTC)
    #[arg(
        long,
        value_name = "json",
        value_parser = |s: &str| serde_json::from_str::<serde_json::Map<String, serde_json::Value>>(s)
    )]
    pub(crate) update_schedule: Option<serde_json::Map<String, serde_json::Value>>,
}

#[derive(Subcommand)]
pub(crate) enum CompileRunCommands {
    /// List runs of a saved configuration, newest first
    List {
        #[arg(value_name = "name", value_parser = super::parse_compile_name)]
        compile_name: String,
        #[command(flatten)]
        page: CompilePage,
    },
    /// Show the inputs, status and result of a single run
    Get {
        #[arg(value_name = "name", value_parser = super::parse_compile_name)]
        compile_name: String,
        #[arg(value_name = "task-id", value_parser = parse_compile_task_id)]
        task_id: String,
    },
    /// List files added or modified by a run
    Outputs {
        #[arg(value_name = "name", value_parser = super::parse_compile_name)]
        compile_name: String,
        #[arg(value_name = "task-id", value_parser = parse_compile_task_id)]
        task_id: String,
        #[command(flatten)]
        page: CompilePage,
    },
}

fn parse_compile_task_id(value: &str) -> Result<String, &'static str> {
    if let Some(id) = value.strip_prefix("cmp_")
        && !id.is_empty()
        && value.len() <= 128
        && id.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
    {
        return Ok(value.to_string());
    }
    Err("expected cmp_ followed by lowercase hexadecimal digits (128 characters maximum)")
}
