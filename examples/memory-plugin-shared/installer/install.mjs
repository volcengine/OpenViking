#!/usr/bin/env node
/**
 * Exit codes: 0 success, help, cancel, uninstall done; 2 bad arguments or nothing installable selected;
 * 1 everything that stops a run after that, and an uninstall that left a selected harness in place.
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import tty from "node:tty";
import { fileURLToPath } from "node:url";

import { checkConnectionArgs, collectArgv, parseArgs, usage } from "./args.mjs";
import {
  HARNESSES, UNSET, VERSION_FLOORS, harness,
} from "./catalog.mjs";
import { createBundle, downloadBases, installSite, resolveRelease, resolveSourceMode, resolverNames, selectDownloadBase } from "./bundle.mjs";
import { createContext } from "./context.mjs";
import { detectHarness, resolveHarnessPaths } from "./detect.mjs";
import { InstallerExit, StepFailure } from "./errors.mjs";
import { hostModule } from "./hosts/index.mjs";
import { httpGet } from "./http.mjs";
import { detectLangDefault } from "./i18n.mjs";
import { ENGINE_MARKER, ENTRY, locateEngine } from "./layout.mjs";
import { collectPlan, confirmPlan, printPlan, warnDefaultConnection, warnOtherCli } from "./plan.mjs";
import { createPlatform } from "./platform.mjs";
import {
  addDetectedTraecodeAlias, binLabel, buildSelections, dshProfileFor, everySelection, initialState, recordCustomBin, refreshAvailable,
  selectCompatibleBins, selectDshProfile, selectHarnesses, validateSelectedBins, validateSelectedHarnesses,
} from "./selection.mjs";
import { installCommand, uninstallCommand } from "./self-copy.mjs";
import { checkServer, gatherCredentials, writeOvcli } from "./steps/ovcli.mjs";
import { runUninstall } from "./steps/uninstall.mjs";
import { NEXT_STEPS_ORDER, printSummary } from "./summary.mjs";
import { createUi } from "./tui.mjs";
import { validateInstall } from "./validate.mjs";
import { INSTALLER_VERSION } from "./version.mjs";

const SUPPORTED_OS = new Set(["win32", "darwin", "linux"]);

export function stepTitle(t, sel) {
  switch (sel.id) {
    case "claude": return t("Claude Code plugin", "Claude Code 插件");
    case "codex": return sel.bin && sel.bin.split(/[\\/]/u).pop() === "codex" ? t("Codex plugin", "Codex 插件") : binLabel(t, "codex", sel.bin);
    case "kimicode": return t("Kimi Code CLI integration", "Kimi Code CLI 集成");
    case "opencode": return t("OpenCode plugin", "OpenCode 插件");
    case "pi": return t("pi extension", "pi 扩展");
    case "dsh": return t("DeepSeek Harness bundle", "DeepSeek Harness 插件");
    case "dsh-desktop": return t("DeepSeek Harness Desktop bundle", "DeepSeek Harness Desktop 插件");
    case "cli": return "CLI (ov)";
    default: return `${sel.spec.label} ${t("integration", "集成")}`;
  }
}

export function countSteps(selection) {
  let total = 3;
  for (const spec of HARNESSES) {
    if (!selection.selected.includes(spec.id)) continue;
    if (spec.id === "claude") total += selection.claudeBins.length;
    else if (spec.id === "codex") total += selection.codexBins.length;
    else total += 1;
  }
  return total;
}

/** POSIX reads /dev/tty, so a piped `curl | bash` start still asks; Windows reads the console the launcher inherited. */
function terminalIo(platform, { yes }) {
  const base = { stdout: process.stdout, stderr: process.stderr, color: Boolean(process.stdout.isTTY) };
  if (yes) return { ...base, interactive: false, raw: false, input: null };
  let input = process.stdin.isTTY ? process.stdin : null;
  let output = process.stdout.isTTY ? process.stdout : null;
  if (!platform.isWindows) {
    try {
      if (!input) input = new tty.ReadStream(fs.openSync("/dev/tty", "r"));
      if (!output) output = new tty.WriteStream(fs.openSync("/dev/tty", "w"));
    } catch {}
  }
  if (!input) return { ...base, interactive: false, raw: false, input: null };
  const raw = Boolean(input.isTTY && output?.isTTY && typeof input.setRawMode === "function");
  return { ...base, interactive: true, raw, input, uiOutput: raw ? output : process.stdout };
}

/** Known paths belong to the first name only: Qoder's native qodercli.exe is not a qoderclicn. */
export function knownLocationsFor(platform) {
  return (name) => {
    const out = [];
    for (const spec of HARNESSES) {
      if (spec.cli?.names?.[0] !== name || !spec.cli.known) continue;
      for (const file of platform.expandLocations(spec.cli.known)) if (!out.includes(file)) out.push(file);
    }
    return out;
  };
}

