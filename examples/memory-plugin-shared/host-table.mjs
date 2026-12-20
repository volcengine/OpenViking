#!/usr/bin/env node
// Prints the generated tables of docs/<lang>/agents/plugin-development.md
// from the host modules and their hook manifests, so neither is typed by hand:
//
//   node host-table.mjs --lang en|zh            the host events table   (<!-- host-table:start/end -->)
//   node host-table.mjs --deltas --lang en|zh   the host differences table (<!-- host-deltas:start/end -->)
//   node host-table.mjs --json                  every host as JSON, for the website
//
// The differences table has one row per host and a column only for what
// genuinely varies; an empty cell means the host does what every shared-flow
// host does (the baseline).
//
// --json prints an array, one object per host in table order, keys always in
// this order:
//
//   {
//     "id": "trae",                       client id (hosts/<id>, the installer's harness name)
//     "name": "TRAE",                     display name
//     "sessionPrefix": "tr-",             prefix of the OpenViking session ids it writes
//     "runs": "hook" | "inProcess",       hook commands, or a plugin inside the agent's process
//     "stages": { "start": ["session-start"], ... },
//                                         flow stage -> host events, only stages the host maps, in the
//                                         order start, prompt, turnEnd, compactSoon, compacted, end,
//                                         toolCall, toolResult
//     "guard": {                          the viking:// guard (a file tool aimed at viking:// is denied,
//                                         a shell command naming one gets a notice)
//       "level": "full" | "noShellNotice" | "noWrite" | "readOnly" | "none",
//       "reads": true,                    file reads are denied
//       "writes": false,                  file writes and edits are denied
//       "shell": true,                    shell commands get a notice
//       "events": ["PreToolUse"]          the host events that run it
//     },
//     "facts": { ... },                   the host module's `facts`, verbatim, keys sorted
//                                         (vocabulary: examples/agent-hook-plugin/lib/flow/host.d.mts)
//     "detach": false,                    turn-end, compaction and session-end writes may finish in a
//                                         detached process after the hook has answered
//     "deltas": { ... }                   only the keys where the host differs from the baseline:
//   }
//
//   deltas key        value           meaning (baseline when the key is absent)
//   sessionEnd        "none"          no session-end event: no commit at exit, the server's
//                                      auto-commit (token / idle threshold) still applies
//                                      (baseline: commits when the session ends)
//                     "neverRuns"     the host maps a session-end event, but by the time it
//                                      fires the host no longer runs hooks: same outcome as "none"
//   compaction        "afterOnly"     the host reports a compaction only after it happened: no
//                                      commit before it (baseline: commits before compaction)
//                     "none"          no compaction event at all
//   profileAt         "firstPrompt"   the profile is injected with the first prompt
//                                      (baseline: at session start)
//   historySession    "explicit"      the model passes session_history's session itself
//                                      (baseline: the plugin fills it in)
//   peer              "counterpart" the host supplies each message and read actor
//                                      (baseline: workspace peer)
//   guard             guard.level     when it is not "full"
//   writes            "inHook"        writes finish inside the hook (baseline: may detach)
//                     "inProcess"     writes run inside the agent's process; there is no hook to detach from
//
// The differences table shows every deltas key but `writes`, an implementation
// detail that the host events table carries instead.

import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { toolCall } from "../agent-hook-plugin/lib/flow/index.mjs";

