/**
 * The bundle runs in-process, so nothing but `dsh plugin add` is written, and `dsh plugin rm` undoes it.
 * Windows: Desktop keeps running in the tray when its window closes, so it is quit from the tray icon, and a
 * running Desktop is found with Win32_Process.
 */

import { createHash } from "node:crypto";
import fs from "node:fs";

import { powershellArg } from "../../lib/install/registrations.mjs";
import { DSH_PACKAGE, harness } from "../catalog.mjs";
import { detectHarness } from "../detect.mjs";
import { syncSharedRuntime } from "../steps/agent-integration.mjs";
import { planRemoval } from "../steps/uninstall.mjs";

const DEFAULT_PROFILE = "web";
const DESKTOP_PROFILE = "desktop";
const RUNTIME_MARKER = "openviking-memory-runtime";
const TARBALL = "openviking-dsh-memory-plugin.tgz";
const MAC_DESKTOP_PROCESS = "DeepSeek Harness\\.app/Contents/MacOS/DeepSeek Harness( -psn_[0-9_]+)?$";
// Every process of the app exe as `<pid>\t<parent pid>\t<command line>`; no
// double quotes, so Node's argument quoting cannot change it.
const WIN_DESKTOP_QUERY = "Get-CimInstance Win32_Process -Filter 'Name=''DeepSeek Harness.exe''' | ForEach-Object "
  + "{ [string]$_.ProcessId + [char]9 + [string]$_.ParentProcessId + [char]9 + $_.CommandLine }";
// Desktop's per-user NSIS installer records InstallLocation under an HKCU uninstall key named by an unknown
// GUID, so every InstallLocation is listed and the one holding Desktop's dsh.cmd wins. UTF-8 output keeps CJK names.
const WIN_INSTALL_LOCATIONS_QUERY = "[Console]::OutputEncoding = [Text.Encoding]::UTF8; "
  + "Get-ItemProperty -Path 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*' -ErrorAction SilentlyContinue "
  + "| Where-Object { $_.InstallLocation } | ForEach-Object { $_.InstallLocation }";
const WIN_DESKTOP_CLI_IN_INSTALL = ["resources", "runtime", "cli", "bin", "dsh.cmd"];

