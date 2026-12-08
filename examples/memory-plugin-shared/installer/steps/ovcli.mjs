// The API key never goes on a command line: it lives in memory, reaches the server check as a request header,
// and is written by this process.

import fs from "node:fs";

import { apiKeyProblem, isSendableApiKey, isServerUrl } from "../args.mjs";
import { DEFAULT_SERVER_URL, SERVICE_URLS, UNSET } from "../catalog.mjs";
import { StepFailure, cancelRun } from "../errors.mjs";
import { httpGet } from "../http.mjs";

export const KEEP = "__OPENVIKING_KEEP__";

/** `abcd…wxyz (len)`; `****` up to 8 characters. */
export function maskSecret(t, value) {
  const s = String(value ?? "");
  if (!s) return t("(not set)", "（未设置）");
  const chars = [...s];
  if (chars.length <= 8) return "****";
  return `${chars.slice(0, 4).join("")}…${chars.slice(-4).join("")} (${chars.length})`;
}

/** Same server, ignoring trailing slashes; an absent URL matches nothing. */
export function sameConnectionUrl(left, right) {
  if (!left || !right) return false;
  return left.replace(/\/+$/u, "") === right.replace(/\/+$/u, "");
}

export function readConfField(text, key) {
  if (text === null || text === undefined) return "";
  try {
    const value = JSON.parse(text)[key];
    return value !== null && value !== undefined && value !== "" ? String(value) : "";
  } catch {
    return "";
  }
}

function readJsonObject(text) {
  try { return JSON.parse(text) || {}; } catch { return {}; }
}

/** Pure: the files it reads come in as text. `url` "" keeps the stored URL; KEEP keeps a field, "" removes account/user. */
export function mergeOvcli({ currentText, url, apiKey, account, user, env, home, readText, lang = "en", join }) {
  const endpoint = (value) => (typeof value === "string" ? value.trim().replace(/\/+$/u, "") : "");
  const c = readJsonObject(currentText);
  let warning = null;
  if (url && endpoint(c.url) !== endpoint(url)) {
    const configured = env("OPENVIKING_CONFIG_FILE")?.trim();
    const legacyPath = configured
      ? configured.replace(/^~[\\/]/u, `${home}/`)
      : join(home, ".openviking", "ov.conf");
    const legacy = readJsonObject(readText(legacyPath));
    const server = legacy.server || {};
    const legacyHost = typeof server.host === "string" && server.host.trim()
      ? server.host.trim().replace("0.0.0.0", "127.0.0.1") : "127.0.0.1";
    const legacyPort = Number.isFinite(Number(server.port)) ? Math.floor(Number(server.port)) : 1933;
    const legacyUrl = typeof server.url === "string" && server.url.trim()
      ? server.url.trim() : `http://${legacyHost}:${legacyPort}`;
    const legacyKey = server.root_api_key || legacy.api_key || Object.values(legacy).some((section) => section?.apiKey);
    const envKey = env("OPENVIKING_BEARER_TOKEN")?.trim() || env("OPENVIKING_API_KEY")?.trim();
    const envUrl = env("OPENVIKING_URL")?.trim() || env("OPENVIKING_BASE_URL")?.trim();
    const hasNewKey = apiKey && apiKey.trim() && apiKey !== KEEP;
    if (!hasNewKey && ((legacyKey && endpoint(legacyUrl) !== endpoint(url)) || (envKey && !envUrl))) {
      return {
        refused: lang === "zh"
          ? "新连接可能沿用其他服务的密钥。请填写新连接的 API Key，为环境变量中的密钥指定对应 URL，或使用单独的连接配置。"
          : "The new connection could reuse a key from another server. Set its API key and pair any environment key with its own URL, or use a separate connection configuration.",
        warning: null,
        value: null,
      };
    }
    if (envKey && !envUrl) {
      // Saving a file does not change environment precedence in the caller's agents.
      warning = lang === "zh"
        ? "未指定 URL 的环境变量密钥可能覆盖已保存的 API Key，并被发送到新服务。启动 Agent 前，请清除该环境变量或为此密钥指定其服务地址。"
        : "An environment key without a URL can override the saved API key and be sent to the new server. Before starting your agent, unset it or pair it with its own server URL.";
    }
    // Do not migrate authentication settings to a different or unknown server.
    for (const field of ["api_key", "root_api_key", "account", "account_id", "user", "user_id",
      "actor_peer_id", "peer_id", "agent_id", "extra_header", "extra_headers", "gateway_token",
      "auth_mode", "ldap_username", "ldap_password", "oidc_token"]) {
      delete c[field];
    }
    if (c.plugin && typeof c.plugin === "object") {
      for (const section of [c.plugin, ...Object.values(c.plugin)]) {
        if (section && typeof section === "object") {
          for (const field of ["apiKey", "accountId", "userId", "authMode", "auth_mode"]) delete section[field];
        }
      }
    }
  }
  if (url) c.url = url;
  if (apiKey !== KEEP) c.api_key = apiKey;
  if (account !== KEEP) {
    if (account) c.account = account; else delete c.account;
  }
  if (user !== KEEP) {
    if (user) c.user = user; else delete c.user;
  }
  return { refused: null, warning, value: c };
}

