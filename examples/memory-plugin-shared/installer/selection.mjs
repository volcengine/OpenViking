/**
 * Run state (a plain object so tests can inspect it): selected (catalog ids, in the user's order), publicSelected
 * (the names given when trae-cli was rewritten), claudeBins/codexBins (and the *Arg flag values), traecodeCliBin,
 * dshProfile, have, dshDesktopOffered.
 */

import { ALIASES, HARNESSES, MENU_ORDER, harness } from "./catalog.mjs";
import { appendUnique, splitCsv, splitHarnesses } from "./args.mjs";
import { detectHarness } from "./detect.mjs";
import { InstallerExit } from "./errors.mjs";

const TRAE_ALIAS = ALIASES["trae-cli"];
// The order the bash installer listed detected harnesses in.
const DETECTED_ORDER = [
  "claude", "codex", "cursor", "trae", "trae-cn", "opencode", "pi", "dsh", "dsh-desktop", "zcode", "kimicode",
  "codebuddy", "qoder", "antigravity", "copilot", "mcode",
];
// What --harness accepts after the TraeCode rewrite.
const SUPPORTED = new Set([
  "claude", "codex", "cursor", "trae", "trae-cn", "opencode", "pi", "zcode", "kimicode", "codebuddy", "qoder",
  "antigravity", "copilot", "mcode", "dsh", "cli",
]);

const basename = (bin) => String(bin).split(/[\\/]/u).pop().replace(/\.(exe|cmd|bat|com)$/iu, "");

export function isTraecodeBin(bin) {
  return TRAE_ALIAS.bins.includes(basename(bin));
}

export function binLabel(t, kind, bin) {
  if (kind === "claude") return bin === "claude" ? "Claude Code" : `${bin} ${t("(Claude-format)", "（Claude 格式）")}`;
  if (kind === "codex") {
    if (bin === "codex") return "Codex";
    if (TRAE_ALIAS.bins.includes(bin)) return TRAE_ALIAS.label;
    return `${bin} ${t("(Codex-format)", "（Codex 格式）")}`;
  }
  return harness(kind)?.label || kind;
}

export function resolveTraecodeBin(ctx) {
  return TRAE_ALIAS.bins.find((bin) => ctx.hasCli(bin)) || TRAE_ALIAS.defaultBin;
}

export function initialState(ctx, options) {
  const offered = harness("dsh-desktop").os.includes(ctx.platform.os);
  const state = {
    selected: [],
    publicSelected: null,
    claudeBinsArg: options.claudeBins || "",
    codexBinsArg: options.codexBins || "",
    claudeBins: splitCsv(options.claudeBins || "claude"),
    codexBins: splitCsv(options.codexBins || "codex"),
    // The picker's rows; the selection keeps its own lists.
    menuClaudeBins: [],
    menuCodexBins: [],
    traecodeCliBin: "",
    dshProfile: "",
    dshDesktopOffered: offered,
    have: {},
  };
  state.menuClaudeBins = [...state.claudeBins];
  state.menuCodexBins = [...state.codexBins];
  return state;
}

/** `detectFor(spec, {bins})` is the host module's detect or detect.mjs's. */
export function refreshAvailable(ctx, state, detectFor = defaultDetect(ctx)) {
  const have = {};
  for (const spec of HARNESSES) {
    if (spec.id === "dsh-desktop" && !state.dshDesktopOffered) { have[spec.id] = false; continue; }
    const bins = spec.id === "claude" ? state.claudeBins : spec.id === "codex" ? state.codexBins : undefined;
    // claude and codex count only a command on PATH.
    have[spec.id] = spec.perBin ? bins.some((bin) => ctx.hasCli(bin)) : Boolean(detectFor(spec, { bins }).detected);
  }
  have["trae-cli"] = TRAE_ALIAS.bins.some((bin) => ctx.hasCli(bin));
  state.have = have;
  return have;
}

function defaultDetect(ctx) {
  return (spec, opts) => detectHarness(ctx.platform, spec, opts);
}

/** A TraeCode CLI that is present joins the Codex-format commands when nothing was asked for (an uninstall goes by what is installed). */
export function addDetectedTraecodeAlias(ctx, state, options) {
  if (state.codexBinsArg || !state.have["trae-cli"] || options.harness || options.uninstall) return;
  const bin = resolveTraecodeBin(ctx);
  state.codexBins = appendUnique(state.codexBins, [bin]);
  state.menuCodexBins = appendUnique(state.menuCodexBins, [bin]);
}

