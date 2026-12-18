import { readFileSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { decodeHookInput, stringifyHookJson } from "./hook-io.mjs";

const DEFAULT_URI_KEYS = [
  "filePath",
  "file_path",
  "filepath",
  "path",
  "uri",
  "target_uri",
  "targetUri",
];

export function normalizeToolName(value) {
  return String(value || "").trim().toLowerCase();
}

// Arguments that carry file CONTENT rather than a location. The sweep below
// looks past the known path keys so an unusual one (`paths`, a nested target)
// is still caught, but text a tool is asked to WRITE is not a path: a local
// `write` whose body merely mentions viking://user/default/ was denied, and no
// file was created. Skipped by name at any depth.
const DEFAULT_CONTENT_KEYS = [
  "content",
  "contents",
  "text",
  "body",
  "old_string",
  "oldString",
  "new_string",
  "newString",
  "old_str",
  "new_str",
  "file_text",
  "insert_line",
  "replacement",
];

export function findVikingUri(args = {}, keys = DEFAULT_URI_KEYS, contentKeys = DEFAULT_CONTENT_KEYS) {
  for (const hit of vikingUriHits(args, keys, contentKeys)) return hit.uri;
  return null;
}

// A privacy reference, {{ov_privacy:<owner>:viking://~/privacy/...#/values/<field>}},
// names a sealed value and is meant to sit in a command line (`ov privacy run
// --env TOKEN='{{ov_privacy:...}}' -- ...`). Its viking:// URI is not a path, so
// the sweep blanks each reference out before it looks; a bare URI in the same
// string is still found. A reference is blanked with as many spaces as it is
// long, so a hit keeps the offset it has in the string itself.
const PRIVACY_REFERENCE_RE = /\{\{ov_privacy:[^\s{}]*\}\}/gi;
const VIKING_URI_RE = /\bviking:\/\/[^\s"'`<>)]*/gi;

/** Every viking:// URI in one string, each with the offset it starts at in that string. */
function* hitsInText(text) {
  const blanked = text.replace(PRIVACY_REFERENCE_RE, reference => " ".repeat(reference.length));
  for (const match of blanked.matchAll(VIKING_URI_RE)) {
    yield { uri: match[0], text, index: match.index };
  }
}

function* hitsInValue(value, skipKeys) {
  if (typeof value === "string") {
    yield* hitsInText(value);
    return;
  }
  if (Array.isArray(value)) {
    // An argv array is one command line: `["ov", "read", "viking://x"]` names ov
    // the way the string form does.
    if (value.every(item => typeof item === "string")) {
      yield* hitsInText(value.join(" "));
      return;
    }
    for (const item of value) yield* hitsInValue(item, skipKeys);
    return;
  }
  if (value && typeof value === "object") {
    for (const [key, item] of Object.entries(value)) {
      if (skipKeys?.has(key)) continue;
      yield* hitsInValue(item, skipKeys);
    }
  }
}

/** The hits findVikingUri picks the first of: the known path keys, then every other value. */
function* vikingUriHits(args, keys, contentKeys) {
  if (!args || typeof args !== "object") return;
  for (const key of keys) yield* hitsInValue(args[key]);
  yield* hitsInValue(args, new Set(contentKeys));
}

export function findVikingUriInValue(value, skipKeys) {
  for (const hit of hitsInValue(value, skipKeys)) return hit.uri;
  return null;
}

export function buildGuardMessage(uri, hint = {}) {
  const tool = hint.tool || "the OpenViking MCP tools";
  const example = typeof hint.example === "function" ? hint.example(uri) : hint.example;
  const lines = [
    "viking:// URIs are OpenViking virtual paths, not local filesystem paths.",
    `Use ${tool} instead.`,
  ];
  if (example) lines.push(`Example: ${example}`);
  return lines.join("\n");
}

// The notice's first and last words, fixed whatever the URI and hint. A host
// whose tool results keep the notice (MiniMax Code's run_code) finds it by them.
export const GUARD_NOTICE_PREFIX = "[OpenViking context plugin] URI guard: this shell command contains the viking:// URI ";
export const GUARD_NOTICE_SUFFIX = "If the URI is intentional data (an ov CLI argument, an HTTP payload, a search pattern), ignore this notice.";

export function buildGuardNotice(uri, hint = {}) {
  const lines = [
    `${GUARD_NOTICE_PREFIX}${uri}.`,
    "viking:// URIs are OpenViking virtual paths, not local files, so cat, ls, grep and other file commands cannot open them.",
    `If you meant to read or search OpenViking content, use ${hint.tool || "the OpenViking MCP tools"} instead.`,
  ];
  if (hint.example) lines.push(`Example: ${hint.example}`);
  lines.push(GUARD_NOTICE_SUFFIX);
  return lines.join("\n");
}

const SKILL_URI_RE = /^viking:\/\/(?:~|user\/[^/]+|agent)\/skills(?:\/|$)/i;
const SHARED_SKILL_URI_RE = /^viking:\/\/agent\/skills(?:\/|$)/i;
// The skills root, a skill directory, or its SKILL.md; anything deeper is a helper file.
const SKILL_MD_URI_RE = /^viking:\/\/(?:~|user\/[^/]+|agent)\/skills(?:\/[^/]+(?:\/SKILL\.md)?)?\/?$/i;

/**
 * Skills are installed through the MCP add_skill tool: write and edit refuse
 * the user's own skills subtree, and under the shared root they would bypass
 * installation.
 */
export function isSkillUri(uri) {
  return SKILL_URI_RE.test(String(uri || ""));
}

/**
 * The add_skill call that replaces a write or edit aimed at `uri`. A shared
 * skill goes back to the shared root: without target_uri, add_skill makes a
 * private copy that then shadows it.
 */
export function addSkillExample(uri, { call = "add_skill", edited = false } = {}) {
  const value = String(uri || "");
  const shared = SHARED_SKILL_URI_RE.test(value) ? ', target_uri="viking://agent/skills"' : "";
  return SKILL_MD_URI_RE.test(value)
    ? `${call}(data="<the full ${edited ? "edited " : ""}SKILL.md text>"${shared})`
    : `${call}(path="<local skill folder or .zip with the changed files>"${shared})`;
}

/** The hints a host gets when it names no table of its own. */
export const DEFAULT_TOOL_HINTS = {
  read: {
    tool: "OpenViking MCP read",
    example: (uri) => `read(uri="${uri}")`,
  },
  glob: {
    tool: "OpenViking MCP glob or list",
    example: (uri, input = {}) => (
      `glob(pattern="${String(input.pattern ?? "**/*").replaceAll('"', '\\"')}", uri="${uri}")`
    ),
  },
  grep: {
    tool: "OpenViking MCP grep or search",
    example: (uri, input = {}) => (
      `grep(uri="${uri}", pattern="${String(input.pattern ?? "").replaceAll('"', '\\"')}")`
    ),
  },
  edit: {
    tool: (uri) => (isSkillUri(uri) ? "OpenViking MCP add_skill" : "OpenViking MCP edit"),
    example: (uri) => (
      isSkillUri(uri)
        ? addSkillExample(uri, { edited: true })
        : `edit(uri="${uri}", old_string="...", new_string="...")`
    ),
  },
  write: {
    tool: (uri) => (isSkillUri(uri) ? "OpenViking MCP add_skill" : "OpenViking MCP write"),
    example: (uri) => (
      isSkillUri(uri) ? addSkillExample(uri) : `write(uri="${uri}", content="...")`
    ),
  },
  bash: {
    tool: "OpenViking MCP read or search",
    example: (uri) => `read(uri="${uri}")`,
  },
  runcommand: {
    tool: "OpenViking MCP read or search",
    example: (uri) => `read(uri="${uri}")`,
  },
  shell: {
    tool: "OpenViking MCP read or search",
    example: (uri) => `read(uri="${uri}")`,
  },
};

// Tools whose argument is a command line rather than a location. A viking:// URI
// in one is data (an HTTP payload, a grep pattern) as often as a path the model
// hoped to open, so the command runs and the model gets a notice. Only a name the
// host's hint table lists is guarded at all, so the PowerShell names reach only
// the hosts that map them (dsh's Windows `pwsh` tool, and the PowerShell tool of
// Claude Code, Qoder and Copilot).
const SHELL_TOOL_NAMES = new Set(["bash", "shell", "runcommand", "pwsh", "powershell"]);

// `pattern` is where glob looks but what grep looks for: a grep for the text
// "viking://" in a local tree is not a path. The generic sweep still reaches
// glob's pattern.
const TEXT_ARGS_BY_TOOL = { grep: ["pattern"] };

// A shell tool's `description` (Claude Code's Bash, dsh's bash and pwsh) says
// what the command is for in prose, so a viking:// URI there is not part of the
// command and is not looked at.
const SHELL_TEXT_ARGS = ["description"];

// `ov` is OpenViking's own CLI, so a viking:// URI one of its commands carries is
// an argument the command means to pass, not a path the model hoped to open, and
// the notice would only repeat what the command already says. `ov status && cat
// viking://x` is still a mistake, so what counts is the command the URI belongs
// to: the innermost one, since `sh -c 'cat viking://x'` and `$(ov read viking://x)`
// each run a command line of their own.
const ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;
const COMMAND_WRAPPERS = new Set(["command", "doas", "env", "exec", "nice", "nohup", "sudo", "time", "xargs"]);
const SCRIPT_FLAG_RE = /^-[a-z]*c$/;
// The command word is whatever the platform installs: `ov` on PATH, `ov.cmd` or
// `ov.exe` on Windows, and a path such as `/usr/local/bin/ov`, `./ov`,
// `$HOME/bin/ov` or `"C:\Program Files\nodejs\ov.cmd"`. Windows file names are
// case-insensitive, so the name is matched that way too.
const OV_NAME = String.raw`ov(?:\.(?:exe|cmd|bat|ps1))?`;
const OV_COMMAND_RE = new RegExp(String.raw`^(?:[^/\\]*[/\\])*${OV_NAME}$`, "i");
// An ov command word in the last OV_LOOKBACK characters of the same command
// covers the wrapper forms whose options the head cannot step over, such as
// `sudo -u alice ov ...` and `xargs -I{} ov ...`. A word that merely ends in
// `ov` (`coverage`, `my.ov`) or goes on as `ov-cli` is not the command.
const OV_WORD_RE = new RegExp(String.raw`(?<![\w.-])${OV_NAME}["']?\s+\S`, "gi");
const OV_LOOKBACK = 80;
const TOKEN_BREAK_RE = /[\s;|&\n'"`]/;
// A backslash (POSIX shells) or a backtick (PowerShell) right before a line
// break continues the command on the next line, so the break is a space there,
// not a command separator.
const LINE_CONTINUATION_RE = /[\\`]\r?\n/y;
const LINE_CONTINUATIONS_RE = /[\\`]\r?\n/g;

function continuationLength(line, at) {
  LINE_CONTINUATION_RE.lastIndex = at;
  return LINE_CONTINUATION_RE.exec(line)?.[0].length ?? 0;
}

function closingQuote(line, open) {
  if (line[open] === "'") {
    const close = line.indexOf("'", open + 1);
    return close < 0 ? line.length : close;
  }
  for (let at = open + 1; at < line.length; at++) {
    const char = line[at];
    if (char === "\\") at++;
    else if (char === "$" && line[at + 1] === "(") at = closingParen(line, at + 1);
    else if (char === "`") at = closingBacktick(line, at);
    else if (char === '"') return at;
  }
  return line.length;
}

function closingParen(line, open) {
  let depth = 0;
  for (let at = open; at < line.length; at++) {
    const char = line[at];
    if (char === "'" || char === '"') at = closingQuote(line, at);
    else if (char === "(") depth++;
    else if (char === ")" && --depth === 0) return at;
  }
  return line.length;
}

function closingBacktick(line, open) {
  const close = line.indexOf("`", open + 1);
  return close < 0 ? line.length : close;
}

/** The part of `line` before `index` that belongs to the command `index` is an argument of. */
function commandPrefixAt(line, index) {
  let start = 0;
  let lastToken = null;
  let at = 0;
  while (at < index) {
    const char = line[at];
    const continuation = continuationLength(line, at);
    if (continuation) {
      at += continuation;
      continue;
    }
    if (char === "'" || char === '"') {
      const close = closingQuote(line, at);
      if (lastToken !== null && SCRIPT_FLAG_RE.test(lastToken)) {
        // `sh -c '…'` and `bash -lc "…"` run their quoted text as a command line.
        if (index <= close) return commandPrefixAt(line.slice(at + 1, close), index - at - 1);
        lastToken = null;
      }
      at = close + 1;
      continue;
    }
    if (char === "$" && line[at + 1] === "(") {
      const close = closingParen(line, at + 1);
      if (index <= close) return commandPrefixAt(line.slice(at + 2, close), index - at - 2);
      lastToken = null;
      at = close + 1;
      continue;
    }
    if (char === "`") {
      const close = closingBacktick(line, at);
      if (index <= close) return commandPrefixAt(line.slice(at + 1, close), index - at - 1);
      lastToken = null;
      at = close + 1;
      continue;
    }
    if (char === ";" || char === "|" || char === "&" || char === "\n") {
      start = at + 1;
      lastToken = null;
      at++;
      continue;
    }
    if (/\s/.test(char)) {
      at++;
      continue;
    }
    let end = at;
    while (
      end < line.length
      && !TOKEN_BREAK_RE.test(line[end])
      && !(line[end] === "$" && line[end + 1] === "(")
    ) end++;
    lastToken = line.slice(at, end);
    at = end;
  }
  return line.slice(start, index);
}

/** `prefix` split into words, a quoted path with spaces staying one word. */
function commandWords(prefix) {
  const words = [];
  let word = "";
  let quote = null;
  for (const char of prefix.replace(LINE_CONTINUATIONS_RE, " ")) {
    if (quote) {
      word += char;
      if (char === quote) quote = null;
    } else if (char === "'" || char === '"') {
      word += char;
      quote = char;
    } else if (/\s/.test(char)) {
      if (word) words.push(word);
      word = "";
    } else {
      word += char;
    }
  }
  if (word) words.push(word);
  return words;
}

/** Whether the command `prefix` belongs to is an ov invocation, after its assignments and wrappers. */
function runsOv(prefix) {
  let wrapping = false;
  for (const word of commandWords(prefix)) {
    if (ASSIGNMENT_RE.test(word)) continue;
    const token = word.replace(/^(['"])(.*)\1$/, "$2");
    if (COMMAND_WRAPPERS.has(token)) {
      wrapping = true;
      continue;
    }
    if (wrapping && token.startsWith("-")) continue;
    return OV_COMMAND_RE.test(token);
  }
  return false;
}

function mentionsOv(prefix) {
  for (const match of prefix.matchAll(OV_WORD_RE)) {
    if (match.index >= prefix.length - OV_LOOKBACK) return true;
  }
  return false;
}

/** Whether the viking:// URI at `index` of `text` is an argument of an ov command. */
export function isOvCommandArgument(text, index) {
  try {
    const prefix = commandPrefixAt(text, index);
    return runsOv(prefix) || mentionsOv(prefix);
  } catch {
    // A command nested past what the parse can follow keeps the notice: it is
    // advice that the command still runs with, so erring toward it is cheap.
    return false;
  }
}

function resolveGuardedUri(toolName, input, { hints = DEFAULT_TOOL_HINTS } = {}) {
  const name = normalizeToolName(toolName);
  const hint = hints[name];
  if (!hint) return null;
  const textArgs = TEXT_ARGS_BY_TOOL[name];
  const shell = SHELL_TOOL_NAMES.has(name);
  const contentKeys = [...DEFAULT_CONTENT_KEYS, ...(textArgs ?? []), ...(shell ? SHELL_TEXT_ARGS : [])];
  let uri = null;
  for (const hit of vikingUriHits(input, DEFAULT_URI_KEYS, contentKeys)) {
    if (shell && isOvCommandArgument(hit.text, hit.index)) continue;
    uri = hit.uri;
    break;
  }
  if (!uri) return null;
  return {
    uri,
    shell,
    hint: {
      tool: typeof hint.tool === "function" ? hint.tool(uri, input) : hint.tool,
      example: typeof hint.example === "function" ? hint.example(uri, input) : hint.example,
    },
  };
}

/**
 * The deny decision for one tool call, or null when the call may proceed.
 *
 * A file tool whose path is a viking:// URI cannot succeed, and a write would
 * leave a junk local file, so it is denied. A shell tool is never denied here;
 * `evaluateUriNotice` covers it. `hints` carries the host's replacement tool
 * names and example calls, and a tool without a hint is not guarded.
 */
export function evaluateUriGuard(toolName, input = {}, opts = {}) {
  const match = resolveGuardedUri(toolName, input, opts);
  if (!match || match.shell) return null;
  return { uri: match.uri, reason: buildGuardMessage(match.uri, match.hint) };
}

/** The notice for a shell command that carries a viking:// URI it does not pass to ov, or null. The command still runs. */
export function evaluateUriNotice(toolName, input = {}, opts = {}) {
  const match = resolveGuardedUri(toolName, input, opts);
  if (!match?.shell) return null;
  return { uri: match.uri, reason: buildGuardNotice(match.uri, match.hint) };
}

/** The PreToolUse deny envelope claude-code, trae and zcode all read. */
export function denyHookSpecificOutput(reason) {
  return {
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: reason,
    },
  };
}

/** The PreToolUse notice envelope: no permissionDecision, so the host's own permission flow still runs. */
export function noticeHookSpecificOutput(reason) {
  return { hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: reason } };
}

/** A hook event's tool name and input, under any of the spellings the hosts use. */
export function readToolEvent(event = {}) {
  return {
    toolName: event.tool_name ?? event.toolName ?? event.name ?? event.tool,
    toolInput: event.tool_input ?? event.toolInput ?? event.input ?? {},
  };
}

/** The whole PreToolUse guard: a deny envelope, a notice envelope, or {}. */
export function preToolUseOutput(event = {}, opts = {}) {
  const { toolName, toolInput } = readToolEvent(event);
  const denied = evaluateUriGuard(toolName, toolInput, opts);
  if (denied) return denyHookSpecificOutput(denied.reason);
  const notice = evaluateUriNotice(toolName, toolInput, opts);
  return notice ? noticeHookSpecificOutput(notice.reason) : {};
}

/** Cursor's beforeReadFile deny envelope. */
export function denyCursorPermission(reason) {
  return { permission: "deny", user_message: reason };
}

function readHookInput() {
  try {
    const raw = decodeHookInput(readFileSync(0)).trim();
    return raw ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
}

/**
 * Run a guard as a hook process: read the event off stdin, print the envelope.
 *
 * A guard is also imported by its harness tests, so the body only runs when the
 * module is the process entrypoint. An empty envelope prints nothing — every
 * host treats unrecognized or empty output as "no opinion", and one of them
 * rejects any key it does not know.
 */
function isEntrypoint(moduleUrl) {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(moduleUrl));
  } catch {
    return resolve(process.argv[1]) === fileURLToPath(moduleUrl);
  }
}

export function runUriGuardHook(moduleUrl, evaluate) {
  if (!isEntrypoint(moduleUrl)) return;
  const output = evaluate(readHookInput());
  if (Object.keys(output).length > 0) process.stdout.write(`${stringifyHookJson(output)}\n`);
}
