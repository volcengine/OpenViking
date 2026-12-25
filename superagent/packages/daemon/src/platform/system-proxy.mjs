// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { execFileSync } from 'node:child_process';

// The system proxy on Windows: the switch a proxy client (v2rayN, Clash, the
// Windows settings page) turns on, stored in WinINET's Internet Settings under
// HKCU. Node's fetch never reads it, and it is not an environment variable, so
// a host whose only proxy setting is that switch reached the internet directly
// from every process SuperAgent started. Reading it here gives those processes
// the same proxy variables (deployment-config.cjs) an operator's shell would
// export, and nothing else.
//
// Only the http/https entries are read: Node's own proxy support takes http
// and https proxies, and a `socks=` entry would otherwise become a value no
// request can use.

const INTERNET_SETTINGS = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings';

// `<local>` is WinINET's name for the intranet and loopback; the rest of
// ProxyOverride is a `;`-separated list of hosts reached directly.
const LOCAL_PROXY_OVERRIDE = '<local>';
const LOOPBACK_HOSTS = Object.freeze(['localhost', '127.0.0.1', '::1']);

// `reg query <key>` prints one block: the key line, then `    Name    TYPE
// Data` rows for every value. A value with an empty data column is kept as an
// empty string.
export function parseRegistryValues(stdout) {
  const values = {};
  for (const line of String(stdout ?? '').split(/\r?\n/)) {
    const match = /^\s+(\S+)\s+REG_[A-Z_]+\s*(.*)$/.exec(line);
    if (match) values[match[1]] = match[2].trim();
  }
  return values;
}

function isOn(value) {
  return /^(?:0x)?1$/i.test(String(value ?? '').trim());
}

// `ProxyServer` names either one host for every protocol (`127.0.0.1:10809`)
// or one per protocol (`http=127.0.0.1:10809;https=127.0.0.1:10808`), and the
// scheme WinINET omits is `http://`.
function proxyUrl(server) {
  const value = String(server ?? '').trim();
  if (!value) return null;
  return value.includes('://') ? value : `http://${value}`;
}

function noProxyList(override) {
  const hosts = String(override ?? '').split(';')
    .map((entry) => entry.trim())
    .filter(Boolean)
    .flatMap((entry) => (entry === LOCAL_PROXY_OVERRIDE ? LOOPBACK_HOSTS : [entry]));
  return [...new Set(hosts)];
}

// The proxy variables a Windows host's system proxy stands for, or none when
// the switch is off or no server is named.
export function proxyVariablesFromRegistry(values) {
  if (!isOn(values?.ProxyEnable)) return {};
  const server = String(values?.ProxyServer ?? '').trim();
  if (!server) return {};
  const env = {};
  if (server.includes('=')) {
    for (const entry of server.split(';')) {
      const at = entry.indexOf('=');
      if (at <= 0) continue;
      const scheme = entry.slice(0, at).trim().toLowerCase();
      const url = proxyUrl(entry.slice(at + 1));
      if (!url) continue;
      if (scheme === 'http') env.HTTP_PROXY = url;
      if (scheme === 'https') env.HTTPS_PROXY = url;
    }
  } else {
    const url = proxyUrl(server);
    env.HTTP_PROXY = url;
    env.HTTPS_PROXY = url;
  }
  // One protocol named alone still leaves the other one to it, the way
  // WinINET falls back to the same server.
  if (env.HTTP_PROXY && !env.HTTPS_PROXY) env.HTTPS_PROXY = env.HTTP_PROXY;
  if (env.HTTPS_PROXY && !env.HTTP_PROXY) env.HTTP_PROXY = env.HTTPS_PROXY;
  const noProxy = noProxyList(values.ProxyOverride);
  if (noProxy.length && (env.HTTP_PROXY || env.HTTPS_PROXY)) env.NO_PROXY = noProxy.join(',');
  return env;
}

// `run` is what tests replace: the query is one synchronous `reg query`, and a
// host that has reg but no such key (or a policy that refuses it) yields no
// proxy rather than an error. It runs with this process's own environment, so
// a caller passing a partial one (a manifest's) still reads the right user's
// registry.
export function registrySystemProxy({ run = (args) => execFileSync('reg', args, { encoding: 'utf8', windowsHide: true, timeout: 5000 }) } = {}) {
  let stdout;
  try {
    stdout = run(['query', INTERNET_SETTINGS]);
  } catch {
    return {};
  }
  return proxyVariablesFromRegistry(parseRegistryValues(stdout));
}