export function detectedList(state) {
  return DETECTED_ORDER.filter((id) => state.have[id]);
}

/** `--harness trae-cli` is the Codex format with the TraeCode command. */
function normalizeTraeCli(ctx, state) {
  const list = state.selected;
  if (!list.includes("trae-cli")) return;
  const normalized = [];
  for (const id of list) if (id !== "trae-cli" && !normalized.includes(id)) normalized.push(id);
  state.publicSelected = [...list];
  const bin = resolveTraecodeBin(ctx);
  state.traecodeCliBin = bin;
  if (!state.codexBinsArg && !normalized.includes("codex")) {
    state.codexBins = [bin];
    state.menuCodexBins = [bin];
  } else {
    state.codexBins = appendUnique(state.codexBins, [bin]);
    state.menuCodexBins = appendUnique(state.menuCodexBins, [bin]);
  }
  state.selected = normalized.includes("codex") ? normalized : [...normalized, "codex"];
}

/**
 * --harness, else the picker (raw terminal), else a line prompt, else the detected harnesses (claude,codex when
 * none) plus cli. An uninstall offers what `listInstalled()` returns (cli only on request) and never picks by itself.
 */
export async function selectHarnesses(ctx, state, options, listInstalled) {
  const { t } = ctx;
  if (options.harness) {
    state.selected = splitHarnesses(options.harness);
    normalizeTraeCli(ctx, state);
    return;
  }
  if (options.uninstall) {
    if (!ctx.interactive) {
      throw new InstallerExit(2, t("--uninstall needs --harness when nothing can be asked (--yes or no terminal).",
        "--uninstall 在无法询问时（使用 --yes 或没有终端）必须同时指定 --harness。"), { usage: true });
    }
    const installed = await listInstalled();
    if (!installed.length) {
      ctx.info(t("OpenViking is not installed in any AI tool on this computer.", "这台电脑上的 AI 工具都没有安装 OpenViking。"));
      return;
    }
    if (ctx.ui.raw) {
      await pickHarnesses(ctx, state, installed);
      return;
    }
    const ids = [...new Set(installed.map((sel) => sel.publicId))];
    ctx.info(`${t("OpenViking is installed in:", "已安装 OpenViking 的 AI 工具：")} ${ids.join(",")}`);
    const defaults = ids.filter((id) => id !== "cli");
    const reply = await ctx.ui.ask(`${t("AI tools to uninstall from", "要卸载的 AI 工具")} [${defaults.join(",")}]: `);
    state.selected = reply ? splitHarnesses(reply) : defaults;
    normalizeTraeCli(ctx, state);
    return;
  }
  const detected = detectedList(state);
  const defaults = [...(detected.length ? detected : ["claude", "codex"]), "cli"];
  if (ctx.interactive && ctx.ui.raw) {
    await pickHarnesses(ctx, state);
  } else if (ctx.interactive) {
    ctx.info(`${t("Detected AI tools:", "检测到的 AI 工具：")} ${detected.join(",") || "none"}`);
    const reply = await ctx.ui.ask(`${t("AI tools to install", "要安装的 AI 工具")} [${defaults.join(",")}]: `);
    state.selected = reply ? splitHarnesses(reply) : defaults;
  } else {
    state.selected = defaults;
  }
}

export function menuRows(state) {
  const rows = [];
  for (const bin of state.menuClaudeBins) rows.push({ kind: "claude", bin });
  for (const bin of state.menuCodexBins) rows.push({ kind: "codex", bin });
  for (const id of MENU_ORDER) {
    if (id === "claude" || id === "codex") continue;
    if (id === "dsh-desktop" && !state.dshDesktopOffered) continue;
    rows.push({ kind: id, bin: id });
  }
  rows.push({ kind: "add", bin: "" });
  return rows;
}

/** The picker's initial checks for an uninstall; the bins OpenViking is in get a row even when they are not on PATH. */
function installedPreselection(state, installed) {
  const binsOf = (id) => installed.filter((sel) => sel.id === id).map((sel) => sel.bin);
  const picked = {
    claude: binsOf("claude"),
    codex: binsOf("codex"),
    ids: new Set(installed.map((sel) => sel.id).filter((id) => !["claude", "codex", "cli"].includes(id))),
  };
  state.menuClaudeBins = appendUnique(state.menuClaudeBins, picked.claude);
  state.menuCodexBins = appendUnique(state.menuCodexBins, picked.codex);
  return picked;
}