/** A copy that is neither a release build nor a checkout runs the published installer, so installer and bundle come from one release. */
async function reexecRelease(platform, run, argv, { engine }) {
  if (INSTALLER_VERSION !== "dev" || engine.kind === "checkout" || platform.getEnv("OPENVIKING_INSTALLER_REEXEC") === "0") return null;
  const { base } = await selectDownloadBase(platform);
  const work = fs.mkdtempSync(platform.path.join(platform.tmpdir, "ov-install."));
  try {
    const zip = platform.path.join(work, "installer.zip");
    const fetched = await httpGet(platform, `${base}/memory-plugin-shared/installer.zip`, { toFile: zip, timeoutMs: 120_000 });
    if (fetched.ok) {
      const unpack = platform.extractZipCommand(zip, work);
      const status = spawnSync(unpack.command, unpack.args, { cwd: unpack.cwd, stdio: "ignore", windowsHide: true }).status;
      const marker = platform.path.join(work, "openviking-installer", ENGINE_MARKER);
      let name = "";
      try { name = JSON.parse(fs.readFileSync(marker, "utf8")).name; } catch {}
      if (status === 0 && name === "openviking-installer") {
        const entry = platform.path.join(work, "openviking-installer", ...ENTRY.split("/"));
        // The arguments travel in the environment: one of them may be the API key.
        const child = spawnSync(platform.execPath, [entry, "--dist", "tos"], {
          stdio: "inherit",
          env: {
            ...platform.env,
            OPENVIKING_INSTALLER_REEXEC: "0",
            OPENVIKING_DOWNLOAD_BASE: base,
            OPENVIKING_INSTALL_ARGV: JSON.stringify(argv),
          },
        });
        return child.status ?? 1;
      }
    }
  } finally {
    try { fs.rmSync(work, { recursive: true, force: true }); } catch {}
  }
  run.warn(run.t("Could not fetch the release installer; continuing with this copy.", "无法获取发布版安装脚本，继续使用当前脚本。"));
  return null;
}

