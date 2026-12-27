import { createHash } from "node:crypto";
import fs from "node:fs";

import {
  ARCHIVE_MARKER, BUNDLE_DIR, DEFAULT_DOWNLOAD_BASES, DEFAULT_INSTALL_SITE,
} from "./catalog.mjs";
import { InstallerExit } from "./errors.mjs";
import { copyTree } from "./platform.mjs";
import { httpGet } from "./http.mjs";
import { isTraecodeBin } from "./selection.mjs";
import { INSTALLER_VERSION } from "./version.mjs";

const BUNDLE_ZIP = "releases/latest/memory-plugin-marketplace.zip";
const MARKETPLACE_FILE = ".claude-plugin/marketplace.json";

const stripOneSlash = (value) => (value.endsWith("/") ? value.slice(0, -1) : value);

export function downloadBases(platform) {
  const raw = platform.getEnv("OPENVIKING_DOWNLOAD_BASE") || platform.getEnv("OPENVIKING_TOS_BASE") || DEFAULT_DOWNLOAD_BASES.join(" ");
  return raw.split(/\s+/u).filter(Boolean);
}

export function installSite(platform) {
  return stripOneSlash(platform.getEnv("OPENVIKING_INSTALL_SITE") || DEFAULT_INSTALL_SITE);
}

/** Also reports whether a retired option was used. Exits 2 on a bad value. */
export function resolveSourceMode({ dist = "", source = "" }, { checkoutDir, env }) {
  let retired = false;
  if (dist === "github") retired = true;
  else if (dist !== "" && dist !== "tos") throw new InstallerExit(2, `Invalid --dist: ${dist} (expected tos)`);
  let mode = "";
  if (source === "" || source === "archive" || source === "dev") mode = source;
  else if (source === "remote") { mode = "archive"; retired = true; }
  else throw new InstallerExit(2, `Invalid --source: ${source} (expected archive or dev)`);
  if (env("OPENVIKING_REPO_URL") || env("OPENVIKING_REPO_REF") || env("OPENVIKING_REPO_BRANCH")) retired = true;
  if (!mode) {
    mode = checkoutDir && dist !== "tos" && !env("OPENVIKING_MARKETPLACE_ARCHIVE_URL") ? "dev" : "archive";
  }
  return { mode, retired };
}

/** Ask every download location for one small file at once; the first to answer serves the whole install, else the first configured. */
export async function selectDownloadBase(platform, { bases = downloadBases(platform), get = httpGet } = {}) {
  let chosen = "";
  if (bases.length > 1) {
    chosen = await new Promise((resolve) => {
      let pending = bases.length;
      for (const base of bases) {
        get(platform, `${stripOneSlash(base)}/plugins/claude/marketplace.json`, { timeoutMs: 5000 }).then((result) => {
          if (result.ok) resolve(base);
          else if (--pending === 0) resolve("");
        }, () => { if (--pending === 0) resolve(""); });
      }
    });
  }
  const base = stripOneSlash(chosen || bases[0]);
  return {
    base,
    codexGitUrl: platform.getEnv("OPENVIKING_CODEX_TOS_GIT_URL") || `${base}/plugins/memory-plugins.git`,
    claudeMarketplaceUrl: platform.getEnv("OPENVIKING_CLAUDE_MARKETPLACE_URL") || `${base}/plugins/claude/marketplace.json`,
  };
}

/** A Codex-format command is the TraeCode CLI when it is one, else Codex; Desktop installs the dsh package; the CLI has none. */
export function resolverNames(selected, codexBins) {
  const out = [];
  const add = (name) => { if (!out.includes(name)) out.push(name); };
  for (const id of selected) {
    if (!id || id === "cli") continue;
    if (id === "dsh-desktop") add("dsh");
    else if (id === "codex") for (const bin of codexBins) add(isTraecodeBin(bin) ? "trae-cli" : "codex");
    else add(id);
  }
  return out;
}

/**
 * Trust rules: an answer counts only with `schema === 1` and every `*_url` a whitespace-free string under a
 * configured base; such URLs are rebased onto the base in use. First valid version, first bundle_url with a
 * 64-hex sha256, first git_url win.
 */