export function preselection(ctx, state) {
  const picked = {
    claude: state.menuClaudeBins.filter((bin) => ctx.hasCli(bin)),
    codex: state.menuCodexBins.filter((bin) => ctx.hasCli(bin)),
    ids: new Set(),
  };
  for (const id of MENU_ORDER) {
    if (id === "claude" || id === "codex" || id === "cli") continue;
    if (state.have[id]) picked.ids.add(id);
  }
  const any = picked.claude.length || picked.codex.length || picked.ids.size;
  picked.ids.add("cli");
  if (!any) {
    picked.claude = [...state.menuClaudeBins];
    picked.codex = [...state.menuCodexBins];
  }
  return picked;
}

export function finishPicked(state, picked) {
  state.claudeBins = state.menuClaudeBins.filter((bin) => picked.claude.includes(bin));
  state.codexBins = state.menuCodexBins.filter((bin) => picked.codex.includes(bin));
  const selected = [];
  for (const id of MENU_ORDER) {
    if (id === "claude" ? state.claudeBins.length : id === "codex" ? state.codexBins.length : picked.ids.has(id)) {
      selected.push(id);
    }
  }
  state.selected = selected;
}

/** `installed`: the Selections OpenViking is in, for an uninstall. */
async function pickHarnesses(ctx, state, installed = null) {
  const { t } = ctx;
  const picked = installed ? installedPreselection(state, installed) : preselection(ctx, state);
  const isChecked = (row) => (row.kind === "claude" ? picked.claude.includes(row.bin)
    : row.kind === "codex" ? picked.codex.includes(row.bin) : picked.ids.has(row.kind));
  const hasNpm = ctx.hasCli("npm");
  const noteFor = (row) => {
    if (installed) {
      return installed.some((sel) => sel.id === row.kind && (!sel.bin || sel.bin === row.bin))
        ? { note: t("(OpenViking installed)", "（已安装 OpenViking）"), noteColor: "green" } : {};
    }
    const detected = row.kind === "claude" || row.kind === "codex" || row.kind === "opencode" || row.kind === "pi"
      ? ctx.hasCli(row.bin)
      : row.kind === "cli" ? ctx.hasCli("ov") : state.have[row.kind];
    if (detected) return { note: t("(detected)", "（已检测到）"), noteColor: "green" };
    if (row.kind === "cli") {
      return hasNpm ? { note: t("(installs from npm)", "（通过 npm 安装）"), noteColor: "cyan" }
        : { note: t("(npm not found)", "（未找到 npm）"), noteColor: "yellow" };
    }
    return { note: t("(not installed)", "（未安装）"), noteColor: "yellow" };
  };
  const toggleIn = (list, bin) => (list.includes(bin) ? list.filter((item) => item !== bin) : [...list, bin]);
  await ctx.ui.checklist({
    title: installed ? t("Select the AI tools to uninstall OpenViking from", "选择要卸载 OpenViking 的 AI 工具")
      : t("Select the AI tools to install for", "选择要安装的 AI 工具"),
    hint: t("(↑/↓ to move, Space to check or uncheck, Enter to confirm)", "（↑/↓ 移动，空格 勾选/取消，回车 确认）"),
    footer: t("a: check all · Enter on +: add another command", "a：全选 · 在 + 上按回车：添加其他命令"),
    rows: () => menuRows(state).map((row) => (row.kind === "add"
      ? { kind: "add", label: t("Other compatible command (advanced)...", "其他兼容命令（高级）…") }
      : { label: binLabel(t, row.kind, row.bin), checked: isChecked(row), ...noteFor(row) })),
    toggle: (index) => {
      const row = menuRows(state)[index];
      if (row.kind === "claude") picked.claude = toggleIn(picked.claude, row.bin);
      else if (row.kind === "codex") picked.codex = toggleIn(picked.codex, row.bin);
      else if (picked.ids.has(row.kind)) picked.ids.delete(row.kind);
      else picked.ids.add(row.kind);
    },
    all: () => {
      picked.claude = [...state.menuClaudeBins];
      picked.codex = [...state.menuCodexBins];
      for (const row of menuRows(state)) if (row.kind !== "add" && row.kind !== "claude" && row.kind !== "codex") picked.ids.add(row.kind);
    },
    add: async () => {
      ctx.heading(t("Add compatible CLI", "新增兼容 CLI"));
      const format = await ctx.ui.menu(t("Choose compatible format:", "选择兼容格式："), 0,
        [t("Claude-format", "Claude 格式"), t("Codex-format", "Codex 格式")],
        { quit: -1, hint: t("↑/↓ move · enter confirm · q cancel", "↑/↓ 移动 · 回车确认 · q 取消") });
      if (format < 0) {
        ctx.warn(t("Skipped adding compatible CLI.", "已跳过新增兼容 CLI。"));
        return null;
      }
      const bin = String((await ctx.ui.ask(t("Command name or path: ", "命令名或路径: "))) ?? "").trim();
      if (!bin) {
        ctx.warn(t("Skipped adding compatible CLI.", "已跳过新增兼容 CLI。"));
        return null;
      }
      const kind = format === 0 ? "claude" : "codex";
      if (kind === "claude") {
        state.menuClaudeBins = appendUnique(state.menuClaudeBins, [bin]);
        picked.claude = appendUnique(picked.claude, [bin]);
        ctx.info(`${t("Added Claude-format CLI:", "已新增 Claude 格式 CLI：")} ${bin}`);
      } else {
        state.menuCodexBins = appendUnique(state.menuCodexBins, [bin]);
        picked.codex = appendUnique(picked.codex, [bin]);
        ctx.info(`${t("Added Codex-format CLI:", "已新增 Codex 格式 CLI：")} ${bin}`);
      }
      return menuRows(state).findIndex((row) => row.kind === kind && row.bin === bin);
    },
    hasSelection: () => picked.claude.length > 0 || picked.codex.length > 0 || picked.ids.size > 0,
  });
  finishPicked(state, picked);
}