/** `key` may be KEEP. */
export async function promptConnection(ctx, currentUrl, currentKey) {
  const { t, ui } = ctx;
  let def = 2;
  let custom = t("Custom URL", "自定义 URL");
  if (currentUrl) custom = `${t("Custom URL / keep current", "自定义 URL / 保持当前")}  [${currentUrl}]`;
  else def = 0;
  const choice = await ui.menu(t("Where do you connect to OpenViking?", "连接到哪个 OpenViking 服务？"), def, [
    `${t("Self-hosted / local", "自建 / 本地")}  [${DEFAULT_SERVER_URL}]`,
    t("OpenViking Service", "OpenViking 托管服务"),
    custom,
  ]);
  let url;
  let provider = "";
  if (choice === 0) {
    url = DEFAULT_SERVER_URL;
  } else if (choice === 1) {
    const which = await ui.menu(t("Cloud provider", "云服务商"), ctx.lang === "zh" ? 0 : 1, ["Volcengine", "BytePlus"]);
    provider = which === 0 ? "volcengine" : "byteplus";
    url = SERVICE_URLS[provider];
  } else {
    for (;;) {
      const answer = await ui.ask(`${t("Server URL", "服务地址")} [${currentUrl || DEFAULT_SERVER_URL}]: `);
      if (answer && !isServerUrl(answer)) {
        ctx.error(t(`Not a server URL: ${answer}. Enter an http:// or https:// URL, such as ${DEFAULT_SERVER_URL}.`, `不是有效的服务地址：${answer}。请输入 http:// 或 https:// 开头的地址，例如 ${DEFAULT_SERVER_URL}。`));
        continue;
      }
      url = answer || currentUrl || DEFAULT_SERVER_URL;
      break;
    }
  }

  // A blank answer may keep a key only for the endpoint that supplied it.
  let keyNow = sameConnectionUrl(url, currentUrl) ? currentKey : "";
  const hidden = t("typing is not shown", "输入内容不会显示");
  if (provider) {
    keyNow = String(keyNow).trim();
    ctx.info(`${t("Server", "服务器")}: ${url}`);
  }
  for (;;) {
    let question;
    if (keyNow) {
      question = provider
        ? t(`API key [Enter = keep ${maskSecret(t, keyNow)}; ${hidden}]: `, `API key [回车 = 保留 ${maskSecret(t, keyNow)}；${hidden}]: `)
        : t(`API key [Enter = keep ${maskSecret(t, keyNow)}, '-' = clear; ${hidden}]: `, `API key [回车 = 保留 ${maskSecret(t, keyNow)}，输入 '-' 清空；${hidden}]: `);
    } else if (provider) {
      if (provider === "volcengine") {
        ctx.info(t("Get an API key in the OpenViking console, under User Management → API Key:", "在 OpenViking 控制台的「用户管理 → API Key」获取密钥："));
        ctx.info("  https://console.volcengine.com/vikingdb/openviking/region:openviking+cn-beijing");
      }
      question = t(`API key (${hidden}): `, `API key（${hidden}）: `);
    } else {
      question = t(`API key (press Enter if the server needs none; ${hidden}): `, `API key（服务未开启鉴权可直接回车；${hidden}）: `);
    }
    let reply = await ui.ask(question, { hidden: true });
    if (provider) {
      if (reply === null) cancelRun(ctx);
      reply = reply.trim();
    }
    reply ??= "";
    if (!isSendableApiKey(reply)) {
      ctx.error(apiKeyProblem(t));
      continue;
    }
    let key;
    if (reply === "-") key = "";
    else if (reply) key = reply;
    else key = keyNow ? KEEP : "";
    if (provider && !key) {
      ctx.error(t("An API key is required for the OpenViking Service.", "OpenViking 托管服务需要 API Key。"));
      continue;
    }
    return { url, key };
  }
}

