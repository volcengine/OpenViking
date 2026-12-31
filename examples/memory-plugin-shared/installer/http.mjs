/**
 * macOS/Linux: every request goes through curl, so its proxy variables, CA store and `file://` support apply.
 * Windows: Node's fetch, except behind a proxy fetch cannot use (HTTPS_PROXY/HTTP_PROXY are honoured only with
 * NODE_USE_ENV_PROXY=1 on a Node that supports it), where the built-in curl.exe is used.
 * Secrets never go on a command line: curl reads its headers from stdin (`-K -`).
 */

import { spawn } from "node:child_process";
import fs from "node:fs";
import { fileURLToPath } from "node:url";

const PROXY_VARS = ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy"];

/** Whether this Node's fetch can use the env proxy when NODE_USE_ENV_PROXY=1 (v22.21.0 / v24.0.0 and later). */
export function nodeSupportsEnvProxy(version = process.versions.node) {
  const [major, minor] = String(version).split(".").map(Number);
  return major > 22 || (major === 22 && minor >= 21);
}

/** Whether requests go through curl: always on macOS and Linux, on Windows to reach a proxy fetch cannot use. */
export function needsCurl(platform, version = process.versions.node) {
  if (!platform.isWindows) return true;
  const proxy = PROXY_VARS.some((name) => platform.getEnv(name));
  if (!proxy) return false;
  return !(platform.getEnv("NODE_USE_ENV_PROXY") === "1" && nodeSupportsEnvProxy(version));
}

function curlCommand(platform) {
  if (!platform.isWindows) return "curl";
  const root = platform.getEnv("SystemRoot") || platform.getEnv("windir") || "C:\\Windows";
  return platform.path.join(root, "System32", "curl.exe");
}

export function curlHeaderLine(name, value) {
  const escaped = String(value).replace(/\\/gu, "\\\\").replace(/"/gu, '\\"');
  return `header = "${name}: ${escaped}"\n`;
}

function runCurl(platform, args, { input = "", timeoutMs }) {
  return new Promise((resolve) => {
    let stdout = Buffer.alloc(0);
    let child;
    try {
      child = spawn(curlCommand(platform), args, { stdio: ["pipe", "pipe", "ignore"], windowsHide: true, env: platform.env });
    } catch {
      resolve({ status: null, stdout });
      return;
    }
    const timer = timeoutMs ? setTimeout(() => { try { child.kill(); } catch {} }, timeoutMs + 1000) : null;
    child.stdout.on("data", (chunk) => { stdout = Buffer.concat([stdout, chunk]); });
    child.on("error", () => { if (timer) clearTimeout(timer); resolve({ status: null, stdout }); });
    child.on("close", (code) => { if (timer) clearTimeout(timer); resolve({ status: code, stdout }); });
    child.stdin.on("error", () => {});
    child.stdin.end(input);
  });
}

/** GET a URL. Never throws; status 0 means no answer (unreachable, timeout, refused). */
export async function httpGet(platform, url, { headers = {}, timeoutMs, userAgent, toFile, fetchImpl = globalThis.fetch } = {}) {
  const allHeaders = { ...headers };
  if (userAgent) allHeaders["User-Agent"] = userAgent;
  if (needsCurl(platform)) return curlGet(platform, url, { headers: allHeaders, timeoutMs, toFile });
  if (/^file:/iu.test(url)) return readFileUrl(url, toFile);
  try {
    const response = await fetchImpl(url, {
      headers: allHeaders,
      redirect: "follow",
      signal: timeoutMs ? AbortSignal.timeout(timeoutMs) : undefined,
    });
    const body = Buffer.from(await response.arrayBuffer());
    if (toFile && response.ok) fs.writeFileSync(toFile, body);
    return { status: response.status, ok: response.ok, body, error: response.ok ? null : `HTTP ${response.status}` };
  } catch (error) {
    return { status: 0, ok: false, body: null, error: error?.cause?.message || error?.message || String(error) };
  }
}

function readFileUrl(url, toFile) {
  try {
    const body = fs.readFileSync(fileURLToPath(url));
    if (toFile) fs.writeFileSync(toFile, body);
    return { status: 200, ok: true, body, error: null };
  } catch (error) {
    return { status: 0, ok: false, body: null, error: error.message };
  }
}

async function curlGet(platform, url, { headers, timeoutMs, toFile }) {
  const config = Object.entries(headers).map(([name, value]) => curlHeaderLine(name, value)).join("");
  const args = ["-sSL", "-K", "-", "-w", "\n%{http_code}"];
  if (timeoutMs) args.push("-m", String(Math.ceil(timeoutMs / 1000)));
  args.push(url);
  const { status, stdout } = await runCurl(platform, args, { input: config, timeoutMs });
  if (status === null) return { status: 0, ok: false, body: null, error: "curl could not be started" };
  const text = stdout;
  const cut = text.lastIndexOf(0x0a);
  // A file:// URL has no HTTP status: curl reports 000.
  const code = /^file:/iu.test(url) && status === 0 ? 200 : Number(text.subarray(cut + 1).toString("utf8").trim()) || 0;
  const body = text.subarray(0, Math.max(cut, 0));
  const ok = status === 0 && code >= 200 && code < 300;
  if (toFile && ok) fs.writeFileSync(toFile, body);
  return { status: code, ok, body, error: ok ? null : status === 0 ? `HTTP ${code}` : `curl exit ${status}` };
}