/** The npm dsh's profile: the flag, the dsh session's profile, or web. */
export function dshProfileFor(ctx, options) {
  // `desktop` means the Desktop app (selectDshProfile).
  if (options.dshProfile && options.dshProfile !== "desktop") return options.dshProfile;
  // dsh exports the running session's profile to the shells its agent starts.
  const session = ctx.platform.getEnv("DSH_SHELL") === "1" ? ctx.platform.getEnv("DSH_PROFILE") || "" : "";
  return session || harness("dsh").profiles.default;
}

/** `--dsh-profile desktop` selects Desktop in place of dsh. */
export function selectDshProfile(ctx, state, options) {
  const route = (list) => {
    const out = [];
    for (const id of list) {
      const next = id === "dsh" ? "dsh-desktop" : id;
      if (!out.includes(next)) out.push(next);
    }
    return out;
  };
  if (options.dshProfile === "desktop" && state.selected.includes("dsh")) {
    state.selected = route(state.selected);
    if (state.publicSelected) state.publicSelected = route(state.publicSelected);
  }
  if (state.selected.includes("dsh")) state.dshProfile = dshProfileFor(ctx, options);
}

export function validateSelectedHarnesses(ctx, state) {
  let bad = false;
  for (const id of state.selected) {
    if (SUPPORTED.has(id)) continue;
    if (id === "dsh-desktop") {
      // Reached on Linux only (Desktop is offered on macOS and Windows).
      if (!state.dshDesktopOffered) {
        ctx.error(ctx.t(
          "DeepSeek Harness Desktop (dsh-desktop) is installed by this script on macOS and Windows only; it is not available on Linux.",
          "本脚本仅在 macOS 和 Windows 上安装 DeepSeek Harness Desktop（dsh-desktop），Linux 上不可用。",
        ));
        bad = true;
      }
      continue;
    }
    ctx.error(`Unsupported harness: ${id}`);
    bad = true;
  }
  if (bad) throw new InstallerExit(2, "", { quiet: true });
}

export async function selectCompatibleBins(ctx, state) {
  if (!ctx.interactive || ctx.ui.raw) return;
  const { t } = ctx;
  if (state.selected.includes("claude") && !state.claudeBinsArg) {
    const reply = await ctx.ui.ask(`${t("Extra Claude-format CLI commands, comma-separated (e.g. seed)", "额外 Claude 格式 CLI 命令，逗号分隔（如 seed）")} [${t("none", "无")}]: `);
    if (reply) {
      state.claudeBins = appendUnique(state.claudeBins, splitCsv(reply));
      ctx.info(`${t("Claude-format commands:", "Claude 格式命令：")} ${state.claudeBins.join(" ")}`);
    }
  }
  if (state.selected.includes("codex") && !state.codexBinsArg) {
    const reply = await ctx.ui.ask(`${t("Extra Codex-format CLI commands, comma-separated (e.g. traex)", "额外 Codex 格式 CLI 命令，逗号分隔（如 traex）")} [${t("none", "无")}]: `);
    if (reply) {
      state.codexBins = appendUnique(state.codexBins, splitCsv(reply));
      ctx.info(`${t("Codex-format commands:", "Codex 格式命令：")} ${state.codexBins.join(" ")}`);
    }
  }
}

