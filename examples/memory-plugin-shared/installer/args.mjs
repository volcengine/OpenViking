// Arguments come from argv, then OPENVIKING_INSTALL_ARGV: the Windows launcher passes them as a JSON array
// because PowerShell 5.1 drops empty strings and strips embedded quotes from a native command line.

import { FLAGS, UNSET, flagFor } from "./catalog.mjs";
import { InstallerExit } from "./errors.mjs";
import { INSTALLER_VERSION } from "./version.mjs";

// The other catalog FLAGS env names exist for `irm | iex` on Windows, where no flag can be passed; on POSIX
// OPENVIKING_URL and OPENVIKING_API_KEY already mean a key the agents read, so they act as flags on win32 only.
const POSIX_FLAG_ENV = new Set([
  "OPENVIKING_CLAUDE_BINS", "OPENVIKING_CLAUDE_BIN", "OPENVIKING_CODEX_BINS", "OPENVIKING_CODEX_BIN",
  "OPENVIKING_DSH_PROFILE",
]);

export function defaultOptions() {
  return {
    harness: "",
    claudeBins: "",
    codexBins: "",
    dshProfile: "",
    dist: "",
    lang: "",
    source: "",
    url: "",
    apiKey: UNSET,
    account: UNSET,
    user: UNSET,
    statusline: "",
    uninstall: false,
    yes: false,
    help: false,
    installNode: false,
  };
}

export function collectArgv(argv, json) {
  if (json === undefined || json === "") return [...argv];
  let extra;
  try {
    extra = JSON.parse(json);
  } catch {
    throw new InstallerExit(2, "OPENVIKING_INSTALL_ARGV is not a JSON array of strings.");
  }
  if (!Array.isArray(extra) || extra.some((item) => typeof item !== "string")) {
    throw new InstallerExit(2, "OPENVIKING_INSTALL_ARGV is not a JSON array of strings.");
  }
  return [...argv, ...extra];
}

/** `--help` prints usage at once; an unknown argument exits 2. */
export function parseArgs(argv, platform) {
  const options = defaultOptions();
  const given = new Set();
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    const flag = flagFor(token);
    if (!flag) {
      throw new InstallerExit(2, `Unknown argument: ${token}`, { usage: true });
    }
    if (flag.takes === "value") {
      // A missing value has always exited 1, unlike an unknown flag.
      if (i + 1 >= argv.length) throw new InstallerExit(1, `${token} requires a value`);
      i += 1;
      options[flag.key] = argv[i];
    } else {
      options[flag.key] = flag.value;
    }
    given.add(flag.key);
    if (flag.key === "help") return { options };
  }
  applyEnv(options, given, platform);
  return { options };
}

function applyEnv(options, given, platform) {
  for (const flag of FLAGS) {
    if (given.has(flag.key) || !flag.env || flag.key === "lang") continue;
    for (const name of flag.env) {
      if (!platform.isWindows && !POSIX_FLAG_ENV.has(name)) continue;
      const value = platform.getEnv(name);
      if (value === undefined || value === "") continue;
      if (flag.takes === "none") {
        // OPENVIKING_YES=1 / OPENVIKING_INSTALL_NODE=1; 0 means no.
        if (value !== "0") options[flag.key] = flag.value;
      } else {
        options[flag.key] = value;
      }
      break;
    }
  }
}

/** An http or https URL that new URL() can read; the value itself is saved as given. */
export function isServerUrl(value) {
  try {
    return ["http:", "https:"].includes(new URL(value).protocol);
  } catch {
    return false;
  }
}

/**
 * The key travels as an HTTP header value, which takes printable ASCII only: a full-width or CJK character made the
 * request fail before it was sent, reported as an unreachable server. Empty means no key.
 */
export function isSendableApiKey(value) {
  return /^[\x20-\x7e]*$/u.test(String(value));
}

/** The text that refuses an API key `isSendableApiKey` rejects; `name` is the flag or env name, or "" at the prompt. */
export function apiKeyProblem(t, name = "") {
  return name
    ? t(`Invalid ${name}: the API key contains characters other than printable ASCII (such as full-width or CJK characters), which cannot be sent in a request header. Copy the key again.`,
      `${name} 无效：API key 含有可打印 ASCII 以外的字符（例如全角或中文字符），无法放进请求头发送。请重新复制密钥。`)
    : t("The API key contains characters other than printable ASCII (such as full-width or CJK characters), which cannot be sent in a request header. Copy the key again.",
      "API key 含有可打印 ASCII 以外的字符（例如全角或中文字符），无法放进请求头发送。请重新复制密钥。");
}

/** A server URL or API key that cannot be used is a usage error, like an unknown argument. `argv` tells a flag from the env name. */
export function checkConnectionArgs(options, argv, t) {
  if (options.apiKey !== UNSET && !isSendableApiKey(options.apiKey)) {
    throw new InstallerExit(2, apiKeyProblem(t, argv.includes("--api-key") ? "--api-key" : "OPENVIKING_API_KEY"), { usage: true });
  }
  if (options.url && !isServerUrl(options.url)) {
    const name = argv.includes("--url") ? "--url" : "OPENVIKING_URL";
    throw new InstallerExit(2, t(
      `Invalid ${name}: ${options.url} (expected an http:// or https:// URL, such as http://127.0.0.1:1933)`,
      `${name} 无效：${options.url}（需要 http:// 或 https:// 开头的地址，例如 http://127.0.0.1:1933）`,
    ), { usage: true });
  }
}

export function splitCsv(value) {
  return String(value ?? "").split(",").map((item) => item.trim()).filter(Boolean);
}

