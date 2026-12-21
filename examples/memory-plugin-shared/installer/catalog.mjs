/**
 * Path templates (platform.resolvePath): `{home}`, `{ovHome}`, `{appData}`, `{localAppData}` (win32 only),
 * `$NAME` for an env var, a list for "first that resolves", an object keyed by OS (`win32`, `darwin`, `linux`, `all`).
 */

export const PLUGIN_NAME = "openviking-memory";
export const DEFAULT_MARKETPLACE_NAME = "openviking";
export const LEGACY_MARKETPLACE_NAME = "openviking-plugins-local";
export const DSH_PACKAGE = "@openviking/dsh-memory-plugin";
export const CLI_PACKAGE = "@openviking/cli";
export const ARCHIVE_MARKER = ".openviking-archive-source";
export const UNSET = "__OPENVIKING_UNSET__";
export const DEFAULT_DOWNLOAD_BASES = ["https://docs.openviking.net/dl", "https://docs.openviking.ai/dl"];
export const DEFAULT_INSTALL_SITE = "https://openviking.ai";
export const DEFAULT_SERVER_URL = "http://127.0.0.1:1933";
export const SERVICE_URLS = Object.freeze({
  volcengine: "https://api.vikingdb.cn-beijing.volces.com/openviking",
  byteplus: "https://api.vikingdb.ap-southeast-1.bytepluses.com/openviking",
});
export const HOST_SKILLS = Object.freeze([
  "openviking-memory", "openviking-skills", "ov-experience-memory", "openviking-rule-search", "ov-memory-doctor",
]);
export const BUNDLE_DIR = "memory-plugin-marketplace";

export const VERSION_FLOORS = Object.freeze({
  // The hook runtime's floor (global fetch). Windows asks for 22: 20 is end of life, and the launcher installs a current LTS.
  node: { posix: "18.0.0", win32: "22.0.0" },
  // pi's own floor.
  piNode: "22.19.0",
  // First Claude Code release with the `archive` plugin source.
  claudeArchiveSource: "2.1.224",
  // The Qoder CLI release the hook `args` form was verified on; Qoder's changelog gives no first version.
  qoderHookArgs: "1.1.88",
});

/** `env`: env vars read when the flag is absent, first set wins. */
export const FLAGS = Object.freeze([
  { names: ["--harness"], takes: "value", key: "harness", env: ["OPENVIKING_HARNESS"] },
  { names: ["--claude-bin", "--claude-bins"], takes: "value", key: "claudeBins", env: ["OPENVIKING_CLAUDE_BINS", "OPENVIKING_CLAUDE_BIN"] },
  { names: ["--codex-bin", "--codex-bins"], takes: "value", key: "codexBins", env: ["OPENVIKING_CODEX_BINS", "OPENVIKING_CODEX_BIN"] },
  { names: ["--dsh-profile"], takes: "value", key: "dshProfile", env: ["OPENVIKING_DSH_PROFILE"] },
  { names: ["--dist"], takes: "value", key: "dist" },
  { names: ["--lang"], takes: "value", key: "lang", env: ["OPENVIKING_LANG"] },
  { names: ["--source"], takes: "value", key: "source" },
  { names: ["--url"], takes: "value", key: "url", env: ["OPENVIKING_URL"] },
  // An empty value is meaningful ("no key"); absence is UNSET.
  { names: ["--api-key"], takes: "value", key: "apiKey", env: ["OPENVIKING_API_KEY"], unset: UNSET },
  { names: ["--account"], takes: "value", key: "account", unset: UNSET },
  { names: ["--user"], takes: "value", key: "user", unset: UNSET },
  { names: ["--statusline"], takes: "none", key: "statusline", value: "yes" },
  { names: ["--no-statusline"], takes: "none", key: "statusline", value: "no" },
  { names: ["--uninstall"], takes: "none", key: "uninstall", value: true },
  { names: ["--yes", "-y"], takes: "none", key: "yes", value: true, env: ["OPENVIKING_YES"] },
  { names: ["--help", "-h"], takes: "none", key: "help", value: true },
  // Windows launcher only (install.ps1): install Node without asking.
  { names: ["--install-node"], takes: "none", key: "installNode", value: true, env: ["OPENVIKING_INSTALL_NODE"], launcherOnly: true },
]);