export function parseResolverAnswers(answers, base, bases) {
  const known = bases.filter(Boolean).map((b) => `${b.replace(/\/+$/u, "")}/`);
  const out = {};
  for (const [, text] of answers) {
    let r;
    try { r = JSON.parse(text); } catch { continue; }
    if (!r || r.schema !== 1) continue;
    const urls = Object.keys(r).filter((k) => k.endsWith("_url"));
    if (urls.some((k) => typeof r[k] !== "string" || /\s/u.test(r[k]) || !known.some((b) => r[k].startsWith(b)))) continue;
    for (const k of urls) r[k] = `${base}/${r[k].slice(known.find((b) => r[k].startsWith(b)).length)}`;
    if (!out.version && typeof r.version === "string" && /^[\w.+-]+$/u.test(r.version)) out.version = r.version;
    if (!out.bundle_url && r.bundle_url && /^[0-9a-f]{64}$/iu.test(r.sha256 ?? "")) {
      out.bundle_url = r.bundle_url;
      out.sha256 = r.sha256.toLowerCase();
    }
    if (!out.git_url && r.git_url) out.git_url = r.git_url;
  }
  return out;
}

/** `openviking-installer/<v> (<os>; <arch>)`, with uname-style arch names on POSIX. */
export function userAgent(platform, version = INSTALLER_VERSION) {
  const os = platform.isWindows ? "windows" : platform.os;
  const arch = platform.arch === "x64" ? "x86_64"
    : platform.arch === "arm64" && platform.os === "linux" ? "aarch64" : platform.arch;
  return `openviking-installer/${version} (${os}; ${arch})`;
}

/** Archive mode only; OPENVIKING_SKIP_VERSION_CHECK skips it. Any failure keeps the latest release, silently. */
export async function resolveRelease(platform, { mode, names, base, bases = downloadBases(platform), get = httpGet }) {
  const release = { version: "", bundleUrl: "", sha256: "", gitUrl: "" };
  if (mode !== "archive") return release;
  const skip = platform.getEnv("OPENVIKING_SKIP_VERSION_CHECK");
  if (skip !== undefined && skip !== "" && skip !== "0") return release;
  const site = installSite(platform);
  const agent = userAgent(platform);
  const answers = await Promise.all(names.map(async (name) => {
    const result = await get(platform, `${site}/install/v1/${name}.json`, { timeoutMs: 3000, userAgent: agent });
    return [name, result.ok && result.body ? result.body.toString("utf8") : null];
  }));
  const parsed = parseResolverAnswers(answers, base, bases);
  release.version = parsed.version || "";
  release.bundleUrl = parsed.bundle_url || "";
  release.sha256 = parsed.sha256 || "";
  // An explicit Codex marketplace URL wins over the resolver's.
  if (!platform.getEnv("OPENVIKING_CODEX_TOS_GIT_URL")) release.gitUrl = parsed.git_url || "";
  return release;
}