export function splitHarnesses(value) {
  return splitCsv(value).map((item) => item.toLowerCase());
}

export function appendUnique(list, extra) {
  const out = [];
  for (const item of [...list, ...extra]) {
    if (item && !out.includes(item)) out.push(item);
  }
  return out;
}

export function usage({ isWindows = false } = {}) {
  const name = isWindows ? "install.ps1" : "install.sh";
  const lines = [
    `Usage: ${name} [options]`,
    "",
    "Options:",
    "  --harness LIST     Comma-separated harnesses: claude, codex, cursor, trae, trae-cn, trae-cli, zcode, kimicode, codebuddy, qoder, antigravity, copilot, opencode, pi, dsh, dsh-desktop, cli.",
    "                     Use trae-cli for TraeCode CLI 2.0 (installed through its Codex-compatible plugin format).",
    "                     dsh is the dsh CLI from npm; dsh-desktop is DeepSeek Harness Desktop (macOS and Windows).",
    "                     cli is the OpenViking CLI (ov), installed from npm. Without --harness: the detected ones and cli.",
    "  --claude-bin LIST  Comma-separated Claude-format CLI commands (default: claude).",
    "  --codex-bin LIST   Comma-separated Codex-format CLI commands (default: codex).",
    "  --dsh-profile NAME DeepSeek Harness profile to install into (default: web). desktop selects dsh-desktop instead.",
    "  --lang LANG        en | zh (default: asked first, with the system locale preselected;",
    "                     with --yes or no terminal, the system locale).",
    "  --source MODE      Advanced: archive (the OpenViking release) | dev (this checkout's plugins).",
    "                     Default: dev when run from a repository checkout, archive otherwise.",
    "  --dist CHANNEL     Ignored; kept so older commands keep working.",
    "  --url URL          OpenViking server base URL.",
    "  --api-key KEY      OpenViking API key. Pass '' for unauthenticated local mode.",
    "  --account ID       Optional OpenViking account.",
    "  --user ID          Optional OpenViking user.",
    "  --statusline       Register the Claude Code statusline without asking.",
    "  --no-statusline    Skip the statusline prompt.",
    "  --uninstall        Remove the Cursor, TRAE, TRAE CN, ZCode, Kimi Code, CodeBuddy Code, Qoder CLI, Antigravity and GitHub Copilot integrations,",
    "                     plus any legacy TraeCode CLI hook config. Claude Code, Codex, OpenCode,",
    "                     pi, dsh and dsh-desktop are removed with the commands the install prints at the end.",
    "  --yes, -y          Ask nothing: use defaults and install without asking for confirmation.",
  ];
  if (isWindows) {
    lines.push("  --install-node     Install Node.js without asking when it is missing or too old.");
  }
  lines.push(
    "",
    "Environment:",
    "  OPENVIKING_HOME                       Installer home (default: ~/.openviking).",
    "  OPENVIKING_CLI_CONFIG_FILE            Connection file to write (default: ovcli.conf in OPENVIKING_HOME).",
    "  OPENVIKING_LANG                       Same as --lang.",
    "  OPENVIKING_CLAUDE_BINS                Same as --claude-bin.",
    "  OPENVIKING_CODEX_BINS                 Same as --codex-bin.",
    "  OPENVIKING_DSH_PROFILE                Same as --dsh-profile.",
  );
  if (isWindows) {
    lines.push(
      "  OPENVIKING_HARNESS                    Same as --harness.",
      "  OPENVIKING_URL                        Same as --url.",
      "  OPENVIKING_API_KEY                    Same as --api-key.",
      "  OPENVIKING_YES                        1: same as --yes.",
      "  OPENVIKING_INSTALL_NODE               1: same as --install-node.",
      "  OPENVIKING_DSH_DESKTOP_CLI            The dsh command inside DeepSeek Harness Desktop to use for dsh-desktop.",
    );
  } else {
    lines.push(
      "  OPENVIKING_DSH_DESKTOP_CLI            The dsh command inside DeepSeek Harness.app to use for dsh-desktop",
      "                                        (default: found under /Applications, ~/Applications or on PATH).",
    );
  }
  lines.push(
    "  DSH_HOME                              DeepSeek Harness home holding Desktop's profile (default: ~/.dsh).",
    "  COPILOT_HOME                          GitHub Copilot home for copilot (default: ~/.copilot).",
    "  OPENVIKING_DOWNLOAD_BASE              Download locations, separated by spaces; the first to answer is used",
    "                                        (default: https://docs.openviking.net/dl https://docs.openviking.ai/dl).",
    "                                        OPENVIKING_TOS_BASE is read as well.",
    "  OPENVIKING_MARKETPLACE_ARCHIVE_URL    Plugin bundle to install instead of the release's; not checksum-verified.",
    "  OPENVIKING_CLAUDE_MARKETPLACE_URL     Claude Code URL marketplace to register.",
    "  OPENVIKING_CODEX_TOS_GIT_URL          Codex git marketplace to register.",
    "  OPENVIKING_INSTALL_SITE               Site the version check asks which release to install (default: https://openviking.ai).",
    "  OPENVIKING_SKIP_VERSION_CHECK         Any value but 0 skips the version check; the latest release is installed.",
    "  OPENVIKING_INSTALLER_REEXEC           0 runs this copy even when it is not a release build.",
  );
  // install.ps1 users have no script to read a version from.
  if (isWindows) lines.push("", `Installer version: ${INSTALLER_VERSION}`);
  return `${lines.join("\n")}\n`;
}