export function validateSelectedBins(ctx, state) {
  const { t } = ctx;
  const has = (id) => state.selected.includes(id);
  let ok = false;
  if (has("claude")) {
    for (const bin of state.claudeBins) {
      if (ctx.hasCli(bin)) ok = true;
      else ctx.warn(`${t("Selected Claude-format CLI not found in PATH:", "已选择的 Claude 格式 CLI 不在 PATH 中：")} ${bin}`);
    }
  }
  if (has("codex")) {
    for (const bin of state.codexBins) {
      if (ctx.hasCli(bin)) ok = true;
      else ctx.warn(`${t("Selected Codex-format CLI not found in PATH:", "已选择的 Codex 格式 CLI 不在 PATH 中：")} ${bin}`);
    }
  }
  if (has("opencode") && ctx.hasCli("opencode")) ok = true;
  if (has("pi") && ctx.hasCli("pi")) ok = true;
  if (has("dsh") && state.have.dsh) ok = true;
  // Without its dsh command, Desktop still gets the steps for its Plugins page.
  if (has("dsh-desktop") || has("cli")) ok = true;
  // Hosts set up from OpenViking home may be configured before the app itself,
  // so a CLI on PATH is not required for them.
  if (state.selected.some((id) => harness(id)?.integrationDir)) ok = true;
  if (!ok) {
    ctx.error(t("No selected compatible CLI command was found in PATH.", "未在 PATH 中找到任何已选择的兼容 CLI 命令。"));
    throw new InstallerExit(2, "", { quiet: true });
  }
}

/** One Selection per thing to install, in install order; perBin harnesses get one per command. */
export function buildSelections(ctx, state, resolvePaths) {
  const out = [];
  for (const spec of HARNESSES) {
    if (!state.selected.includes(spec.id)) continue;
    const paths = resolvePaths(spec);
    if (spec.perBin) {
      const bins = spec.id === "claude" ? state.claudeBins : state.codexBins;
      for (const bin of bins) {
        const publicId = spec.id === "codex" && isTraecodeBin(bin) ? "trae-cli" : spec.id;
        out.push({ id: spec.id, publicId, spec, bin, label: binLabel(ctx.t, spec.id, bin), paths });
      }
    } else {
      out.push({ id: spec.id, publicId: spec.id, spec, bin: null, label: spec.label, paths });
    }
  }
  return out;
}

const customBinsFile = (ctx) => ctx.platform.path.join(ctx.paths.agentIntegrations, "custom-commands.json");

/** Records a command only the user can name, so that a later uninstall knows it still has the plugin. */
export function recordCustomBin(ctx, { id, publicId, bin }) {
  if (bin === id || publicId !== id) return;
  const recorded = ctx.readJson(customBinsFile(ctx));
  ctx.writeJson(customBinsFile(ctx), { ...recorded, [id]: appendUnique(recorded[id] || [], [bin]) });
}

/**
 * Everything OpenViking could be installed in here: every harness of this OS, with the commands named in this run,
 * the default ones and the recorded ones still on this computer.
 */
export function everySelection(ctx, state, resolvePaths) {
  const recorded = ctx.readJson(customBinsFile(ctx));
  // `claude` and /opt/bin/claude are one install, and so are TraeCode CLI's names.
  const nameOf = (bin) => (isTraecodeBin(bin) ? TRAE_ALIAS.defaultBin : basename(bin));
  const binsOf = (id, named, defaults) => {
    const bins = appendUnique([], named);
    for (const bin of [...defaults, ...(recorded[id] || []).filter((name) => ctx.hasCli(name))]) {
      if (!bins.some((have) => nameOf(have) === nameOf(bin))) bins.push(bin);
    }
    return bins;
  };
  return buildSelections(ctx, {
    selected: HARNESSES.filter((spec) => spec.os.includes(ctx.platform.os)).map((spec) => spec.id),
    // The menu lists keep what the picker unticked.
    claudeBins: binsOf("claude", [...state.menuClaudeBins, ...state.claudeBins], ["claude"]),
    codexBins: binsOf("codex", [...state.menuCodexBins, ...state.codexBins], ["codex", resolveTraecodeBin(ctx)]),
  }, resolvePaths);
}

export function publicNames(state) {
  return state.publicSelected || state.selected;
}