const EXAMPLES = join(dirname(fileURLToPath(import.meta.url)), "..");
const HOOK_PLUGIN = join(EXAMPLES, "agent-hook-plugin");
const HOOK_HOSTS = ["claude-code", "codex", "cursor", "trae", "antigravity", "zcode", "kimicode", "codebuddy", "qoder", "copilot", "mcode"];
const IN_PROCESS = ["opencode-plugin", "dsh-memory-plugin", "pi-coding-agent-extension"];
const MODULES = [
  ...HOOK_HOSTS.map((dir) => ({ path: join(HOOK_PLUGIN, "hosts", dir, "host.mjs"), dir })),
  { path: join(HOOK_PLUGIN, "hosts", "kilo", "host.mjs"), dir: null },
  ...IN_PROCESS.map((dir) => ({ path: join(EXAMPLES, dir, "host.mjs"), dir: null })),
  { path: join(EXAMPLES, "magpie-memory-plugin", "host.mjs"), dir: null },
  { path: join(EXAMPLES, "openclaw-plugin", "host.mjs"), dir: null },
  { path: join(EXAMPLES, "hermes-plugin", "node", "host.mjs"), dir: null, runs: "hook" },
];
const NAMES = {
  "claude-code": "Claude Code",
  codex: "Codex",
  cursor: "Cursor",
  trae: "TRAE",
  "trae-cn": "TRAE CN",
  antigravity: "Antigravity",
  zcode: "ZCode",
  kimicode: "Kimi Code",
  codebuddy: "CodeBuddy Code",
  qoder: "Qoder CLI",
  copilot: "GitHub Copilot",
  mcode: "MiniMax Code",
  kilo: "Kilo Code",
  opencode: "OpenCode",
  dsh: "DSH",
  pi: "pi",
  magpie: "Magpie",
  openclaw: "OpenClaw",
  hermes: "Hermes",
};
const STAGES = ["start", "prompt", "turnEnd", "compactSoon", "end", "toolCall"];
const ALL_STAGES = ["start", "prompt", "turnEnd", "compactSoon", "compacted", "end", "toolCall", "toolResult"];
const DELTA_KEYS = ["sessionEnd", "compaction", "profileAt", "historySession", "peer", "guard", "writes"];
const DELTA_COLUMNS = DELTA_KEYS.filter((key) => key !== "writes");
// Hosts whose session-end event is mapped but never reaches the plugin. Not a
// host fact the flow uses, so it is kept here: Cursor fires sessionEnd only as
// the window closes, after it has stopped running hook commands.
const END_NEVER_RUNS = new Set(["cursor"]);

const WORDS = {
  en: {
    header: ["Host", "Session start", "Prompt", "Turn end", "Before compaction", "Session end", "Tool call", "Peer", "Writes may detach"],
    yes: "yes",
    no: "no",
    inProcess: "in-process",
    after: "after compaction",
    peer: { workspace: "workspace", counterpart: "counterpart" },
    deltas: {
      header: ["Host", "Commit at session end", "Commit before compaction", "Profile injected", "`session_history`", "Peer", "`viking://` guard"],
      sessionEnd: { none: "no end event", neverRuns: "never runs" },
      compaction: { afterOnly: "no, post-compaction event only", none: "no compaction event" },
      profileAt: { firstPrompt: "first prompt" },
      historySession: { explicit: "session required" },
      peer: { counterpart: "counterpart" },
      guard: { none: "none", readOnly: "file reads only", noWrite: "no write guard", noShellNotice: "no shell notice" },
    },
  },
  zh: {
    header: ["宿主", "会话开始", "提问", "轮次结束", "压缩前", "会话结束", "工具调用", "Peer", "写入可脱离进程"],
    yes: "是",
    no: "否",
    inProcess: "进程内",
    after: "压缩后",
    peer: { workspace: "工作区", counterpart: "对话对象" },
    deltas: {
      header: ["宿主", "会话结束时提交", "压缩前提交", "profile 注入", "`session_history`", "Peer", "`viking://` 防护"],
      sessionEnd: { none: "无结束事件", neverRuns: "实际不触发" },
      compaction: { afterOnly: "无，只有压缩后事件", none: "无压缩事件" },
      profileAt: { firstPrompt: "首次提问时" },
      historySession: { explicit: "需指定会话" },
      peer: { counterpart: "对话对象" },
      guard: { none: "无", readOnly: "仅拦读取", noWrite: "不拦写入", noShellNotice: "无 shell 提示" },
    },
  },
};

async function loadEntries() {
  const entries = [];
  for (const { path, dir, runs } of MODULES) {
    const module = await import(pathToFileURL(path).href);
    for (const host of Object.values(module.hosts || { [module.default.id]: module.default })) {
      entries.push({ host, dir, runs: runs || (dir ? "hook" : "inProcess") });
    }
  }
  return entries;
}

export async function loadHosts() {
  return (await loadEntries()).map(({ host }) => host);
}

// --- Hook manifests --------------------------------------------------------

/** Every `{ event, matcher, command }` in a hook manifest, whatever its layout. */
function manifestEntries(json) {
  if (Array.isArray(json?.hooks)) {
    // kimi.plugin.json: [{ event, matcher, command }].
    return json.hooks.map(({ event, matcher, command }) => ({ event, matcher, command }));
  }
  const isEventMap = (value) => value && typeof value === "object" && !Array.isArray(value)
    && Object.values(value).length > 0 && Object.values(value).every(Array.isArray);
  // `{ hooks: { Event: [...] } }`, or Antigravity's `{ "<plugin>": { Event: [...] } }`.
  const map = isEventMap(json?.hooks) ? json.hooks : Object.values(json || {}).find(isEventMap);
  const entries = [];
  for (const [event, list] of Object.entries(map || {})) {
    for (const item of list) {
      if (typeof item?.command === "string") entries.push({ event, matcher: item.matcher, command: item.command });
      for (const hook of item?.hooks || []) {
        if (typeof hook?.command === "string") entries.push({ event, matcher: item.matcher, command: hook.command });
      }
    }
  }
  return entries;
}