/** Nothing is written: the result goes into ctx.state.connection. */
export async function gatherCredentials(ctx, options) {
  const { t } = ctx;
  const text = ctx.readText(ctx.paths.ovcliConf);
  const conn = {
    curUrl: readConfField(text, "url"),
    curKey: readConfField(text, "api_key"),
    curAccount: readConfField(text, "account"),
    curUser: readConfField(text, "user"),
    url: "",
    key: KEEP,
    account: KEEP,
    user: KEEP,
  };
  conn.url = options.url || conn.curUrl;
  if (options.apiKey !== UNSET) conn.key = options.apiKey;
  if (options.account !== UNSET) conn.account = options.account;
  if (options.user !== UNSET) conn.user = options.user;

  if (conn.curUrl || conn.curKey) {
    ctx.info(t("Current config:", "当前配置："));
    ctx.info(`  url:     ${conn.curUrl || t("(not set)", "（未设置）")}`);
    ctx.info(`  api_key: ${maskSecret(t, conn.curKey)}`);
    if (conn.curAccount) ctx.info(`  account: ${conn.curAccount}`);
    if (conn.curUser) ctx.info(`  user:    ${conn.curUser}`);
  } else {
    ctx.info(t("No existing config found.", "未找到已有配置。"));
  }

  if (ctx.interactive && !options.url && options.apiKey === UNSET) {
    if (conn.curUrl || conn.curKey) {
      const choice = await ctx.ui.menu(t("Existing credentials found — what next?", "检测到已有凭据——如何处理？"), 0, [
        t("Keep current credentials", "沿用当前凭据"),
        t("Reconfigure (server URL / API key)", "重新配置（服务地址 / API key）"),
      ]);
      if (choice === 1) {
        const wiz = await promptConnection(ctx, conn.curUrl, conn.curKey);
        conn.url = wiz.url;
        conn.key = wiz.key;
      }
    } else {
      const wiz = await promptConnection(ctx, "", "");
      conn.url = wiz.url;
      conn.key = wiz.key;
    }
  }
  if (!conn.url) {
    // Keeping an implicit connection must not pin its saved key to a new URL.
    if (conn.curKey) return conn;
    conn.url = DEFAULT_SERVER_URL;
  }
  if (!sameConnectionUrl(conn.url, conn.curUrl)) clearInherited(conn);
  return conn;
}

function clearInherited(conn) {
  if (conn.key === KEEP) conn.key = "";
  if (conn.account === KEEP) conn.account = "";
  if (conn.user === KEEP) conn.user = "";
}

const credValue = (chosen, stored) => (chosen === KEEP ? stored : chosen);

export function effectiveConnection(conn) {
  return {
    url: conn.url,
    key: credValue(conn.key, conn.curKey),
    account: credValue(conn.account, conn.curAccount),
    user: credValue(conn.user, conn.curUser),
  };
}

/** GET /health without auth, then /api/v1/system/status with the key as a header. */
export async function probeServer(platform, { url, key, account, user }, { get = httpGet } = {}) {
  const base = url.endsWith("/") ? url.slice(0, -1) : url;
  const health = await get(platform, `${base}/health`, { timeoutMs: 5000 });
  if (!health.status) return { result: "unreachable", code: 0 };
  const headers = {};
  if (key) headers.Authorization = `Bearer ${key}`;
  if (account) headers["X-OpenViking-Account"] = account;
  if (user) headers["X-OpenViking-User"] = user;
  const status = await get(platform, `${base}/api/v1/system/status`, { timeoutMs: 5000, headers });
  const code = status.status;
  if (code >= 200 && code < 300) return { result: "ok", code };
  if (code === 401 || code === 403) return { result: key ? "rejected" : "key-required", code };
  if (!code) return { result: "unreachable", code };
  return { result: "http", code };
}