/** Never throws: returns the exit code. */
export async function main({ argv = process.argv.slice(2), platform: given, io: givenIo, engine = locateEngine(), detect, hosts, ui: givenUi } = {}) {
  let platform = given;
  let launcherArgvFromEnv;
  if (!platform) {
    // The launcher's argument list (which may hold --api-key) is ours alone:
    // no child process gets it, whether started with platform.env or not.
    launcherArgvFromEnv = process.env.OPENVIKING_INSTALL_ARGV;
    delete process.env.OPENVIKING_INSTALL_ARGV;
    platform = createPlatform();
  }
  const io = givenIo || { stdout: process.stdout, stderr: process.stderr, color: Boolean(process.stdout.isTTY) };
  let lang = "en";
  const run = {
    io,
    UNSET,
    step: 0,
    stepTotal: 0,
    stage: "start",
    t: (en, zh) => (lang === "zh" ? zh : en),
    warn: (message) => io.stdout.write(`${io.color ? "\u001b[1;33m" : ""}!!${io.color ? "\u001b[0m" : ""}  ${message}\n`),
    error: (message) => io.stderr.write(`${io.color ? "\u001b[0;31m" : ""}xx${io.color ? "\u001b[0m" : ""}  ${message}\n`),
    usage: () => io.stdout.write(usage({ isWindows: platform.isWindows })),
  };
  let ui = null;
  try {
    const launcherArgv = given ? platform.getEnv("OPENVIKING_INSTALL_ARGV") : launcherArgvFromEnv;
    const argList = collectArgv(argv, launcherArgv);
    const { options } = parseArgs(argList, platform);
    if (options.help) {
      run.usage();
      return 0;
    }
    lang = options.lang || detectLangDefault(platform);
    checkConnectionArgs(options, argList, run.t);

    const reexec = await reexecRelease(platform, run, argList, { engine });
    if (reexec !== null) return reexec;

    const term = givenIo || terminalIo(platform, options);
    const interactive = Boolean(term.interactive) && !options.yes;
    ui = givenUi || createUi({
      input: term.input || null,
      output: term.uiOutput || io.stdout,
      interactive,
      raw: Boolean(term.raw),
      lang: () => lang,
      color: io.color,
    });

    // The language menu comes first, before any other text.
    if (!options.lang && !platform.getEnv("OPENVIKING_LANG") && interactive) {
      const choice = await ui.menu("Language / 语言", lang === "zh" ? 1 : 0, ["English", "中文"], { hint: "(↑/↓ + Enter / 上下键选择，回车确认)" });
      lang = choice === 1 ? "zh" : "en";
    }
    if (lang !== "en" && lang !== "zh") throw new InstallerExit(2, `Invalid --lang: ${lang} (expected en or zh)`);

    const state = {
      connection: null, release: { version: "", bundleUrl: "", sha256: "", gitUrl: "" }, downloadBase: "",
      claudeMarketplaceUrl: "", codexGitUrl: "", sourceMode: "",
      cliPrefix: "", dshProfile: "", selection: null, selections: [],
      installCommand: installCommand(platform, installSite(platform)),
    };
    const ctx = createContext({
      platform, lang, options, state, ui,
      io: { stdout: io.stdout, stderr: io.stderr, color: io.color },
      knownLocations: knownLocationsFor(platform),
    });
    const { t } = ctx;
    run.stepHeading = (title) => {
      run.step += 1;
      ctx.heading(`[${run.step}/${run.stepTotal}] ${title}`);
    };
    const moduleOf = (spec) => (hosts ? hosts[spec.module] : hostModule(spec));
    const moduleFor = (sel) => moduleOf(sel.spec);
    const resolvePaths = (spec) => resolveHarnessPaths(platform, spec);

    if (interactive && !options.uninstall) {
      ctx.heading(t("OpenViking context plugin installer", "OpenViking 上下文插件安装"));
      ctx.info(t("Installs the OpenViking context plugin into the AI tools on this computer.", "为这台电脑上的 AI 工具安装 OpenViking 上下文插件。"));
      ctx.info(t("Every change is listed for you to confirm before anything is written.", "写入任何内容前，会先列出全部改动请你确认。"));
    }

    if (!SUPPORTED_OS.has(platform.os)) {
      throw new InstallerExit(1, `Unsupported OS: ${platform.os}. Only Windows, macOS and Linux are supported.`);
    }
    const floor = platform.isWindows ? VERSION_FLOORS.node.win32 : VERSION_FLOORS.node.posix;
    const floorMajor = Number(floor.split(".")[0]);
    if (Number(process.versions.node.split(".")[0]) < floorMajor) {
      throw new InstallerExit(1, `Node.js ${floorMajor}+ required; found v${process.versions.node}.`);
    }
    // macOS and Linux make every request through curl (http.mjs).
    if (!platform.isWindows && !platform.which("curl")) {
      ctx.warn(t("curl not found; the server check is skipped and downloads will fail.", "未找到 curl：将跳过服务检查，下载也会失败。"));
    }
    run.stage = "selection";
    const detectFor = (spec, opts) => {
      if (detect) return detect(platform, spec, opts);
      const module = moduleOf(spec);
      return module.detect ? module.detect(platform, spec, opts) : detectHarness(platform, spec, opts);
    };
    const selection = initialState(ctx, options);
    run.selection = selection;
    state.selection = selection;
    refreshAvailable(ctx, selection, detectFor);
    addDetectedTraecodeAlias(ctx, selection, options);
    refreshAvailable(ctx, selection, detectFor);
    state.dshProfile = dshProfileFor(ctx, options);
    // Asked before the picker and again after it, which may have added a command: each harness is looked at once.
    const checked = new Map();
    const listInstalled = async () => {
      const all = everySelection(ctx, selection, resolvePaths);
      const answers = await Promise.all(all.map((sel) => {
        const key = `${sel.id} ${sel.bin}`;
        // One that cannot be read may have it: the uninstall reports it when selected, and keeps the shared files.
        if (!checked.has(key)) checked.set(key, moduleFor(sel).installed(ctx, sel).catch(() => true));
        return checked.get(key);
      }));
      return all.filter((_, i) => answers[i]);
    };
    await selectHarnesses(ctx, selection, options, listInstalled);
    selectDshProfile(ctx, selection, options);
    validateSelectedHarnesses(ctx, selection);
    await selectCompatibleBins(ctx, selection);
    refreshAvailable(ctx, selection, detectFor);
    if (!options.uninstall) validateSelectedBins(ctx, selection);
    const selections = buildSelections(ctx, selection, resolvePaths);
    state.selections = selections;

    // An uninstall fetches nothing and needs no credentials.
    if (options.uninstall) {
      const elsewhere = everySelection(ctx, selection, resolvePaths).some((sel) => moduleFor(sel).installedElsewhere?.(ctx, sel));
      return await runUninstall(ctx, run, { selections, installed: await listInstalled(), elsewhere, moduleFor });
    }

    run.stage = "source";
    const source = resolveSourceMode(options, { checkoutDir: engine.checkoutDir, env: (name) => platform.getEnv(name) });
    if (source.retired) {
      // install.sh does not run on Windows; there a checkout runs the core itself.
      const branchCommand = platform.isWindows ? "node examples\\memory-plugin-shared\\installer\\install.mjs" : "install.sh";
      ctx.warn(t(`The GitHub install channel was removed and its options are ignored. To install a branch, run ${branchCommand} from a checkout of it.`, `GitHub 安装渠道已移除，相关选项不再生效。要安装某个分支，请在该分支的 checkout 中运行 ${branchCommand}。`));
    }
    state.sourceMode = source.mode;
    if (source.mode === "archive") {
      const chosen = await selectDownloadBase(platform);
      state.downloadBase = chosen.base;
      state.claudeMarketplaceUrl = chosen.claudeMarketplaceUrl;
      state.codexGitUrl = chosen.codexGitUrl;
    }
    ctx.bundle = createBundle(ctx, { mode: source.mode, checkoutDir: engine.checkoutDir });
    run.stepTotal = countSteps(selection);

    run.stage = "credentials";
    run.stepHeading(`${t("OpenViking credentials", "OpenViking 凭据配置")} (${ctx.paths.ovcliConf})`);
    state.connection = await gatherCredentials(ctx, options);
    await checkServer(ctx, state.connection);

    for (const sel of selections) {
      const module = moduleFor(sel);
      if (module.prepare) {
        run.stage = `prepare ${sel.publicId}`;
        await module.prepare(ctx, sel);
      }
    }

    run.stage = "review";
    const groups = await collectPlan(ctx, selections, moduleFor);
    printPlan(ctx, run, groups);
    warnOtherCli(ctx);
    warnDefaultConnection(ctx, run);
    // Nothing under OpenViking home or in any harness config is written before this point.
    await confirmPlan(ctx);
    ctx.confirm();

    run.stage = "release";
    state.release = await resolveRelease(platform, {
      mode: source.mode,
      names: resolverNames(selection.selected, selection.codexBins),
      base: state.downloadBase,
      bases: downloadBases(platform),
    });
    if (state.release.gitUrl) state.codexGitUrl = state.release.gitUrl;
    run.stage = "credentials";
    writeOvcli(ctx, state.connection);

    for (const sel of selections) {
      run.stage = stepTitle(t, sel);
      run.stepHeading(run.stage);
      const result = await moduleFor(sel).install(ctx, sel);
      if (result?.fatal) throw new StepFailure(run.stage);
      if (sel.spec.perBin && result?.status === "done") recordCustomBin(ctx, sel);
    }

    run.stage = "validation";
    const validation = await validateInstall(ctx, run, selections, moduleFor);
    if (validation.agentFatal) throw new StepFailure(run.stage);

    run.stage = "summary";
    const ordered = [...selections].sort((a, b) => NEXT_STEPS_ORDER.indexOf(a.id) - NEXT_STEPS_ORDER.indexOf(b.id));
    for (const sel of ordered) {
      const step = await moduleFor(sel).nextSteps(ctx, sel);
      if (step) ctx.nextStep({ ...step, uninstall: uninstallCommand(ctx, sel) });
    }
    printSummary(ctx, run);
    // Earlier installers cloned the repository here; nothing uses it any more
    // unless a legacy hook or statusline in settings.json still points into it.
    const repo = platform.path.join(platform.ovHome, "openviking-repo");
    const settings = platform.resolvePath(harness("claude").paths.settings);
    if (platform.probe.isDirectory(repo) && !(ctx.readText(settings) || "").includes(repo)) {
      ctx.info(`${t("No longer used by the installer; you can delete it:", "安装程序已不再使用该目录，可以手动删除：")} ${repo}`);
    }
    return 0;
  } catch (error) {
    return report(error, run);
  } finally {
    ui?.restore();
  }
}