function sha256File(file) {
  return createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

function moveDir(platform, from, to) {
  try {
    fs.renameSync(from, to);
  } catch (error) {
    // The temp directory may sit on another volume (TMPDIR, %TEMP% on another drive).
    if (error.code !== "EXDEV" && !platform.isTransientFsError(error)) throw error;
    copyTree(platform, from, to);
    fs.rmSync(from, { recursive: true, force: true });
  }
}

/** Replaces `dest` with the zip's single top directory. Exits 1 on a missing unpacker, a checksum mismatch, a bad layout, or a `dest` that is not ours; false when the download failed. */
export async function fetchArchive(ctx, url, dest, need, sha256 = "", { get = httpGet, spawnSync } = {}) {
  const { platform, t } = ctx;
  const unpack = platform.extractZipCommand("<zip>", "<dir>");
  const unpacker = platform.isWindows ? unpack.command : platform.which(unpack.command);
  if (!unpacker || (platform.isWindows && !platform.probe.isFile(unpacker))) {
    throw new InstallerExit(1, platform.isWindows
      ? t(`${unpack.command} not found; required to install from an archive.`, `未找到 ${unpack.command}，从归档安装需要它。`)
      : "unzip not found; required to install from an archive.");
  }
  const work = fs.mkdtempSync(platform.path.join(platform.tmpdir, "ov-src."));
  const zip = platform.path.join(work, "bundle.zip");
  const unpacked = platform.path.join(work, "unpacked");
  fs.mkdirSync(unpacked);
  const cleanup = () => { try { fs.rmSync(work, { recursive: true, force: true }); } catch {} };
  try {
    ctx.info(t("Downloading archive", "下载归档"));
    ctx.info(`  ${url}`);
    const result = await get(platform, url, { toFile: zip });
    if (!result.ok) {
      ctx.error(result.error || `HTTP ${result.status}`);
      return false;
    }
    if (sha256) {
      let actual = "";
      try { actual = sha256File(zip); } catch {}
      if (actual !== sha256) {
        ctx.error(t("The download does not match the checksum the release published; nothing was installed from it.", "下载内容与发布的校验和不一致，未使用该文件安装。"));
        ctx.error(`  ${url}`);
        ctx.error(`  ${t("expected", "期望")} sha256 ${sha256}, ${t("got", "实际")} ${actual || "?"}`);
        throw new InstallerExit(1, "", { quiet: true });
      }
    }
    const command = platform.extractZipCommand(zip, unpacked);
    const run = (spawnSync || platform.spawnSync)(command.command, command.args, { cwd: command.cwd, stdio: "ignore", windowsHide: true });
    if (run.status !== 0) throw new InstallerExit(1, t("unzip failed", "解压失败"));
    const dirs = fs.readdirSync(unpacked, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
    let top = dirs.length ? platform.path.join(unpacked, dirs[0]) : "";
    const needPath = (root) => platform.path.join(root, ...need.split("/"));
    if (top && !fs.existsSync(needPath(top)) && fs.existsSync(needPath(unpacked))) top = unpacked;
    if (!top || !fs.existsSync(needPath(top))) throw new InstallerExit(1, `unexpected archive layout (missing ${need})`);
    if (fs.existsSync(dest) && !fs.existsSync(platform.path.join(dest, ARCHIVE_MARKER))) {
      throw new InstallerExit(1, `${dest} exists and is not an OpenViking archive.`);
    }
    ctx.remove(dest);
    ctx.mkdir(platform.path.dirname(dest));
    moveDir(platform, top, dest);
    ctx.writeText(platform.path.join(dest, ARCHIVE_MARKER), "");
    return true;
  } finally {
    cleanup();
  }
}

/** `ensure()` fetches the bundle once after the confirmation (archive) or returns `<checkout>/examples` (dev). */
export function createBundle(ctx, { mode, checkoutDir, fetch = fetchArchive }) {
  const { platform, t } = ctx;
  const archiveDir = platform.path.join(platform.ovHome, BUNDLE_DIR);
  const bundle = {
    mode,
    root: null,
    plannedRoot: mode === "dev" ? platform.path.join(checkoutDir, "examples") : archiveDir,
    async ensure() {
      if (bundle.root) return bundle.root;
      if (!ctx.confirmed) throw new Error("The plugin bundle is fetched only after the plan is confirmed");
      let root;
      if (mode === "dev") {
        root = platform.path.join(checkoutDir, "examples");
      } else {
        const release = ctx.state.release || {};
        const override = platform.getEnv("OPENVIKING_MARKETPLACE_ARCHIVE_URL") || "";
        const url = override || release.bundleUrl || `${ctx.state.downloadBase}/${BUNDLE_ZIP}`;
        const sha256 = override ? "" : release.sha256 || "";
        if (!(await fetch(ctx, url, archiveDir, MARKETPLACE_FILE, sha256))) {
          throw new InstallerExit(1, t("Plugin bundle download failed.", "插件包下载失败。"));
        }
        root = archiveDir;
      }
      if (!fs.existsSync(platform.path.join(root, ...MARKETPLACE_FILE.split("/")))) {
        throw new InstallerExit(1, `marketplace dir ${root} is missing ${MARKETPLACE_FILE}`);
      }
      bundle.root = root;
      return root;
    },
    dir(subdir) {
      if (!bundle.root) return null;
      const dir = platform.path.join(bundle.root, subdir);
      return platform.probe.isDirectory(dir) ? dir : null;
    },
  };
  return bundle;
}