export async function checkServer(ctx, conn, { get = httpGet } = {}) {
  const { t } = ctx;
  if (!conn.url) {
    ctx.info(t("Kept the existing connection. Skipping the server check because there is no explicit server URL.", "已沿用现有连接。未明确设置服务地址，跳过连接检查。"));
    return conn;
  }
  // The check needs curl on macOS and Linux (http.mjs).
  if (!ctx.platform.isWindows && !ctx.platform.which("curl")) return conn;
  for (;;) {
    const effective = effectiveConnection(conn);
    const probe = await probeServer(ctx.platform, effective, { get });
    let def = 0;
    if (probe.result === "ok") {
      ctx.info(`${t("Server check passed:", "服务检查通过：")} ${conn.url}`);
      return conn;
    }
    if (probe.result === "unreachable") {
      // Usual for a local server that has not been started yet.
      ctx.notDone(t(`Cannot reach ${conn.url}. If the server is not running yet, start it before using the plugin.`, `无法连接 ${conn.url}。如果服务还没启动，请在使用插件前启动它。`));
      def = 1;
    } else if (probe.result === "rejected") {
      ctx.notDone(t(`The server rejected the API key (HTTP ${probe.code}).`, `服务拒绝了该 API key（HTTP ${probe.code}）。`));
    } else if (probe.result === "key-required") {
      ctx.notDone(t(`The server requires an API key (HTTP ${probe.code}).`, `该服务需要 API key（HTTP ${probe.code}）。`));
    } else {
      ctx.notDone(t(`The server status check returned HTTP ${probe.code}.`, `服务状态检查返回 HTTP ${probe.code}。`));
    }
    if (!ctx.interactive) return conn;
    const choice = await ctx.ui.menu(t("What next?", "接下来怎么做？"), def, [
      t("Re-enter server URL and API key", "重新输入服务地址和 API key"),
      t("Continue anyway", "仍然继续"),
    ]);
    if (choice !== 0) return conn;
    const wiz = await promptConnection(ctx, conn.url, effective.key);
    if (!sameConnectionUrl(wiz.url, conn.url)) {
      conn.key = "";
      conn.account = "";
      conn.user = "";
    }
    conn.url = wiz.url;
    if (wiz.key !== KEEP) conn.key = wiz.key;
  }
}

/** OpenViking home created 700 on POSIX, the old file kept as `.bak.<epoch>`, the result restricted to the user. */
export function writeOvcli(ctx, conn) {
  const { platform, t } = ctx;
  const file = ctx.paths.ovcliConf;
  ctx.mkdir(platform.ovHome);
  restrictHome(ctx);
  const currentText = ctx.readText(file);
  if (currentText !== null) ctx.backup(file, { style: "epoch" });
  const merged = mergeOvcli({
    currentText,
    url: conn.url,
    apiKey: conn.key,
    account: conn.account,
    user: conn.user,
    env: (name) => platform.getEnv(name),
    home: platform.home,
    readText: (path) => ctx.readText(path),
    lang: ctx.lang,
    join: (...parts) => platform.path.join(...parts),
  });
  if (merged.refused) {
    ctx.stderr(`${merged.refused}\n`);
    // A refusal is reported as a stopped step, as the bash installer did.
    throw new StepFailure(t("credentials", "凭据"));
  }
  if (merged.warning) ctx.stderr(`${merged.warning}\n`);
  ctx.writeText(file, `${JSON.stringify(merged.value, null, 2)}\n`, { mode: 0o600 });
  // Exactly 600, whatever the umask left (Windows keeps the profile's ACL).
  if (!platform.isWindows) {
    try { fs.chmodSync(file, 0o600); } catch {}
  }
  if (conn.url !== conn.curUrl) ctx.info(`${t("Updated:", "已更新：")} url: ${conn.curUrl || "—"} -> ${conn.url}`);
  if (conn.key !== KEEP && conn.key !== conn.curKey) {
    ctx.info(`${t("Updated:", "已更新：")} api_key: ${maskSecret(t, conn.curKey)} -> ${maskSecret(t, conn.key)}`);
  }
  ctx.info(`${t("Credentials saved:", "凭据已保存：")} ${file}`);
}

// chmod 700 on OpenViking home; Windows keeps the profile's ACL.
function restrictHome(ctx) {
  if (ctx.platform.isWindows) return;
  try {
    fs.chmodSync(ctx.platform.ovHome, 0o700);
  } catch {}
}