/** The `*.app/...` pattern applies on every POSIX system, so every non-win32 OS uses the darwin list. */
export function isDesktopLauncher(platform, file) {
  const { excludeSuffixes } = harness("dsh").detect;
  const suffixes = excludeSuffixes[platform.os] || [];
  const real = String(platform.probe.realpath(file));
  if (platform.isWindows) {
    const text = real.replace(/\//gu, "\\").toLowerCase();
    return suffixes.some((suffix) => text.endsWith(suffix.toLowerCase()));
  }
  return suffixes.some((suffix) => real.endsWith(suffix));
}

/** The npm dsh: the first dsh on PATH, unless that one is Desktop's. */
export function npmDshPath(platform) {
  const found = platform.which("dsh");
  return found && !isDesktopLauncher(platform, found) ? found : null;
}

/**
 * Offered on macOS and Windows. Order: OPENVIKING_DSH_DESKTOP_CLI, the default install locations, on win32
 * the recorded InstallLocation values, then a dsh on PATH that is Desktop's launcher.
 */
export function resolveDesktopCli(platform, spec = harness("dsh-desktop"), { installLocations = [] } = {}) {
  if (!spec.os.includes(platform.os)) return null;
  const runnable = (file) => (platform.isWindows ? platform.probe.isFile(file) : platform.probe.isExecutable(file));
  const fromEnv = spec.cli.env ? platform.getEnv(spec.cli.env) : "";
  const registered = platform.isWindows
    ? installLocations.map((dir) => platform.path.join(dir, ...WIN_DESKTOP_CLI_IN_INSTALL))
    : [];
  for (const candidate of [fromEnv, ...platform.expandLocations(spec.cli.known || {}), ...registered]) {
    if (candidate && runnable(candidate)) return candidate;
  }
  const onPath = platform.which("dsh");
  return onPath && isDesktopLauncher(platform, onPath) ? onPath : null;
}

/**
 * Electron's helpers carry `--type=`, its Host and the bundled dsh command `--expose-internals`, and a process
 * the app exe started itself (a dsh session's stdio MCP server) is a child, not Desktop.
 */
export function desktopMainRunning(lines) {
  const processes = String(lines).split(/\r?\n/u).map((line) => line.trim()).filter(Boolean).map((line) => {
    // A process of another user has no readable command line: `<pid>\t<parent>` only.
    const match = /^(\d+)\t(\d+)(?:\t([\s\S]*))?$/u.exec(line);
    return match ? { pid: match[1], parent: match[2], command: match[3] || "" } : { pid: "", parent: "", command: line };
  });
  const pids = new Set(processes.map((entry) => entry.pid).filter(Boolean));
  return processes.some(({ parent, command }) => command !== "" && !command.includes("--type=")
    && !command.includes("--expose-internals") && !/[\\/]resources[\\/]runtime[\\/]cli[\\/]/iu.test(command)
    && !(parent && pids.has(parent)));
}

/** sha256 over the sorted file list then the bytes, first 12 hex; skips top-level node_modules and *.tgz; `/` on every OS. */
export function sourceFingerprint(dir, { fsImpl = fs, join = (a, b) => `${a}/${b}` } = {}) {
  const files = [];
  const walk = (abs, rel) => {
    for (const entry of fsImpl.readdirSync(abs, { withFileTypes: true })) {
      const childRel = `${rel}/${entry.name}`;
      const childAbs = join(abs, entry.name);
      if (entry.isDirectory()) {
        if (childRel !== "./node_modules") walk(childAbs, childRel);
      } else if (entry.isFile() && !entry.name.endsWith(".tgz")) {
        files.push({ rel: childRel, abs: childAbs });
      }
    }
  };
  walk(dir, ".");
  files.sort((a, b) => Buffer.compare(Buffer.from(a.rel), Buffer.from(b.rel)));
  const hash = createHash("sha256");
  for (const file of files) hash.update(`${file.rel}\n`);
  for (const file of files) hash.update(fsImpl.readFileSync(file.abs));
  return hash.digest("hex").slice(0, 12);
}

export function parseInstallLocations(stdout) {
  return String(stdout).replace(/^\uFEFF/u, "").split(/\r?\n/u)
    .map((line) => line.trim().replace(/^"(.*)"$/u, "$1")).filter(Boolean);
}

function quitHow(ctx) {
  return ctx.platform.isWindows
    ? { en: "from its tray icon", zh: "从托盘图标" }
    : { en: "with ⌘Q", zh: "用 ⌘Q " };
}

/** PowerShell needs `&` before a quoted program; a single-quoted literal keeps `$`, backtick and `'` literal. */
function runQuoted(ctx, file, args) {
  return ctx.platform.isWindows ? `& ${powershellArg(file)} ${args}` : `"${file}" ${args}`;
}

function pasteSpec(ctx, spec) {
  return ctx.platform.isWindows && spec !== `${DSH_PACKAGE}@latest` ? powershellArg(spec) : spec;
}

/** On win32 the found file's name (`dsh.cmd`), so PowerShell does not pick npm's dsh.ps1, which the execution policy may block. */
function npmDshTyped(ctx) {
  const found = ctx.platform.isWindows ? npmDshPath(ctx.platform) : null;
  return found ? ctx.platform.path.basename(found) : "dsh";
}

const ok = (result) => result.status === 0;

function dshHome(ctx, sel) {
  return sel.paths.home || ctx.platform.path.join(ctx.platform.home, ".dsh");
}

function dshProfile(ctx) {
  return ctx.state.dshProfile || DEFAULT_PROFILE;
}

function desktopCli(ctx, sel) {
  if (ctx.state.dshDesktopCli === undefined) {
    ctx.state.dshDesktopCli = resolveDesktopCli(ctx.platform, sel.spec, { installLocations: ctx.state.dshInstallLocations || [] });
  }
  return ctx.state.dshDesktopCli;
}

/** win32: the InstallLocation values under HKCU's uninstall keys (read-only). */
async function readInstallLocations(ctx) {
  if (!ctx.platform.isWindows || !ctx.hasCli("powershell")) return [];
  const result = await ctx.runCli("powershell", ["-NoProfile", "-NonInteractive", "-Command", WIN_INSTALL_LOCATIONS_QUERY], { readOnly: true });
  return ok(result) ? parseInstallLocations(result.stdout) : [];
}

const profileOf = (ctx, sel) => (sel.id === "dsh" ? dshProfile(ctx) : DESKTOP_PROFILE);

function profileManifest(ctx, sel, profile = profileOf(ctx, sel)) {
  return ctx.platform.path.join(dshHome(ctx, sel), "profiles", profile, "package.json");
}

function readProfile(ctx, sel, profile) {
  try { return JSON.parse(ctx.readText(profileManifest(ctx, sel, profile)) ?? "{}"); } catch { return {}; }
}

/** Read from the manifest: `dsh plugin ls` creates a profile that does not exist yet. */
function pluginListed(ctx, sel, profile) {
  return Boolean(readProfile(ctx, sel, profile).dependencies?.[DSH_PACKAGE]);
}

function npmDshCommand(ctx) {
  return ctx.platform.isWindows ? npmDshPath(ctx.platform) : "dsh";
}

async function packLocal(ctx, dir) {
  const { path, probe } = ctx.platform;
  if (!ctx.hasCli("npm")) {
    ctx.warn(ctx.t("npm not found; installing the published dsh package instead of the local checkout.", "未找到 npm，将安装已发布的 dsh 包而非本地 checkout。"));
    return null;
  }
  try { await syncSharedRuntime(ctx); } catch { return null; }
  let fingerprint;
  try {
    fingerprint = sourceFingerprint(dir, { join: (a, b) => path.join(a, b) });
  } catch (error) {
    ctx.warn(ctx.t(
      `Cannot read the local dsh checkout (${error.message}); installing the published dsh package instead.`,
      `无法读取本地 dsh checkout（${error.message}），将安装已发布的 dsh 包。`,
    ));
    return null;
  }
  const dest = path.join(ctx.paths.ovHome, "dsh-memory-plugin");
  const target = path.join(dest, fingerprint, TARBALL);
  if (probe.isFile(target)) return target;
  ctx.remove(dest);
  ctx.mkdir(path.join(dest, fingerprint));
  const packed = await ctx.runCli("npm", ["pack", "--pack-destination", path.join(dest, fingerprint)], { cwd: dir });
  const name = String(packed.stdout || "").trimEnd().split("\n").at(-1)?.trim() || "";
  if (!name || !probe.isFile(path.join(dest, fingerprint, name))) {
    ctx.warn(ctx.t("npm pack failed for the local dsh checkout; installing the published package instead.", "本地 dsh checkout 打包失败，将改装已发布的包。"));
    return null;
  }
  ctx.swapDir(path.join(dest, fingerprint, name), target);
  return target;
}

async function selectSpec(ctx, command, profile) {
  let spec = `${DSH_PACKAGE}@latest`;
  let origin = "npm";
  if (ctx.state.sourceMode === "dev") {
    const bundleRoot = await ctx.bundle.ensure();
    const local = ctx.platform.path.join(bundleRoot, "dsh-memory-plugin");
    if (ctx.platform.probe.isDirectory(local)) {
      const packed = await packLocal(ctx, local);
      if (packed) {
        spec = packed;
        origin = local;
        // pnpm treats an already-satisfied version as a no-op, so a dev re-install drops the package first.
        await ctx.runCli(command, ["plugin", "--profile", profile, "rm", DSH_PACKAGE]);
      }
    }
  }
  return { spec, origin };
}

async function desktopRunning(ctx) {
  if (ctx.platform.isWindows) {
    if (!ctx.hasCli("powershell")) return false;
    const result = await ctx.runCli("powershell", ["-NoProfile", "-NonInteractive", "-Command", WIN_DESKTOP_QUERY], { readOnly: true });
    return ok(result) && desktopMainRunning(result.stdout);
  }
  if (ctx.hasCli("pgrep")) {
    const uid = typeof process.getuid === "function" ? String(process.getuid()) : "0";
    return ok(await ctx.runCli("pgrep", ["-u", uid, "-f", MAC_DESKTOP_PROCESS], { readOnly: true }));
  }
  if (ctx.hasCli("osascript")) {
    const result = await ctx.runCli("osascript", ["-e", 'application "DeepSeek Harness" is running'], { readOnly: true });
    return String(result.stdout).trim() === "true";
  }
  return false;
}

const sleep = (ctx, ms) => (typeof ctx.sleep === "function" ? ctx.sleep(ms) : new Promise((resolve) => setTimeout(resolve, ms)));

async function desktopQuitFirst(ctx, sel, { uninstall = false } = {}) {
  if (!(await desktopRunning(ctx))) return true;
  const how = quitHow(ctx);
  if (!ctx.interactive) {
    ctx.warn(uninstall ? ctx.t(
      `DeepSeek Harness Desktop is running; uninstalling anyway. Quit it ${how.en} (closing the window only hides it) and reopen it to unload the plugin.`,
      `DeepSeek Harness Desktop 正在运行，仍继续卸载。请${how.zh}退出（关闭窗口只是隐藏）后重新打开，插件才会停用。`,
    ) : ctx.t(
      `DeepSeek Harness Desktop is running; installing anyway. Quit it ${how.en} (closing the window only hides it) and reopen it to load the plugin.`,
      `DeepSeek Harness Desktop 正在运行，仍继续安装。请${how.zh}退出（关闭窗口只是隐藏）后重新打开，插件才会加载。`,
    ));
    return true;
  }
  ctx.warn(ctx.t("DeepSeek Harness Desktop is running. Closing its window only hides it.", "DeepSeek Harness Desktop 正在运行。关闭窗口只是隐藏它。"));
  await ctx.ui.ask(ctx.t(`Quit it ${how.en}, then press Enter: `, `请${how.zh}退出后按回车：`));
  // Quitting first shuts its Host down, which may take it a few seconds.
  const wait = sel.spec.quitWaitSeconds ?? 20;
  for (let waited = 0; waited < wait && await desktopRunning(ctx); waited += 1) {
    if (waited === 0) ctx.info(ctx.t("Waiting for DeepSeek Harness Desktop to exit...", "等待 DeepSeek Harness Desktop 退出…"));
    await sleep(ctx, 1000);
  }
  if (!(await desktopRunning(ctx))) return true;
  ctx.notDone(ctx.t("DeepSeek Harness Desktop is still running; it was not changed.", "DeepSeek Harness Desktop 仍在运行，未做修改。"));
  return false;
}

function pluginsPageSteps(ctx) {
  ctx.info(`${ctx.t("Install it from DeepSeek Harness Desktop instead: Plugins → Add plugin → enter", "也可以在 DeepSeek Harness Desktop 中安装：插件 → 添加插件 → 输入")} ${DSH_PACKAGE} → ${ctx.t("Install, then turn it on if its switch is off", "安装，开关未打开时再打开")}`);
}

function desktopCliMissing(ctx) {
  const app = ctx.platform.isWindows ? "DeepSeek Harness" : "DeepSeek Harness.app";
  return ctx.t(
    `The dsh command inside ${app} was not found (set OPENVIKING_DSH_DESKTOP_CLI to it).`,
    `未找到 ${app} 中的 dsh 命令（可用 OPENVIKING_DSH_DESKTOP_CLI 指定）。`,
  );
}

function printOutputTail(ctx, result) {
  const output = `${result.stdout || ""}${result.stderr || ""}`.replace(/\n+$/u, "").split("\n").slice(-5);
  ctx.stdout(output.map((line) => `      ${line}\n`).join(""));
}

const pluginsPageUninstall = (ctx) => ctx.t(`Plugins page → ${DSH_PACKAGE} → Uninstall`, `“插件”页 → ${DSH_PACKAGE} → 卸载`);

function manualUninstall(ctx, sel) {
  if (sel.id === "dsh") return `${npmDshTyped(ctx)} plugin --profile ${dshProfile(ctx)} rm ${DSH_PACKAGE}`;
  const cli = desktopCli(ctx, sel);
  if (!cli) return pluginsPageUninstall(ctx);
  const rm = runQuoted(ctx, cli, `plugin --profile ${DESKTOP_PROFILE} rm ${DSH_PACKAGE}`);
  return ctx.t(`with Desktop quit, ${rm}; or ${pluginsPageUninstall(ctx)}`, `退出 Desktop 后运行 ${rm}；或在${pluginsPageUninstall(ctx)}`);
}

async function installNpmDsh(ctx) {
  if (!npmDshPath(ctx.platform)) {
    if (ctx.platform.which("dsh")) {
      ctx.notDone(ctx.t(
        "The dsh on PATH is the one inside DeepSeek Harness Desktop, not the npm dsh CLI; skipping DeepSeek Harness install (use --harness dsh-desktop for Desktop).",
        "PATH 中的 dsh 是 DeepSeek Harness Desktop 自带的，不是 npm 安装的 dsh CLI，跳过 DeepSeek Harness 安装（Desktop 请用 --harness dsh-desktop）。",
      ));
    } else {
      ctx.notDone(ctx.t("dsh CLI not found; skipping DeepSeek Harness install.", "未找到 dsh 命令，跳过 DeepSeek Harness 安装。"));
    }
    return { status: "skipped" };
  }
  const profile = dshProfile(ctx);
  const command = npmDshCommand(ctx);
  const { spec, origin } = await selectSpec(ctx, command, profile);
  const manual = `${npmDshTyped(ctx)} plugin --profile ${profile} add ${pasteSpec(ctx, spec)}`;
  if (ok(await ctx.runCli(command, ["plugin", "--profile", profile, "add", spec]))) {
    ctx.info(`${ctx.t("DeepSeek Harness bundle installed into profile:", "DeepSeek Harness 插件已安装到 profile：")} ${profile} (${ctx.t("source", "来源")}: ${origin})`);
  } else if (!ctx.hasCli("pnpm")) {
    // `dsh plugin add` installs through pnpm, which the npm dsh does not bring along.
    ctx.notDone(ctx.t(
      `dsh plugin add failed: dsh installs plugins with pnpm, which is not on PATH. Install it (npm install -g pnpm), then run: ${manual}`,
      `dsh plugin add 失败：dsh 通过 pnpm 安装插件，但 PATH 中没有 pnpm。请先安装（npm install -g pnpm），再执行：${manual}`,
    ));
  } else {
    ctx.notDone(`${ctx.t("dsh plugin add failed; run it manually:", "dsh plugin add 失败；请手动执行：")} ${manual}`);
  }
  return { status: "done" };
}

async function installDesktop(ctx, sel) {
  const cli = desktopCli(ctx, sel);
  const how = quitHow(ctx);
  if (!cli) {
    ctx.notDone(desktopCliMissing(ctx));
    pluginsPageSteps(ctx);
    return { status: "skipped" };
  }
  if (!ctx.platform.probe.isFile(profileManifest(ctx, sel))) {
    ctx.notDone(`${ctx.t(
      `DeepSeek Harness Desktop has not set up its profile yet: open it once, quit it ${how.en} and re-run this installer.`,
      `DeepSeek Harness Desktop 尚未初始化其 profile：请先打开一次，${how.zh}退出后重新运行本安装脚本。`,
    )} (${ctx.t("not found:", "未找到：")} ${ctx.platform.shortPath(profileManifest(ctx, sel))})`);
    pluginsPageSteps(ctx);
    return { status: "skipped" };
  }
  if (!(await desktopQuitFirst(ctx, sel))) {
    pluginsPageSteps(ctx);
    return { status: "skipped" };
  }
  const { spec, origin } = await selectSpec(ctx, cli, DESKTOP_PROFILE);
  const result = await ctx.runCli(cli, ["plugin", "--profile", DESKTOP_PROFILE, "add", spec]);
  if (ok(result)) {
    ctx.state.dshDesktopInstalled = true;
    ctx.info(`${ctx.t("DeepSeek Harness Desktop bundle installed", "DeepSeek Harness Desktop 插件已安装")} (${ctx.t("source", "来源")}: ${origin})`);
    ctx.info(ctx.t("Reopen DeepSeek Harness Desktop to load it.", "重新打开 DeepSeek Harness Desktop 后生效。"));
    return { status: "done" };
  }
  ctx.warn(ctx.t("dsh plugin add failed for DeepSeek Harness Desktop:", "DeepSeek Harness Desktop 的 dsh plugin add 失败："));
  printOutputTail(ctx, result);
  ctx.notDone(`${ctx.t("With Desktop quit, run it manually:", "退出 Desktop 后手动执行：")} ${runQuoted(ctx, cli, `plugin --profile ${DESKTOP_PROFILE} add ${pasteSpec(ctx, spec)}`)}`);
  pluginsPageSteps(ctx);
  return { status: "failed" };
}

export default {
  ids: ["dsh", "dsh-desktop"],

  detect(platform, spec, options) {
    if (spec.id === "dsh") {
      const found = npmDshPath(platform);
      return { detected: Boolean(found), via: found };
    }
    const base = detectHarness(platform, spec, options);
    if (base.detected) return base;
    const onPath = platform.which("dsh");
    return onPath && isDesktopLauncher(platform, onPath) ? { detected: true, via: onPath } : base;
  },

  /** Desktop's command is settled before the Review. */
  async prepare(ctx, sel) {
    if (sel.id !== "dsh-desktop") return;
    // The registry is read only when the override and the default location miss.
    if (ctx.platform.isWindows && !resolveDesktopCli(ctx.platform, sel.spec)) {
      ctx.state.dshInstallLocations = await readInstallLocations(ctx);
    }
    desktopCli(ctx, sel);
  },

  plan(ctx, sel) {
    if (sel.id === "dsh") {
      if (npmDshPath(ctx.platform)) {
        ctx.plan({ harness: "dsh", label: sel.label, commands: [`dsh plugin --profile ${dshProfile(ctx)} add ${DSH_PACKAGE}@latest`] });
      }
      return;
    }
    const cli = desktopCli(ctx, sel);
    const line = cli && ctx.platform.probe.isFile(profileManifest(ctx, sel))
      ? `${runQuoted(ctx, ctx.platform.shortPath(cli), `plugin --profile ${DESKTOP_PROFILE} add ${DSH_PACKAGE}@latest`)} (${ctx.t("DeepSeek Harness Desktop, which must be quit", "DeepSeek Harness Desktop，需先退出")})`
      : `DeepSeek Harness Desktop: ${ctx.t("nothing; the steps for its Plugins page are printed", "不修改；改为给出其“插件”页的安装步骤")}`;
    ctx.plan({ harness: "dsh-desktop", label: sel.label, commands: [line] });
  },

  install(ctx, sel) {
    return sel.id === "dsh" ? installNpmDsh(ctx) : installDesktop(ctx, sel);
  },

  async installed(ctx, sel) {
    if (!pluginListed(ctx, sel)) return false;
    await this.prepare(ctx, sel);
    return true;
  },

  /** The profiles this run does not look at. */
  installedElsewhere(ctx, sel) {
    const profiles = ctx.platform.probe.readdir(ctx.platform.path.join(dshHome(ctx, sel), "profiles"));
    return profiles.some((name) => name !== dshProfile(ctx) && name !== DESKTOP_PROFILE && pluginListed(ctx, sel, name));
  },

  planUninstall(ctx, sel) {
    const cli = sel.id === "dsh" ? null : desktopCli(ctx, sel);
    const line = cli
      ? `${runQuoted(ctx, ctx.platform.shortPath(cli), `plugin --profile ${DESKTOP_PROFILE} rm ${DSH_PACKAGE}`)} (${ctx.t("DeepSeek Harness Desktop, which must be quit", "DeepSeek Harness Desktop，需先退出")})`
      : `${sel.label}: ${manualUninstall(ctx, sel)}`;
    planRemoval(ctx, sel, { commands: [line] });
  },

  async uninstall(ctx, sel) {
    if (!pluginListed(ctx, sel)) return { status: "skipped" };
    const desktop = sel.id === "dsh-desktop";
    const failed = { status: "failed", manual: manualUninstall(ctx, sel) };
    const cli = desktop ? desktopCli(ctx, sel) : npmDshPath(ctx.platform) && npmDshCommand(ctx);
    if (!cli) {
      ctx.warn(desktop ? desktopCliMissing(ctx) : ctx.t("The npm dsh CLI was not found.", "未找到 npm 安装的 dsh 命令。"));
      return failed;
    }
    if (desktop && !(await desktopQuitFirst(ctx, sel, { uninstall: true }))) return failed;
    const profile = profileOf(ctx, sel);
    const result = await ctx.runCli(cli, ["plugin", "--profile", profile, "rm", DSH_PACKAGE]);
    if (!ok(result)) {
      ctx.warn(`${sel.label}: ${ctx.t("dsh plugin rm failed:", "dsh plugin rm 失败：")}`);
      printOutputTail(ctx, result);
      return failed;
    }
    ctx.info(ctx.t(`Removed the ${sel.label} plugin (profile ${profile}).`, `已移除 ${sel.label} 插件（profile ${profile}）。`));
    return { status: "done" };
  },

  async validate(ctx, sel) {
    const problems = [];
    const problem = (message) => { ctx.warn(message); problems.push(message); };
    if (sel.id === "dsh") {
      if (!npmDshPath(ctx.platform)) return { level: "ok", agentFatal: false, problems };
      const profile = dshProfile(ctx);
      const command = npmDshCommand(ctx);
      const listed = await ctx.runCli(command, ["plugin", "--profile", profile, "ls"], { readOnly: true });
      if (String(listed.stdout).includes(DSH_PACKAGE)) ctx.info(`dsh: ${DSH_PACKAGE} ${ctx.t("installed in profile", "已安装到 profile")} ${profile}`);
      else problem(`dsh: ${DSH_PACKAGE} ${ctx.t("not found in profile", "未在 profile 中找到")} ${profile}`);
      const dumped = await ctx.runCli(command, ["--profile", profile, "--dump-config"], { readOnly: true });
      if (String(dumped.stdout).includes(RUNTIME_MARKER)) ctx.info(`dsh: ${ctx.t("plugin composed into the profile", "插件已合入 profile")}`);
      else problem(`dsh: ${ctx.t("plugin not present in the composed profile", "合成后的 profile 中没有该插件")}`);
    } else if (ctx.state.dshDesktopInstalled) {
      const cli = desktopCli(ctx, sel);
      const listed = await ctx.runCli(cli, ["plugin", "--profile", DESKTOP_PROFILE, "ls"], { readOnly: true });
      if (String(listed.stdout).includes(DSH_PACKAGE)) ctx.info(`dsh-desktop: ${DSH_PACKAGE} ${ctx.t("installed in DeepSeek Harness Desktop", "已安装到 DeepSeek Harness Desktop")}`);
      else problem(`dsh-desktop: ${DSH_PACKAGE} ${ctx.t("not found in DeepSeek Harness Desktop", "未在 DeepSeek Harness Desktop 中找到")}`);
      // No dsh boots Desktop's profile; Desktop loads the bundles its manifest lists.
      const bundles = readProfile(ctx, sel).dsh?.profile?.bundles ?? [];
      if (bundles.includes(DSH_PACKAGE)) ctx.info(`dsh-desktop: ${ctx.t("plugin enabled in the Desktop profile", "插件已在 Desktop profile 中启用")}`);
      else problem(`dsh-desktop: ${ctx.t("plugin not enabled in the Desktop profile; enable it on the Plugins page", "Desktop profile 中未启用该插件；请在“插件”页启用")}`);
    }
    return { level: problems.length ? "warn" : "ok", agentFatal: false, problems };
  },

  nextSteps(ctx, sel) {
    const rerun = ctx.t("re-run this installer", "重新运行本安装脚本");
    if (sel.id === "dsh") {
      if (!npmDshPath(ctx.platform)) return null;
      const profile = dshProfile(ctx);
      const doctor = ctx.platform.path.join(dshHome(ctx, sel), "profiles", profile, "node_modules", ...DSH_PACKAGE.split("/"), "scripts", "ov-memory-doctor.mjs");
      return {
        harness: "dsh",
        title: "DeepSeek Harness",
        next: ctx.t(`start a new dsh session: dsh --profile ${profile}`, `新开一个 dsh 会话：dsh --profile ${profile}`),
        updates: rerun,
        // PowerShell does not expand `~` in a native command's argument, so win32 prints the full path.
        verify: ctx.platform.isWindows ? `node ${powershellArg(doctor)}` : `node ${ctx.platform.shortPath(doctor)}`,
      };
    }
    if (ctx.state.dshDesktopInstalled) {
      const cli = desktopCli(ctx, sel);
      const how = quitHow(ctx);
      return {
        harness: "dsh-desktop",
        title: "DeepSeek Harness Desktop",
        next: ctx.t(
          `quit DeepSeek Harness Desktop ${how.en} if it is open, reopen it and start a new conversation`,
          `如 DeepSeek Harness Desktop 已打开，${how.zh}退出后重新打开，再新建对话`,
        ),
        updates: ctx.t("re-run this installer, or update it on the Plugins page", "重新运行本安装脚本，或在“插件”页更新"),
        verify: runQuoted(ctx, cli, `plugin --profile ${DESKTOP_PROFILE} ls`),
      };
    }
    return {
      harness: "dsh-desktop",
      title: "DeepSeek Harness Desktop",
      next: ctx.t(
        `open DeepSeek Harness Desktop: Plugins → Add plugin → enter ${DSH_PACKAGE} → Install, then turn it on if its switch is off`,
        `打开 DeepSeek Harness Desktop：插件 → 添加插件 → 输入 ${DSH_PACKAGE} → 安装，开关未打开时再打开`,
      ),
      updates: ctx.t("on the Plugins page", "在“插件”页"),
      verify: null,
    };
  },
};