/**
 * One entry per harness id, in install order.
 *  - module: file under installer/hosts/; perBin: installed once per Claude-/Codex-format command
 *  - uninstall: "installer" when --uninstall removes it, else "printed"
 *  - bundle: needs the plugin bundle ("fallback": only when its remote source fails)
 *  - detect: `commands` on PATH (perBin harnesses use the selected bins), `dirs` per-OS path specs; any hit counts
 *  - cli.known: install locations searched after PATH (templates, one `*` segment allowed)
 */
export const HARNESSES = Object.freeze([
  {
    id: "claude", label: "Claude Code", module: "claude", os: ["darwin", "linux", "win32"], menuOrder: 0,
    perBin: true, uninstall: "printed", bundle: "fallback", sharedRuntime: false, integrationDir: null,
    detect: { commands: ["claude"] },
    // The native installer's claude.exe (https://code.claude.com/docs/en/setup).
    cli: { names: ["claude"], known: { win32: ["{home}/.local/bin/claude.exe"] } },
    paths: {
      configDir: ["$CLAUDE_CONFIG_DIR", "{home}/.claude"],
      settings: ["$CLAUDE_CONFIG_DIR/settings.json", "{home}/.claude/settings.json"],
      knownMarketplaces: ["$CLAUDE_CONFIG_DIR/plugins/known_marketplaces.json", "{home}/.claude/plugins/known_marketplaces.json"],
      installedPlugins: ["$CLAUDE_CONFIG_DIR/plugins/installed_plugins.json", "{home}/.claude/plugins/installed_plugins.json"],
    },
  },
  {
    id: "codex", label: "Codex", module: "codex", os: ["darwin", "linux", "win32"], menuOrder: 1,
    perBin: true, uninstall: "printed", bundle: "fallback", sharedRuntime: false, integrationDir: null,
    detect: { commands: ["codex"] },
    // The Codex app bundles its own codex.exe per build.
    cli: { names: ["codex"], known: { win32: ["{localAppData}/OpenAI/Codex/bin/*/codex.exe"] } },
    paths: {
      home: ["$CODEX_HOME", "{home}/.codex"],
      config: ["$CODEX_CONFIG_FILE", "$CODEX_HOME/config.toml", "{home}/.codex/config.toml"],
      // Legacy TraeCode CLI hooks a Codex-format install migrates away from.
      traeHome: ["$TRAE_HOME", "{home}/.trae"],
      traeCliHome: ["$TRAECLI_HOME", "$TRAE_HOME/cli", "{home}/.trae/cli"],
    },
  },
  {
    id: "cursor", label: "Cursor", module: "cursor", os: ["darwin", "linux", "win32"], menuOrder: 6,
    perBin: false, uninstall: "installer", bundle: true, sharedRuntime: true, integrationDir: "cursor",
    detect: {
      commands: ["cursor", "cursor-agent"],
      dirs: { darwin: ["/Applications/Cursor.app", "{home}/.cursor"], linux: ["{home}/.cursor"],
        win32: ["{localAppData}/Programs/cursor", "{home}/.cursor"] },
    },
    cli: { names: ["cursor-agent", "cursor"], known: {} },
    paths: {
      hooks: "{home}/.cursor/hooks.json",
      mcp: "{home}/.cursor/mcp.json",
      rules: "{home}/.cursor/rules",
      skills: "{home}/.cursor/skills",
      installedClaudePlugins: "{home}/.claude/plugins/installed_plugins.json",
    },
  },
  {
    id: "trae", label: "TRAE", module: "trae", os: ["darwin", "linux", "win32"], menuOrder: 7,
    perBin: false, uninstall: "installer", bundle: true, sharedRuntime: true, integrationDir: "trae",
    detect: {
      dirs: { darwin: ["/Applications/Trae.app", "/Applications/TRAE.app", "{home}/.trae"], linux: ["{home}/.trae"],
        win32: ["{localAppData}/Programs/Trae", "{localAppData}/Programs/TRAE", "{appData}/Trae", "{home}/.trae"] },
    },
    cli: { names: [], known: {} },
    paths: {
      hooks: "{home}/.trae/hooks.json",
      // win32 uses the VS Code-style user directory under %APPDATA%.
      mcp: { darwin: "{home}/Library/Application Support/Trae/User/mcp.json", linux: "{home}/.trae/mcp.json", win32: "{appData}/Trae/User/mcp.json" },
      skills: "{home}/.trae/skills",
    },
  },
  {
    id: "trae-cn", label: "TRAE CN", module: "trae", os: ["darwin", "linux", "win32"], menuOrder: 8,
    perBin: false, uninstall: "installer", bundle: true, sharedRuntime: true, integrationDir: "trae-cn",
    detect: {
      dirs: { darwin: ["/Applications/Trae CN.app", "/Applications/TRAE SOLO CN.app", "{home}/.trae-cn"], linux: ["{home}/.trae-cn"],
        win32: ["{localAppData}/Programs/Trae CN", "{appData}/Trae CN", "{home}/.trae-cn"] },
    },
    cli: { names: [], known: {} },
    paths: {
      hooks: "{home}/.trae-cn/hooks.json",
      mcp: { darwin: "{home}/Library/Application Support/Trae CN/User/mcp.json", linux: "{home}/.trae-cn/mcp.json", win32: "{appData}/Trae CN/User/mcp.json" },
      skills: "{home}/.trae-cn/skills",
    },
  },
  {
    id: "zcode", label: "ZCode", module: "zcode", os: ["darwin", "linux", "win32"], menuOrder: 9,
    perBin: false, uninstall: "installer", bundle: true, sharedRuntime: true, integrationDir: "zcode",
    detect: { commands: ["zcode"], dirs: { all: ["{home}/.zcode"] } },
    cli: { names: ["zcode"], known: {} },
    paths: {
      hooks: "{home}/.zcode/hooks.json",
      mcp: "{home}/.zcode/mcp.json",
      config: "{home}/.zcode/cli/config.json",
      skills: "{home}/.zcode/skills",
    },
  },
  {
    id: "copilot", label: "GitHub Copilot", module: "copilot", os: ["darwin", "linux", "win32"], menuOrder: 14,
    perBin: false, uninstall: "installer", bundle: true, sharedRuntime: true, integrationDir: "copilot",
    // Not `copilot` on PATH: the AWS Copilot CLI has the same name.
    detect: { dirs: { all: [["$COPILOT_HOME", "{home}/.copilot"]] } },
    cli: { names: [], known: {} },
    paths: {
      home: ["$COPILOT_HOME", "{home}/.copilot"],
      hooks: ["$COPILOT_HOME/hooks/openviking-copilot.json", "{home}/.copilot/hooks/openviking-copilot.json"],
      mcp: ["$COPILOT_HOME/mcp-config.json", "{home}/.copilot/mcp-config.json"],
      skills: ["$COPILOT_HOME/skills", "{home}/.copilot/skills"],
    },
  },
  {
    id: "mcode", label: "MiniMax Code", module: "mcode", os: ["darwin", "linux", "win32"], menuOrder: 15,
    perBin: false, uninstall: "installer", bundle: true, sharedRuntime: true, integrationDir: "mcode",
    detect: { commands: ["mcode"], dirs: { all: [["$MINIMAX_DATA_DIR", "{home}/.minimax"]] } },
    cli: { names: ["mcode"], known: {} },
    paths: {
      home: ["$MINIMAX_DATA_DIR", "{home}/.minimax"],
      hooks: ["$MINIMAX_DATA_DIR/hooks.json", "{home}/.minimax/hooks.json"],
      mcp: ["$MINIMAX_DATA_DIR/mcp.json", "{home}/.minimax/mcp.json"],
      skills: ["$MINIMAX_DATA_DIR/skills", "{home}/.minimax/skills"],
    },
  },
  {
    id: "kilo", label: "Kilo Code", module: "kilo", os: ["darwin", "linux", "win32"], menuOrder: 16,
    perBin: false, uninstall: "installer", bundle: true, sharedRuntime: true, integrationDir: "kilo",
    detect: { commands: ["kilo"], dirs: { all: [["$XDG_CONFIG_HOME/kilo", "{home}/.config/kilo"]] } },
    cli: { names: ["kilo"], known: {} },
    paths: {
      loader: ["$XDG_CONFIG_HOME/kilo/plugin/openviking.js", "{home}/.config/kilo/plugin/openviking.js"],
      skills: ["$XDG_CONFIG_HOME/kilo/skills", "{home}/.config/kilo/skills"],
    },
  },
  {
    id: "kimicode", label: "Kimi Code", module: "kimicode", os: ["darwin", "linux", "win32"], menuOrder: 10,
    perBin: false, uninstall: "installer", bundle: true, sharedRuntime: false, integrationDir: "kimicode",
    // Detection looks at ~/.kimi-code, not KIMI_CODE_HOME.
    detect: { commands: ["kimi"], dirs: { all: ["{home}/.kimi-code"] } },
    cli: { names: ["kimi"], known: {} },
    paths: {
      home: ["$KIMI_CODE_HOME", "{home}/.kimi-code"],
      plugins: ["$KIMI_CODE_HOME/plugins", "{home}/.kimi-code/plugins"],
    },
  },
  {
    id: "codebuddy", label: "CodeBuddy Code", module: "codebuddy", os: ["darwin", "linux", "win32"], menuOrder: 11,
    perBin: false, uninstall: "installer", bundle: true, sharedRuntime: false, integrationDir: "codebuddy",
    detect: { commands: ["codebuddy"], dirs: { all: ["{home}/.codebuddy"] } },
    cli: { names: ["codebuddy"], known: {}, subcommand: "plugin" },
    paths: { home: "{home}/.codebuddy", plugins: "{home}/.codebuddy/plugins" },
  },
  {
    id: "qoder", label: "Qoder CLI", module: "qoder", os: ["darwin", "linux", "win32"], menuOrder: 12,
    perBin: false, uninstall: "installer", bundle: true, sharedRuntime: false, integrationDir: "qoder",
    // Not ~/.qoder: the Qoder IDE creates it too.
    detect: { commands: ["qodercli", "qoderclicn"] },
    // Every build on PATH gets the plugin; the native exe is where
    // https://qoder.com/install.ps1 puts it.
    cli: { names: ["qodercli", "qoderclicn"], known: { win32: ["{home}/.qoder/bin/qodercli/qodercli.exe"] }, subcommand: "plugins" },
    paths: {
      homes: { qodercli: ["$QODER_CONFIG_DIR", "{home}/.qoder"], qoderclicn: ["$QODERCN_CONFIG_DIR", "{home}/.qoder-cn"] },
    },
  },
  {
    id: "antigravity", label: "Antigravity", module: "antigravity", os: ["darwin", "linux", "win32"], menuOrder: 13,
    perBin: false, uninstall: "installer", bundle: true, sharedRuntime: true, integrationDir: "antigravity",
    detect: { commands: ["agy"], dirs: { all: ["{home}/.gemini/config"] } },
    // agy's own installer location (https://antigravity.google/cli/install.ps1).
    cli: { names: ["agy"], known: { win32: ["{localAppData}/agy/bin/agy.exe"] } },
    paths: {
      config: "{home}/.gemini/config",
      plugin: "{home}/.gemini/config/plugins/openviking-memory",
      userMcp: "{home}/.gemini/config/mcp_config.json",
    },
  },
  {
    id: "opencode", label: "OpenCode", module: "opencode", os: ["darwin", "linux", "win32"], menuOrder: 2,
    perBin: false, uninstall: "printed", bundle: true, sharedRuntime: false, integrationDir: null,
    detect: { commands: ["opencode"] },
    cli: { names: ["opencode"], known: {} },
    // The installer and the doctor use ~/.config/opencode on every OS.
    paths: {
      configDir: "{home}/.config/opencode",
      plugin: "{home}/.config/opencode/plugins/openviking",
      wrapper: "{home}/.config/opencode/plugins/openviking.js",
      configJson: "{home}/.config/opencode/opencode.json",
      configJsonc: "{home}/.config/opencode/opencode.jsonc",
    },
  },
  {
    id: "pi", label: "pi", module: "pi", os: ["darwin", "linux", "win32"], menuOrder: 3,
    perBin: false, uninstall: "printed", bundle: true, sharedRuntime: false, integrationDir: null,
    detect: { commands: ["pi"] },
    cli: { names: ["pi"], known: {} },
    paths: { extension: "{home}/.pi/agent/extensions/openviking" },
  },
  {
    id: "dsh", label: "DeepSeek Harness", module: "dsh", os: ["darwin", "linux", "win32"], menuOrder: 4,
    perBin: false, uninstall: "printed", bundle: false, sharedRuntime: false, integrationDir: null,
    // A dsh that is Desktop's own launcher is not the npm CLI.
    detect: { commands: ["dsh"], excludeSuffixes: {
      darwin: [".app/Contents/Resources/runtime/cli/bin/dsh"],
      linux: [".app/Contents/Resources/runtime/cli/bin/dsh"],
      win32: ["\\resources\\runtime\\cli\\bin\\dsh.cmd"],
    } },
    cli: { names: ["dsh"], known: {} },
    paths: { home: ["$DSH_HOME", "{home}/.dsh"] },
    profiles: { default: "web", desktopAlias: "desktop" },
  },
  {
    id: "dsh-desktop", label: "DeepSeek Harness Desktop", module: "dsh", os: ["darwin", "win32"], menuOrder: 5,
    perBin: false, uninstall: "printed", bundle: false, sharedRuntime: false, integrationDir: null,
    // Detected by its launcher (cli.known / cli.env) or an initialized Desktop profile.
    detect: { dirs: { all: [["$DSH_HOME/profiles/desktop", "{home}/.dsh/profiles/desktop"]] } },
    cli: {
      names: [],
      env: "OPENVIKING_DSH_DESKTOP_CLI",
      known: {
        darwin: [
          "/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh",
          "{home}/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh",
        ],
        win32: ["{localAppData}/Programs/DeepSeek Harness/resources/runtime/cli/bin/dsh.cmd"],
      },
    },
    paths: { home: ["$DSH_HOME", "{home}/.dsh"], profile: ["$DSH_HOME/profiles/desktop", "{home}/.dsh/profiles/desktop"] },
    quitWaitSeconds: 20,
  },
  {
    id: "cli", label: "CLI (ov)", module: "cli", os: ["darwin", "linux", "win32"], menuOrder: 17,
    perBin: false, uninstall: "printed", bundle: false, sharedRuntime: false, integrationDir: null,
    detect: {},
    cli: { names: ["npm"], known: {} },
    // @openviking/cli publishes no win32-arm64 build.
    archs: { win32: ["x64"] },
    paths: {
      // Hard-coded to HOME, not OPENVIKING_HOME.
      settings: "{home}/.openviking/ovcli.settings.conf",
      // npm's own default prefix on Windows, which the Node.js MSI puts on the user PATH;
      // ~\.local is never on PATH there.
      fallbackPrefix: { win32: "{appData}/npm", all: "{home}/.local" },
    },
  },
]);

// trae-cli: TraeCode CLI 2.0 installs through the Codex plugin format.
export const ALIASES = Object.freeze({
  "trae-cli": { harness: "codex", bins: ["trae-cli", "traecli", "traex"], defaultBin: "trae-cli", label: "TraeCode CLI 2.0" },
});

/** Harness ids --uninstall removes, including the legacy TraeCode hooks. */
export const UNINSTALL_IDS = Object.freeze([
  "cursor", "trae", "trae-cn", "trae-cli", "zcode", "kimicode", "codebuddy", "qoder", "antigravity", "copilot", "mcode", "kilo",
]);

export const MENU_ORDER = Object.freeze([...HARNESSES].sort((a, b) => a.menuOrder - b.menuOrder).map((h) => h.id));

const BY_ID = new Map(HARNESSES.map((h) => [h.id, h]));

/** The catalog entry for a harness id, or null. Aliases are not resolved here. */
export function harness(id) {
  return BY_ID.get(id) || null;
}

export function flagFor(token) {
  return FLAGS.find((flag) => flag.names.includes(token)) || null;
}