/** A failing step gets the "stopped unexpectedly" report, naming the step. */
export function report(error, run) {
  const { t } = run;
  if (error instanceof InstallerExit) {
    if (error.userMessage && !error.quiet) run.error(error.userMessage);
    if (error.usage) run.usage();
    return error.exitCode;
  }
  const status = error instanceof StepFailure ? error.exitCode : 1;
  const detail = error instanceof StepFailure ? error.detail : error?.message || String(error);
  run.io.stderr.write("\n");
  run.error(t("OpenViking installer stopped unexpectedly.", "OpenViking 安装程序意外退出。"));
  run.io.stderr.write(`    ${t("Exit status", "状态码")}: ${status}\n`);
  run.io.stderr.write(`    ${t("Step", "步骤")}: ${error instanceof StepFailure ? error.where : run.stage}\n`);
  if (detail) run.io.stderr.write(`    ${t("Error", "错误")}: ${detail}\n`);
  if (process.env.OPENVIKING_INSTALL_TRACE && error?.stack) run.io.stderr.write(`${error.stack}\n`);
  return status;
}

function isDirectRun() {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isDirectRun()) {
  main().then((code) => process.exit(code ?? 0), (error) => {
    process.stderr.write(`${error?.stack || error}\n`);
    process.exit(1);
  });
}