const readJson = (path) => {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
};

/**
 * The hook entries that run this host's flow: the JSON files in its host
 * directory (hooks.json, kimi.plugin.json, ...), whose commands name the host
 * or the installer's client-id placeholder, plus the plugin root's
 * hooks/hooks.json entries that name the host (Claude Code's plugin layout).
 */
function hookEntries(host, dir) {
  if (!dir) return [];
  const targets = new RegExp(`\\s(?:${host.id}|${dir}|__OPENVIKING_CLIENT_ID__)\\s*$`);
  const own = join(HOOK_PLUGIN, "hosts", dir);
  const files = [
    ...readdirSync(own).filter((name) => name.endsWith(".json")).map((name) => join(own, name)),
    join(HOOK_PLUGIN, "hooks", "hooks.json"),
  ];
  return files
    .flatMap((file) => manifestEntries(readJson(file)))
    .filter(({ command }) => /scripts\/(?:hook|uri-guard)\.mjs/.test(command) && targets.test(command.replace(/"/g, "")));
}

// --- The viking:// guard ---------------------------------------------------

// Tool names the hosts give their file and shell tools; a host's guard covers a
// kind when one of its names reaches the guard and the guard acts on it.
const TOOL_NAMES = {
  reads: ["Read", "read", "view", "view_file", "read_file"],
  writes: ["Write", "write", "Edit", "edit", "create", "write_to_file"],
  shell: ["Bash", "bash", "shell", "RunCommand", "run_command", "powershell", "pwsh"],
};
const URI = "viking://user/default/memories/profile.md";
const FILE_ARGS = { file_path: URI, path: URI, filePath: URI, Path: URI, TargetFile: URI };
const SHELL_ARGS = { command: `cat ${URI}`, CommandLine: `cat ${URI}` };
// The payload layouts the hosts' `tool()` read a tool call from.
const PAYLOADS = [
  (name, args) => ({ tool_name: name, tool_input: args }),
  (name, args) => ({ toolName: name, toolArgs: args, input: args }),
  (name, args) => ({ toolCall: { name, args } }),
  (name, args) => ({ tool: { name, arguments: args } }),
  (name, args) => ({ tool: name, input: args }),
];

/** Whether a manifest entry hands a tool of this name to the guard. */
function routes(entry, name) {
  const matcher = entry.matcher ?? "";
  if (matcher === "*") return true;
  if (matcher === "") {
    // An entry on an event of its own (Cursor's beforeReadFile) sees only that kind of call.
    return /pre.?tool/i.test(entry.event) || (/read/i.test(entry.event) && TOOL_NAMES.reads.includes(name));
  }
  try {
    return new RegExp(`^(?:${matcher})$`).test(name);
  } catch {
    return false;
  }
}

/** The answer the host's guard gives a call, or "" when it lets the call through untouched. */
function guardAnswer(host, name, args) {
  for (const payload of PAYLOADS) {
    const answer = toolCall(host, payload(name, args));
    if (answer.deny) return "deny";
    if (answer.notice) return "notice";
  }
  return "";
}

/**
 * What the guard covers. A hook host runs it from the manifest entries that
 * call scripts/uri-guard.mjs, or hook.mjs on a toolCall-stage event; an
 * in-process host runs it on its toolCall event for every tool. Either way the
 * host's own `tool()` and hint table then decide which calls it acts on.
 */
function guardOf(host, dir) {
  const stageOf = (command) => host.events[command.replace(/"/g, "").split(/\s+/).at(-2)];
  const entries = dir
    ? hookEntries(host, dir).filter(({ command }) => command.includes("uri-guard.mjs") || stageOf(command) === "toolCall")
    : Object.keys(host.events).filter((event) => host.events[event] === "toolCall").map((event) => ({ event, matcher: "*" }));
  const covered = { reads: new Set(), writes: new Set(), shell: new Set() };
  for (const [kind, names] of Object.entries(TOOL_NAMES)) {
    const want = kind === "shell" ? "notice" : "deny";
    for (const name of names) {
      const via = entries.filter((entry) => routes(entry, name));
      if (via.length && guardAnswer(host, name, kind === "shell" ? SHELL_ARGS : FILE_ARGS) === want) {
        via.forEach((entry) => covered[kind].add(entry.event));
      }
    }
  }
  const reads = covered.reads.size > 0;
  const writes = covered.writes.size > 0;
  const shell = covered.shell.size > 0;
  const level = !reads && !writes && !shell ? "none"
    : reads && writes && shell ? "full"
      : reads && writes ? "noShellNotice"
        : reads && shell ? "noWrite"
          : reads ? "readOnly"
            : "partial";
  const events = [...new Set([...covered.reads, ...covered.writes, ...covered.shell])];
  return { level, reads, writes, shell, events };
}

// --- Per-host summary ------------------------------------------------------

const sortKeys = (object) => Object.fromEntries(Object.keys(object || {}).sort().map((key) => [key, object[key]]));

function describe({ host, dir, runs }) {
  const stages = {};
  for (const stage of ALL_STAGES) {
    const events = Object.keys(host.events).filter((event) => host.events[event] === stage);
    if (events.length) stages[stage] = events;
  }
  const guard = guardOf(host, dir);
  const facts = sortKeys(host.facts);
  const detach = Boolean(host.canDetach || host.detachEvents?.length);
  const deltas = {};
  if (!stages.end) deltas.sessionEnd = "none";
  else if (END_NEVER_RUNS.has(host.id)) deltas.sessionEnd = "neverRuns";
  if (!stages.compactSoon) deltas.compaction = stages.compacted ? "afterOnly" : "none";
  if (facts.profileAt === "firstPrompt") deltas.profileAt = "firstPrompt";
  if (facts.historySession === "explicit") deltas.historySession = "explicit";
  if (facts.peer === "counterpart") deltas.peer = "counterpart";
  if (guard.level !== "full") deltas.guard = guard.level;
  if (!detach) deltas.writes = runs === "hook" ? "inHook" : "inProcess";
  return {
    id: host.id,
    name: NAMES[host.id] || host.id,
    sessionPrefix: host.sessionPrefix,
    runs,
    stages,
    guard,
    facts,
    detach,
    deltas,
  };
}

export async function hostSummaries() {
  return (await loadEntries()).map(describe);
}

// --- Tables ----------------------------------------------------------------

const code = (names) => names.map((name) => `\`${name}\``).join(", ");
const table = (lines) => lines.map((cells) => `| ${cells.join(" | ")} |`).join("\n");

function words(lang) {
  const w = WORDS[lang];
  if (!w) throw new Error(`unknown language: ${lang}`);
  return w;
}

function eventsRow(summary, w) {
  const events = (stage) => summary.stages[stage] || [];
  const cells = STAGES.map((stage) => {
    // The tool-call column names the events that run the guard, wherever it is wired.
    let text = stage === "toolCall" ? code(summary.guard.events) : code(events(stage));
    // A host that reports a compaction only after it happened.
    if (stage === "compactSoon" && !text && events("compacted").length) text = `${code(events("compacted"))} (${w.after})`;
    return text || "—";
  });
  const writes = summary.deltas.writes === "inProcess" ? w.inProcess : summary.detach ? w.yes : w.no;
  return [summary.id, ...cells, w.peer[summary.facts.peer || "workspace"], writes];
}

export async function hostTable(lang = "en") {
  const w = words(lang);
  const rows = (await hostSummaries()).map((summary) => eventsRow(summary, w));
  return table([w.header, w.header.map(() => "---"), ...rows]);
}

export async function hostDeltasTable(lang = "en") {
  const w = words(lang).deltas;
  const rows = (await hostSummaries()).map((summary) => [
    summary.name,
    ...DELTA_COLUMNS.map((key) => {
      const value = summary.deltas[key];
      if (value === undefined) return "";
      const text = w[key][value];
      if (!text) throw new Error(`no ${lang} wording for ${key}=${value}`);
      return text;
    }),
  ]);
  return table([w.header, w.header.map(() => "---"), ...rows]);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const at = process.argv.indexOf("--lang");
  const lang = at > 0 ? process.argv[at + 1] : "en";
  if (process.argv.includes("--json")) console.log(JSON.stringify(await hostSummaries(), null, 2));
  else if (process.argv.includes("--deltas")) console.log(await hostDeltasTable(lang));
  else console.log(await hostTable(lang));
}
